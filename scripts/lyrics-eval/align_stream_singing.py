# Simulates live "follow the lyrics" with forced alignment instead of free transcription.
# Every STEP seconds the last WINDOW seconds go through a small multilingual CTC model (MMS forced
# aligner, romanized characters). Instead of decoding text, each slide's lyrics are aligned to the
# audio (any part of the slide, with "filler" before/after). If a slide explains the audio clearly
# better than filler, its aligned words are emitted as the transcript (same events as whisper_stream.py).
import json, subprocess, sys, time, unicodedata, re
import numpy as np, torch
from transformers import AutoModelForCTC, AutoTokenizer

src, show, out = sys.argv[1], sys.argv[2], sys.argv[3]
STEP = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0
WINDOW = float(sys.argv[5]) if len(sys.argv) > 5 else 6.0
BONUS = float(sys.argv[6]) if len(sys.argv) > 6 else 2.0  # reward per aligned character (filler = best free path)
MIN_GAIN = float(sys.argv[7]) if len(sys.argv) > 7 else 6.0
MIN_CHARS = 8
MARGIN = float(sys.argv[9]) if len(sys.argv) > 9 else 0.0
STABLE = 1.5
SR = 16000
FRAME = 0.02

import os, unicodedata as ud
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import singing_model as huang
from phonemizer.backend import EspeakBackend
from phonemizer.separator import Separator
CHECKPOINT = os.environ["HUANG_CHECKPOINT"]
LANG = os.environ.get("LYRICS_LANG", "pt-br")
model, mel = huang.load(CHECKPOINT)
espeak = EspeakBackend(LANG)
P2I = {p: i for i, p in enumerate(huang.PHONES)}
FRAME = huang.RES

def map_phone(p):
    if p in P2I: return [P2I[p]]
    q = "".join(c for c in ud.normalize("NFD", p) if not ud.combining(c) and c not in "ˈˌ")
    if q in P2I: return [P2I[q]]
    return [P2I.get(c, huang.UNK) for c in q] if q else []

_cache = {}
def phones(word):
    w = "".join(c for c in word.lower() if c.isalpha() or c == "'")
    if not w: return []
    if w not in _cache:
        ph = espeak.phonemize([w], separator=Separator(phone=";", word=" "), strip=True)[0]
        _cache[w] = [i for p in ph.replace(" ", ";").split(";") if p for i in map_phone(p)]
    return _cache[w]

# unique slide texts
data = json.load(open(show))[1]
texts = {}
for sid, s in data["slides"].items():
    lines = [" ".join(t["value"] for t in l["text"]) for it in s["items"] for l in it.get("lines", [])]
    words = [w for w in re.split(r"\s+", " ".join(lines)) if phones(w)]
    if words: texts.setdefault(" ".join(words), words)
slides = []
for words in texts.values():
    ids, wordOf, wordEnd = [], [], []
    for wi, w in enumerate(words):
        r = ([huang.SPACE] if wi else []) + phones(w)
        for ci, c in enumerate(r):
            ids.append(c); wordOf.append(wi); wordEnd.append(ci == len(r) - 1)
    slides.append({"words": words, "ids": np.array(ids), "wordOf": np.array(wordOf), "wordEnd": np.array(wordEnd), "wordStart": np.array([True] + [wordOf[i] != wordOf[i - 1] for i in range(1, len(ids))])})

NEG = -1e9

def align(lp, sl):
    """Viterbi: filler* + (substring of the slide, starting/ending at word boundaries) + filler*.
    Returns gain over all-filler and the aligned words with their end frame."""
    T = lp.shape[0]
    L = len(sl["ids"])
    filler = lp.max(1)
    blank = lp[:, huang.BLANK]
    # states: 0 = pre filler, 1..2L+1 = ctc lattice (odd = blank before char k, even = char), 2L+2 = post filler
    S = 2 * L + 3
    emit = np.empty((T, S))
    emit[:, 0] = filler
    emit[:, S - 1] = filler
    emit[:, 1:2 * L + 2:2] = blank[:, None]
    emit[:, 2:2 * L + 2:2] = lp[:, sl["ids"]]
    # entry states: blank before a word start, or the word's first char
    entry = np.zeros(S, bool)
    starts = np.where(sl["wordStart"])[0]
    entry[1 + 2 * starts] = True
    entry[2 + 2 * starts] = True
    # exit states: last char of a word, or the blank after it
    exits = np.where(sl["wordEnd"])[0]
    exitMask = np.zeros(S, bool)
    exitMask[2 + 2 * exits] = True
    exitMask[np.minimum(3 + 2 * exits, 2 * L + 1)] = True
    # skip (prev-2) allowed into a char if it differs from the previous char
    skip = np.zeros(S, bool)
    for k in range(1, L):
        skip[2 + 2 * k] = sl["ids"][k] != sl["ids"][k - 1]

    score = np.full(S, NEG)
    score[0] = emit[0, 0]
    score[entry] = emit[0, entry] + np.where(np.arange(S)[entry] % 2 == 0, BONUS, 0)
    back = np.zeros((T, S), np.int8)  # 0 stay, 1 prev, 2 prev-2, 3 from pre filler, 4 from exit (to post filler)
    backExit = np.zeros(T, np.int32)
    for t in range(1, T):
        stay = score
        prev = np.concatenate(([NEG], score[:-1]))
        prev2 = np.where(skip, np.concatenate(([NEG, NEG], score[:-2])), NEG)
        fromPre = np.where(entry, score[0], NEG)
        cand = np.stack([stay, prev, prev2, fromPre])
        # lattice cannot be entered from pre filler by "prev"; post filler handled separately
        cand[1, 1] = NEG
        cand[1:, 0] = NEG
        # reward each new character (text must earn its place against the free path)
        cand[1:, 2:2 * L + 2:2] += BONUS
        best = cand.argmax(0)
        new = cand.max(0)
        # post filler: stay, or come from any exit state
        lat = np.where(exitMask, score, NEG)
        e = int(lat.argmax())
        if lat[e] > score[S - 1]:
            new[S - 1] = lat[e]; best[S - 1] = 4; backExit[t] = e
        else:
            new[S - 1] = score[S - 1]; best[S - 1] = 0
        back[t] = best
        score = new + emit[t]
    final = np.where(exitMask, score, NEG)
    endState = int(final.argmax()) if final.max() > score[S - 1] else S - 1
    total = score[endState]
    gain = total - filler.sum()
    # backtrack
    s = endState
    wordEndFrame = {}
    chars = 0
    for t in range(T - 1, -1, -1):
        if 2 <= s <= 2 * L and s % 2 == 0:
            k = (s - 2) // 2
            w = int(sl["wordOf"][k])
            wordEndFrame.setdefault(w, t)
        b = back[t, s] if t > 0 else 0
        if t == 0: break
        if s == S - 1:
            if b == 4: s = int(backExit[t])
        elif b == 1: s -= 1
        elif b == 2: s -= 2
        elif b == 3: s = 0
    chars = sum(len(phones(sl["words"][w])) for w in wordEndFrame)
    return gain, chars, sorted(wordEndFrame.items())

pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", src, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"], capture_output=True).stdout
audio = np.frombuffer(pcm, np.float32)
dur = len(audio) / SR

import os
cachePath = (sys.argv[8] if len(sys.argv) > 8 else out) + f".{STEP}-{WINDOW}.lp.npz"
cache = dict(np.load(cachePath)) if os.path.exists(cachePath) else {}
fresh_cache = not cache
events, computeMs, debug = [], [], []
committed = 0.0
t = STEP
while t <= dur + STEP:
    end = min(t, dur)
    start = max(0.0, end - WINDOW)
    c0 = time.time()
    seg = audio[int(start * SR): int(end * SR)]
    seg = (seg - seg.mean()) / (seg.std() + 1e-7)
    key = f"{end:.2f}"
    if key in cache:
        lp = cache[key]
    else:
        lp = huang.emissions(model, mel, audio[int(start * SR): int(end * SR)]).astype(np.float32)
        cache[key] = lp
    modelMs = (time.time() - c0) * 1000
    results = [(align(lp, sl), sl) for sl in slides]
    results.sort(key=lambda r: -r[0][0])
    (gain, chars, wf), sl = results[0]
    second = results[1][0][0] if len(results) > 1 else 0.0
    computeMs.append((time.time() - c0) * 1000)
    words = []
    if gain >= MIN_GAIN and chars >= MIN_CHARS and gain - second >= MARGIN:
        words = [{"w": sl["words"][w], "e": round(start + (f + 1) * FRAME, 2)} for w, f in wf]
    debug.append({"t": round(end, 1), "gain": round(float(gain), 1), "second": round(float(second), 1), "chars": chars, "text": " ".join(sl["words"][w] for w, _ in wf)})
    fresh = [w for w in words if w["e"] > committed + 0.05]
    final = [w for w in fresh if w["e"] <= end - STABLE] if end < dur else fresh
    interim = fresh[len(final):]
    if final:
        events.append({"t": round(end * 1000), "computeMs": round(computeMs[-1]), "type": "final", "text": " ".join(w["w"] for w in final)})
        committed = final[-1]["e"]
    events.append({"t": round(end * 1000), "computeMs": round(computeMs[-1]), "type": "interim", "text": " ".join(w["w"] for w in interim)})
    t += STEP

if fresh_cache: np.savez(cachePath, **cache)
json.dump({"input": src, "model": "huang-multilingual", "step": STEP, "window": WINDOW, "prompt": True, "durationMs": round(dur * 1000),
           "computeMs": {"avg": round(sum(computeMs) / len(computeMs)), "max": round(max(computeMs))}, "events": events, "fullWords": [], "debug": debug}, open(out, "w"), ensure_ascii=False)
print(f"{src}: {dur:.0f}s, window compute avg {sum(computeMs)/len(computeMs):.0f}ms max {max(computeMs):.0f}ms")

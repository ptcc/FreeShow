# Simulates live use of Whisper on a recording: every STEP seconds the last WINDOW seconds are
# transcribed. Words that are old enough to be stable become "final", the rest "interim" -
# the same event format FreeShow's STT sends to the frontend. Also writes a full offline
# transcription (best quality, with word times) used to draft the ground truth.
import json, subprocess, sys, time
import numpy as np
from faster_whisper import WhisperModel

src, out, model_size = sys.argv[1], sys.argv[2], sys.argv[3]
STEP, WINDOW, STABLE = float(sys.argv[4]), float(sys.argv[5]), 1.5
# optional .show file: its lyrics are given to Whisper as context (initial prompt)
show = sys.argv[6] if len(sys.argv) > 6 else None
prompt = None
if show:
    data = json.load(open(show))[1]
    prompt = " ".join(t["value"] for s in data["slides"].values() for it in s["items"] for l in it.get("lines", []) for t in l["text"])
SR = 16000

pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", src, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"], capture_output=True).stdout
audio = np.frombuffer(pcm, np.float32)
dur = len(audio) / SR
model = WhisperModel(model_size, device="cpu", compute_type="int8", cpu_threads=4)

def words_of(chunk, offset):
    segs, _ = model.transcribe(chunk, language="pt", beam_size=1, vad_filter=False, condition_on_previous_text=False, word_timestamps=True, initial_prompt=prompt, max_new_tokens=60)
    return [{"w": w.word.strip(), "s": round(w.start + offset, 2), "e": round(w.end + offset, 2), "p": round(w.probability, 2)} for s in segs for w in (s.words or [])]

events, computeMs = [], []
committed = 0.0
t = STEP
while t <= dur + STEP:
    end = min(t, dur)
    start = max(0.0, end - WINDOW)
    c0 = time.time()
    words = words_of(audio[int(start * SR): int(end * SR)], start)
    computeMs.append((time.time() - c0) * 1000)
    fresh = [w for w in words if w["s"] >= committed - 0.05]
    final = [w for w in fresh if w["e"] <= end - STABLE] if end < dur else fresh
    interim = fresh[len(final):]
    if final:
        events.append({"t": round(end * 1000), "computeMs": round(computeMs[-1]), "type": "final", "text": " ".join(w["w"] for w in final), "startMs": round(final[0]["s"] * 1000), "endMs": round(final[-1]["e"] * 1000)})
        committed = final[-1]["e"]
    events.append({"t": round(end * 1000), "computeMs": round(computeMs[-1]), "type": "interim", "text": " ".join(w["w"] for w in interim)})
    t += STEP

full = words_of(audio, 0.0)
json.dump({"input": src, "model": model_size, "step": STEP, "window": WINDOW, "prompt": bool(prompt), "durationMs": round(dur * 1000),
           "computeMs": {"avg": round(sum(computeMs) / len(computeMs)), "max": round(max(computeMs))}, "events": events, "fullWords": full}, open(out, "w"), ensure_ascii=False)
print(f"{src}: {dur:.0f}s, window compute avg {sum(computeMs)/len(computeMs):.0f}ms max {max(computeMs):.0f}ms")

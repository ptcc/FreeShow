# Lyrics follow – offline evaluation

Replays real recordings through the "follow singing" logic (`src/frontend/ai/lyrics`) to measure it,
without the app, a microphone or a live band. Recordings are not part of the repository.

## 1. Transcribe a recording like it would be heard live

Whisper (faster-whisper), simulating streaming: every `step` seconds the last `window` seconds are
transcribed; words older than 1.5 s become "final", the rest "interim" (same events FreeShow gets).
Passing the `.show` file gives the song lyrics to Whisper as context, which helps a lot with singing.

```bash
python3 -m venv venv && ./venv/bin/pip install faster-whisper
./venv/bin/python scripts/lyrics-eval/whisper_stream.py song.mp4 song.json small 1.5 8 song.show
```

`transcribe.ts` does the same with the Nemotron engine FreeShow ships today (it does not transcribe
singing with a band: only the spoken parts come out).

## 2. Ground truth

Draft it from the transcript, then check it against the recording:

```bash
npx esbuild scripts/lyrics-eval/evaluate.ts --bundle --platform=node --outfile=evaluate.js
node evaluate.js draft song.show song.json
```

`truth.json`: when each slide starts being sung (`"-"` = nothing):

```json
[
    { "t": 14.5, "slide": "df0d9c0524f" },
    { "t": 28.0, "slide": "b07c5f6e8ad" },
    { "t": 233.5, "slide": "-" }
]
```

## 3. Simulate

```bash
node evaluate.js simulate song.show song.json truth.json --mode smart --words-before-end 1 --log
```

A simulated operator starts the song and corrects the output when it is wrong for more than `--grace`
seconds (default 4), so one mistake does not ruin the rest. For every change in the truth:
**OK** (with latency: negative = before the singers started the new slide), **WRONG** or **MISSED**.
Also counted: AI changes to a slide not being sung ("bad"), questions to the operator and corrections.

Options: `--compute-latency` (add the measured transcription time), `--finals-only`, `--trace 60-90`.

## Experiment: forced alignment instead of transcription

`align_stream.py` replaces Whisper with a small multilingual CTC model (MMS forced aligner, 300M,
romanized characters, works for any Latin-script language). Every second, each slide's lyrics are
aligned to the last 6 s of audio; the best slide's aligned words become the "transcript".

```bash
./venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu && ./venv/bin/pip install transformers
./venv/bin/python scripts/lyrics-eval/align_stream.py song.mp4 song.show song.align.json 1 6 3 8
```

Arguments: step, window, bonus per aligned character, minimum gain, [emissions cache], [margin over the 2nd slide].

Findings on 5 recordings (mode `next`, grace 4 s / 8 s), compared to Whisper small with the lyrics as prompt:

| Song | Whisper | Alignment (bonus 3, gain 8) |
|---|---|---|
| Cantarei | 6/7, 7/7 | 5/7, 6/7 |
| Eu Me Entrego | 6/8, 7/8 | 2/8, 3/8 |
| Maranata | 13/19, 15/19 | 5/19, 7/19 |
| Gratidão | 5/13, 9/13 | 2/13, 3/13 |
| Com Tudo o Que Sou | 2/7, 5/7 | 4/7, 4/7 |

- Fast: ~0.6 s per 6 s window on 4 CPU cores (Whisper: 1.5-4 s per 8 s window).
- Where it is right, timing is good, but short common phrases ("E a Ti levanto as") fit several slides,
  giving many wrong changes; raising the thresholds loses the real ones. Turning the alignment into text
  for the text matcher throws away most of its information.
- A better use would be acoustic decisions in the session itself (score "last line of the current slide"
  and "first line of each candidate" directly against the audio) - not done.

### Same experiment with a model trained on singing

`singing_model.py` re-implements the acoustic model of
[LyricsAlignment-Multilingual](https://github.com/jhuang448/LyricsAlignment-Multilingual) (Huang & Benetos,
ISMIR 2025, MIT; trained on singing, IPA phonemes) and loads only its weights. `align_stream_singing.py`
uses it with lyrics phonemized by espeak-ng (`apt install espeak-ng`, `pip install phonemizer torchaudio`):

```bash
HUANG_CHECKPOINT=path/to/checkpoint_Baseline LYRICS_LANG=pt-br ./venv/bin/python scripts/lyrics-eval/align_stream_singing.py song.mp4 song.show out.json 1 6 3 8
```

- Very light: 267 s of audio in 2.8 s on CPU (~1% of real time), ~50 ms per window.
- On these 5 live recordings it finds almost nothing (0-2 correct changes per song): it was trained and
  evaluated on source-separated vocals, and mostly on other languages. Would need vocal separation first
  (Demucs: heavy, hard in real time on CPU) or fine-tuning on mixed live worship recordings.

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

To check the app's own Whisper engine (whisper.cpp, what FreeShow runs live) on the computer that
will be used, replay a recording in real time through it (needs the Whisper download in FreeShow):

```bash
npx esbuild scripts/lyrics-eval/whisper_cpp_stream.ts --bundle --platform=node --outfile=whisper_cpp_stream.js
node whisper_cpp_stream.js song.mp4 song.show song.cpp.json "$HOME/Library/Application Support/FreeShow/bin/whisper"
```

It prints how long each transcription takes (it keeps up if the average is well under 1.5 s), and the
output can be simulated like any other transcript (step 3).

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

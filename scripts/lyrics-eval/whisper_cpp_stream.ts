// Replays a recording in real time through the app's Whisper engine (WhisperDriver + whisper.cpp),
// like a microphone would, and writes the transcript events in the format evaluate.ts reads.
// Run it on the computer that will be used live: it shows whether it keeps up.
//
// Needs the Whisper download from FreeShow (Settings > AI > Transcription > Whisper), then:
//   npx esbuild scripts/lyrics-eval/whisper_cpp_stream.ts --bundle --platform=node --outfile=whisper_cpp_stream.js
//   node whisper_cpp_stream.js song.mp4 song.show song.cpp.json "<FreeShow data folder>/bin/whisper"
// (macOS data folder: ~/Library/Application Support/FreeShow)
import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import { buildLyricsPrompt, type Song } from "../../src/frontend/ai/lyrics/lyricsSession"
import { createWhisperCpp, WhisperDriver } from "../../src/electron/ai/stt/models/whisperWorker"

const [audioFile, showFile, outFile, whisperDir, language = "pt"] = process.argv.slice(2)
if (!whisperDir) {
    console.log("usage: node whisper_cpp_stream.js song.mp4 song.show out.json <FreeShow data>/bin/whisper [language]")
    process.exit(1)
}

const SAMPLE_RATE = 16000
const CHUNK = 1600 // 100 ms, like the app

// the whole song as context (the app sends the song on the output, current slide last)
function songOf(show: any): Song {
    const slides = Object.values(show.slides).map((s: any) => ({
        sectionKey: "",
        isParent: true,
        type: "other" as const,
        name: "",
        lines: s.items.flatMap((it: any) => (it.lines || []).map((l: any) => l.text.map((t: any) => t.value).join(""))),
        disabled: false
    }))
    return { id: "", slides }
}

async function main() {
    for (const file of [audioFile, showFile, path.join(whisperDir, "models")]) {
        if (!fs.existsSync(file)) throw new Error(`Not found: ${file}`)
    }
    const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", audioFile, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"], { maxBuffer: 1 << 30 })
    const show = JSON.parse(fs.readFileSync(showFile, "utf8"))[1]
    const prompt = buildLyricsPrompt(songOf(show), 0)

    const runtime = fs.readdirSync(path.join(whisperDir, "runtime")).map((d) => path.join(whisperDir, "runtime", d))[0]
    const model = path.join(whisperDir, "models", "ggml-small-q5_1.bin")
    const whisper = await createWhisperCpp(runtime, model, true)
    // (the GPU context must be released before exiting, or whisper.cpp aborts)
    try {
        await replay(whisper, pcm, prompt)
    } finally {
        await whisper.release()
    }
}

async function replay(whisper: Awaited<ReturnType<typeof createWhisperCpp>>, pcm: Buffer, prompt: string) {
    const totalChunks = Math.floor(pcm.length / 2 / CHUNK)

    const events: any[] = []
    const computeMs: number[] = []
    let audioMs = 0
    const timed = async (audio: Int16Array, options: { language?: string; prompt?: string }) => {
        const t0 = Date.now()
        const words = await whisper.transcribe(audio, options)
        computeMs.push(Date.now() - t0)
        return words
    }

    const driver = new WhisperDriver({
        language,
        prompt,
        transcribe: timed,
        onSegment: (s) => s.text && events.push({ t: audioMs, type: "final", text: s.text, startMs: s.startMs, endMs: s.endMs }),
        onInterim: (text) => events.push({ t: audioMs, type: "interim", text }),
        onError: (m) => console.error(m)
    })

    // real time: one 100 ms chunk every 100 ms
    const start = Date.now()
    for (let i = 0; i < totalChunks; i++) {
        const wait = start + i * 100 - Date.now()
        if (wait > 0) await new Promise((r) => setTimeout(r, wait))
        audioMs = Math.round(((i + 1) * CHUNK * 1000) / SAMPLE_RATE)
        driver.pushAudio(new Uint8Array(pcm.buffer, pcm.byteOffset + i * CHUNK * 2, CHUNK * 2))
        if (i % 100 === 0) process.stdout.write(`\r${Math.round(audioMs / 1000)}s / ${Math.round(totalChunks / 10)}s`)
    }
    await driver.stop()

    const avg = Math.round(computeMs.reduce((a, b) => a + b, 0) / Math.max(1, computeMs.length))
    const result = { input: audioFile, model: "whisper.cpp small q5_1", step: "live", window: 8, prompt: true, durationMs: audioMs, computeMs: { avg, max: Math.max(0, ...computeMs), runs: computeMs.length }, events, fullWords: [] }
    fs.writeFileSync(outFile, JSON.stringify(result))
    console.log(`\n${audioFile}: ${computeMs.length} transcriptions, avg ${avg} ms (max ${result.computeMs.max} ms). Keeping up if the average is well under 1500 ms.`)
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})

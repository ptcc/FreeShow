// Offline replay of a recording through the same Nemotron streaming driver FreeShow uses live.
// Usage: node transcribe.js <audio/video file> <out.json> --model <dir> --runtime <dir> [--lang pt]
// Writes the interim/final events with the audio time they were produced at.
import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import { NemotronDriver } from "../../src/electron/ai/stt/models/nemotronWorker"

const args = process.argv.slice(2)
const opt = (name: string, def = "") => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : def
}
const [input, output] = args
const modelDir = path.resolve(opt("model"))
const runtimeDir = path.resolve(opt("runtime"))
const language = opt("lang", "pt")

// same format as public/assets/stt-processor.js: 16 kHz mono int16, 1600 samples (100 ms) per push
const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", input, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], { maxBuffer: 1024 * 1024 * 1024 })
const CHUNK_BYTES = 1600 * 2

type Event = { t: number; type: "interim" | "final"; text: string; startMs?: number; endMs?: number; confidence?: number }
const events: Event[] = []
let t = 0

const driver = new NemotronDriver({
    language,
    decodeLanguage: language,
    modelDir,
    runtimeDir,
    onSegment: (s) => events.push({ t, type: "final", text: s.text, startMs: s.startMs, endMs: s.endMs, confidence: s.confidence }),
    onInterim: (text) => events.push({ t, type: "interim", text }),
    onError: (message) => console.error("STT error:", message)
})

async function run() {
    await driver.start()
    const started = Date.now()
    for (let i = 0; i < pcm.length; i += CHUNK_BYTES) {
        t = Math.round(((i + CHUNK_BYTES) / 2 / 16000) * 1000)
        driver.pushAudio(new Uint8Array(pcm.subarray(i, i + CHUNK_BYTES)))
    }
    await driver.stop()

    fs.writeFileSync(output, JSON.stringify({ input: path.basename(input), language, durationMs: t, events }, null, 1))
    const finals = events.filter((e) => e.type === "final")
    console.info(`${path.basename(input)}: ${(t / 1000).toFixed(0)}s audio in ${((Date.now() - started) / 1000).toFixed(0)}s, ${finals.length} segments`)
}

run()

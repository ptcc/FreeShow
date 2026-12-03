import path from "path"
import type { DriverCallbacks, TranscriberSegment, TranscriptionDriver } from "../sttHelper"

// Whisper (whisper.cpp) is not a streaming model: the last few seconds of audio are transcribed
// again and again. Words old enough not to change any more are sent as final, the rest as interim.
// Its big advantage over the streaming engine: it understands singing with a band, especially when
// it is given the song's lyrics as context (the "prompt").

export type WhisperWorkerRequest = { type: "start"; language?: string; defaultLanguage?: string; modelPath: string; runtimePath: string; useGpu?: boolean; prompt?: string; promptLanguage?: string } | { type: "audio"; data: Uint8Array } | { type: "context"; prompt: string; language?: string } | { type: "stop" }
export type WhisperWorkerResponse = { type: "log"; message: string } | { type: "ready" } | { type: "segment"; segment: TranscriberSegment } | { type: "interim"; text: string } | { type: "error"; message: string } | { type: "stopped" } | { type: "alive" }

export interface WhisperWord {
    text: string
    startMs: number
    endMs: number
}
// transcribes 16 kHz mono int16 audio, word times relative to the start of the audio
export type WhisperTranscribe = (audio: Int16Array, options: { language?: string; prompt?: string }) => Promise<WhisperWord[]>

const SAMPLE_RATE = 16000
// transcribe the last WINDOW_MS of audio, at most every MIN_STEP_MS (more often is not useful,
// and a slow computer simply transcribes less often: a new run starts when the previous one is done)
export const WINDOW_MS = 8000
export const MIN_STEP_MS = 1500
// words that ended this long before the end of the audio do not change any more
export const STABLE_MS = 1500
// below this level (RMS) there is nothing to transcribe (Whisper invents text in silence)
const SILENCE_RMS = 0.004

// what Whisper says on silence or music (it learned it from subtitles)
const HALLUCINATIONS = [/amara\.org/i, /legendas?\s+(pela|por)/i, /subt[ií]tulos/i, /obrigad[oa] por assistir/i, /thanks? for watching/i, /^\s*[([].*[)\]]\s*$/]
export function isHallucination(text: string) {
    return HALLUCINATIONS.some((pattern) => pattern.test(text))
}
// "Ôôôôôôôôô" (a sung vowel, or a decoding loop): not a word
const isNoise = (word: string) => /(.)\1{4,}/iu.test(word.normalize("NFD").replace(/\p{M}/gu, ""))

// language: set by the user; promptLanguage: of the song lyrics; defaultLanguage: of the app.
// Whisper must be told: guessing it on a few seconds of singing gives other languages.
type WhisperDriverOptions = DriverCallbacks & { language?: string; defaultLanguage?: string; prompt?: string; promptLanguage?: string; transcribe: WhisperTranscribe; onLog?: (message: string) => void }

export class WhisperDriver implements TranscriptionDriver {
    private options: WhisperDriverOptions
    private prompt: string
    private promptLanguage: string
    private stopped = false
    private busy: Promise<void> | null = null

    // the last WINDOW_MS of audio
    private buffer = new Int16Array(0)
    private totalSamples = 0
    private lastRunAt = 0 // in samples
    // end of the last word sent as final (ms since start)
    private committedMs = 0
    private utteranceOpen = false

    constructor(options: WhisperDriverOptions) {
        this.options = options
        this.prompt = options.prompt || ""
        this.promptLanguage = options.promptLanguage || ""
    }

    start() {
        this.options.onLog?.(`context: ${describePrompt(this.prompt, this.promptLanguage)}`)
        return Promise.resolve()
    }

    async stop() {
        this.stopped = true
        await this.busy
        // what is left is final now
        await this.run(true)
    }

    setPrompt(prompt: string, language?: string) {
        if (prompt !== this.prompt) this.options.onLog?.(`context: ${describePrompt(prompt, language)}`)
        this.prompt = prompt
        this.promptLanguage = language || ""
    }

    get language() {
        return this.options.language || this.promptLanguage || this.options.defaultLanguage || ""
    }

    pushAudio(data: Uint8Array) {
        if (this.stopped) return
        const samples = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + (data.byteLength - (data.byteLength % 2))))
        if (!samples.length) return

        const keep = (WINDOW_MS / 1000) * SAMPLE_RATE
        const merged = new Int16Array(this.buffer.length + samples.length)
        merged.set(this.buffer, 0)
        merged.set(samples, this.buffer.length)
        this.buffer = merged.length > keep ? merged.slice(merged.length - keep) : merged
        this.totalSamples += samples.length

        if (this.busy || this.totalSamples - this.lastRunAt < (MIN_STEP_MS / 1000) * SAMPLE_RATE) return
        this.busy = this.run(false).finally(() => (this.busy = null))
    }

    private async run(final: boolean) {
        if (!this.buffer.length) return
        this.lastRunAt = this.totalSamples

        const audio = this.buffer.slice()
        const endMs = this.samplesToMs(this.totalSamples)
        const startMs = endMs - this.samplesToMs(audio.length)

        let words: WhisperWord[] = []
        const level = rms(audio)
        const started = Date.now()
        if (level >= SILENCE_RMS) {
            try {
                words = await this.options.transcribe(audio, { language: this.language || undefined, prompt: this.prompt || undefined })
            } catch (err) {
                this.options.onError(String((err as Error)?.message || err))
                return
            }
        }

        // what was heard, with how long before the end of the audio each word ended (in seconds)
        const heard = words.map((w) => `${w.text}(${((w.endMs - (endMs - startMs)) / 1000).toFixed(1)})`).join(" ")
        this.options.onLog?.(`${(endMs / 1000).toFixed(1)}s ${Date.now() - started}ms lang=${this.language || "auto"} level=${level.toFixed(3)} ${level < SILENCE_RMS ? "(silence)" : heard || "(nothing)"}`)

        words = words.filter((w) => !isNoise(w.text))
        if (isHallucination(words.map((w) => w.text).join(" "))) words = []

        this.handleWords(
            words.map((w) => ({ text: w.text, startMs: w.startMs + startMs, endMs: w.endMs + startMs })),
            endMs,
            final
        )
    }

    // (exported logic for tests: words already in absolute time)
    handleWords(words: WhisperWord[], endMs: number, final: boolean) {
        // words that start before what was already sent were already sent (with a small tolerance)
        const fresh = words.filter((w) => w.startMs >= this.committedMs - 50)
        const stable = final ? fresh : fresh.filter((w) => w.endMs <= endMs - STABLE_MS)
        const interim = fresh.slice(stable.length)

        if (stable.length) {
            this.utteranceOpen = true
            this.emit({ text: stable.map((w) => w.text).join(" "), startMs: stable[0].startMs, endMs: stable[stable.length - 1].endMs, language: this.language })
            this.committedMs = stable[stable.length - 1].endMs
        }

        // nothing new for a while: close the utterance (some consumers wait for it)
        if (this.utteranceOpen && (final || (!fresh.length && endMs - this.committedMs > 2 * STABLE_MS))) {
            this.utteranceOpen = false
            this.emit({ text: "", startMs: this.committedMs, endMs, utteranceEnd: true, language: this.language })
        }

        this.options.onInterim?.(final ? "" : interim.map((w) => w.text).join(" "))
    }

    private emit(segment: TranscriberSegment) {
        if (!segment.language) delete segment.language
        this.options.onSegment(segment)
    }

    private samplesToMs(samples: number) {
        return Math.round((samples / SAMPLE_RATE) * 1000)
    }
}

// (for the log: is Whisper given the lyrics?)
function describePrompt(prompt: string, language?: string) {
    if (!prompt) return "none (no song on the output)"
    return `${prompt.length} chars, language=${language || "?"}, ends with "${prompt.slice(-60)}"`
}

function rms(audio: Int16Array) {
    if (!audio.length) return 0
    let sum = 0
    for (const sample of audio) sum += (sample / 32768) ** 2
    return Math.sqrt(sum / audio.length)
}

// whisper.cpp result with one token per segment (maxLen 1): a token without a leading space continues the word
export function tokensToWords(segments: { text: string; t0: number; t1: number }[]): WhisperWord[] {
    const words: WhisperWord[] = []
    segments.forEach((s) => {
        if (!s.text.trim()) return
        const last = words[words.length - 1]
        if (last && !/^\s/.test(s.text)) {
            last.text += s.text
            last.endMs = s.t1
        } else {
            words.push({ text: s.text.trim(), startMs: s.t0, endMs: s.t1 })
        }
    })
    // "♪", punctuation alone, ... are not words
    return words.map((w) => ({ ...w, text: w.text.replace(/[♪♫♬]/g, "").trim() })).filter((w) => /\p{L}|\p{N}/u.test(w.text))
}

// the native whisper.cpp module (@fugood/node-whisper-<platform>, downloaded at runtime)
export async function createWhisperCpp(runtimePath: string, modelPath: string, useGpu: boolean): Promise<{ transcribe: WhisperTranscribe; release: () => Promise<void> }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const native = require(path.join(runtimePath, "index.node"))
    const context = await new native.WhisperContext({ filePath: modelPath, useGpu })

    const transcribe: WhisperTranscribe = async (audio, { language, prompt }) => {
        const buffer = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength)
        // (no "maxContext: 0": whisper.cpp then ignores the prompt; each call starts without the previous text anyway)
        const { promise } = context.transcribeData(buffer, { language: language || "auto", prompt, temperature: 0, tokenTimestamps: true, maxLen: 1 })
        const result = await promise
        return tokensToWords(result?.segments || [])
    }
    return { transcribe, release: () => context.release() }
}

// IPC Utility Process Worker Entrypoint
const parentPort = (process as any).parentPort
if (parentPort) {
    let driver: WhisperDriver | null = null
    let release: (() => Promise<void>) | null = null
    // context that arrives while the model is loading
    let pendingContext: { prompt: string; language?: string } | null = null
    const post = (msg: WhisperWorkerResponse) => parentPort.postMessage(msg)

    setInterval(() => post({ type: "alive" }), 5000).unref?.()

    parentPort.on("message", async ({ data }: { data: WhisperWorkerRequest }) => {
        try {
            if (data.type === "start") {
                const whisper = await createWhisperCpp(data.runtimePath, data.modelPath, data.useGpu !== false)
                release = whisper.release
                driver = new WhisperDriver({
                    language: data.language,
                    defaultLanguage: data.defaultLanguage,
                    promptLanguage: data.promptLanguage,
                    prompt: data.prompt,
                    transcribe: whisper.transcribe,
                    onSegment: (segment) => post({ type: "segment", segment }),
                    onInterim: (text) => post({ type: "interim", text }),
                    onError: (message) => post({ type: "error", message }),
                    onLog: (message) => post({ type: "log", message })
                })
                await driver.start()
                if (pendingContext) driver.setPrompt(pendingContext.prompt, pendingContext.language)
                pendingContext = null
                post({ type: "ready" })
            } else if (data.type === "audio") {
                driver?.pushAudio(data.data)
            } else if (data.type === "context") {
                if (driver) driver.setPrompt(data.prompt, data.language)
                else pendingContext = { prompt: data.prompt, language: data.language }
            } else if (data.type === "stop") {
                await driver?.stop()
                driver = null
                await release?.()
                release = null
                post({ type: "stopped" })
            }
        } catch (err) {
            post({ type: "error", message: String((err as Error)?.message || err) })
        }
    })
}

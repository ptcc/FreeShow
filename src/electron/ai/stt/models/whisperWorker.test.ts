import { describe, expect, it } from "vitest"
import type { TranscriberSegment } from "../sttHelper"
import { isHallucination, MIN_STEP_MS, tokensToWords, WhisperDriver, type WhisperTranscribe, type WhisperWord } from "./whisperWorker"

function driver(transcribe: WhisperTranscribe = async () => []) {
    const segments: TranscriberSegment[] = []
    const interims: string[] = []
    const d = new WhisperDriver({
        language: "pt",
        transcribe,
        onSegment: (s) => segments.push(s),
        onInterim: (t) => interims.push(t),
        onError: (m) => {
            throw new Error(m)
        }
    })
    return { d, segments, interims }
}

const w = (text: string, startMs: number, endMs: number): WhisperWord => ({ text, startMs, endMs })

describe("tokensToWords", () => {
    it("joins tokens without a leading space to the word before", () => {
        const words = tokensToWords([
            { text: " Can", t0: 0, t1: 200 },
            { text: "tarei", t0: 200, t1: 500 },
            { text: " Teu", t0: 500, t1: 700 },
            { text: " amor", t0: 700, t1: 1000 }
        ])
        expect(words).toEqual([w("Cantarei", 0, 500), w("Teu", 500, 700), w("amor", 700, 1000)])
    })
})

describe("isHallucination", () => {
    it("recognizes what Whisper invents on music", () => {
        expect(isHallucination("Legendas pela comunidade de Amara.org")).toBe(true)
        expect(isHallucination("Cantarei Teu amor pra sempre")).toBe(false)
    })
})

describe("WhisperDriver.handleWords", () => {
    it("sends old enough words as final, the rest as interim", () => {
        const { d, segments, interims } = driver()
        d.handleWords([w("cantarei", 1000, 1500), w("teu", 1500, 1800), w("amor", 7000, 7500)], 8000, false)
        expect(segments.map((s) => s.text)).toEqual(["cantarei teu"])
        expect(interims[interims.length - 1]).toBe("amor")
    })

    it("does not send the same words twice when the window moves", () => {
        const { d, segments } = driver()
        d.handleWords([w("cantarei", 1000, 1500), w("teu", 1500, 1800)], 8000, false)
        // next run: same words (slightly different times) and new ones
        d.handleWords([w("cantarei", 1010, 1490), w("teu", 1520, 1800), w("amor", 2000, 2500), w("pra", 9000, 9200)], 9500, false)
        expect(segments.map((s) => s.text)).toEqual(["cantarei teu", "amor"])
    })

    it("closes the utterance after a silence, and everything is final at stop", () => {
        const { d, segments } = driver()
        d.handleWords([w("aleluia", 1000, 1500)], 8000, false)
        d.handleWords([], 12000, false)
        expect(segments[segments.length - 1].utteranceEnd).toBe(true)

        d.handleWords([w("santo", 12500, 13000)], 13200, true)
        expect(segments.map((s) => s.text)).toContain("santo")
    })
})

describe("WhisperDriver.pushAudio", () => {
    it("transcribes the last seconds, with the lyrics as prompt, and not more often than needed", async () => {
        const calls: { samples: number; prompt?: string }[] = []
        const { d } = driver(async (audio, options) => {
            calls.push({ samples: audio.length, prompt: options.prompt })
            return []
        })
        d.setPrompt("Cantarei Teu amor pra sempre")

        // 3 s of a loud tone, in 100 ms chunks
        const chunk = new Int16Array(1600).map((_, i) => (i % 2 ? 8000 : -8000))
        for (let i = 0; i < 30; i++) {
            d.pushAudio(new Uint8Array(chunk.buffer.slice(0)))
            await Promise.resolve()
        }
        await d.stop()

        expect(calls.length).toBeGreaterThanOrEqual(2)
        expect(calls.length).toBeLessThanOrEqual(Math.ceil(3000 / MIN_STEP_MS) + 1)
        expect(calls[0].prompt).toBe("Cantarei Teu amor pra sempre")
    })

    it("does not transcribe silence", async () => {
        let calls = 0
        const { d } = driver(async () => {
            calls++
            return []
        })
        for (let i = 0; i < 30; i++) d.pushAudio(new Uint8Array(3200))
        await d.stop()
        expect(calls).toBe(0)
    })
})

describe("WhisperDriver language", () => {
    it("uses the setting, else the lyrics language, else the app language", async () => {
        const languages: (string | undefined)[] = []
        const transcribe: WhisperTranscribe = async (_audio, options) => {
            languages.push(options.language)
            return []
        }
        const loud = () => new Uint8Array(new Int16Array(1600 * 16).map((_, i) => (i % 2 ? 8000 : -8000)).buffer)
        const run = async (d: WhisperDriver) => {
            d.pushAudio(loud())
            await d.stop()
        }

        await run(new WhisperDriver({ defaultLanguage: "en", transcribe, onSegment: () => {}, onError: () => {} }))
        const d = new WhisperDriver({ defaultLanguage: "en", transcribe, onSegment: () => {}, onError: () => {} })
        d.setPrompt("Cantarei Teu amor", "pt")
        await run(d)
        await run(new WhisperDriver({ language: "es", promptLanguage: "pt", defaultLanguage: "en", transcribe, onSegment: () => {}, onError: () => {} }))

        expect(languages.filter((l, i) => i === 0 || l !== languages[i - 1])).toEqual(["en", "pt", "es"])
    })

    it("drops music symbols", () => {
        expect(
            tokensToWords([
                { text: " ♪", t0: 0, t1: 100 },
                { text: " Santo", t0: 100, t1: 400 },
                { text: " ♪", t0: 400, t1: 500 }
            ]).map((x) => x.text)
        ).toEqual(["Santo"])
    })
})

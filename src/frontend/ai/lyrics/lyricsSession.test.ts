import { describe, expect, it } from "vitest"
import { LyricsSession, type FollowAction, type FollowSettings, type Song, buildLyricsPrompt, detectLyricsLanguage } from "./lyricsSession"

const song: Song = {
    id: "song",
    slides: [
        { sectionKey: "v1", isParent: true, type: "verse", name: "Verse", lines: ["Em Tuas mãos eu descansarei", "Meu coração Te entrego"] },
        { sectionKey: "c", isParent: true, type: "chorus", name: "Chorus", lines: ["Sim eu creio em Ti Jesus", "Eu pertenço a Ti Jesus"] },
        { sectionKey: "v2", isParent: true, type: "verse", name: "Verse", lines: ["Contigo vou aonde precisar", "E se eu sofrer confiarei"] },
        { sectionKey: "b", isParent: true, type: "bridge", name: "Bridge", lines: ["Eu Te adoro eu Te adoro Deus"] }
    ]
}
const settings: FollowSettings = { mode: "smart", wordsBeforeEnd: 1, resolveByListening: true }

function sing(session: LyricsSession, index: number, text: string) {
    let action: FollowAction | null = null
    for (const word of text.split(" ")) {
        session.push({ text: word })
        action = session.step(song, { index, line: 0, maxLines: 0 }, settings) || action
        if (action) break
    }
    return action
}

describe("LyricsSession", () => {
    it("advances near the end of the slide", () => {
        const session = new LyricsSession()
        session.step(song, { index: 0, line: 0, maxLines: 0 }, settings)
        expect(sing(session, 0, "em tuas maos eu descansarei meu coracao te")).toEqual({ type: "play", index: 1, reason: "predicted" })
    })

    it("at the end of a chorus, waits and decides by listening", () => {
        const session = new LyricsSession()
        sing(session, 0, "em tuas maos eu descansarei meu coracao te entrego")
        // end of the chorus: it might be sung again, so it waits for the next words
        expect(sing(session, 1, "sim eu creio em ti jesus eu pertenco a ti jesus")).toBe(null)
        expect(sing(session, 1, "eu te adoro eu te adoro")).toEqual({ type: "play", index: 3, reason: "resolved" })
    })

    it("jumps to another slide only on its own words, not on common ones", () => {
        const relocated = (text: string) => {
            const session = new LyricsSession()
            sing(session, 2, "contigo vou aonde")
            return sing(session, 2, text)
        }
        // "eu te ... eu te" is in many slides: stay
        expect(relocated("eu te eu te eu te sim eu te eu te eu te")).toBe(null)
        expect(relocated("ola sim eu creio em ti jesus eu pertenco a ti jesus")).toEqual({ type: "play", index: 1, reason: "relocated" })
    })

    it("asks the operator when the next words do not tell", () => {
        const session = new LyricsSession()
        sing(session, 0, "em tuas maos eu descansarei meu coracao te entrego")
        sing(session, 1, "sim eu creio em ti jesus eu pertenco a ti jesus")
        expect(sing(session, 1, "la la la la la la la la la la")?.type).toBe("ask")
    })

    it("waits at the end of a chorus, which is often sung again", () => {
        const chorusSong: Song = {
            id: "c",
            slides: [
                { sectionKey: "c", isParent: true, type: "chorus", name: "Chorus", lines: ["Cantarei Teu amor pra sempre", "Cantarei Teu amor pra sempre"] },
                { sectionKey: "b", isParent: true, type: "bridge", name: "Bridge", lines: ["É algo diferente estou tão alegre"] }
            ]
        }
        const session = new LyricsSession()
        const step = (index: number, text: string) => {
            for (const word of text.split(" ")) {
                session.push({ text: word })
                const action = session.step(chorusSong, { index, line: 0, maxLines: 0 }, settings)
                if (action) return action
            }
            return null
        }
        // long history before, so "no words heard yet" must not mean "everything heard"
        step(0, "um dois tres quatro cinco seis sete oito nove dez onze doze treze catorze quinze")
        // end of the chorus: it might be sung again, so it waits
        expect(step(0, "cantarei teu amor pra sempre cantarei teu amor")).toBe(null)
        // sung again: stays
        expect(step(0, "pra sempre cantarei teu amor pra sempre")).toBe(null)
        // and at the end of the repeat, the bridge starts
        expect(step(0, "cantarei teu amor pra sempre cantarei teu amor pra sempre e algo diferente estou tao")).toEqual({ type: "play", index: 1, reason: "resolved" })
    })
})

describe("buildLyricsPrompt", () => {
    const slide = (key: string, text: string, isParent = true) => ({ sectionKey: key, isParent, type: "verse" as const, name: key, lines: text.split("/"), disabled: false })
    const lyrics = {
        id: "s",
        slides: [slide("v1", "Em Tuas mãos eu descansarei/Meu coração Te entrego"), slide("c", "Sim eu creio em Ti Jesus/Eu pertenço a Ti Jesus"), slide("v2", "Contigo vou aonde precisar"), slide("c", "Sim eu creio em Ti Jesus/Eu pertenço a Ti Jesus")]
    }

    it("has each text once, with the current and next slides last", () => {
        const prompt = buildLyricsPrompt(lyrics, 0)
        expect(prompt.match(/Sim eu creio/g)?.length).toBe(1)
        expect(prompt.endsWith("Sim eu creio em Ti Jesus Eu pertenço a Ti Jesus")).toBe(true)
        expect(prompt.indexOf("Em Tuas mãos")).toBeGreaterThan(prompt.indexOf("Contigo vou"))
    })

    it("keeps the end when too long, cut at a word", () => {
        const prompt = buildLyricsPrompt(lyrics, 2, 40)
        expect(prompt.length).toBeLessThanOrEqual(40)
        expect(prompt.endsWith("Eu pertenço a Ti Jesus")).toBe(true)
        expect(prompt.startsWith(" ")).toBe(false)
    })
})

describe("detectLyricsLanguage", () => {
    it("finds the language of the lyrics", () => {
        expect(detectLyricsLanguage("Em Tuas mãos eu descansarei, meu coração Te entrego, meu mundo está bem seguro em Tuas mãos")).toBe("pt")
        expect(detectLyricsLanguage("Here I am to worship, here I am to bow down, here I am to say that you're my God")).toBe("en")
        expect(detectLyricsLanguage("Aleluia aleluia")).toBe("")
    })
})

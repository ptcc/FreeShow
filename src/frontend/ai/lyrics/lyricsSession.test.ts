import { describe, expect, it } from "vitest"
import { LyricsSession, type FollowAction, type FollowSettings, type Song } from "./lyricsSession"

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

    it("asks when two sections are equally likely and resolves by listening", () => {
        const session = new LyricsSession()
        sing(session, 0, "em tuas maos eu descansarei meu coracao te entrego")
        sing(session, 1, "sim eu creio em ti jesus eu pertenco a ti jesus")
        // not sure: waits for the next words instead of guessing
        expect(sing(session, 2, "contigo vou aonde precisar e se eu sofrer confiarei")).toBe(null)
        expect(sing(session, 2, "eu te adoro eu te adoro")).toEqual({ type: "play", index: 3, reason: "resolved" })
    })

    it("asks the operator when the next words do not tell", () => {
        const session = new LyricsSession()
        sing(session, 0, "em tuas maos eu descansarei meu coracao te entrego")
        sing(session, 1, "sim eu creio em ti jesus eu pertenco a ti jesus")
        sing(session, 2, "contigo vou aonde precisar e se eu sofrer confiarei")
        expect(sing(session, 2, "la la la la la la la la la la")?.type).toBe("ask")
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

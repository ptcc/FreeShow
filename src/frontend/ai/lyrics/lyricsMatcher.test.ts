import { describe, expect, it } from "vitest"
import { alignTail, getAmbiguous, isNearSlideEnd, getSectionType, normalizeWords, predictNextSections, rankByListening, resolveByListening, wordSimilarity } from "./lyricsMatcher"

const words = normalizeWords

describe("normalizeWords", () => {
    it("removes accents, punctuation and repeated letters", () => {
        expect(words("Aleluuuia! Tu és Santo, Senhor.")).toEqual(["aleluia", "tu", "es", "santo", "senhor"])
        expect(words("Hosana")).toEqual(["osana"])
    })
})

describe("wordSimilarity", () => {
    it("is fuzzy for long words and strict for short", () => {
        expect(wordSimilarity("gloria", "gloria")).toBe(1)
        expect(wordSimilarity("gloria", "glorias")).toBeGreaterThan(0.6)
        expect(wordSimilarity("tu", "te")).toBe(0)
    })
})

describe("alignTail", () => {
    const slide = words("Grande é o Senhor e mui digno de louvor / na cidade do nosso Deus seu santo monte")

    it("finds where the singers are, even with recognition errors", () => {
        const heard = words("grande e o senhor e mui digno de louvor na cidade do nosso deus")
        const r = alignTail(heard, slide)
        expect(slide[r.endPos]).toBe("deus")
    })

    it("matches words split or joined by the recognition", () => {
        const verse = words("A minha vida entrego em Tuas mãos")
        expect(verse[alignTail(words("a vida entrego em tu as maos"), verse).endPos]).toBe("maos")
        expect(alignTail(words("a minha vida entregoem tuas"), verse).matched).toBeGreaterThanOrEqual(5)
    })

    it("tolerates wrong and missing words", () => {
        const heard = words("ola bom dia grand o senor muito digno de lovor na cidad do noso deus seu santo")
        const r = alignTail(heard, slide)
        expect(slide[r.endPos]).toBe("santo")
        expect(r.matched).toBeGreaterThan(8)
    })

    it("returns nothing for unrelated speech", () => {
        const r = alignTail(words("vamos abrir a biblia em joao capitulo tres"), slide)
        expect(r.score).toBeLessThan(4)
    })
})

describe("getSectionType", () => {
    it("reads global groups and Portuguese names", () => {
        expect(getSectionType("chorus", null)).toBe("chorus")
        expect(getSectionType(undefined, "Refrão 2")).toBe("chorus")
        expect(getSectionType(undefined, "Pré-refrão")).toBe("pre_chorus")
        expect(getSectionType(undefined, "Estrofe 1")).toBe("verse")
        expect(getSectionType(undefined, "Ponte")).toBe("bridge")
        expect(getSectionType(undefined, "Something")).toBe("other")
    })
})

describe("predictNextSections", () => {
    // V1 C V2 B, each once (no arrangement)
    const order = [
        { key: "v1", type: "verse" as const, startIndex: 0 },
        { key: "c", type: "chorus" as const, startIndex: 2 },
        { key: "v2", type: "verse" as const, startIndex: 4 },
        { key: "b", type: "bridge" as const, startIndex: 6 }
    ]

    it("after the first verse, goes to the chorus", () => {
        const c = predictNextSections({ order, currentOccurrence: 0, sung: ["v1"] })
        expect(c[0].sectionKey).toBe("c")
        expect(getAmbiguous(c).length).toBe(1)
    })

    it("after the second verse, follows the layout (bridge), with the chorus as the alternative", () => {
        const c = predictNextSections({ order, currentOccurrence: 2, sung: ["v1", "c", "v2"] })
        expect(c[0].sectionKey).toBe("b")
        expect(c[1].sectionKey).toBe("c")
    })

    it("without a next section in the layout, uses the song structure", () => {
        const c = predictNextSections({ order, currentOccurrence: 3, sung: ["v1", "c", "v2", "b"] })
        expect(c[0].sectionKey).toBe("c")
    })

    it("trusts a real arrangement", () => {
        const arranged = [...order.slice(0, 3), { key: "c", type: "chorus" as const, startIndex: 6 }, { key: "b", type: "bridge" as const, startIndex: 8 }]
        const c = predictNextSections({ order: arranged, currentOccurrence: 2, sung: ["v1", "c", "v2"] })
        expect(c[0].sectionKey).toBe("c")
        expect(c[0].index).toBe(6)
        expect(getAmbiguous(c).length).toBe(1)
    })
})

describe("resolveByListening", () => {
    const starts = [
        { index: 2, words: words("Santo santo santo é o Senhor") },
        { index: 6, words: words("Eu me rendo a ti Jesus") }
    ]

    it("picks the section whose start is being sung", () => {
        expect(resolveByListening(words("eu me rendo a ti"), starts)).toBe(6)
    })

    it("waits when unsure", () => {
        expect(resolveByListening(words("e o"), starts)).toBe(null)
    })

    it("favors the expected section when the words are close", () => {
        const end = [
            { index: 0, words: words("Eu me entrego a Ti Senhor meu Deus") },
            { index: 1, words: words("O Teu querer vem fazer em mim") }
        ]
        const heard = words("o em teve te o e o teu meu meu deus")
        expect(resolveByListening(heard, end)).toBe(null)
        expect(resolveByListening(heard, [{ ...end[0], prior: 2 }, end[1]])).toBe(0)
    })

    it("trusts a single result only when it is far ahead", () => {
        expect(rankByListening(words("eu me rendo a ti jesus"), starts)).toEqual({ index: 6, clear: true })
        expect(rankByListening(words("me rendo a"), starts)?.clear).toBe(false)
    })
})

describe("isNearSlideEnd", () => {
    // chorus where the last line repeats the first one
    const lines = ["Santo santo santo", "Deus todo poderoso", "Digno de louvor", "Santo santo santo"].map(words)
    const target = lines.flat()
    const lastLineStart = target.length - lines[3].length

    // simulate the singers going word by word through the slide
    function firstTrigger(sung: string[], previous: string[] = [], wordsBeforeEnd = 2) {
        for (let i = 1; i <= sung.length; i++) {
            const recent = [...previous, ...sung.slice(0, i)].slice(-16)
            if (isNearSlideEnd({ recent, target, lastLineStart, heardSince: i, wordsBeforeEnd })) return i
        }
        return -1
    }

    it("does not trigger on the repeated first line", () => {
        const at = firstTrigger(target, words("e o seu amor"))
        expect(at).toBeGreaterThan(lines[0].length + lines[1].length + lines[2].length)
    })

    it("needs less of a last line that is not repeated on the slide", () => {
        const verse = ["O Teu querer vem fazer em mim", "Meu coração pertence a Ti", "A minha vida entrego em Tuas mãos"].map(words)
        const all = verse.flat()
        const recent = words("meu coracao por que iso a ti que me diga entre a tu as maos")
        expect(isNearSlideEnd({ recent, target: all, lastLineStart: all.length - verse[2].length, heardSince: 30, wordsBeforeEnd: 1 })).toBe(true)
    })

    it("triggers close to the end of the last line", () => {
        expect(firstTrigger(target, [], 1)).toBe(target.length - 1)
        expect(firstTrigger(target, [], 0)).toBe(target.length)
    })

    it("works with recognition errors", () => {
        const heard = words("santo santo santo deus todo poderos digno de louvo santo sant")
        expect(firstTrigger(heard, [], 1)).toBeGreaterThan(0)
    })

    it("does not trigger when the singers stop or talk", () => {
        expect(firstTrigger(words("santo santo santo deus todo poderoso vamos orar"))).toBe(-1)
    })
})

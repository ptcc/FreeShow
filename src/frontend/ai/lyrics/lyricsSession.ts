// The decision logic of "follow singing", without any app state: it gets the heard words and the
// song (as plain data) and says what to do. Used by LyricsFollower in the app, and by the offline
// evaluation (scripts/lyrics-eval) to replay real recordings through the exact same logic.
import { alignTail, type ListeningCandidate, getAmbiguous, getSectionType, normalizeWords, predictNextSections, rankByListening, resolveByListening, wordSimilarity, wordsLeftOnSlide, type SectionType } from "./lyricsMatcher"

export interface SongSlide {
    /** key of the section this slide belongs to (parent slide id) */
    sectionKey: string
    /** first slide of a section (not a child slide) */
    isParent: boolean
    type: SectionType
    name: string
    lines: string[]
    disabled?: boolean
}

export interface Song {
    id: string
    /** one entry per layout position */
    slides: SongSlide[]
}

export interface CurrentSlide {
    index: number
    /** first visible line (output styles can limit the amount of lines) */
    line: number
    /** max lines shown at once, 0 = all */
    maxLines: number
}

export interface FollowSettings {
    mode: "next" | "smart"
    wordsBeforeEnd: number
    resolveByListening: boolean
}

export type FollowAction = { type: "next_lines" } | { type: "play"; index: number; reason: "next" | "predicted" | "resolved" | "corrected" | "relocated" } | { type: "ask"; indexes: number[] }

const QUERY_WORDS = 16
const MAX_HEARD = 400
const MAX_INTERIM_WORDS = 5
// after advancing to a new section, listen this many words to confirm (or correct) the choice
const VERIFY_WORDS = 14
// while waiting for the next section to start: ask the operator if still unsure after this many words
const ASK_AFTER_WORDS = 8
// sections that are often sung again right away: wait for the next words instead of guessing
const REPEATABLE: SectionType[] = ["chorus", "bridge", "tag", "outro"]
// relocate: the last words heard must clearly be another slide (and not the one shown)
const RELOCATE_WORDS = 10
const RELOCATE_MIN_MATCHED = 5
const RELOCATE_LEAD = 3
// ...with a few longer words of it ("eu", "te", "meu" are everywhere, and Whisper can make up a line of the lyrics)
const RELOCATE_MIN_DISTINCTIVE = 3
// score bonus for the start of the song, after its last slide
const END_PRIOR = 2

export function getSongSectionType(globalGroup: string | undefined, group: string | null | undefined) {
    return getSectionType(globalGroup, group)
}

export function getVisibleLines(lines: string[], line: number, maxLines: number) {
    const shown = maxLines ? lines.slice(line, line + maxLines) : lines
    const hasMoreLines = maxLines ? line + maxLines < lines.length : false

    const lineWords = shown.map((l) => normalizeWords(l))
    const words = lineWords.flat()
    const lastLineStart = words.length - (lineWords[lineWords.length - 1]?.length || 0)

    return { words, lastLineStart, hasMoreLines }
}

export class LyricsSession {
    private heard: string[] = []
    private heardTotal = 0 // finalized words ever heard (heard is capped)
    private interim: string[] = []

    private slideKey = ""
    private startWord = 0
    private triggered = false

    // waiting for the first words of the next section to decide where to go
    pending: { fromKey: string; startWord: number; starts: ListeningCandidate[]; options: number[]; asked: boolean; lastWinner: number | null } | null = null
    private sung: { songId: string; keys: string[] } = { songId: "", keys: [] }

    // a section change we just made, and the alternatives to check it against
    private verify: { index: number; startWord: number; starts: { index: number; words: string[] }[]; lastWinner: number | null } | null = null
    private nextVerify: { index: number; alternatives: number[]; startWord: number } | null = null
    // words of the slide still to be sung when it triggered
    private wordsLeft = 0
    private lastRelocate: number | null = null

    push(part: { text: string; interim?: boolean }) {
        const words = normalizeWords(part.text)
        if (part.interim) {
            // an unstable result covers the last second or two: more words than can be sung in that time
            // are the recognizer completing the line from the lyrics it was given (not heard yet)
            this.interim = words.slice(0, MAX_INTERIM_WORDS)
        } else {
            this.interim = []
            this.heard = [...this.heard, ...words].slice(-MAX_HEARD)
            this.heardTotal += words.length
        }
    }

    reset() {
        this.heard = []
        this.interim = []
        this.heardTotal = 0
        this.slideKey = ""
        this.pending = null
        this.verify = null
        this.nextVerify = null
        this.sung = { songId: "", keys: [] }
    }

    clearPending() {
        this.pending = null
    }

    /** decide what to do with the slide currently shown */
    step(song: Song, current: CurrentSlide, settings: FollowSettings): FollowAction | null {
        const slide = song.slides[current.index]
        if (!slide) return null

        const key = `${song.id}|${current.index}|${current.line}`
        if (key !== this.slideKey) this.onSlideChange(song, current, key)

        if (this.pending) return this.tryResolvePending(song, current, settings)

        const corrected = this.checkVerify(song, current)
        if (corrected) return corrected

        const relocated = this.checkRelocate(song, current)
        if (relocated) return relocated

        if (this.triggered) return null

        const visible = getVisibleLines(slide.lines, current.line, current.maxLines)
        if (!visible.words.length) return null

        const heardSince = this.wordCount() - this.startWord
        const left = wordsLeftOnSlide({ recent: this.recentWords(), target: visible.words, lastLineStart: visible.lastLineStart, heardSince, wordsBeforeEnd: settings.wordsBeforeEnd })
        if (left === null) return null
        this.wordsLeft = left

        this.triggered = true
        if (visible.hasMoreLines) return { type: "next_lines" }
        return this.advance(song, current.index, settings)
    }

    private onSlideChange(song: Song, current: CurrentSlide, key: string) {
        // operator (or we) changed slide: anything we were asking about is no longer relevant
        if (this.pending && this.pending.fromKey !== key) this.pending = null

        if (this.sung.songId !== song.id) this.sung = { songId: song.id, keys: [] }
        const sectionKey = song.slides[current.index]?.sectionKey
        if (sectionKey && this.sung.keys[this.sung.keys.length - 1] !== sectionKey) this.sung.keys.push(sectionKey)

        this.slideKey = key
        this.startWord = this.wordCount()
        this.triggered = false

        // we just moved to this slide at a section change: verify it with the next words heard
        const next = this.nextVerify
        this.nextVerify = null
        this.verify = null
        if (next?.index === current.index) {
            const indexes = [next.index, ...next.alternatives.filter((i) => i !== next.index)]
            this.verify = { index: next.index, startWord: next.startWord, starts: uniqueStarts(song, indexes), lastWinner: null }
        }
    }

    private checkVerify(song: Song, current: CurrentSlide): FollowAction | null {
        const verify = this.verify
        if (!verify || current.index !== verify.index) return null

        const heard = this.recentWords(verify.startWord)
        if (heard.length > VERIFY_WORDS) {
            this.verify = null
            return null
        }

        // the same result twice in a row: a single (interim) result can be a hallucination
        // (an inconclusive result in between, e.g. a final with fewer words, does not reset it)
        const winner = resolveByListening(heard.slice(-QUERY_WORDS), verify.starts)
        if (winner === null) return null
        const confirmed = winner === verify.lastWinner
        verify.lastWinner = winner
        if (!confirmed) return null

        this.verify = null
        if (sameText(song, winner, current.index)) return null
        return { type: "play", index: winner, reason: "corrected" }
    }

    // the singers are clearly somewhere else in the song (missed change, unexpected order, ...)
    private checkRelocate(song: Song, current: CurrentSlide): FollowAction | null {
        if (this.wordCount() - this.startWord < RELOCATE_WORDS) return null

        const recent = this.recentWords().slice(-RELOCATE_WORDS)
        const shown = getVisibleLines(song.slides[current.index].lines, current.line, current.maxLines).words
        const here = alignTail(recent, shown, recent.length, 0)
        if (here.matched >= RELOCATE_MIN_MATCHED) {
            this.lastRelocate = null
            return null
        }

        const scored: { index: number; score: number; matched: number }[] = []
        song.slides.forEach((slide, index) => {
            if (slide.disabled || scored.some((x) => sameText(song, x.index, index))) return
            scored.push({ index, ...alignTail(recent, getVisibleLines(slide.lines, 0, 0).words, recent.length, 0) })
        })
        scored.sort((a, b) => b.score - a.score)

        const [best, second] = scored
        // clearly better than the other slides, and than what is shown (common words like "eu" match anywhere)
        const runnerUp = Math.max(second?.score || 0, here.score)
        const clear = best && best.matched >= RELOCATE_MIN_MATCHED && best.score - runnerUp >= RELOCATE_LEAD && !sameText(song, best.index, current.index) && distinctiveMatches(recent, getVisibleLines(song.slides[best.index].lines, 0, 0).words) >= RELOCATE_MIN_DISTINCTIVE
        const target = clear ? nearestWithText(song, best.index, current.index) : null
        const confirmed = target !== null && target === this.lastRelocate
        this.lastRelocate = target
        if (!confirmed) return null

        this.lastRelocate = null
        this.pending = null
        return { type: "play", index: target, reason: "relocated" }
    }

    private wordCount() {
        return this.heardTotal + this.interim.length
    }

    /** for the log: what the session is doing */
    describe() {
        const state = this.pending ? `listening for [${this.pending.starts.map((s) => s.index + 1).join(",")}]` : this.verify ? `checking slide ${this.verify.index + 1}` : this.triggered ? "waiting for the next slide" : "following"
        return `heard: "${this.recentWords().join(" ")}" | ${state}`
    }

    private recentWords(since?: number) {
        const all = [...this.heard, ...this.interim]
        if (since === undefined) return all.slice(-QUERY_WORDS)
        const count = Math.min(Math.max(0, this.wordCount() - since), all.length)
        // (slice(-0) would return everything)
        return count ? all.slice(-count) : []
    }

    private advance(song: Song, index: number, settings: FollowSettings): FollowAction | null {
        const nextIndex = getNextPlayable(song, index)

        // still inside the same section (child slide): just go to the next slide
        const next = nextIndex === null ? null : song.slides[nextIndex]
        const sameSection = next && !next.isParent && next.sectionKey === song.slides[index].sectionKey
        if (sameSection) return { type: "play", index: nextIndex!, reason: "next" }

        const order = getSectionOrder(song)
        const currentOccurrence = order.findIndex((o, i) => o.startIndex <= index && (order[i + 1]?.startIndex ?? Infinity) > index)
        // singing the same section again (very common for a chorus)
        // a section split over several slides of the same type (e.g. "Chorus" + "Chorus") repeats from its first slide
        let repeatIndex = order[currentOccurrence]?.startIndex ?? index
        for (let o = currentOccurrence - 1; o >= 0; o--) {
            const prev = song.slides[order[o].startIndex]
            if (order[o].startIndex !== order[o + 1].startIndex - countSlides(song, order[o].startIndex) || prev.type !== song.slides[index].type || prev.type === "other" || sameText(song, order[o].startIndex, repeatIndex)) break
            repeatIndex = order[o].startIndex
        }

        let best: number | null = nextIndex
        let options: number[] = nextIndex === null ? [] : [nextIndex]
        let likely: number[] = [...options, repeatIndex]

        if (settings.mode === "smart") {
            const candidates = predictNextSections({ order, currentOccurrence, sung: this.sung.keys })
            best = candidates[0]?.index ?? null
            options = getAmbiguous(candidates).map((c) => c.index)
            likely = [...candidates.slice(0, 3).map((c) => c.index), repeatIndex]
        }
        options = options.filter((i) => !sameText(song, i, index))

        // a section split over two slides (e.g. "Chorus" followed by another "Chorus" with other text) is sung through
        const continues = next !== null && next.type === song.slides[index].type && next.type !== "other" && !sameText(song, nextIndex!, index)
        if (continues && settings.mode === "smart") best = nextIndex
        const repeatable = REPEATABLE.includes(song.slides[index].type) && !continues
        const sure = (options.length <= 1 || continues) && !repeatable
        if (best !== null && (sure || (!settings.resolveByListening && options.length <= 1))) {
            if (sameText(song, best, index)) return null
            this.nextVerify = { index: best, alternatives: likely, startWord: this.wordCount() + this.wordsLeft }
            return { type: "play", index: best, reason: settings.mode === "smart" ? "predicted" : "next" }
        }

        // not sure (or the section might be sung again): decide with the first words of what comes next
        // after the last slide the song most likely starts again
        const expected = nextIndex === null && order.length && !sameText(song, order[0].startIndex, index) ? [order[0].startIndex] : []
        const starts = uniqueStarts(song, [...likely, ...options, ...order.map((o) => o.startIndex)]).map((s) => (expected.some((i) => sameText(song, i, s.index)) ? { ...s, prior: END_PRIOR } : s))
        this.pending = { fromKey: this.slideKey, startWord: this.wordCount() + this.wordsLeft, starts, options, asked: false, lastWinner: null }
        if (settings.resolveByListening || options.length < 2) return null

        this.pending.asked = true
        return { type: "ask", indexes: options }
    }

    private tryResolvePending(song: Song, current: CurrentSlide, settings: FollowSettings): FollowAction | null {
        const pending = this.pending
        if (!pending || !settings.resolveByListening) return null

        const heard = this.recentWords(pending.startWord).slice(-QUERY_WORDS)
        const ranked = rankByListening(heard, pending.starts)
        const result = ranked?.index ?? null
        // the same result twice in a row (a single interim result can be a hallucination), or one clear result
        // (an inconclusive result in between, e.g. a final with fewer words, does not reset it)
        const winner = result !== null && (result === pending.lastWinner || ranked!.clear) ? result : null
        if (result !== null) pending.lastWinner = result

        if (winner === null) {
            // still unsure after a while: let the operator choose
            if (pending.asked || heard.length < ASK_AFTER_WORDS || !pending.options.length) return null
            pending.asked = true
            return { type: "ask", indexes: pending.options }
        }

        this.pending = null
        if (sameText(song, winner, current.index)) {
            // the same slide is sung again: stay, and follow it from the start
            this.startWord = this.wordCount() - heard.length
            this.triggered = false
            return null
        }
        return { type: "play", index: winner, reason: "resolved" }
    }
}

// heard words of 4+ letters that are in the slide
function distinctiveMatches(heard: string[], slideWords: string[]) {
    return new Set(heard.filter((w) => w.length >= 4 && slideWords.some((t) => wordSimilarity(w, t) >= 0.8))).size
}

// first words of each candidate (layout positions with the same text are only checked once)
function uniqueStarts(song: Song, indexes: number[]) {
    const starts: { index: number; words: string[] }[] = []
    indexes.forEach((index) => {
        if (!song.slides[index] || starts.some((s) => sameText(song, s.index, index))) return
        starts.push({ index, words: getVisibleLines(song.slides[index].lines, 0, 0).words.slice(0, 12) })
    })
    return starts
}

// slides in the section starting at this layout position (parent + children)
function countSlides(song: Song, start: number) {
    let count = 1
    while (song.slides[start + count] && !song.slides[start + count].isParent) count++
    return count
}

// the layout position with this text closest after the current one (or else the first)
function nearestWithText(song: Song, index: number, current: number) {
    const all = song.slides.map((_, i) => i).filter((i) => !song.slides[i].disabled && sameText(song, i, index))
    return all.find((i) => i > current) ?? all[0]
}

function sameText(song: Song, a: number, b: number) {
    return a === b || song.slides[a]?.lines.join("\n") === song.slides[b]?.lines.join("\n")
}

export function getNextPlayable(song: Song, index: number): number | null {
    for (let i = index + 1; i < song.slides.length; i++) {
        if (!song.slides[i]?.disabled) return i
    }
    return null // end of song: don't jump to the next project item
}

export function getSectionOrder(song: Song) {
    const order: { key: string; type: SectionType; startIndex: number }[] = []
    song.slides.forEach((slide, i) => {
        if (!slide.isParent || slide.disabled) return
        order.push({ key: slide.sectionKey, type: slide.type, startIndex: i })
    })
    return order
}

// Song lyrics as context for the speech recognition (Whisper "prompt"): it helps a lot with singing.
// Whisper keeps only the end of a long prompt, so the slides about to be sung go last.
export const PROMPT_MAX_CHARS = 800
export function buildLyricsPrompt(song: Song, index: number, maxChars = PROMPT_MAX_CHARS) {
    const clean = (lines: string[]) =>
        lines
            .map((l) => l.replace(/<[^>]*>/g, "").trim())
            .filter(Boolean)
            .join(" ")
    const next = getNextPlayable(song, index)
    const last = [index, next].filter((i): i is number => i !== null && !!song.slides[i])

    const texts: string[] = []
    const add = (i: number) => {
        const text = clean(song.slides[i].lines)
        if (!text) return
        const existing = texts.indexOf(text)
        if (existing >= 0) texts.splice(existing, 1)
        texts.push(text)
    }
    song.slides.forEach((slide, i) => !slide.disabled && !last.includes(i) && add(i))
    last.forEach(add)

    let prompt = texts.join(" ")
    if (prompt.length > maxChars) {
        prompt = prompt.slice(prompt.length - maxChars)
        prompt = prompt.slice(prompt.indexOf(" ") + 1)
    }
    return prompt
}

// Language of the lyrics, from common words (speech recognition must be told it: guessing it on a few
// seconds of singing goes wrong). "" when unsure.
const LANGUAGE_WORDS: Record<string, string[]> = {
    pt: ["eu", "meu", "minha", "teu", "tua", "nao", "voce", "com", "pra", "para", "sou", "ti", "nos", "senhor", "deus", "esta", "tudo", "coracao", "seu", "sua", "vem", "ao", "do", "da", "em", "nosso"],
    es: ["yo", "mi", "tu", "el", "los", "las", "con", "para", "soy", "ti", "senor", "dios", "esta", "todo", "corazon", "su", "ven", "al", "del", "en", "nuestro", "y", "muy"],
    en: ["i", "my", "you", "your", "the", "and", "of", "to", "is", "are", "with", "lord", "god", "all", "heart", "we", "our", "will", "be", "for", "in"],
    fr: ["je", "mon", "ma", "tu", "ton", "le", "les", "et", "avec", "pour", "suis", "toi", "seigneur", "dieu", "tout", "coeur", "nous", "notre", "est", "des", "du"],
    de: ["ich", "mein", "du", "dein", "der", "die", "das", "und", "mit", "fur", "bin", "dir", "herr", "gott", "alles", "herz", "wir", "unser", "ist", "nicht", "ein"],
    it: ["io", "mio", "tu", "tuo", "il", "gli", "e", "con", "per", "sono", "te", "signore", "dio", "tutto", "cuore", "noi", "nostro", "che", "del", "della", "non"],
    nl: ["ik", "mijn", "jij", "jouw", "de", "het", "en", "met", "voor", "ben", "u", "heer", "god", "alles", "hart", "wij", "ons", "is", "niet", "een", "van"]
}
export function detectLyricsLanguage(text: string): string {
    const words = normalizeWords(text)
    if (words.length < 8) return ""
    const scores = Object.entries(LANGUAGE_WORDS).map(([lang, list]) => ({ lang, hits: words.filter((w) => list.includes(w)).length }))
    scores.sort((a, b) => b.hits - a.hits)
    const [best, second] = scores
    if (best.hits < 3 || best.hits < second.hits * 1.5) return ""
    return best.lang
}

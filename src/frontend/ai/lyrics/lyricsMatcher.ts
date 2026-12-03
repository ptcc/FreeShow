// Pure helpers for following sung lyrics: no stores, no DOM, so they can be unit tested.
//
// Speech recognition of singing is noisy (wrong words, missing words, merged words), so we never
// compare text exactly. Instead the recent transcript is locally aligned (Smith-Waterman on words,
// with fuzzy word similarity) against the slide text, which tells us *where* in the slide the
// singers most likely are right now.

export type SectionType = "verse" | "pre_chorus" | "chorus" | "bridge" | "tag" | "intro" | "outro" | "break" | "other"

/** lowercase, no accents, no punctuation, split in words */
export function normalizeWords(text: string): string[] {
    return (text || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/<[^>]*>/g, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .split(" ")
        .map(simplifyWord)
        .filter(Boolean)
}

// collapse repeated letters ("aleluuuia") & silent leading h ("hosana" ~ "osana")
function simplifyWord(word: string): string {
    return word.replace(/(.)\1+/g, "$1").replace(/^h(?=[aeiou])/, "")
}

function levenshtein(a: string, b: string): number {
    if (a === b) return 0
    if (!a.length) return b.length
    if (!b.length) return a.length

    let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i++) {
        const curr = [i]
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        }
        prev = curr
    }
    return prev[b.length]
}

/** 0..1 similarity between two normalized words */
export function wordSimilarity(a: string, b: string): number {
    if (a === b) return 1
    const maxLen = Math.max(a.length, b.length)
    if (maxLen <= 2) return 0 // short words must match exactly

    // ASR often cuts or merges word endings
    if (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.8

    const sim = 1 - levenshtein(a, b) / maxLen
    return sim >= 0.6 ? sim : 0
}

const GAP = 0.6
const MISMATCH = -0.8

export interface AlignResult {
    /** alignment score (roughly: 2 per well matched word) */
    score: number
    /** index (in target) of the last target word aligned to the end of the query, -1 if none */
    endPos: number
    /** amount of target words matched (similarity > 0) */
    matched: number
}

/**
 * Local alignment of `query` (recent transcript, oldest first) against `target` (lyrics).
 * Only alignments that end within the last `tailSlack` query words count, because we want to
 * know where the singers are *now*, not where they were a few seconds ago.
 */
export function alignTail(query: string[], target: string[], tailSlack = 3, agePenalty = 0.3): AlignResult {
    const n = query.length
    const m = target.length
    const empty: AlignResult = { score: 0, endPos: -1, matched: 0 }
    if (!n || !m) return empty

    // H = score matrix, M = matched words count along the best path (rows i - 1 and i - 2)
    let prevH = new Array(m + 1).fill(0)
    let prevM = new Array(m + 1).fill(0)
    let prev2H = new Array(m + 1).fill(0)
    let prev2M = new Array(m + 1).fill(0)
    let best = empty

    for (let i = 1; i <= n; i++) {
        const H = new Array(m + 1).fill(0)
        const M = new Array(m + 1).fill(0)

        for (let j = 1; j <= m; j++) {
            const sim = wordSimilarity(query[i - 1], target[j - 1])
            let h = 0
            let matched = 0
            let moveSim = 0
            const take = (score: number, count: number, wordSim: number) => {
                if (score <= 0 || score <= h) return
                h = score
                matched = count
                moveSim = wordSim
            }

            take(prevH[j - 1] + (sim > 0 ? 2 * sim : MISMATCH), prevM[j - 1] + (sim > 0 ? 1 : 0), sim)
            // a word split in two by the ASR ("tu as" for "tuas"), or two words heard as one ("entregoa")
            if (i > 1) {
                const split = wordSimilarity(query[i - 2] + query[i - 1], target[j - 1])
                if (split > sim) take(prev2H[j - 1] + 2 * split, prev2M[j - 1] + 1, split)
            }
            if (j > 1) {
                const joined = wordSimilarity(query[i - 1], target[j - 2] + target[j - 1])
                if (joined > sim) take(prevH[j - 2] + 2 * joined, prevM[j - 2] + 1, joined)
            }
            take(prevH[j] - GAP, prevM[j], 0) // extra word heard (ASR noise)
            take(H[j - 1] - GAP, M[j - 1], 0) // lyric word missed

            H[j] = h
            M[j] = matched

            // only accept an end position on a target word that was actually matched
            if (i > n - tailSlack && moveSim > 0 && h > best.score) {
                // small penalty for ending earlier in the query (older)
                best = { score: h - (n - i) * agePenalty, endPos: j - 1, matched }
            }
        }

        prev2H = prevH
        prev2M = prevM
        prevH = H
        prevM = M
    }

    return best.score > 0 ? best : empty
}

export interface NearEndInput {
    /** recent heard words (oldest first) */
    recent: string[]
    /** words of the slide (or visible lines) */
    target: string[]
    /** index in target where the last line starts */
    lastLineStart: number
    /** words heard since this slide was shown */
    heardSince: number
    /** advance when this many words (or fewer) are left */
    wordsBeforeEnd: number
}

const MIN_SCORE = 4
const MIN_HEARD_RATIO = 0.4
const LAST_LINE_RATIO = 0.6
const LAST_LINE_RATIO_UNIQUE = 0.4

/** Are the singers on the last line of the slide, close to its end? */
export function isNearSlideEnd(input: NearEndInput): boolean {
    return wordsLeftOnSlide(input) !== null
}

/** Words left to sing on the slide when the singers are near its end, otherwise null. */
export function wordsLeftOnSlide({ recent, target, lastLineStart, heardSince, wordsBeforeEnd }: NearEndInput): number | null {
    // the slide must have been "sung through" a bit: protects slides where the last line repeats the first one
    if (heardSince < Math.max(3, target.length * MIN_HEARD_RATIO)) return null

    const result = alignTail(recent, target)
    if (result.score < MIN_SCORE || result.matched < Math.min(3, target.length)) return null

    const remaining = target.length - 1 - result.endPos
    if (result.endPos < lastLineStart || remaining > wordsBeforeEnd) return null

    // most of the last line must have been heard (not just its last words)
    const lastLine = target.slice(lastLineStart)
    // (more of it when the same words are also earlier on the slide)
    const repeats = lastLineStart > 0 && alignTail(lastLine, target.slice(0, lastLineStart), lastLine.length, 0).matched >= lastLine.length / 2
    const ratio = repeats ? LAST_LINE_RATIO : LAST_LINE_RATIO_UNIQUE
    const sungOfLastLine = alignTail(recent, lastLine, recent.length, 0).matched
    return sungOfLastLine >= Math.min(lastLine.length, Math.max(2, Math.ceil((lastLine.length - remaining) * ratio))) ? remaining : null
}

/** Map a raw group name / global group id to a section type. Handles common English & Portuguese names. */
export function getSectionType(globalGroup: string | undefined, groupName: string | null | undefined): SectionType {
    const known: SectionType[] = ["verse", "pre_chorus", "chorus", "bridge", "tag", "intro", "outro", "break"]
    if (globalGroup && known.includes(globalGroup as SectionType)) return globalGroup as SectionType

    const name = normalizeWords(groupName || "").join(" ")
    if (!name) return "other"

    if (/\b(pre ?(chorus|refrao|coro)|prechorus|pre refr)/.test(name)) return "pre_chorus"
    if (/\b(chorus|refrao|refr|coro|estribilho)/.test(name)) return "chorus"
    if (/\b(verse|verso|estrofe|stanza)/.test(name)) return "verse"
    if (/\b(bridge|ponte)/.test(name)) return "bridge"
    if (/\b(tag|final|coda)/.test(name)) return "tag"
    if (/\b(intro|introducao)/.test(name)) return "intro"
    if (/\b(outro|encerramento)/.test(name)) return "outro"
    return "other"
}

// How likely a section type is to follow another one (song structure prior).
const TRANSITIONS: Partial<Record<SectionType, Partial<Record<SectionType, number>>>> = {
    intro: { verse: 2, chorus: 1 },
    verse: { pre_chorus: 2.5, chorus: 2, verse: 0.6, bridge: 0.5 },
    pre_chorus: { chorus: 3 },
    chorus: { verse: 1.2, bridge: 1.2, chorus: 0.8, tag: 0.6, outro: 0.6 },
    bridge: { chorus: 2, bridge: 0.8, tag: 0.6 },
    tag: { chorus: 0.8, tag: 0.6, outro: 0.6 },
    other: {}
}

export interface Section {
    /** stable key of the section (parent slide id) */
    key: string
    type: SectionType
    /** first layout index where this section starts */
    layoutIndexes: number[]
}

export interface Candidate {
    /** layout index to play */
    index: number
    sectionKey: string
    type: SectionType
    score: number
}

export interface PredictInput {
    /** sections in layout order (one entry per occurrence) */
    order: { key: string; type: SectionType; startIndex: number }[]
    /** occurrence (position in `order`) currently playing */
    currentOccurrence: number
    /** section keys already sung during this song, in order */
    sung: string[]
}

/**
 * Score the possible next sections after the current one ended.
 * The layout order is a strong hint, but worship teams often repeat a chorus or skip to the bridge,
 * so song structure is mixed in. If the layout repeats sections (= a real arrangement), it's trusted more.
 */
export function predictNextSections({ order, currentOccurrence, sung }: PredictInput): Candidate[] {
    const current = order[currentOccurrence]
    if (!current) return []

    const keys = order.map((o) => o.key)
    const hasArrangement = new Set(keys).size < keys.length
    const layoutWeight = hasArrangement ? 4 : 3
    const layoutNext = order[currentOccurrence + 1]

    // one candidate per unique section: the next occurrence after current, or else the first one
    const unique = new Map<string, { key: string; type: SectionType; startIndex: number }>()
    order.forEach((o, i) => {
        const existing = unique.get(o.key)
        // prefer the occurrence right after the current position
        if (!existing || (order.indexOf(existing) <= currentOccurrence && i > currentOccurrence)) unique.set(o.key, o)
    })

    const sungCount = (key: string) => sung.filter((k) => k === key).length
    const verses = order.filter((o, i) => o.type === "verse" && order.findIndex((x) => x.key === o.key) === i)

    const candidates: Candidate[] = []
    unique.forEach((o) => {
        let score = TRANSITIONS[current.type]?.[o.type] ?? 0.3

        if (layoutNext && o.key === layoutNext.key && o.startIndex === layoutNext.startIndex) score += layoutWeight

        if (o.type === "verse") {
            // verses move forward: prefer the first one not sung yet
            const nextVerse = verses.find((v) => !sungCount(v.key))
            if (nextVerse?.key === o.key) score += 1
            else if (sungCount(o.key)) score -= 1.2
        }

        // same section right again is less likely (unless the arrangement says so)
        if (o.key === current.key) score -= 0.5

        candidates.push({ index: o.startIndex, sectionKey: o.key, type: o.type, score })
    })

    return candidates.sort((a, b) => b.score - a.score)
}

/** Candidates whose score is close to the best one (ambiguous choice). */
export function getAmbiguous(candidates: Candidate[], margin = 0.75, max = 4): Candidate[] {
    if (!candidates.length) return []
    const top = candidates[0].score
    return candidates.filter((c) => top - c.score <= margin).slice(0, max)
}

export interface ListeningCandidate {
    index: number
    words: string[]
    // bonus for the expected candidates (e.g. the start of the song after its last slide)
    prior?: number
}

/**
 * When a choice is ambiguous, keep listening: score each candidate by how well the newly heard words
 * match the *start* of that section. Returns the winner when it's clearly ahead
 * ("clear" when it is so far ahead that it does not need to be heard again to be trusted).
 */
export function rankByListening(heard: string[], candidateStarts: ListeningCandidate[], minScore = 4, lead = 2, minMatched = 3): { index: number; clear: boolean } | null {
    if (heard.length < minMatched) return null

    const scores = candidateStarts.map((c) => {
        const result = alignTail(heard, c.words, heard.length, 0)
        return { index: c.index, ...result, score: result.score + (result.matched ? c.prior || 0 : 0) }
    })
    scores.sort((a, b) => b.score - a.score)

    const [first, second] = scores
    // short words like "e o" are weak evidence: require a few matched words
    if (!first || first.score < minScore || first.matched < minMatched) return null
    const ahead = second ? first.score - second.score : Infinity
    if (ahead < lead) return null
    return { index: first.index, clear: ahead >= 2 * lead && first.matched >= minMatched + 1 }
}

export function resolveByListening(heard: string[], candidateStarts: ListeningCandidate[], minScore = 4, lead = 2, minMatched = 3): number | null {
    return rankByListening(heard, candidateStarts, minScore, lead, minMatched)?.index ?? null
}

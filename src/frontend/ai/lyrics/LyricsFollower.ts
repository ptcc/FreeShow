import { get, type Unsubscriber } from "svelte/store"
import type { LayoutRef, OutSlide, Slide } from "../../../types/Show"
import { getFirstActiveOutput, setOutput } from "../../components/helpers/output"
import { OutputHelper } from "../../components/helpers/OutputHelper"
import { checkActionTrigger, getFewestOutputLines, updateOut } from "../../components/helpers/showActions"
import { _show } from "../../components/helpers/shows"
import { ai, aiLyricsCandidates, outLocked, outputs, showsCache } from "../../stores"
import { getAmbiguous, isNearSlideEnd, getSectionType, normalizeWords, predictNextSections, resolveByListening, type SectionType } from "./lyricsMatcher"

type Part = { text: string; interim?: boolean }

interface SlideState {
    key: string
    showId: string
    layoutId: string
    index: number
    startWord: number
    triggered: boolean
}

interface Pending {
    fromKey: string
    startWord: number
    starts: { index: number; words: string[] }[]
    timeout: ReturnType<typeof setTimeout>
}

const QUERY_WORDS = 16
const PENDING_TIMEOUT = 30000
const MAX_HEARD = 400

export class LyricsFollower {
    private static heard: string[] = []
    private static heardTotal = 0 // finalized words ever heard (heard is capped)
    private static interim: string[] = []

    private static slide: SlideState | null = null
    private static pending: Pending | null = null
    private static sung: { showId: string; keys: string[] } = { showId: "", keys: [] }
    private static outputListener: Unsubscriber | null = null

    static push(part: Part) {
        const settings = get(ai).lyrics
        if (!settings?.mode || settings.mode === "off") return
        this.listenToOutput()

        const words = normalizeWords(part.text)
        if (part.interim) {
            this.interim = words
        } else {
            this.interim = []
            this.heard = [...this.heard, ...words].slice(-MAX_HEARD)
            this.heardTotal += words.length
        }

        try {
            this.process()
        } catch (err) {
            console.error("Lyrics follow error:", err)
        }
    }

    static reset() {
        this.clearPending()
        this.slide = null
        this.heard = []
        this.interim = []
        this.heardTotal = 0
        this.sung = { showId: "", keys: [] }
        this.outputListener?.()
        this.outputListener = null
    }

    private static wordCount() {
        return this.heardTotal + this.interim.length
    }

    private static recentWords(since?: number) {
        const all = [...this.heard, ...this.interim]
        if (since === undefined) return all.slice(-QUERY_WORDS)
        const count = Math.max(0, this.wordCount() - since)
        return all.slice(-Math.min(count, all.length))
    }

    private static process() {
        if (get(outLocked)) return

        const out = getFirstActiveOutput()?.out?.slide
        // only shows (not pdf/ppt/scripture temp slides)
        if (!out?.id || out.type || typeof out.index !== "number" || out.tempItems) return

        if (!get(showsCache)[out.id]) return
        const layoutId = this.getLayoutId(out)
        const refs: LayoutRef[] = _show(out.id).layouts([layoutId]).ref()?.[0] || []
        const ref = refs[out.index]
        if (!ref) return

        const key = this.getOutKey(out)
        if (this.slide?.key !== key) this.onSlideChange({ key, showId: out.id, layoutId, index: out.index, startWord: this.wordCount(), triggered: false }, refs)

        if (this.pending) return this.tryResolvePending(refs)

        const state = this.slide!
        if (state.triggered) return

        const slide: Slide | null = _show(out.id).slides([ref.id]).get()?.[0] || null
        const lines = this.getVisibleLines(slide, out.line || 0)
        if (!lines.isText) return

        const target = lines.words
        const wordsBeforeEnd = get(ai).lyrics?.wordsBeforeEnd ?? 2
        const heardSince = this.wordCount() - state.startWord
        if (!isNearSlideEnd({ recent: this.recentWords(), target, lastLineStart: lines.lastLineStart, heardSince, wordsBeforeEnd })) return

        state.triggered = true
        this.advance(refs, state, lines.hasMoreLines)
    }

    private static onSlideChange(state: SlideState, refs: LayoutRef[]) {
        // operator (or we) changed slide: anything we were asking about is no longer relevant
        if (this.pending && this.pending.fromKey !== state.key) this.clearPending()

        if (this.sung.showId !== state.showId) this.sung = { showId: state.showId, keys: [] }
        const sectionKey = this.getSectionKey(refs[state.index])
        if (sectionKey && this.sung.keys[this.sung.keys.length - 1] !== sectionKey) this.sung.keys.push(sectionKey)

        this.slide = state
    }

    // text lines currently shown (output styles can limit the amount of lines per slide)
    private static getVisibleLines(slide: Slide | null, lineIndex: number) {
        const items = (slide?.items || []).filter((item) => Array.isArray(item?.lines) && !item.decoration)
        const itemLines = items.map((item) => item.lines!.map((line) => (line.text || []).map((t) => t.value || "").join("")).filter((text) => text.trim()))

        let lines: string[] = itemLines.flat()
        let hasMoreLines = false

        const maxLines = getFewestOutputLines()
        if (maxLines) {
            const main = itemLines.reduce((a, b) => (b.length > a.length ? b : a), [] as string[])
            lines = main.slice(lineIndex, lineIndex + maxLines)
            hasMoreLines = lineIndex + maxLines < main.length
        }

        const lineWords = lines.map((l) => normalizeWords(l))
        const words = lineWords.flat()
        const lastLineStart = words.length - (lineWords[lineWords.length - 1]?.length || 0)

        return { words, lastLineStart, hasMoreLines, isText: words.length > 0 }
    }

    private static getLayoutId(out: OutSlide): string {
        return out.layout || get(showsCache)[out.id]?.settings?.activeLayout || ""
    }

    private static getOutKey(out: OutSlide) {
        return `${out.id}|${this.getLayoutId(out)}|${out.index}|${out.line || 0}`
    }

    private static getSectionKey(ref: LayoutRef | undefined) {
        if (!ref) return ""
        return ref.type === "child" ? ref.parent?.id || "" : ref.id
    }

    private static advance(refs: LayoutRef[], state: SlideState, hasMoreLines: boolean) {
        // more lines of this same slide (output style line limit)
        if (hasMoreLines) return OutputHelper.advanceOutputs("next", "ai")

        const nextIndex = this.getNextPlayable(refs, state.index)
        const settings = get(ai).lyrics || {}

        // still inside the same section (child slide), or simple mode: just go to the next slide
        const sameSection = nextIndex !== null && this.getSectionKey(refs[nextIndex]) === this.getSectionKey(refs[state.index]) && refs[nextIndex].type === "child"
        if (settings.mode !== "smart" || sameSection) {
            if (nextIndex !== null) this.play(state.showId, state.layoutId, refs, nextIndex)
            return
        }

        const order = this.getSectionOrder(state.showId, refs)
        const currentOccurrence = order.findIndex((o, i) => o.startIndex <= state.index && (order[i + 1]?.startIndex ?? Infinity) > state.index)
        const candidates = predictNextSections({ order, currentOccurrence, sung: this.sung.keys })
        if (!candidates.length) return

        const ambiguous = getAmbiguous(candidates)
        if (ambiguous.length === 1) return this.play(state.showId, state.layoutId, refs, ambiguous[0].index)

        this.askOperator(
            state,
            refs,
            ambiguous.map((c) => c.index)
        )
    }

    private static getNextPlayable(refs: LayoutRef[], index: number): number | null {
        for (let i = index + 1; i < refs.length; i++) {
            if (!refs[i]?.data?.disabled) return i
        }
        return null // end of song: don't jump to the next project item
    }

    private static getSectionOrder(showId: string, refs: LayoutRef[]) {
        const order: { key: string; type: SectionType; startIndex: number; name: string }[] = []
        refs.forEach((ref, i) => {
            if (ref.type !== "parent" || ref.data?.disabled) return
            const slide = _show(showId).slides([ref.id]).get()?.[0] as Slide | undefined
            const type = getSectionType(slide?.globalGroup, slide?.group)
            order.push({ key: ref.id, type, startIndex: i, name: slide?.group || type })
        })
        return order
    }

    private static play(showId: string, layoutId: string, refs: LayoutRef[], index: number) {
        if (get(outLocked)) return
        this.clearPending()

        // same as clicking a slide
        checkActionTrigger(refs[index]?.data, index)
        setTimeout(() => {
            setOutput("slide", { id: showId, layout: layoutId, index, line: 0 })
            updateOut(showId, index, refs, true, "")
        })
    }

    private static askOperator(state: SlideState, refs: LayoutRef[], indexes: number[]) {
        const labels = indexes.map((index) => {
            const slide = _show(state.showId).slides([refs[index].id]).get()?.[0] as Slide | undefined
            const lines = this.getVisibleLines(slide || null, 0)
            const firstLine = (slide?.items || []).flatMap((item) => item.lines || []).map((line) => (line.text || []).map((t) => t.value || "").join(""))[0] || ""
            return { index, name: slide?.group || getSectionType(slide?.globalGroup, slide?.group), text: firstLine.replace(/<[^>]*>/g, ""), words: lines.words.slice(0, 12) }
        })

        aiLyricsCandidates.set({ showId: state.showId, layoutId: state.layoutId, indexes, labels: labels.map(({ index, name, text }) => ({ index, name, text })) })

        this.pending = {
            fromKey: state.key,
            startWord: this.wordCount(),
            starts: labels.map((l) => ({ index: l.index, words: l.words })),
            timeout: setTimeout(() => this.clearPending(), PENDING_TIMEOUT)
        }
    }

    private static tryResolvePending(refs: LayoutRef[]) {
        const pending = this.pending
        const state = this.slide
        if (!pending || !state) return
        if (get(ai).lyrics?.resolveByListening === false) return

        const heard = this.recentWords(pending.startWord).slice(-QUERY_WORDS)
        const winner = resolveByListening(heard, pending.starts)
        if (winner !== null) this.play(state.showId, state.layoutId, refs, winner)
    }

    private static clearPending() {
        if (this.pending) clearTimeout(this.pending.timeout)
        this.pending = null
        if (get(aiLyricsCandidates)) aiLyricsCandidates.set(null)
    }

    /** called when the operator picks one of the options in the popup */
    static choose(index: number) {
        const candidates = get(aiLyricsCandidates)
        if (!candidates) return
        const refs: LayoutRef[] = _show(candidates.showId).layouts([candidates.layoutId]).ref()?.[0] || []
        this.play(candidates.showId, candidates.layoutId, refs, index)
    }

    // remove highlight as soon as the operator changes the slide manually
    private static listenToOutput() {
        if (this.outputListener) return
        this.outputListener = outputs.subscribe(() => {
            if (!this.pending) return
            const out = getFirstActiveOutput()?.out?.slide
            const key = out ? this.getOutKey(out) : ""
            if (key !== this.pending.fromKey) this.clearPending()
        })
    }
}

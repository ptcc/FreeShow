import { get, type Unsubscriber } from "svelte/store"
import type { LayoutRef, OutSlide, Slide } from "../../../types/Show"
import { getFirstActiveOutput, setOutput } from "../../components/helpers/output"
import { OutputHelper } from "../../components/helpers/OutputHelper"
import { checkActionTrigger, getFewestOutputLines, updateOut } from "../../components/helpers/showActions"
import { _show } from "../../components/helpers/shows"
import { Main } from "../../../types/IPC/Main"
import { sendMain } from "../../IPC/main"
import { ai, aiLyricsCandidates, outLocked, outputs, showsCache } from "../../stores"
import { buildLyricsPrompt, detectLyricsLanguage, getSongSectionType, LyricsSession, type FollowAction, type Song } from "./lyricsSession"

const PENDING_TIMEOUT = 30000
const CONTEXT_CHECK_MS = 2000

// App glue: feeds the transcript to the LyricsSession and carries out what it decides.
export class LyricsFollower {
    private static session = new LyricsSession()
    private static outputListener: Unsubscriber | null = null
    private static pendingTimeout: ReturnType<typeof setTimeout> | null = null
    private static pendingFrom = ""
    private static contextListener: Unsubscriber | null = null
    private static lastContext = ""

    static push(part: { text: string; interim?: boolean }) {
        const settings = get(ai).lyrics
        if (!settings?.mode || settings.mode === "off") return
        this.listenToOutput()

        this.session.push(part)

        try {
            this.process()
        } catch (err) {
            console.error("Lyrics follow error:", err)
        }
    }

    static reset() {
        this.clearPending()
        this.session.reset()
        this.outputListener?.()
        this.outputListener = null
        this.contextListener?.()
        this.contextListener = null
        this.lastContext = ""
    }

    /** while listening: give the speech recognition the text (song lyrics) on the output */
    static start() {
        if (this.contextListener) return
        const update = () => {
            try {
                this.sendContext()
            } catch (err) {
                console.error("Lyrics context error:", err)
                sendMain(Main.LOG, `[lyrics] context error: ${String((err as Error)?.message || err)}`)
            }
        }
        const unsubscribe = outputs.subscribe(update)
        // also checked regularly: the lyrics make a big difference to the transcription
        const timer = setInterval(update, CONTEXT_CHECK_MS)
        this.contextListener = () => {
            unsubscribe()
            clearInterval(timer)
        }
    }

    private static sendContext() {
        // (also when not following: the text on the output helps the transcription)
        let context = ""
        const out = getFirstActiveOutput()?.out?.slide
        if (out?.id && !out.type && typeof out.index === "number" && get(showsCache)[out.id]) {
            const layoutId = this.getLayoutId(out)
            const refs: LayoutRef[] = _show(out.id).layouts([layoutId]).ref()?.[0] || []
            if (refs[out.index]) context = buildLyricsPrompt(this.getSong(out.id, layoutId, refs), out.index)
        }

        if (context === this.lastContext) return
        this.lastContext = context
        const language = detectLyricsLanguage(context)
        sendMain(Main.LOG, `[lyrics] context for the transcription: ${context ? `${context.length} chars (${language || "language?"})` : "none"}`)
        sendMain(Main.AI_STT_CONTEXT, { context, language })
    }

    private static process() {
        if (get(outLocked)) return

        const out = getFirstActiveOutput()?.out?.slide
        // only shows (not pdf/ppt/scripture temp slides)
        if (!out?.id || out.type || typeof out.index !== "number" || out.tempItems) return
        if (!get(showsCache)[out.id]) return

        const layoutId = this.getLayoutId(out)
        const refs: LayoutRef[] = _show(out.id).layouts([layoutId]).ref()?.[0] || []
        if (!refs[out.index]) return

        const settings = get(ai).lyrics || {}
        const song = this.getSong(out.id, layoutId, refs)
        const hadPending = !!this.session.pending
        const action = this.session.step(song, { index: out.index, line: out.line || 0, maxLines: getFewestOutputLines() }, { mode: settings.mode === "smart" ? "smart" : "next", wordsBeforeEnd: settings.wordsBeforeEnd ?? 1, resolveByListening: settings.resolveByListening !== false })

        if (hadPending && !this.session.pending) this.clearPending()
        this.log(song, out.index, action)
        if (action?.type === "ask") this.pendingFrom = this.getOutKey(out)
        if (action) this.run(action, song, out.id, layoutId, refs)
    }

    // in the terminal of the app (to understand what happened live)
    private static lastLog = ""
    private static log(song: Song, index: number, action: FollowAction | null) {
        const what = action ? (action.type === "play" ? `-> slide ${action.index + 1} (${action.reason})` : action.type === "ask" ? `-> ask [${action.indexes.map((i) => i + 1).join(",")}]` : "-> next lines") : ""
        const line = `[lyrics] slide ${index + 1}/${song.slides.length} ${song.slides[index]?.name || ""} | ${this.session.describe()} ${what}`
        if (line === this.lastLog) return
        this.lastLog = line
        sendMain(Main.LOG, line)
    }

    private static run(action: FollowAction, song: Song, showId: string, layoutId: string, refs: LayoutRef[]) {
        if (action.type === "next_lines") return OutputHelper.advanceOutputs("next", "ai")
        if (action.type === "play") return this.play(showId, layoutId, refs, action.index)

        // ask: two or more sections are equally likely
        const labels = action.indexes.map((index) => ({ index, name: song.slides[index].name, text: (song.slides[index].lines[0] || "").replace(/<[^>]*>/g, "") }))
        aiLyricsCandidates.set({ showId, layoutId, indexes: action.indexes, labels })

        if (this.pendingTimeout) clearTimeout(this.pendingTimeout)
        this.pendingTimeout = setTimeout(() => this.clearPending(), PENDING_TIMEOUT)
    }

    // layout as plain data for the session
    private static getSong(showId: string, layoutId: string, refs: LayoutRef[]): Song {
        const slides = refs.map((ref) => {
            const slide = _show(showId).slides([ref.id]).get()?.[0] as Slide | undefined
            const parentId = ref.type === "child" ? ref.parent?.id || "" : ref.id
            const parent = ref.type === "child" ? (_show(showId).slides([parentId]).get()?.[0] as Slide | undefined) : slide

            // main text item (the one with most lines)
            const items = (slide?.items || []).filter((item) => Array.isArray(item?.lines) && !item.decoration)
            const itemLines = items.map((item) => item.lines!.map((line) => (line.text || []).map((t) => t.value || "").join("")).filter((text) => text.trim()))
            const lines = itemLines.reduce((a, b) => (b.length > a.length ? b : a), [] as string[])

            const type = getSongSectionType(parent?.globalGroup, parent?.group)
            return { sectionKey: parentId, isParent: ref.type !== "child", type, name: parent?.group || type, lines, disabled: !!ref.data?.disabled }
        })

        return { id: `${showId}|${layoutId}`, slides }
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

    private static clearPending() {
        if (this.pendingTimeout) clearTimeout(this.pendingTimeout)
        this.pendingTimeout = null
        this.session.clearPending()
        if (get(aiLyricsCandidates)) aiLyricsCandidates.set(null)
    }

    /** called when the operator picks one of the options in the popup */
    static choose(index: number) {
        const candidates = get(aiLyricsCandidates)
        if (!candidates) return
        const refs: LayoutRef[] = _show(candidates.showId).layouts([candidates.layoutId]).ref()?.[0] || []
        this.play(candidates.showId, candidates.layoutId, refs, index)
    }

    private static getLayoutId(out: OutSlide): string {
        return out.layout || get(showsCache)[out.id]?.settings?.activeLayout || ""
    }

    private static getOutKey(out: OutSlide) {
        return `${out.id}|${this.getLayoutId(out)}|${out.index}|${out.line || 0}`
    }

    // remove highlight as soon as the operator changes the slide manually
    private static listenToOutput() {
        if (this.outputListener) return
        this.outputListener = outputs.subscribe(() => {
            if (!get(aiLyricsCandidates)) return
            const out = getFirstActiveOutput()?.out?.slide
            if (!out || this.getOutKey(out) !== this.pendingFrom) this.clearPending()
        })
    }
}

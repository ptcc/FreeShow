// Offline evaluation of "follow singing" (src/frontend/ai/lyrics) on real recordings.
//
//   draft <song.show> <transcript.json>                 -> prints a draft ground truth (to review by hand)
//   simulate <song.show> <transcript.json> <truth.json> [--mode smart|next] [--words-before-end 1] [--grace 4] [--compute-latency] [--log]
//
// transcript.json: { events: [{ t (ms), type: "final"|"interim", text }], fullWords?: [{ w, s, e }] }
// truth.json: [{ "t": seconds, "slide": "<slide id>" }, ...]  (slide sung from that time on, "-" = nothing)
//
// The simulation replays the transcript in time through the same LyricsSession the app uses.
// An "operator" corrects the output whenever it differs from the truth for more than --grace seconds,
// so one mistake does not ruin the rest of the song, and every correction is counted.
import fs from "fs"
import { alignTail, normalizeWords } from "../../src/frontend/ai/lyrics/lyricsMatcher"
import { getSongSectionType, LyricsSession, type FollowSettings, type Song } from "../../src/frontend/ai/lyrics/lyricsSession"

type Truth = { t: number; slide: string }[]
type ShowFile = [string, { name: string; settings: { activeLayout: string }; slides: Record<string, any>; layouts: Record<string, { slides: { id: string; disabled?: boolean }[] }> }]

const args = process.argv.slice(2)
const opt = (name: string, def: string) => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : def
}

function loadSong(file: string): { song: Song; ids: string[]; names: Record<string, string> } {
    const [id, show] = JSON.parse(fs.readFileSync(file, "utf8")) as ShowFile
    const layout = show.layouts[show.settings.activeLayout]
    const ids: string[] = []
    const slides: Song["slides"] = []
    const names: Record<string, string> = {}

    const textLines = (slide: any) => {
        const items = (slide?.items || []).filter((item: any) => Array.isArray(item?.lines))
        const itemLines: string[][] = items.map((item: any) => item.lines.map((line: any) => (line.text || []).map((t: any) => t.value || "").join("")).filter((t: string) => t.trim()))
        return itemLines.reduce((a, b) => (b.length > a.length ? b : a), [])
    }

    layout.slides.forEach((ref) => {
        const parent = show.slides[ref.id]
        const type = getSongSectionType(parent.globalGroup, parent.group)
        const name = parent.group || type
        ;[ref.id, ...(parent.children || [])].forEach((slideId: string, i: number) => {
            ids.push(slideId)
            names[slideId] = `${name}${i ? `.${i}` : ""} (${slideId.slice(-4)})`
            slides.push({ sectionKey: ref.id, isParent: i === 0, type, name, lines: textLines(show.slides[slideId]), disabled: ref.disabled })
        })
    })

    return { song: { id, slides }, ids, names }
}

const fmt = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms / 1000) % 60)).padStart(2, "0")}.${Math.floor((ms % 1000) / 100)}`

/////

function draft(showFile: string, transcriptFile: string) {
    const { song, ids, names } = loadSong(showFile)
    const transcript = JSON.parse(fs.readFileSync(transcriptFile, "utf8"))
    const words: { w: string; s: number }[] = (transcript.fullWords || []).flatMap((x: any) => normalizeWords(x.w).map((w) => ({ w, s: x.s })))

    const unique = [...new Set(ids)]
    const targets = unique.map((id) => ({ id, words: normalizeWords(song.slides[ids.indexOf(id)].lines.join(" ")) }))

    // label each position by the slide that best matches the next words
    const WINDOW = 7
    const labels: { t: number; id: string; words: string }[] = []
    for (let i = 0; i + 3 <= words.length; i++) {
        const win = words.slice(i, i + WINDOW).map((x) => x.w)
        const scores = targets.map((tg) => ({ id: tg.id, score: alignTail(win, tg.words, win.length).score })).sort((a, b) => b.score - a.score)
        const ok = scores[0].score >= 5 && scores[0].score - (scores[1]?.score || 0) >= 1.5
        labels.push({ t: words[i].s, id: ok ? scores[0].id : "?", words: win.join(" ") })
    }

    // print changes of label (a "?" keeps the previous label)
    let prev = ""
    labels.forEach((l) => {
        if (l.id === "?" || l.id === prev) return
        prev = l.id
        console.info(`${fmt(l.t * 1000).padStart(8)}  ${names[l.id].padEnd(22)} ${l.words}`)
    })
}

/////

interface Log {
    t: number
    who: "ai" | "operator"
    what: string
    slide: string
}

function simulate(showFile: string, transcriptFile: string, truthFile: string) {
    const { song, ids, names } = loadSong(showFile)
    const transcript = JSON.parse(fs.readFileSync(transcriptFile, "utf8"))
    const truth: Truth = JSON.parse(fs.readFileSync(truthFile, "utf8"))
    const settings: FollowSettings = { mode: opt("mode", "smart") as any, wordsBeforeEnd: Number(opt("words-before-end", "1")), resolveByListening: opt("resolve", "on") === "on" }
    const GRACE = Number(opt("grace", "4")) * 1000

    const session = new LyricsSession()
    const log: Log[] = []
    let current: number | null = null // layout index on output
    let wrongSince: number | null = null

    const truthAt = (ms: number) => [...truth].reverse().find((x) => x.t * 1000 <= ms)?.slide || "-"
    const slideOf = (index: number | null) => (index === null ? "-" : ids[index])
    // layout index for a slide id, nearest after the current position
    const indexOf = (id: string) => {
        const all = ids.map((x, i) => (x === id ? i : -1)).filter((i) => i >= 0)
        return all.find((i) => current === null || i > current) ?? all[0]
    }

    const operatorCheck = (t: number) => {
        const expected = truthAt(t)
        if (expected === "-" || slideOf(current) === expected) return (wrongSince = null)
        // first slide of the song: the operator always starts it
        if (current === null) {
            current = indexOf(expected)
            log.push({ t, who: "operator", what: "start", slide: expected })
            return (wrongSince = null)
        }
        if (wrongSince === null) wrongSince = t
        if (t - wrongSince < GRACE) return
        current = indexOf(expected)
        session.clearPending()
        log.push({ t, who: "operator", what: "correct", slide: expected })
        wrongSince = null
    }

    // --compute-latency: a result is only available after the window was transcribed (when the machine keeps up)
    const withLatency = args.includes("--compute-latency")
    const trace = args.includes("--trace") ? opt("trace", "0-9999").split("-").map(Number) : null
    // --finals-only: ignore interim (unstable) results
    const events = transcript.events.filter((e: any) => !args.includes("--finals-only") || e.type === "final").map((e: any) => ({ ...e, t: e.t + (withLatency ? e.computeMs || 0 : 0) }))

    for (const e of events) {
        operatorCheck(e.t)
        session.push({ text: e.text, interim: e.type === "interim" })
        if (current === null) continue

        const action = session.step(song, { index: current, line: 0, maxLines: 0 }, settings)
        if (trace && e.t >= trace[0] * 1000 && e.t <= trace[1] * 1000) {
            const st = session as any
            const state = st.pending ? `heard=${JSON.stringify(st.recentWords(st.pending.startWord).join(" "))} last=${st.pending.lastWinner} pending[${st.pending.starts.map((x: any) => names[ids[x.index]]).join(",")}]` : st.verify ? `verify[${st.verify.starts.map((x: any) => names[ids[x.index]]).join(",")}]` : st.triggered ? "triggered" : ""
            console.info(`     ${fmt(e.t).padStart(8)} ${names[ids[current]].padEnd(20)} ${e.type.padEnd(7)} ${JSON.stringify(e.text).slice(0, 50).padEnd(50)} ${action ? JSON.stringify(action) : ""} ${state}`)
        }
        if (!action) continue
        if (action.type === "play") {
            current = action.index
            log.push({ t: e.t, who: "ai", what: action.reason, slide: ids[action.index] })
        } else if (action.type === "ask") {
            log.push({ t: e.t, who: "ai", what: `ask [${action.indexes.map((i) => names[ids[i]]).join(" | ")}]`, slide: "" })
        }
    }

    // score every change in the truth
    const changes = truth.filter((x, i) => i > 0 && x.slide !== "-" && x.slide !== truth[i - 1].slide)
    let ok = 0,
        wrong = 0,
        missed = 0
    const latencies: number[] = []
    console.info(`\n${names[truth[0].slide] ? song.id : ""} ${showFile}  mode=${settings.mode} wordsBeforeEnd=${settings.wordsBeforeEnd}`)

    changes.forEach((c) => {
        const T = c.t * 1000
        const prevT = truth[truth.indexOf(c) - 1].t * 1000
        // OK: the AI showed this slide between the previous change and a bit after this one
        const play = log.find((l) => l.who === "ai" && l.slide === c.slide && l.t > prevT && l.t <= T + GRACE)
        // WRONG: the AI showed a slide that was not being sung
        const wrongPlay = log.find((l) => l.who === "ai" && l.slide && l.slide !== c.slide && l.slide !== truthAt(l.t) && l.t > prevT && l.t <= T + GRACE)
        let result: string
        if (play) {
            ok++
            latencies.push(play.t - T)
            result = `OK     ${((play.t - T) / 1000).toFixed(1).padStart(5)}s (${play.what})`
        } else if (wrongPlay) {
            wrong++
            result = `WRONG  -> ${names[wrongPlay.slide]} at ${fmt(wrongPlay.t)}`
        } else {
            missed++
            result = "MISSED"
        }
        console.info(`  ${fmt(T).padStart(8)}  ${names[c.slide].padEnd(22)} ${result}`)
    })

    // AI changes to a slide that was not being sung (allowing to be a bit early)
    const bad = log.filter((l) => l.who === "ai" && l.slide && l.slide !== truthAt(l.t) && l.slide !== truthAt(l.t + 5000)).length
    const asks = log.filter((l) => l.what.startsWith("ask")).length
    const corrections = log.filter((l) => l.what === "correct").length
    const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length / 1000 : 0
    console.info(`  => ${ok}/${changes.length} correct, ${wrong} wrong, ${missed} missed, ${bad} bad AI changes, ${asks} asks, ${corrections} operator corrections, avg latency ${avg.toFixed(1)}s`)
    if (args.includes("--log")) log.forEach((l) => console.info(`     ${fmt(l.t).padStart(8)} ${l.who.padEnd(8)} ${l.what.padEnd(10)} ${names[l.slide] || ""}`))

    return { ok, total: changes.length, wrong, missed, bad, asks, corrections }
}

const [cmd, ...rest] = args
if (cmd === "draft") draft(rest[0], rest[1])
else if (cmd === "simulate") simulate(rest[0], rest[1], rest[2])
else console.info("usage: draft <show> <transcript> | simulate <show> <transcript> <truth> [--mode smart|next] [--words-before-end n] [--grace s] [--log]")

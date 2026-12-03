import type { UtilityProcess } from "electron"
import fs from "fs"
import path from "path"
import type { SttEngineOptions } from "../../../../types/ai/AiSettings"
import { WhisperSetupManager } from "../../setup/models/whisper"
import type { TranscriberSegment } from "../sttHelper"
import { createWhisperCpp, WhisperDriver, type WhisperWorkerRequest, type WhisperWorkerResponse } from "./whisperWorker"

// loading the model can take a while on a slow disk
const WORKER_START_TIMEOUT = 60000
const WORKER_FLUSH_TIMEOUT = 10000

// Runs whisper.cpp in its own process, so a slow transcription never blocks the app
export class WhisperTranscriber {
    private options: SttEngineOptions
    private onSegment: (segment: TranscriberSegment) => void
    private onError: (message: string) => void
    private onInterim?: (text: string) => void

    private child: UtilityProcess | null = null
    private fallback: { driver: WhisperDriver; release: () => Promise<void> } | null = null
    private stopped = false
    private prompt: string
    private promptLanguage: string

    private readyResolve: ((ok: boolean) => void) | null = null
    private stoppedResolve: (() => void) | null = null
    private startErrorMessage = ""

    constructor(options: SttEngineOptions, context: { prompt: string; language?: string }, onSegment: (segment: TranscriberSegment) => void, onError: (message: string) => void, onInterim?: (text: string) => void) {
        this.options = options
        this.prompt = context.prompt
        this.promptLanguage = context.language || ""
        this.onSegment = onSegment
        this.onError = onError
        this.onInterim = onInterim
    }

    private get startRequest(): WhisperWorkerRequest {
        return {
            type: "start",
            language: this.options.language,
            defaultLanguage: this.options.defaultLanguage,
            modelPath: WhisperSetupManager.getModelPath(),
            runtimePath: WhisperSetupManager.getRuntimePath(),
            useGpu: true,
            prompt: this.prompt,
            promptLanguage: this.promptLanguage
        }
    }

    async start() {
        if (await this.startWorker()) return true
        if (this.startErrorMessage) throw new Error(this.startErrorMessage)

        // no utility process (should not happen in Electron): run here
        const request = this.startRequest as Extract<WhisperWorkerRequest, { type: "start" }>
        const whisper = await createWhisperCpp(request.runtimePath, request.modelPath, true)
        const driver = new WhisperDriver({ language: request.language, defaultLanguage: request.defaultLanguage, prompt: this.prompt, promptLanguage: this.promptLanguage, transcribe: whisper.transcribe, onSegment: this.onSegment, onInterim: this.onInterim, onError: this.onError, onLog: (m) => console.info(`[whisper] ${m}`) })
        this.fallback = { driver, release: whisper.release }
        return true
    }

    async stop() {
        this.stopped = true
        const { child } = this
        this.child = null

        if (child) {
            this.post(child, { type: "stop" })
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, WORKER_FLUSH_TIMEOUT)
                this.stoppedResolve = () => {
                    clearTimeout(timer)
                    resolve()
                }
            })
            killQuietly(child)
        }

        if (this.recordFile) fs.closeSync(this.recordFile)
        this.recordFile = undefined

        if (this.fallback) {
            await this.fallback.driver.stop()
            await this.fallback.release()
            this.fallback = null
        }
        return true
    }

    pushAudio(buffer: Uint8Array) {
        this.record(buffer)
        if (this.child) this.post(this.child, { type: "audio", data: buffer })
        else this.fallback?.driver.pushAudio(buffer)
    }

    // for testing: FREESHOW_STT_RECORD=<file> saves the audio Whisper hears (16 kHz mono, 16 bit raw PCM)
    private recordFile: number | null | undefined
    private record(buffer: Uint8Array) {
        if (this.recordFile === undefined) {
            const file = process.env.FREESHOW_STT_RECORD
            this.recordFile = null
            if (file) {
                try {
                    this.recordFile = fs.openSync(file, "a")
                    console.info(`[whisper] recording the microphone to ${file}`)
                } catch (err) {
                    console.error("[whisper] Could not record the microphone:", err)
                }
            }
        }
        if (this.recordFile !== null) fs.writeSync(this.recordFile, buffer)
    }

    // the lyrics of the song being sung: helps Whisper a lot with singing
    setPrompt(prompt: string, language?: string) {
        this.prompt = prompt
        this.promptLanguage = language || ""
        if (this.child) this.post(this.child, { type: "context", prompt, language })
        else this.fallback?.driver.setPrompt(prompt, language)
    }

    private async startWorker(): Promise<boolean> {
        let child: UtilityProcess
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { utilityProcess } = require("electron") as { utilityProcess?: typeof Electron.utilityProcess }
            if (!utilityProcess?.fork) return false
            child = utilityProcess.fork(path.join(__dirname, "./whisperWorker.js"), [], { serviceName: "FreeShow AI transcription (Whisper)" })
        } catch (err) {
            console.error("[whisper] Could not spawn the transcription process:", err)
            return false
        }

        this.child = child
        child.on("message", (msg: WhisperWorkerResponse) => this.handleWorkerMessage(msg))
        child.on("exit", (code) => {
            if (this.child !== child) return
            this.child = null
            this.readyResolve?.(false)
            this.stoppedResolve?.()
            if (!this.stopped) this.onError(`Whisper transcription process exited unexpectedly (code ${code})`)
        })

        this.post(child, this.startRequest)

        const ok = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
                this.readyResolve = null
                resolve(false)
            }, WORKER_START_TIMEOUT)
            this.readyResolve = (value: boolean) => {
                clearTimeout(timer)
                this.readyResolve = null
                resolve(value)
            }
        })

        if (!ok) {
            this.child = null
            killQuietly(child)
            if (!this.startErrorMessage) this.startErrorMessage = "Whisper could not be started"
        }
        return ok
    }

    private handleWorkerMessage(message: WhisperWorkerResponse) {
        if (!message || typeof message !== "object") return

        if (message.type === "log") console.info(`[whisper] ${message.message}`)
        else if (message.type === "segment") this.onSegment(message.segment)
        else if (message.type === "interim") this.onInterim?.(message.text)
        else if (message.type === "ready") this.readyResolve?.(true)
        else if (message.type === "stopped") this.stoppedResolve?.()
        else if (message.type === "error") {
            if (this.readyResolve) {
                this.startErrorMessage = message.message
                this.readyResolve(false)
            } else if (!this.stopped) {
                this.onError(message.message)
            }
        }
    }

    private post(child: UtilityProcess, message: WhisperWorkerRequest) {
        try {
            child.postMessage(message)
        } catch (err) {
            console.error("[whisper] Failed to reach the transcription process:", err)
        }
    }
}

function killQuietly(child: UtilityProcess) {
    try {
        child.kill()
    } catch {
        // already gone
    }
}

export interface AiSettings {
    enabled?: boolean
    stt?: SttSettings
    llm?: LlmSettings

    scripture?: AiScriptureSettings
    lyrics?: AiLyricsSettings
}

interface SttSettings {
    // enabled?: boolean
    micDeviceId?: string

    engine?: string
    // per-engine options
    engineOptions?: {
        [key: string]: SttEngineOptions
    }
}

export interface SttEngineOptions {
    customPath?: string

    language?: string // transcription language
    defaultLanguage?: string // app language: used by engines that need one when "language" is not set
    model?: string
    customModelPath?: string

    // WIP interpretationMode
    interpretationMode?: boolean
    listenLanguage?: string
    spokenLanguages?: string[]
}

interface LlmSettings {
    provider?: string
    model?: string
}

export type ConfidenceLevels = "ask" | "highest" | "high" | "medium"
interface AiScriptureSettings {
    confidence?: ConfidenceLevels
}

export type LyricsFollowMode = "off" | "next" | "smart"
export type LyricsAmbiguityMode = "highlight" | "popup"
export interface AiLyricsSettings {
    // off: disabled, next: always the next slide in the layout, smart: predict the section (chorus, verse, bridge...)
    mode?: LyricsFollowMode
    // how to ask the operator when two or more sections are equally likely
    ambiguity?: LyricsAmbiguityMode
    // advance when this many words are left on the slide (default 1)
    wordsBeforeEnd?: number
    // when ambiguous, keep listening and pick the section whose first words are sung (default true)
    resolveByListening?: boolean
}

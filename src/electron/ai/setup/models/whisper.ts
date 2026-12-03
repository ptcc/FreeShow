import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import { ToMain } from "../../../../types/IPC/ToMain"
import { sendToMain } from "../../../IPC/main"
import { DownloadManager } from "../DownloadManager"
import { LocalModelManager } from "../LocalModelManager"

// Whisper "small" (multilingual, 5-bit quantized) through whisper.cpp. Unlike the streaming engine
// it understands singing with a band, especially when given the song lyrics as context, which makes
// it the engine for "follow the lyrics". Tested on live worship recordings (scripts/lyrics-eval).
const MODEL_REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1"
const MODEL = {
    file: "ggml-small-q5_1.bin",
    url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/ggml-small-q5_1.bin`,
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    bytes: 190_085_487
}

// whisper.cpp native module for Node (MIT, github.com/mybigday/whisper.node): macOS Apple Silicon uses Metal
const RUNTIME_VERSION = "1.1.3"
const RUNTIME_SHA256: Record<string, string> = {
    "darwin-arm64": "cb54d7e9050a896d794193367769b0c93e77c51e34861d521140c2dd8cc501dc",
    "darwin-x64": "8f9af3930e94f7b4123cc39ae8fea2554477404e65d4d5ad6a0ca142a6add591",
    "win32-x64": "25d54aff191d51833a4941ed77d54beeef034fad585c485938fb34e59f32cb4a",
    "win32-arm64": "c6e36608d32aaec62e6f07bdfd7a29576c12b0eb2cf396bed6f6b5ee236a1342",
    "linux-x64": "d847231487492e4bcaef2d6d47e06e4b4ea872ee621fc988d01b7f0733006224",
    "linux-arm64": "f392eacef6c773442e5c427a6dca5ab6cd3f4f104ca8d609c27c7cf97e6e2a4a"
}

const getTarget = () => `${process.platform}-${process.arch}`
const STAMP_FILE = "whisper.json"

export class WhisperSetupManager {
    static isPlatformSupported() {
        return getTarget() in RUNTIME_SHA256
    }

    static getBinaryName() {
        return path.join("runtime", getTarget(), "index.node")
    }

    static getModelPath = () => path.join(LocalModelManager.getEngineDir("whisper"), "models", MODEL.file)
    static getRuntimePath = () => path.join(LocalModelManager.getEngineDir("whisper"), "runtime", getTarget())

    private static dlm: DownloadManager | null = null
    static getDownloadManager() {
        if (!this.dlm) this.dlm = new DownloadManager("whisper", "Whisper model")
        return this.dlm
    }

    static async downloadEngine() {
        const dlm = this.getDownloadManager()
        const target = getTarget()

        try {
            // model
            const modelPath = this.getModelPath()
            if (!(fs.existsSync(modelPath) && (await dlm.computeSha256(modelPath)) === MODEL.sha256)) {
                dlm.safeUnlink(modelPath)
                await dlm.downloadFile(MODEL.url, modelPath, {
                    onProgress: (bytes) => sendToMain(ToMain.MEDIA_DOWNLOAD_PROGRESS, { url: dlm.key, name: dlm.name, progress: bytes, total: MODEL.bytes, status: "downloading" })
                })
                if ((await dlm.computeSha256(modelPath)) !== MODEL.sha256) {
                    dlm.safeUnlink(modelPath)
                    throw new Error(`Downloaded ${MODEL.file} failed checksum verification`)
                }
            }

            // native runtime
            const runtimeDir = this.getRuntimePath()
            if (!fs.existsSync(path.join(runtimeDir, "index.node"))) {
                const pkg = `node-whisper-${target}`
                const tgz = path.join(path.dirname(runtimeDir), `${pkg}-${RUNTIME_VERSION}.tgz`)
                try {
                    await dlm.downloadFile(`https://registry.npmjs.org/@fugood/${pkg}/-/${pkg}-${RUNTIME_VERSION}.tgz`, tgz)
                    if ((await dlm.computeSha256(tgz)) !== RUNTIME_SHA256[target]) throw new Error("Downloaded Whisper runtime failed checksum verification")
                    fs.mkdirSync(runtimeDir, { recursive: true })
                    execFileSync("tar", ["-xzf", tgz, "-C", runtimeDir, "--strip-components=1"])
                } finally {
                    dlm.safeUnlink(tgz)
                }
            }
        } catch (err) {
            if (dlm.isAbortError(err)) return { ok: false, error: "Download was cancelled." }
            return dlm.reportError(`Failed to download Whisper: ${dlm.errorMessage(err)}`)
        }

        this.writeStamp()
        return dlm.reportComplete()
    }

    static cancelEngineDownload() {
        this.getDownloadManager().cancel()
    }

    static verifyEngine(binaryPath: string) {
        return Promise.resolve(Boolean(binaryPath && fs.existsSync(binaryPath) && fs.statSync(binaryPath).size > 1024))
    }

    // model and runtime in place (the model hash is checked at download, then remembered by size and date)
    static isReady(): boolean {
        if (!fs.existsSync(path.join(this.getRuntimePath(), "index.node"))) return false
        try {
            const stamp = JSON.parse(fs.readFileSync(path.join(LocalModelManager.getEngineDir("whisper"), STAMP_FILE), "utf8"))
            const stats = fs.statSync(this.getModelPath())
            return stamp.sha256 === MODEL.sha256 && stamp.size === stats.size && stamp.mtimeMs === stats.mtimeMs
        } catch {
            return false
        }
    }

    private static writeStamp() {
        try {
            const stats = fs.statSync(this.getModelPath())
            fs.writeFileSync(path.join(LocalModelManager.getEngineDir("whisper"), STAMP_FILE), JSON.stringify({ sha256: MODEL.sha256, size: stats.size, mtimeMs: stats.mtimeMs }))
        } catch (err) {
            console.error("[whisper] Could not write the model stamp:", err)
        }
    }
}

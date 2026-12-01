import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

// The electron package has no install script: require("electron") downloads the binary on first use, in whichever
// process asks first, and test workers asking at once extracted over each other. This downloads it once, before the
// tests start (vitest globalSetup) or as its own CI step, with a lock directory so concurrent runs wait for one
// download instead of racing it.

const ELECTRON_DIR = dirname(createRequire(import.meta.url).resolve("electron/package.json"))
const DIST = join(ELECTRON_DIR, "dist")
const PATH_FILE = join(ELECTRON_DIR, "path.txt")
// mkdir is atomic: whoever creates it downloads.
const LOCK = join(ELECTRON_DIR, ".install-lock")
// A lock this old belongs to a run that died mid-download.
const STALE_LOCK_MS = 10 * 60 * 1000
const POLL_MS = 500

// The same check as the package's own install.js: dist holds this version, and the executable path.txt names.
function installed(): boolean {
	try {
		const version = (JSON.parse(readFileSync(join(ELECTRON_DIR, "package.json"), "utf8")) as { version: string }).version

		if (readFileSync(join(DIST, "version"), "utf8").replace(/^v/, "") !== version) {
			return false
		}

		return existsSync(join(DIST, readFileSync(PATH_FILE, "utf8")))
	} catch {
		return false
	}
}

function lockIsStale(): boolean {
	try {
		return Date.now() - statSync(LOCK).mtimeMs > STALE_LOCK_MS
	} catch {
		return false
	}
}

async function acquireLock(): Promise<boolean> {
	for (;;) {
		try {
			mkdirSync(LOCK)

			return true
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
				throw e
			}
		}

		if (lockIsStale()) {
			rmSync(LOCK, { recursive: true, force: true })

			continue
		}

		await sleep(POLL_MS)

		// Another run finished the download meanwhile.
		if (installed()) {
			return false
		}
	}
}

export async function ensureElectronBinary(): Promise<void> {
	if (process.env["ELECTRON_OVERRIDE_DIST_PATH"] !== undefined || installed() || !(await acquireLock())) {
		return
	}

	try {
		if (installed()) {
			return
		}

		// A download cut short leaves a partial dist behind; extract into a clean one.
		rmSync(DIST, { recursive: true, force: true })
		rmSync(PATH_FILE, { force: true })

		const result = spawnSync(process.execPath, [join(ELECTRON_DIR, "install.js")], { stdio: "inherit" })

		if (result.status !== 0 || !installed()) {
			throw new Error(`Downloading the Electron binary failed (${result.signal ?? `exit ${String(result.status)}`})`)
		}
	} finally {
		rmSync(LOCK, { recursive: true, force: true })
	}
}

// vitest globalSetup: runs once in the main process, before any test worker can require("electron").
export { ensureElectronBinary as setup }

if (import.meta.main) {
	await ensureElectronBinary()
}

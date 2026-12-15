import * as FileSystem from "expo-file-system"
import { atomicWrite } from "@/lib/fsAtomic"
import { SHARED_BASE_DIRECTORY_URI } from "@/lib/storageRoots"
import logger from "@/lib/logger"

// The files-at-once cap for the File Provider (iOS app group) and the Documents Provider (Android filesDir), beside
// auth.json: `{"maxConcurrentFiles": n}`, 0 for no cap. Plain JSON: the value is not secret, and the providers watch
// the file instead of opening the sealed auth.json. Without it (signed out) they run with 3.
export const TRANSFERS_FILE = new FileSystem.File(FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "transfers.json"))

// The cap a sidecar holds, or null when it is missing or says nothing usable.
export function parseTransfersFile(text: string): number | null {
	try {
		const parsed: unknown = JSON.parse(text)

		if (typeof parsed !== "object" || parsed === null || !("maxConcurrentFiles" in parsed)) {
			return null
		}

		const max = parsed.maxConcurrentFiles

		return typeof max === "number" && Number.isInteger(max) && max >= 0 ? max : null
	} catch {
		return null
	}
}

export class TransferSidecar {
	// The cap the file holds: undefined until read (once per process), null when missing or unusable.
	private written: number | null | undefined = undefined

	private readWritten(): number | null {
		if (this.written !== undefined) {
			return this.written
		}

		try {
			this.written = TRANSFERS_FILE.exists ? parseTransfersFile(TRANSFERS_FILE.textSync()) : null
		} catch (e) {
			logger.warn("transfer-sidecar", "transfers.json read failed", { error: e })

			this.written = null
		}

		return this.written
	}

	// Writes the cap unless the file already holds it. Never throws: a failed write is retried on the next call.
	public write(maxConcurrentFiles: number): void {
		if (this.readWritten() === maxConcurrentFiles) {
			return
		}

		try {
			atomicWrite(TRANSFERS_FILE, JSON.stringify({ maxConcurrentFiles }))

			this.written = maxConcurrentFiles
		} catch (e) {
			logger.error("transfer-sidecar", "transfers.json write failed", { error: e })

			this.written = undefined
		}
	}

	// Removes the file at logout, so the providers fall back to their default.
	public async clear(): Promise<void> {
		this.written = null

		if (TRANSFERS_FILE.exists) {
			TRANSFERS_FILE.delete()
		}
	}
}

const transferSidecar = new TransferSidecar()

export default transferSidecar

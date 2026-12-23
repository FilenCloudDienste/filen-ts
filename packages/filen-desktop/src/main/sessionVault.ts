import { type } from "arktype"
import { parseSessionBlob, sessionEnvelopeSchema } from "@filen/shared/session"
import { SESSION_BLOB_MAX_LENGTH, type SessionRead } from "../shared/channels.ts"
import { errorCode, type AtomicFile } from "./atomicFile.ts"
import { serialQueue } from "../shared/serial.ts"

// The shape check main does before storing what the renderer sent. Main never uses the keys; the web's resume is
// the real check.
export function isSessionBlob(value: unknown): value is string {
	if (typeof value !== "string" || value.length > SESSION_BLOB_MAX_LENGTH) {
		return false
	}

	try {
		return !(sessionEnvelopeSchema(JSON.parse(value)) instanceof type.errors)
	} catch {
		return false
	}
}

// The userId digits of a stored session blob, or null when it is not a session.
export function sessionUserId(blob: string): string | null {
	return parseSessionBlob(blob)?.userId.toString() ?? null
}

// Linux falls back to a hardcoded key when no keyring is recognised ("basic_text"), which protects nothing, so the
// session then stays in memory for this run (sign in each launch). Same when the OS offers no encryption at all.
export function vaultMode(platform: NodeJS.Platform, linuxBackend: string, encryptionAvailable: boolean): "encrypted" | "memory" {
	return encryptionAvailable && !(platform === "linux" && linuxBackend === "basic_text") ? "encrypted" : "memory"
}

export interface VaultCipher {
	encrypt(plain: string): Promise<Buffer>
	decrypt(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

// Resolves the cipher once and shares it; a failed probe is retried by the next call instead of being replayed for the
// rest of the run.
export function lazyCipher(probe: () => Promise<VaultCipher | null>): () => Promise<VaultCipher | null> {
	let resolved: Promise<VaultCipher | null> | null = null

	return () => {
		if (resolved === null) {
			const attempt = probe()

			resolved = attempt
			void attempt.catch(() => {
				if (resolved === attempt) {
					resolved = null
				}
			})
		}

		return resolved
	}
}

// Removes `file` only when it exists, is not `plain` (data that needs no key) and `cipher` cannot decrypt it (null: a
// run without secure storage, which decrypts nothing); a failed read or removal rejects.
export async function removeIfUndecryptable(
	file: AtomicFile,
	cipher: VaultCipher | null,
	plain: (data: Buffer) => boolean = () => false
): Promise<boolean> {
	const data = await file.read()

	if (data === null || plain(data)) {
		return false
	}

	const undecryptable =
		cipher === null ||
		(await cipher.decrypt(data).then(
			() => false,
			() => true
		))

	if (undecryptable) {
		await file.remove()
	}

	return undecryptable
}

export interface SessionVault {
	get(): Promise<SessionRead>
	set(blob: string): Promise<void>
	clear(): Promise<void>
	// Like get, but a session that still cannot be decrypted is removed and reads as absent. A failed file read keeps it.
	discardUnreadable(): Promise<SessionRead>
}

// `cipher` resolves once, lazily (safeStorage only works after app ready); null keeps the session in memory only, and
// a file an encrypted run left is never read or replaced then: it reads as unreadable (its keyring may come back) and
// goes only by a clear or a discard. Operations run one at a time so a clear can never land between a set's write and rename. The decrypted session is
// cached: it is read once per launch and changes only through this vault. Errors never carry the session.
export function createSessionVault(
	cipher: () => Promise<VaultCipher | null>,
	file: AtomicFile,
	warn: (message: string) => void
): SessionVault {
	const currentCipher = lazyCipher(cipher)
	// undefined: not read yet.
	let cached: string | null | undefined
	const serial = serialQueue()

	async function load(active: VaultCipher | null, discard: boolean): Promise<SessionRead> {
		let data: Buffer | null

		try {
			data = await file.read()
		} catch (error) {
			warn(`session vault unreadable: ${errorCode(error)}`)

			return { status: "unreadable" }
		}

		if (data === null) {
			cached = null

			return { status: "absent" }
		}

		if (active === null) {
			if (!discard) {
				warn("session vault: a session stored with secure storage is kept until it is available again")

				return { status: "unreadable" }
			}

			await file.remove()
			cached = null
			warn("session vault: removed the session stored with secure storage")

			return { status: "absent" }
		}

		let decrypted: { result: string; shouldReEncrypt: boolean }

		try {
			decrypted = await active.decrypt(data)
		} catch (error) {
			// Locked keychain, changed desktop environment or a damaged file: the file stays for a later retry.
			warn(`session vault could not be decrypted: ${errorCode(error)}`)

			if (!discard) {
				return { status: "unreadable" }
			}

			await file.remove()
			cached = null
			warn("session vault: removed the undecryptable session")

			return { status: "absent" }
		}

		// Decrypted but not a session: no retry can fix it, so it counts as absent. The next sign-in overwrites it.
		if (!isSessionBlob(decrypted.result)) {
			warn("session vault holds no valid session; ignoring it")
			cached = null

			return { status: "absent" }
		}

		cached = decrypted.result

		if (decrypted.shouldReEncrypt) {
			try {
				await file.write(await active.encrypt(decrypted.result))
			} catch (error) {
				warn(`session vault re-encryption failed: ${errorCode(error)}`)
			}
		}

		return { status: "present", blob: decrypted.result }
	}

	function read(discard: boolean): Promise<SessionRead> {
		return serial(async (): Promise<SessionRead> => {
			if (cached !== undefined) {
				return cached === null ? { status: "absent" } : { status: "present", blob: cached }
			}

			let active: VaultCipher | null

			try {
				active = await currentCipher()
			} catch (error) {
				warn(`session vault encryption unavailable: ${errorCode(error)}`)

				return { status: "unreadable" }
			}

			return load(active, discard)
		})
	}

	return {
		get: () => read(false),
		discardUnreadable: () => read(true),
		set: blob =>
			serial(async () => {
				const active = await currentCipher()

				// A file an encrypted run left stays for when its keyring is back.
				if (active === null) {
					cached = blob

					return
				}

				await file.write(await active.encrypt(blob))
				cached = blob
			}),
		clear: () =>
			serial(async () => {
				// Forgotten for this run even if the file cannot be removed; the web retries the clear on next boot.
				cached = null
				await file.remove()
			})
	}
}

export interface Revocation {
	// The page's read of the vault.
	get(): Promise<SessionRead>
	// The native host's clear, after the server rejected the session.
	clear(): Promise<void>
	// A page signed out or in: its wipe has run, or runs at its next boot.
	acknowledge(): void
}

// Remembers a revocation until a page acknowledges it: with no window (or a page not listening yet) nothing wiped what
// the page stored for that account, so the next page is told to. In memory only: a sign-out no sign-in followed deletes
// the browser profile at the next launch anyway.
export function createRevocation(vault: Pick<SessionVault, "get" | "clear">): Revocation {
	let unheard = false

	return {
		get: async () => {
			const read = await vault.get()

			return read.status === "absent" && unheard ? { ...read, revoked: true } : read
		},
		clear: async () => {
			// Already absent: a page signed this session out while the server refused it, and wipes on its own. Set before the
			// clear, so no page reads a plain absent first.
			if ((await vault.get()).status !== "absent") {
				unheard = true
			}

			await vault.clear()
		},
		acknowledge: () => {
			unheard = false
		}
	}
}

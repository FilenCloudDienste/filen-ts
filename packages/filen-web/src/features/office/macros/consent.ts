import { type } from "arktype"
import { parseEnvelope } from "@filen/shared/session"
import { kvDelete, kvDeletePrefix, kvGet, kvKeys, kvSetJson } from "@/lib/storage/adapter"
import { log } from "@/lib/log"

// Consent to enable a document's macros.
//
// - Remembered consent lives only in this account's kv under MACRO_CONSENT_KV_PREFIX + file uuid, bound to the SHA-256
//   of the project bytes. It is never written into the document and never synced, and logout's kv wipe removes it.
// - A stored digest that differs from the open project's deletes the entry: the file's project changed.
// - A file without a uuid (a local desktop file, another user's public-link file) can never be remembered: its consent
//   lasts for this open of the document only, and no kv row is written. Keying by digest alone is rejected, since one
//   approval would then trust every file carrying the same project.
// - After an app save the uuid rotates; consent moves to the new uuid only when the saved project's digest matches. A
//   remembered consent still moves when the document closes before that digest is known.
// - Consent enables, it never runs: this module only answers whether the document's macros may be offered.
//
// Every open document holds one MacroConsent. Revocation (the banner's [Disable], the settings page's Clear all) turns
// every open consent for that file off at once, in this tab and, through a BroadcastChannel, in the others; the UI
// subscribed to it removes the document's sandbox frame.

export const MACRO_CONSENT_KV_PREFIX = "office.macroConsent.v1."

// A lower-case SHA-256 hex digest, as the inspection reports it.
const DIGEST = /^[0-9a-f]{64}$/
// A Filen item uuid; anything else is treated as no uuid, so it never becomes part of a kv key.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const storedConsentSchema = type({
	"+": "reject",
	projectDigest: DIGEST,
	granted: "number.integer >= 0"
})

export type StoredMacroConsent = typeof storedConsentSchema.infer

// The uuid a consent may be remembered under, or null when the file has none (or something that is not one).
export function consentUuid(fileUuid: string | null | undefined): string | null {
	if (typeof fileUuid !== "string") {
		return null
	}

	const lower = fileUuid.toLowerCase()

	return UUID.test(lower) ? lower : null
}

function consentDigest(projectDigest: string | null | undefined): string | null {
	return typeof projectDigest === "string" && DIGEST.test(projectDigest) ? projectDigest : null
}

// A stored row as a consent, or null when it is unparseable or not one.
function decodeStoredConsent(raw: string): StoredMacroConsent | null {
	let parsed: unknown

	try {
		parsed = parseEnvelope(raw)
	} catch {
		return null
	}

	const stored = storedConsentSchema(parsed)

	return stored instanceof type.errors ? null : stored
}

export function macroConsentKey(fileUuid: string): string {
	return MACRO_CONSENT_KV_PREFIX + fileUuid
}

// Cross-tab revocation. A tab never hears its own posts. The sender already deleted the kv rows it knew of; a receiving
// tab turns its open documents of the file off and deletes the row again for each one that was remembered or had a
// remembering write in flight, since that write may have reached kv after the sender's delete. `forget` only says the
// file's row was deleted (an app save rotated or changed it): open documents stay enabled for this open, unremembered,
// and a remembering write of theirs still in flight deletes its own row once it lands.
const CHANNEL_NAME = "filen-macro-consent"
const channelMessageSchema = type({ "+": "reject", kind: "'revoke' | 'forget'", fileUuid: UUID }).or({
	"+": "reject",
	kind: "'clearAll'"
})

type ChannelMessage = typeof channelMessageSchema.infer

let channel: BroadcastChannel | null | undefined

function consentChannel(): BroadcastChannel | null {
	if (channel === undefined) {
		channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL_NAME)
		// Node's channel would otherwise hold a test process open.
		;(channel as { unref?: () => void } | null)?.unref?.()
		channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
			const message = channelMessageSchema(event.data)

			if (message instanceof type.errors) {
				return
			}

			if (message.kind === "forget") {
				forgetOpen(message.fileUuid)

				return
			}

			for (const uuid of revokeOpen(message.kind === "clearAll" ? null : message.fileUuid)) {
				kvDelete(macroConsentKey(uuid)).catch((error: unknown) => {
					log.warn("macros", "failed to forget a macro consent revoked in another tab", error)
				})
			}
		})
	}

	return channel
}

function post(message: ChannelMessage): void {
	try {
		consentChannel()?.postMessage(message)
	} catch (error) {
		log.warn("macros", "failed to post a macro consent revocation", error)
	}
}

// The open documents' consents in this tab, and closed ones whose remembering write is still in flight or whose move to a
// saved file is pending (so a revocation or a forget still reaches it).
const open = new Set<MacroConsent>()

// Turns off every open consent for the file (every one with null), memory only. Returns the uuids of those that were
// remembered or had a remembering write in flight, whose kv rows the caller may need to delete.
function revokeOpen(fileUuid: string | null): Set<string> {
	const persisted = new Set<string>()

	for (const consent of open) {
		if (fileUuid === null || consent.concerns(fileUuid)) {
			if (consent.remembered || consent.persisting) {
				for (const uuid of consent.uuids()) {
					persisted.add(uuid)
				}
			}

			consent.revokeInMemory()
		}
	}

	return persisted
}

// The file's kv row was deleted: open consents for it stay as they are in memory but are no longer remembered, and a
// remembering write of theirs in flight deletes its row once it lands.
function forgetOpen(fileUuid: string, except?: MacroConsent): void {
	for (const consent of open) {
		if (consent !== except && consent.concerns(fileUuid)) {
			consent.forgotten()
		}
	}
}

export class MacroConsent {
	private uuid: string | null
	private digest: string | null
	private on = false
	private stored = false
	// Remembering kv writes in flight (enable's, or a save's carry-over).
	private writes = 0
	// Bumped by every revocation, forget and uuid or digest change, so an answer from kv that arrives after one is
	// dropped and a remembering write that lands after one deletes its own row. Closing the document does not bump it:
	// a consent the user asked to remember stays remembered when the document closes mid-write.
	private generation = 0
	private closed = false
	// The uuid a save gave the file, while its saved project is not known yet.
	private movingTo: string | null = null
	// The uuid the consent is leaving, while its row is written under the new one.
	private movingFrom: string | null = null
	// Closed while it was on, remembered and moving: saved() still carries it over. Any revocation or forget ends it.
	private carrying = false
	private readonly listeners = new Set<() => void>()

	constructor(fileUuid: string | null | undefined, projectDigest: string | null | undefined) {
		this.uuid = consentUuid(fileUuid)
		this.digest = consentDigest(projectDigest)
	}

	get fileUuid(): string | null {
		return this.uuid
	}

	get projectDigest(): string | null {
		return this.digest
	}

	// Whether the document's macros may be offered. A stable boolean, usable as a useSyncExternalStore snapshot.
	get enabled(): boolean {
		return this.on
	}

	// Whether the consent is in kv (it outlives this open of the document).
	get remembered(): boolean {
		return this.stored
	}

	// Whether a remembering kv write is in flight, or follows once a closed document's saved project is known.
	get persisting(): boolean {
		return this.writes > 0 || this.carrying
	}

	// Whether the document closed with its remembered consent still to be moved to the saved file: saved() or
	// abandonSave() must follow.
	get awaitsSaved(): boolean {
		return this.carrying
	}

	// The file's uuid, and the other one of a move from or to it.
	uuids(): string[] {
		return [this.uuid, this.movingTo, this.movingFrom].filter(uuid => uuid !== null)
	}

	concerns(fileUuid: string): boolean {
		return this.uuids().includes(fileUuid)
	}

	// Whether the consent dialog may offer "remember for this file": only with a uuid and a digest to bind to.
	get canRemember(): boolean {
		return this.uuid !== null && this.digest !== null
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	getSnapshot = (): boolean => this.on

	private isLive(): boolean {
		return !this.closed && open.has(this)
	}

	// A closed consent leaves the open set once no remembering write is in flight or still to come.
	private release(): void {
		if (this.closed && !this.persisting) {
			open.delete(this)
		}
	}

	// A remembering write finished.
	private settled(): void {
		this.writes--
		this.release()
	}

	private set(on: boolean, stored: boolean): void {
		if (this.on === on && this.stored === stored) {
			return
		}

		this.on = on
		this.stored = stored

		for (const listener of [...this.listeners]) {
			listener()
		}
	}

	// Reads a remembered consent for this file. A stored digest that is not this project's, or a row that is not a
	// consent at all, deletes the entry (so Settings' count stays honest). Resolves whether macros are enabled.
	async load(): Promise<boolean> {
		const uuid = this.uuid
		const digest = this.digest

		if (uuid === null || digest === null || !this.isLive()) {
			return this.on
		}

		const generation = this.generation
		const key = macroConsentKey(uuid)
		const raw = await kvGet(key)

		if (raw === null) {
			return this.on
		}

		const stored = decodeStoredConsent(raw)

		if (stored === null || stored.projectDigest !== digest) {
			await kvDelete(key)

			return this.on
		}

		if (generation === this.generation && this.isLive()) {
			this.set(true, true)
		}

		return this.on
	}

	// The user consented. With `remember` (and a uuid and digest to bind to), the consent is also written to kv;
	// otherwise it lasts for this open of the document only and nothing is written. Resolves whether macros are enabled.
	async enable(remember: boolean): Promise<boolean> {
		if (this.digest === null || !this.isLive()) {
			return false
		}

		const uuid = this.uuid
		const digest = this.digest
		const generation = this.generation

		this.set(true, this.stored)

		if (!remember || uuid === null) {
			return true
		}

		this.writes++

		try {
			await kvSetJson(macroConsentKey(uuid), { projectDigest: digest, granted: Date.now() } satisfies StoredMacroConsent)
		} catch (error) {
			log.warn("macros", "failed to remember a macro consent", error)

			return this.on
		} finally {
			this.settled()
		}

		if (generation !== this.generation) {
			// While the write was in flight the consent was revoked, its row forgotten, or a save moved it to another uuid
			// or project (and carried it over itself where the digest matched): this row is stale either way.
			await kvDelete(macroConsentKey(uuid))

			return this.on
		}

		if (this.closed) {
			// Closed mid-write: the user asked to remember, so the row stays.
			return false
		}

		this.set(true, true)

		return true
	}

	// The banner's [Disable]: turns macros off at once and forgets the remembered consent, here and in every open
	// document of this file, in every tab.
	async disable(): Promise<void> {
		const uuid = this.uuid

		this.revokeInMemory()

		if (uuid === null) {
			return
		}

		revokeOpen(uuid)
		post({ kind: "revoke", fileUuid: uuid })
		await kvDelete(macroConsentKey(uuid))
	}

	revokeInMemory(): void {
		this.generation++
		this.carrying = false
		this.release()
		this.set(false, false)
	}

	forgotten(): void {
		this.generation++
		this.carrying = false
		this.release()
		this.set(this.on, false)
	}

	// An app save gave the file `fileUuid`, and its saved project is being read: saved() follows, or abandonSave().
	// Until then a revocation or a forget of either uuid reaches the consent, also once the document has closed.
	saving(fileUuid: string | null | undefined): void {
		this.movingTo = consentUuid(fileUuid)
	}

	// saved() will not follow (a newer save, another project, sign-out): nothing moves and no row is touched.
	abandonSave(): void {
		this.movingTo = null
		this.carrying = false
		this.release()
	}

	// After an app save: the file now has `fileUuid`, and its saved bytes carry a project with `projectDigest` (null when
	// they carry none, or it could not be read). Consent moves to the new uuid only on a digest match; otherwise it is
	// turned off and nothing carries over. The old uuid's entry is removed either way. Resolves whether macros stay
	// enabled. A document that closed meanwhile moves its remembered row all the same, and stays off.
	async saved(fileUuid: string | null | undefined, projectDigest: string | null | undefined): Promise<boolean> {
		const oldUuid = this.uuid
		const oldDigest = this.digest
		const newUuid = consentUuid(fileUuid)
		const newDigest = consentDigest(projectDigest)
		const wasOn = this.on || this.carrying
		// A remembering write still in flight counts: the user asked to remember, and that write's own row is now stale.
		const wasStored = this.stored || this.persisting
		const matches = newDigest !== null && newDigest === oldDigest

		this.movingTo = null
		this.carrying = false

		if (matches && newUuid === oldUuid) {
			// Nothing changed: the remembered row (or the write in flight) is still this file's and this project's.
			this.release()

			return this.on
		}

		this.uuid = newUuid
		this.digest = newDigest
		this.generation++

		const generation = this.generation

		if (!matches) {
			this.set(false, false)
		} else if (newUuid === null) {
			this.set(this.on, false)
		}

		const oldKey = oldUuid === null ? null : macroConsentKey(oldUuid)
		const newKey = newUuid === null ? null : macroConsentKey(newUuid)

		if (matches && wasOn && wasStored && newKey !== null) {
			this.writes++
			this.movingFrom = oldUuid

			let written = false

			try {
				await kvSetJson(newKey, { projectDigest: newDigest, granted: Date.now() } satisfies StoredMacroConsent)
				written = true
			} catch (error) {
				log.warn("macros", "failed to carry a macro consent over to the saved file", error)

				if (generation === this.generation) {
					this.set(this.on, false)
				}
			} finally {
				if (this.movingFrom === oldUuid) {
					this.movingFrom = null
				}

				this.settled()
			}

			if (generation !== this.generation) {
				await kvDelete(newKey)
			} else if (written && !this.closed) {
				this.set(this.on, true)
			}
		} else {
			this.release()
		}

		// On a mismatch the old row goes even when the uuid did not change: its digest no longer matches the file.
		if (oldUuid !== null && oldKey !== null && (!matches || oldKey !== newKey)) {
			forgetOpen(oldUuid, this)
			post({ kind: "forget", fileUuid: oldUuid })
			await kvDelete(oldKey)
		}

		return this.on
	}

	// The document closed: its in-memory consent ends with it. A remembering write in flight still lands (the user asked
	// to remember), as does the row of a remembered consent whose saved project is still being read; the consent stays
	// reachable by a revocation or a forget until then.
	dispose(): void {
		this.carrying = this.movingTo !== null && this.on && (this.stored || this.writes > 0)
		this.closed = true
		this.release()
		this.set(false, false)
		this.listeners.clear()
	}

	register(): this {
		consentChannel()
		open.add(this)

		return this
	}
}

// The consent of a document being opened. Call load() to pick up a remembered consent and dispose() on close.
export function openMacroConsent(fileUuid: string | null | undefined, projectDigest: string | null | undefined): MacroConsent {
	return new MacroConsent(fileUuid, projectDigest).register()
}

// The number of files with a remembered consent (Settings → Office → "Files with macros enabled").
export async function countMacroConsents(): Promise<number> {
	return (await kvKeys(MACRO_CONSENT_KV_PREFIX)).length
}

// Settings' Clear all: forgets every remembered consent and turns macros off in every open document, in every tab.
export async function clearAllMacroConsents(): Promise<void> {
	revokeOpen(null)
	post({ kind: "clearAll" })
	await kvDeletePrefix(MACRO_CONSENT_KV_PREFIX)
}

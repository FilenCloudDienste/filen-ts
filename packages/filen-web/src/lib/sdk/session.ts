import type { StringifiedClient } from "@filen/sdk-rs"
import { type } from "arktype"
import type { DesktopSessionVault } from "@filen/shared/desktop"
import { parseEnvelope, sessionSchema, stringifyEnvelope } from "@filen/shared/session"
import { sdkApi } from "@/lib/sdk/client"
import { kvGet, kvSetJson, kvDelete, kvHas } from "@/lib/storage/adapter"
import { desktopBridge } from "@/lib/desktop"
import { asErrorDTO } from "@/lib/sdk/errors"
import { log } from "@/lib/log"
import { writeSignedInHint } from "@/lib/signedInHint"
import { clearSessionEndedNote } from "@/lib/sessionEndedNote"
import { readSignOutPending, writeSignOutPending } from "@/lib/signOutPending"
import { recordSessionOwner, wipeOtherAccountData } from "@/lib/sdk/sessionOwner"

// The single kv key the persisted SDK session blob lives under in the browser. The blob is written via
// `kvSetJson` (envelope-serialized, bigint-safe — the StringifiedClient carries a bigint `userId`).
const SESSION_KV_KEY = "sdk.session.v1"

// Versioned channel carrying auth *events* only (never key material) so open tabs stay coherent.
const AUTH_CHANNEL = "filen.auth.v1"

// `byBoot`: a "logout" from the boot that redid a sign-out's wipes, not from the tab that signed out.
interface AuthMessage {
	kind: "login" | "logout"
	byBoot?: boolean
}

// A boot that could not finish a pending sign-out (its wipes failed) opened signed out and leaves the wipes here: boot.ts
// imports this module, so they cannot be imported back. Null otherwise.
let unfinishedSignOut: (() => Promise<boolean>) | null = null

export function deferPendingSignOut(finish: () => Promise<boolean>): void {
	unfinishedSignOut = finish
}

// The next sign-in redoes the sign-out's wipes before its session is written (they would clear it), then clears the
// flag even when a wipe still fails: left set, the next boot would wipe the new session or open signed out again, and
// a failing wipe must never block signing in.
async function finishSignOutBeforeSignIn(): Promise<void> {
	const finish = unfinishedSignOut

	if (finish === null) {
		return
	}

	unfinishedSignOut = null

	if (readSignOutPending() && !(await finish())) {
		log.warn("session", "signing in although the pending sign-out's wipes failed again")
		writeSignOutPending(false)
	}
}

// On desktop the session lives only in the shell's keychain-backed vault, never in web storage; the same envelope
// string crosses the bridge. The browser stores it PLAIN in kv, deliberately: a best-effort WebCrypto wrap buys no
// real protection (the unwrap key would have to live beside it), so XSS defense is the CSP, not a storage trick.
// The blob is secret-equivalent regardless — never log it, never put it in an error/trace. Every session write and
// delete goes through these two, so the splash's signed-in hint follows them here.
export async function persistSession(blob: StringifiedClient): Promise<void> {
	await finishSignOutBeforeSignIn()
	await wipeOtherAccountData(blob.userId)

	const vault = desktopBridge()?.session

	try {
		await (vault === undefined ? kvSetJson(SESSION_KV_KEY, blob) : vault.set(stringifyEnvelope(blob)))
	} finally {
		// Also for a session that could not be saved: the page goes on signed in and stores this account's data.
		await recordSessionOwner(blob.userId)
	}

	writeSignedInHint(true)
	clearSessionEndedNote()
}

export async function clearSession(): Promise<void> {
	writeSignedInHint(false)

	const vault = desktopBridge()?.session

	await (vault === undefined ? kvDelete(SESSION_KV_KEY) : vault.clear())
}

// A sign-out's kv wipe already removes the browser's session; the desktop vault needs its own clear.
export function clearSessionOutsideKv(): Promise<void> {
	return desktopBridge()?.session.clear() ?? Promise.resolve()
}

// The desktop vault holds a session it cannot read right now: a locked keychain, or a key that is gone for good.
export class SessionUnreadableError extends Error {
	constructor() {
		super("The saved sign-in could not be read")
		this.name = "SessionUnreadableError"
	}
}

// The desktop vault's session, null when none is stored.
async function readVault(vault: DesktopSessionVault): Promise<string | null> {
	const read = await vault.get()

	if (read.status === "unreadable") {
		throw new SessionUnreadableError()
	}

	return read.status === "present" ? read.blob : null
}

export async function hasPersistedSession(): Promise<boolean> {
	const vault = desktopBridge()?.session

	return vault === undefined ? kvHas(SESSION_KV_KEY) : (await readVault(vault)) !== null
}

// The user gave up on an unreadable desktop session: main keeps one that decrypts by now, and otherwise removes it
// with what its key encrypted. A resume afterwards either finds that session or none.
export async function discardUnreadableSession(): Promise<void> {
	await desktopBridge()?.session.discardUnreadable()
}

// An unparseable or invalid blob reads as no session (and is logged), like every other kv value.
function decodeSession(raw: string): StringifiedClient | null {
	let parsed: unknown

	try {
		parsed = parseEnvelope(raw)
	} catch {
		log.warn("session", "dropping unparseable persisted session")

		return null
	}

	const result = sessionSchema(parsed)

	if (result instanceof type.errors) {
		// Paths only, never values: the path list is all a report needs.
		log.warn("session", "dropping invalid persisted session", result.map(error => error.path.join(".")).join(", "))

		return null
	}

	return result
}

// The persisted session, validated; null when there is none or it is unusable. Rejects with SessionUnreadableError
// like resumeSession.
export async function readPersistedSession(): Promise<StringifiedClient | null> {
	const vault = desktopBridge()?.session
	const raw = await (vault === undefined ? kvGet(SESSION_KV_KEY) : readVault(vault))

	return raw === null ? null : decodeSession(raw)
}

// Read the persisted blob, validate it, and inject it into the worker. Returns false when there is
// no session, an unreadable one (decodeSession dropped it), or one the SDK rejects. Reconciles the
// signed-in hint either way, so a stale one corrects itself on the next boot. Rejects with SessionUnreadableError when
// the desktop vault holds a session it cannot read right now: boot shows the recovery screen and nothing is cleared.
export async function resumeSession(): Promise<boolean> {
	const blob = await readPersistedSession()

	if (blob === null) {
		writeSignedInHint(false)
		return false
	}
	try {
		await sdkApi.injectClient(blob)
		writeSignedInHint(true)
		// A session saved by a build that recorded no owner gets one here.
		await recordSessionOwner(blob.userId, { resumed: true })
		return true
	} catch (e) {
		// Schema-valid but the SDK rejected it (stale/tampered internal fields): drop it so the next
		// boot starts clean instead of re-failing on the same blob forever. Never boot-loop.
		log.warn("session", "persisted session rejected; clearing", asErrorDTO(e).label)
		await clearSession()
		return false
	}
}

// One shared channel per tab: a BroadcastChannel never receives its OWN posts, so the tab that
// triggered the event does not react to it (only other tabs do) — no self-reload loop.
let authChannel: BroadcastChannel | null = null

function authBroadcastChannel(): BroadcastChannel {
	authChannel ??= new BroadcastChannel(AUTH_CHANNEL)
	return authChannel
}

export function broadcastAuth(kind: AuthMessage["kind"], options: Pick<AuthMessage, "byBoot"> = {}): void {
	authBroadcastChannel().postMessage({ kind, ...options } satisfies AuthMessage)
}

export function onAuthBroadcast(handler: (message: AuthMessage) => void): () => void {
	const channel = authBroadcastChannel()
	const listener = (event: MessageEvent<AuthMessage>): void => {
		handler(event.data)
	}
	channel.addEventListener("message", listener)
	return () => {
		channel.removeEventListener("message", listener)
	}
}

import { beforeEach, describe, expect, it, vi } from "vitest"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import { runLogout, type LogoutDeps } from "@/lib/logout"
import { kvClear } from "@/lib/storage/adapter"
import { keepKeymapsAcrossWipe } from "@/lib/keymap/storage"
import { keepAnalyticsConsentAcrossWipe } from "@/lib/analytics"
import {
	MACRO_CONSENT_KV_PREFIX,
	clearAllMacroConsents,
	consentUuid,
	countMacroConsents,
	macroConsentKey,
	openMacroConsent
} from "@/features/office/macros/consent"

// The macro consent store, against the real kv adapter over a Map-backed fake
// storage leader (as adapter.test.ts).
const { fakeStore, fakeApi } = vi.hoisted(() => {
	const fakeStore = new Map<string, string>()
	const fakeApi = {
		open: () => Promise.resolve(undefined),
		kvGet: (key: string) => Promise.resolve(fakeStore.get(key) ?? null),
		kvSet: (key: string, value: string) => {
			fakeStore.set(key, value)

			return Promise.resolve()
		},
		kvDelete: (key: string) => {
			fakeStore.delete(key)

			return Promise.resolve()
		},
		kvKeys: (prefix: string) => Promise.resolve([...fakeStore.keys()].filter(k => k.startsWith(prefix))),
		kvEntries: (prefix: string) => Promise.resolve([...fakeStore.entries()].filter(([k]) => k.startsWith(prefix))),
		kvDeletePrefix: (prefix: string) => {
			for (const key of [...fakeStore.keys()]) {
				if (key.startsWith(prefix)) {
					fakeStore.delete(key)
				}
			}

			return Promise.resolve()
		},
		noteIndexClear: () => Promise.resolve(),
		wipe: () => {
			fakeStore.clear()

			return Promise.resolve()
		}
	}

	return { fakeStore, fakeApi }
})

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () => Promise.resolve({ role: "leader" as const, api: fakeApi })
}))

const UUID_A = "0f1e2d3c-4b5a-4968-8776-655443322110"
const UUID_B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const DIGEST_1 = "a".repeat(64)
const DIGEST_2 = "b".repeat(64)

function stored(uuid: string): unknown {
	const raw = fakeStore.get(macroConsentKey(uuid))

	return raw === undefined ? undefined : parseEnvelope(raw)
}

// Holds kvSet back until the returned function is called.
function holdWrites(): () => void {
	let land: () => void = () => undefined
	const write = new Promise<void>(resolve => {
		land = resolve
	})
	const kvSet = fakeApi.kvSet

	vi.spyOn(fakeApi, "kvSet").mockImplementation(async (key: string, value: string) => {
		await write

		return kvSet(key, value)
	})

	return land
}

// Posts a message as another tab would, resolving once every channel here has had it.
function fromOtherTab(message: unknown): Promise<void> {
	const tab = new BroadcastChannel("filen-macro-consent")
	const listener = new BroadcastChannel("filen-macro-consent")
	const delivered = new Promise<void>(resolve => {
		listener.addEventListener("message", () => {
			resolve()
		})
	})

	tab.postMessage(message)

	// One more task, so every other channel of this process has had the message too.
	return delivered
		.then(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
		.then(() => {
			tab.close()
			listener.close()
		})
}

function store(uuid: string, projectDigest: string): void {
	fakeStore.set(macroConsentKey(uuid), stringifyEnvelope({ projectDigest, granted: 1 }))
}

beforeEach(() => {
	fakeStore.clear()
	vi.restoreAllMocks()
})

describe("macro consent: keys", () => {
	it("uses a versioned per-file kv key", () => {
		expect(MACRO_CONSENT_KV_PREFIX).toBe("office.macroConsent.v1.")
		expect(macroConsentKey(UUID_A)).toBe(`office.macroConsent.v1.${UUID_A}`)
	})

	it("treats anything but a uuid as no uuid, so it never becomes part of a key", () => {
		expect(consentUuid(UUID_A.toUpperCase())).toBe(UUID_A)
		expect(consentUuid(null)).toBeNull()
		expect(consentUuid(undefined)).toBeNull()
		expect(consentUuid("")).toBeNull()
		expect(consentUuid("../x")).toBeNull()
		expect(consentUuid(`${UUID_A}.extra`)).toBeNull()
		expect(consentUuid("__proto__")).toBeNull()
	})
})

describe("macro consent: remember and digest invalidation", () => {
	it("starts disabled and stays so with nothing stored", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await expect(consent.load()).resolves.toBe(false)
		expect(consent.enabled).toBe(false)
		consent.dispose()
	})

	it("remembers a consent bound to the project digest and picks it up on the next open", async () => {
		const first = openMacroConsent(UUID_A, DIGEST_1)

		expect(first.canRemember).toBe(true)
		await expect(first.enable(true)).resolves.toBe(true)
		expect(first.remembered).toBe(true)
		expect(stored(UUID_A)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
		first.dispose()

		const second = openMacroConsent(UUID_A, DIGEST_1)

		await expect(second.load()).resolves.toBe(true)
		expect(second.remembered).toBe(true)
		second.dispose()
	})

	it("deletes the entry and stays disabled when the project digest changed", async () => {
		store(UUID_A, DIGEST_1)

		const consent = openMacroConsent(UUID_A, DIGEST_2)

		await expect(consent.load()).resolves.toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		consent.dispose()
	})

	it("ignores and deletes a malformed stored entry, so the count stays honest", async () => {
		fakeStore.set(macroConsentKey(UUID_A), stringifyEnvelope({ projectDigest: DIGEST_1, granted: 1, trusted: true }))
		fakeStore.set(macroConsentKey(UUID_B), "{not json")

		const a = openMacroConsent(UUID_A, DIGEST_1)
		const b = openMacroConsent(UUID_B, DIGEST_1)

		await expect(countMacroConsents()).resolves.toBe(2)
		await expect(a.load()).resolves.toBe(false)
		await expect(b.load()).resolves.toBe(false)
		await expect(countMacroConsents()).resolves.toBe(0)
		a.dispose()
		b.dispose()
	})

	it("without remember, enables for this open only and writes nothing", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await expect(consent.enable(false)).resolves.toBe(true)
		expect(consent.remembered).toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
		expect(consent.enabled).toBe(false)

		const reopened = openMacroConsent(UUID_A, DIGEST_1)

		await expect(reopened.load()).resolves.toBe(false)
		reopened.dispose()
	})

	it("never enables a document without a valid project digest", async () => {
		const consent = openMacroConsent(UUID_A, "not-a-digest")

		expect(consent.canRemember).toBe(false)
		await expect(consent.enable(true)).resolves.toBe(false)
		expect(consent.enabled).toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})
})

describe("macro consent: no uuid is session-only", () => {
	it("cannot be remembered and writes no kv row even when asked to", async () => {
		const set = vi.spyOn(fakeApi, "kvSet")
		const get = vi.spyOn(fakeApi, "kvGet")
		const consent = openMacroConsent(null, DIGEST_1)

		expect(consent.canRemember).toBe(false)
		await expect(consent.load()).resolves.toBe(false)
		await expect(consent.enable(true)).resolves.toBe(true)
		expect(consent.enabled).toBe(true)
		expect(consent.remembered).toBe(false)
		expect(set).not.toHaveBeenCalled()
		expect(get).not.toHaveBeenCalled()
		expect(fakeStore.size).toBe(0)

		await consent.disable()
		expect(consent.enabled).toBe(false)
		consent.dispose()
	})

	it("is never shared through the digest with another file that has no uuid", async () => {
		const first = openMacroConsent(null, DIGEST_1)

		await first.enable(true)

		const second = openMacroConsent(null, DIGEST_1)

		await expect(second.load()).resolves.toBe(false)
		first.dispose()
		second.dispose()
	})

	it("an invalid uuid is treated as none", async () => {
		const consent = openMacroConsent("office.macroConsent.v1.x", DIGEST_1)

		expect(consent.fileUuid).toBeNull()
		await consent.enable(true)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})
})

describe("macro consent: carry-over after a save", () => {
	it("moves a remembered consent to the new uuid on a digest match and deletes the old entry", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await expect(consent.saved(UUID_B, DIGEST_1)).resolves.toBe(true)
		expect(consent.fileUuid).toBe(UUID_B)
		expect(consent.remembered).toBe(true)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		expect(stored(UUID_B)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
		consent.dispose()
	})

	it("carries nothing over on a digest mismatch and turns macros off", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await expect(consent.saved(UUID_B, DIGEST_2)).resolves.toBe(false)
		expect(consent.enabled).toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})

	it("carries nothing over when the saved bytes have no readable project", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await expect(consent.saved(UUID_B, null)).resolves.toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})

	it("keeps a session-only consent in memory on a match without writing kv", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(false)
		await expect(consent.saved(UUID_B, DIGEST_1)).resolves.toBe(true)
		expect(consent.remembered).toBe(false)
		expect(fakeStore.size).toBe(0)
		await expect(consent.saved(UUID_A, DIGEST_2)).resolves.toBe(false)
		consent.dispose()
	})

	it("deletes the remembered row on a digest mismatch even when the uuid did not change", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await expect(consent.saved(UUID_A, DIGEST_2)).resolves.toBe(false)
		expect(consent.enabled).toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		await expect(countMacroConsents()).resolves.toBe(0)
		consent.dispose()
	})

	it("keeps the remembered row when the uuid and the digest are unchanged", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await expect(consent.saved(UUID_A, DIGEST_1)).resolves.toBe(true)
		expect(consent.remembered).toBe(true)
		expect(stored(UUID_A)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
		consent.dispose()
	})

	it("another open document of the old uuid stops reporting a remembered consent once its row is deleted", async () => {
		const saving = openMacroConsent(UUID_A, DIGEST_1)
		const other = openMacroConsent(UUID_A, DIGEST_1)

		await saving.enable(true)
		await other.load()
		expect(other.remembered).toBe(true)
		await saving.saved(UUID_B, DIGEST_2)
		expect(other.remembered).toBe(false)
		expect(other.enabled).toBe(true)
		saving.dispose()
		other.dispose()
	})

	it("a save during a remembering write carries the consent over and leaves no stale row", async () => {
		const land = holdWrites()
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)
		const saving = consent.saved(UUID_B, DIGEST_1)

		land()
		await pending
		await expect(saving).resolves.toBe(true)
		expect(consent.remembered).toBe(true)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		expect(stored(UUID_B)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
		consent.dispose()
	})

	it("does not enable a document that was disabled before the save", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await expect(consent.saved(UUID_B, DIGEST_1)).resolves.toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})
})

describe("macro consent: revocation", () => {
	it("[Disable] turns every open document of the file off and forgets the entry", async () => {
		const a = openMacroConsent(UUID_A, DIGEST_1)
		const b = openMacroConsent(UUID_A, DIGEST_1)
		const other = openMacroConsent(UUID_B, DIGEST_1)
		const listener = vi.fn()

		b.subscribe(listener)
		await a.enable(true)
		await b.load()
		await other.enable(false)
		await a.disable()
		expect(a.enabled).toBe(false)
		expect(b.enabled).toBe(false)
		expect(b.getSnapshot()).toBe(false)
		expect(listener).toHaveBeenCalled()
		expect(other.enabled).toBe(true)
		expect(fakeStore.size).toBe(0)
		a.dispose()
		b.dispose()
		other.dispose()
	})

	it("a revocation during a remembering write wins", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)

		consent.revokeInMemory()
		await expect(pending).resolves.toBe(false)
		expect(fakeStore.size).toBe(0)
		consent.dispose()
	})

	it("closing the document during a remembering write keeps the row the user asked for", async () => {
		const land = holdWrites()
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)

		consent.dispose()
		expect(consent.enabled).toBe(false)
		land()
		await expect(pending).resolves.toBe(false)
		expect(stored(UUID_A)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
	})

	it("a revocation still reaches a closed document's remembering write", async () => {
		const land = holdWrites()
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)

		consent.dispose()
		await clearAllMacroConsents()
		land()
		await pending
		await expect(countMacroConsents()).resolves.toBe(0)
	})

	it("a disposed document cannot be enabled", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		consent.dispose()
		await expect(consent.enable(true)).resolves.toBe(false)
		expect(fakeStore.size).toBe(0)
	})

	it("counts remembered files and Clear all removes every entry and turns open documents off", async () => {
		const a = openMacroConsent(UUID_A, DIGEST_1)
		const b = openMacroConsent(UUID_B, DIGEST_2)
		const session = openMacroConsent(null, DIGEST_1)

		await a.enable(true)
		await b.enable(true)
		await session.enable(false)
		fakeStore.set("other.row", stringifyEnvelope(1))
		await expect(countMacroConsents()).resolves.toBe(2)

		await clearAllMacroConsents()
		expect(a.enabled).toBe(false)
		expect(b.enabled).toBe(false)
		expect(session.enabled).toBe(false)
		await expect(countMacroConsents()).resolves.toBe(0)
		expect(fakeStore.has("other.row")).toBe(true)
		a.dispose()
		b.dispose()
		session.dispose()
	})
})

describe("macro consent: other tabs", () => {
	it("applies a revocation and a Clear all from another tab; ignores anything malformed", async () => {
		const a = openMacroConsent(UUID_A, DIGEST_1)
		const b = openMacroConsent(UUID_B, DIGEST_1)

		await a.enable(false)
		await b.enable(false)

		await fromOtherTab({ kind: "revoke", fileUuid: UUID_A, extra: 1 })
		await fromOtherTab({ kind: "revoke", fileUuid: "x" })
		expect(a.enabled).toBe(true)

		await fromOtherTab({ kind: "revoke", fileUuid: UUID_A })
		expect(a.enabled).toBe(false)
		expect(b.enabled).toBe(true)

		await fromOtherTab({ kind: "clearAll" })
		expect(b.enabled).toBe(false)
		a.dispose()
		b.dispose()
	})

	it("a revocation from another tab deletes a row this tab wrote after the sender's delete", async () => {
		const a = openMacroConsent(UUID_A, DIGEST_1)
		const b = openMacroConsent(UUID_B, DIGEST_1)

		// The sender's delete already ran; this tab's write then reached kv.
		await a.enable(true)
		await b.enable(true)
		expect(fakeStore.size).toBe(2)

		await fromOtherTab({ kind: "revoke", fileUuid: UUID_A })
		expect(a.enabled).toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_B))).toBe(true)

		await fromOtherTab({ kind: "clearAll" })
		expect(b.enabled).toBe(false)
		await expect(countMacroConsents()).resolves.toBe(0)
		a.dispose()
		b.dispose()
	})

	it("a revocation from another tab during a remembering write leaves no row", async () => {
		const land = holdWrites()
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)

		await fromOtherTab({ kind: "revoke", fileUuid: UUID_A })
		expect(consent.enabled).toBe(false)
		land()
		await expect(pending).resolves.toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		consent.dispose()
	})

	it("a forget from another tab keeps documents enabled but unremembered; a malformed one is ignored", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		await fromOtherTab({ kind: "forget", fileUuid: UUID_A, extra: 1 })
		expect(consent.remembered).toBe(true)
		await fromOtherTab({ kind: "forget", fileUuid: UUID_A })
		expect(consent.remembered).toBe(false)
		expect(consent.enabled).toBe(true)
		consent.dispose()
	})

	it("a forget from another tab during a remembering write leaves no row", async () => {
		const land = holdWrites()
		const consent = openMacroConsent(UUID_A, DIGEST_1)
		const pending = consent.enable(true)

		// The other tab saved the file and deleted row A before this tab's write landed.
		await fromOtherTab({ kind: "forget", fileUuid: UUID_A })
		land()
		await expect(pending).resolves.toBe(true)
		expect(consent.enabled).toBe(true)
		expect(consent.remembered).toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		await expect(countMacroConsents()).resolves.toBe(0)
		consent.dispose()
	})
})

describe("macro consent: a document closed before its saved project is known", () => {
	async function closedMidMove() {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		consent.saving(UUID_B)
		consent.dispose()
		expect(consent.enabled).toBe(false)
		expect(consent.awaitsSaved).toBe(true)

		return consent
	}

	it("moves the row on a digest match and stays off", async () => {
		const consent = await closedMidMove()

		await expect(consent.saved(UUID_B, DIGEST_1)).resolves.toBe(false)
		expect(consent.enabled).toBe(false)
		expect(consent.awaitsSaved).toBe(false)
		expect(consent.persisting).toBe(false)
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(false)
		expect(stored(UUID_B)).toEqual({ projectDigest: DIGEST_1, granted: expect.any(Number) as number })
	})

	it.each([DIGEST_2, null])("deletes the old row and writes none for %s", async digest => {
		const consent = await closedMidMove()

		await consent.saved(UUID_B, digest)
		expect(fakeStore.size).toBe(0)
		expect(consent.persisting).toBe(false)
	})

	it.each([UUID_A, UUID_B])("a [Disable] of either uuid wins (%s)", async uuid => {
		const consent = await closedMidMove()
		const reopened = openMacroConsent(uuid, DIGEST_1)

		await reopened.disable()
		expect(consent.awaitsSaved).toBe(false)
		await consent.saved(UUID_B, DIGEST_1)
		expect(fakeStore.size).toBe(0)
		reopened.dispose()
	})

	it.each([UUID_A, UUID_B])("a revocation or a forget from another tab wins (%s)", async uuid => {
		for (const kind of ["revoke", "forget"]) {
			const consent = await closedMidMove()

			await fromOtherTab({ kind, fileUuid: uuid })
			expect(consent.awaitsSaved).toBe(false)
			await consent.saved(UUID_B, DIGEST_1)
			expect(fakeStore.size).toBe(0)
		}
	})

	it("Clear all wins, also while the new row is being written", async () => {
		const before = await closedMidMove()

		await clearAllMacroConsents()
		await before.saved(UUID_B, DIGEST_1)
		expect(fakeStore.size).toBe(0)

		const during = await closedMidMove()
		const land = holdWrites()
		const saving = during.saved(UUID_B, DIGEST_1)

		await clearAllMacroConsents()
		land()
		await saving
		expect(fakeStore.size).toBe(0)
	})

	it("a revocation of the uuid being left wins while the new row is being written", async () => {
		const consent = await closedMidMove()
		const land = holdWrites()
		const saving = consent.saved(UUID_B, DIGEST_1)

		await fromOtherTab({ kind: "revoke", fileUuid: UUID_A })
		land()
		await saving
		expect(fakeStore.size).toBe(0)
	})

	it("abandoned, it touches no row", async () => {
		const consent = await closedMidMove()

		consent.abandonSave()
		expect(consent.awaitsSaved).toBe(false)
		expect([...fakeStore.keys()]).toEqual([macroConsentKey(UUID_A)])
	})

	it("keeps nothing pending for a consent that was off, not remembered or not moving", async () => {
		const off = openMacroConsent(UUID_A, DIGEST_1)
		const session = openMacroConsent(UUID_A, DIGEST_1)
		const still = openMacroConsent(UUID_A, DIGEST_1)

		off.saving(UUID_B)
		off.dispose()
		await session.enable(false)
		session.saving(UUID_B)
		session.dispose()
		await still.enable(true)
		still.dispose()

		for (const consent of [off, session, still]) {
			expect(consent.awaitsSaved).toBe(false)
		}
	})
})

describe("macro consent: logout", () => {
	it("sign-out's kv wipe removes every remembered consent", async () => {
		const consent = openMacroConsent(UUID_A, DIGEST_1)

		await consent.enable(true)
		consent.dispose()
		expect(fakeStore.has(macroConsentKey(UUID_A))).toBe(true)

		const noop = (): Promise<void> => Promise.resolve()
		const deps: LogoutDeps = {
			cancelQueries: noop,
			clearQueryCache: () => undefined,
			sdkLogout: noop,
			clearSession: noop,
			// The composition performLogout passes: the keymap and analytics keepers must not keep consent rows.
			kvClear: () => keepAnalyticsConsentAcrossWipe(() => keepKeymapsAcrossWipe(kvClear)),
			wipeThumbnails: noop,
			wipeServiceWorker: noop,
			wipeLegacyWeb: noop,
			wipesLanded: () => undefined,
			broadcast: () => undefined,
			reload: () => undefined
		}

		await runLogout(deps)
		await expect(countMacroConsents()).resolves.toBe(0)
		expect([...fakeStore.keys()].some(key => key.startsWith(MACRO_CONSENT_KV_PREFIX))).toBe(false)

		const reopened = openMacroConsent(UUID_A, DIGEST_1)

		await expect(reopened.load()).resolves.toBe(false)
		reopened.dispose()
	})
})

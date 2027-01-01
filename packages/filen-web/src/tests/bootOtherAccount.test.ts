import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StringifiedClient } from "@filen/sdk-rs"
import type { DesktopSessionRead } from "@filen/shared/desktop"

// A session can end without a sign-out (a desktop session discarded as unreadable, one the SDK rejects), which leaves
// the account's data on the device. The next sign-in wipes it when it is another account's, and keeps it when it is
// the same account's or nobody knows whose it is.
const { rows, vault, state, wipes, injectClient } = vi.hoisted(() => ({
	rows: { map: new Map<string, unknown>() },
	// null: a plain browser, whose session is a kv row.
	vault: { read: null as DesktopSessionRead | null, cleared: 0 },
	state: { kvClearFails: false },
	wipes: [] as string[],
	injectClient: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { boot: () => Promise.resolve({ ok: true, threads: 2 }), setClientConfig: () => Promise.resolve(), injectClient },
	threadCount: () => 2
}))
vi.mock("@/lib/storage/adapter", async () => {
	const { memoryKv } = await import("@/tests/support/memoryKv")
	const { stringifyEnvelope } = await import("@filen/shared/session")
	const memory = memoryKv()

	rows.map = memory.rows

	return {
		...memory.kv,
		storage: () => Promise.resolve({}),
		kvGet: (key: string) => Promise.resolve(memory.rows.has(key) ? stringifyEnvelope(memory.rows.get(key)) : null),
		kvHas: (key: string) => Promise.resolve(memory.rows.has(key)),
		kvClear: () => {
			if (state.kvClearFails) {
				return Promise.reject(new Error("storage busy"))
			}

			memory.rows.clear()
			wipes.push("kv")

			return Promise.resolve()
		}
	}
})
vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () =>
		vault.read === null
			? undefined
			: {
					session: {
						get: () => Promise.resolve(vault.read),
						set: (blob: string) => {
							vault.read = { status: "present", blob }

							return Promise.resolve()
						},
						clear: () => {
							vault.cleared++

							return Promise.resolve()
						},
						discardUnreadable: () => {
							vault.read = { status: "absent" }

							return Promise.resolve()
						}
					}
				}
}))
vi.mock("@/lib/storage/capability", () => ({ isOpfsApiAvailable: () => true }))
vi.mock("@/queries/client", () => ({ queryClient: {} }))
vi.mock("@/queries/persist", () => ({ restorePersistedQueries: () => Promise.resolve(), purgePersistedQueries: () => Promise.resolve() }))
vi.mock("@/queries/persistPatched", () => ({ keepPatchesOnDisk: () => undefined }))
vi.mock("@/queries/driveRoot", () => ({ warmDriveRootUuid: () => Promise.resolve() }))
vi.mock("@/features/shell/lib/wipeImageCaches", () => ({
	wipeImageCaches: () => {
		wipes.push("images")

		return Promise.resolve()
	}
}))
vi.mock("@/lib/sdk/searchCacheSweep", () => ({
	sweepSearchCaches: () => {
		wipes.push("searchCaches")

		return Promise.resolve()
	}
}))
vi.mock("@/features/drive/lib/saveDownload", () => ({
	wipeSwClient: (options?: { refuse?: boolean }) => {
		wipes.push(options?.refuse === false ? "serviceWorker" : "serviceWorker (refusing)")

		return Promise.resolve()
	}
}))
vi.mock("@/lib/legacyWebMigration", () => ({
	runLegacyWebMigration: () => Promise.resolve(false),
	wipeLegacyWebOnSignOut: () => {
		wipes.push("legacy")

		return Promise.resolve()
	}
}))

import { bootSdk, retrySessionResume } from "@/lib/sdk/boot"
import { persistSession } from "@/lib/sdk/session"
import { loadConversationIndex, useAssistantHistoryStore } from "@/features/assistant/store/conversationHistory"
import { historyMetaKey } from "@/features/assistant/store/history.logic"
import { useDirectoryTreeStore } from "@/features/drive/store/useDirectoryTreeStore"
import { historyRetention, retentionPreference } from "@/features/assistant/store/historyRetention"
import { keymapAccountKey } from "@/lib/keymap/storage"
import { readSignOutPending, writeSignOutPending } from "@/lib/signOutPending"
import { useBootStore } from "@/stores/boot"

const CONVERSATION = "11111111-1111-4111-8111-111111111111"
// Past Number.MAX_SAFE_INTEGER, one apart: equal as numbers.
const A = 9_007_199_254_740_993n
const B = 9_007_199_254_740_992n

function session(userId: bigint, email = "user@example.com"): StringifiedClient {
	return { email, userId, rootUuid: "root", authInfo: "auth", privateKey: "private", apiKey: "api", authVersion: 2 }
}

function storeConversation(): void {
	const now = Date.now()

	rows.map.set(historyMetaKey(CONVERSATION), {
		id: CONVERSATION,
		title: "Summary of a letter",
		createdAt: now,
		updatedAt: now,
		bytes: 10,
		rev: "22222222-2222-4222-8222-222222222222"
	})
}

async function listedConversations(): Promise<number> {
	useAssistantHistoryStore.setState({ conversations: null })
	await loadConversationIndex()

	return useAssistantHistoryStore.getState().conversations?.length ?? 0
}

beforeEach(() => {
	const store = new Map<string, string>()

	vi.stubGlobal("localStorage", {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
		removeItem: (key: string) => store.delete(key)
	})
	rows.map.clear()
	vault.read = null
	vault.cleared = 0
	state.kvClearFails = false
	wipes.length = 0
	injectClient.mockReset()
	injectClient.mockResolvedValue(undefined)
	useDirectoryTreeStore.setState({ open: {} })
	useBootStore.setState({ phase: "idle" })
})

describe("a sign-in after a session that ended without a sign-out", () => {
	// The session of `userId` ran on this device, left its data there, and can no longer be resumed.
	async function endedSession(userId: bigint): Promise<void> {
		vault.read = { status: "absent" }
		await persistSession(session(userId))
		storeConversation()
		vault.read = { status: "unreadable" }

		await bootSdk()
		expect(useBootStore.getState().phase).toBe("sessionUnreadable")
		await retrySessionResume(true)
		expect(useBootStore.getState().phase).toBe("ready")
	}

	it("wipes the data of another account before the new session is stored", async () => {
		await endedSession(A)
		rows.map.set(keymapAccountKey(String(A)), { overrides: {}, characterKeys: false })
		await persistSession(session(B))

		expect(await listedConversations()).toBe(0)
		expect(vault.read).toMatchObject({ status: "present" })
		expect(wipes.toSorted()).toEqual(["images", "kv", "searchCaches", "serviceWorker"])
		// The desktop vault's clear signs the shell out.
		expect(vault.cleared).toBe(0)
		// Kept by every wipe, keyed by account.
		expect(rows.map.has(keymapAccountKey(String(A)))).toBe(true)
	})

	it("keeps everything for the same account, under another email too", async () => {
		await endedSession(A)
		await persistSession(session(A, "renamed@example.com"))

		expect(await listedConversations()).toBe(1)
		expect(wipes).toEqual([])
	})

	it("keeps everything when no owner is recorded", async () => {
		storeConversation()
		await bootSdk()
		// The boot's own, for what a sign-out left.
		await vi.waitFor(() => {
			expect(wipes).toEqual(["searchCaches"])
		})
		wipes.length = 0
		await persistSession(session(B))

		expect(await listedConversations()).toBe(1)
		expect(wipes).toEqual([])
	})

	it("knows the owner of a session an earlier build stored, once it resumed", async () => {
		rows.map.set("sdk.session.v1", session(A))
		storeConversation()
		await bootSdk()

		// The next start: the SDK no longer takes the stored session.
		injectClient.mockRejectedValueOnce(new Error("rejected"))
		await bootSdk()
		expect(rows.map.has("sdk.session.v1")).toBe(false)
		await persistSession(session(B))

		expect(await listedConversations()).toBe(0)
		expect(rows.map.get("sdk.session.v1")).toEqual(session(B))
	})

	it("wipes once: the new account's data stays at its own next sign-in", async () => {
		await endedSession(A)
		await persistSession(session(B))
		storeConversation()
		wipes.length = 0
		await persistSession(session(B))

		expect(await listedConversations()).toBe(1)
		expect(wipes).toEqual([])
	})

	// Signing in navigates without a reload.
	it("drops what this page had read of the other account", async () => {
		rows.map.set("sdk.session.v1", session(A))
		rows.map.set("drive.treeOpen.v1", { "dir-a": "root" })
		await bootSdk()

		retentionPreference.set("off")

		expect(useDirectoryTreeStore.getState().open).toEqual({ "dir-a": "root" })
		await persistSession(session(B))

		expect(useDirectoryTreeStore.getState().open).toEqual({})
		expect(historyRetention()).toBe("forever")
	})

	it("signs in although the wipe fails", async () => {
		await endedSession(A)
		state.kvClearFails = true
		await expect(persistSession(session(B))).resolves.toBeUndefined()

		expect(vault.read).toMatchObject({ status: "present" })
	})

	it("leaves a pending sign-out's flag to the sign-out", async () => {
		await endedSession(A)
		writeSignOutPending(true)
		await persistSession(session(B))

		expect(readSignOutPending()).toBe(true)
		writeSignOutPending(false)
	})
})

// The tab that signs out wipes the rows while this one, which read the saved session just before, still injects it.
describe("a sign-out in another tab while this one resumes", () => {
	// Fresh modules: a page that saw a sign-out holds its writes for good.
	beforeEach(() => {
		vi.resetModules()
	})

	it.each([{ flag: "still set" }, { flag: "cleared again" }])("does not bring the owner back (flag $flag)", async ({ flag }) => {
		const boot = await import("@/lib/sdk/boot")
		const { persistSession: signIn } = await import("@/lib/sdk/session")
		const signOut = await import("@/lib/signOutPending")

		rows.map.set("sdk.session.v1", session(A))
		injectClient.mockImplementationOnce(() => {
			signOut.writeSignOutPending(true)
			rows.map.clear()

			if (flag === "cleared again") {
				// What the storage event does; node has no window.
				signOut.holdSignOutWrites()
				signOut.writeSignOutPending(false)
			}

			return Promise.resolve()
		})
		await boot.bootSdk()

		expect(injectClient).toHaveBeenCalledOnce()
		expect(rows.map.has("sdk.sessionOwner.v1")).toBe(false)

		// So the next start, signed out, removes what the sign-out's purge left.
		signOut.writeSignOutPending(false)
		wipes.length = 0
		await boot.bootSdk()
		await vi.waitFor(() => {
			expect(wipes).toEqual(["searchCaches"])
		})

		// A sign-in on a page that saw the sign-out still records whose data follows.
		await signIn(session(B))
		expect(rows.map.get("sdk.sessionOwner.v1")).toBe(String(B))
	})
})

import { vi, describe, it, expect, beforeEach } from "vitest"

const m = vi.hoisted(() => ({
	online: true,
	order: [] as string[],
	push: vi.fn(),
	back: vi.fn(),
	error: vi.fn(),
	notesGet: vi.fn(),
	notesFetch: vi.fn(),
	chatsGet: vi.fn(),
	chatsFetch: vi.fn(),
	getDirOptional: vi.fn(),
	refreshLabel: vi.fn(async () => undefined),
	runWithLoading: vi.fn(),
	unlocked: vi.fn(async () => undefined),
	inFront: true,
	foregroundListeners: new Set<() => void>(),
	dirs: new Map<string, unknown>(),
	items: new Map<string, unknown>(),
	cacheNewNormalDir: vi.fn()
}))

vi.mock("@tanstack/react-query", () => ({ onlineManager: { isOnline: () => m.online } }))
vi.mock("@/lib/router", () => ({ router: { push: m.push }, goBackIfPossible: m.back }))
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: { getDirOptional: m.getDirOptional, root: () => ({ uuid: "root" }) } }) }
}))
vi.mock("@/lib/alerts", () => ({ default: { error: m.error, normal: vi.fn() } }))
vi.mock("@/lib/cache", () => ({
	default: { uuidToAnyDriveItem: m.items, getNormalDir: (uuid: string) => m.dirs.get(uuid), cacheNewNormalDir: m.cacheNewNormalDir }
}))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: m.runWithLoading }))
vi.mock("@/lib/unlockedForeground", () => ({
	whenUnlockedForeground: m.unlocked,
	isUnlockedForeground: () => m.inFront,
	onUnlockedForegroundChange: (cb: () => void) => {
		m.foregroundListeners.add(cb)

		return () => m.foregroundListeners.delete(cb)
	}
}))
vi.mock("@/lib/decryption", () => ({
	noteDisplayTitle: (n: { title: string }) => n.title,
	chatDisplayName: (c: { name: string }) => c.name,
	driveItemDisplayName: (i: { data: { name: string } }) => i.data.name
}))
vi.mock("@/lib/sdkUnwrap", () => ({
	isTrashParent: (parent: { tag: string }) => parent.tag === "Trash",
	unwrapParentUuid: (parent: { tag: string; inner: [string] }) => (parent.tag === "Uuid" ? parent.inner[0] : null),
	unwrapDirMeta: (dir: unknown) => dir,
	unwrappedDirIntoDriveItem: (dir: unknown) => ({ type: "directory", data: dir })
}))
vi.mock("@/features/chats/queries/useChats.query", () => ({ chatsQueryGet: m.chatsGet, chatsQueryFetch: m.chatsFetch }))
vi.mock("@/features/notes/queries/useNotesQuery", () => ({ notesQueryGet: m.notesGet, notesQueryFetch: m.notesFetch }))
vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({ default: { refreshLabel: m.refreshLabel } }))

import { run } from "@filen/shared"
import { openHomeScreenTarget } from "@/features/homeScreen/homeScreenOpen"
import { TAP_TTL_MS, type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"
import useAppStore from "@/stores/useApp.store"

const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e"
const note: HomeScreenTarget = { kind: "note", uuid }
const chat: HomeScreenTarget = { kind: "chat", uuid }
const directory: HomeScreenTarget = { kind: "directory", uuid }
const leaveToTabs = vi.fn(async (_tab?: "drive") => true)
const under = (parent: string) => ({ tag: "Uuid", inner: [parent] })
const inTrash = { tag: "Trash", inner: ["root"] }
const parentUuid = "7c9e6679-7425-40de-944b-e07fc1f90ae7"

function open(target: HomeScreenTarget, expiresAt = Date.now() + TAP_TTL_MS): Promise<void> {
	return openHomeScreenTarget({ target, expiresAt, userId: 1n, leaveToTabs })
}

// The app is sent to the background (or locked), then, unless `back` is false, comes back unlocked.
function leaveApp(back = true): void {
	m.inFront = false

	for (const listener of m.foregroundListeners) {
		listener()
	}

	m.inFront = back
}

beforeEach(() => {
	vi.clearAllMocks()
	m.online = true
	m.dirs.clear()
	m.items.clear()
	m.notesGet.mockReturnValue([{ uuid, title: "Groceries" }])
	m.notesFetch.mockResolvedValue([{ uuid, title: "Groceries" }])
	m.chatsGet.mockReturnValue([{ uuid, name: "Team" }])
	m.chatsFetch.mockResolvedValue([{ uuid, name: "Team" }])
	m.getDirOptional.mockResolvedValue({ uuid, name: "Photos", parent: under("root") })
	m.runWithLoading.mockImplementation(run)
	m.unlocked.mockResolvedValue(undefined)
	m.inFront = true
	m.foregroundListeners.clear()
	leaveToTabs.mockResolvedValue(true)
	useAppStore.setState({ pathname: "/tabs/drive" })
	m.push.mockImplementation((pathname: string) => useAppStore.setState({ pathname }))
})

describe("openHomeScreenTarget", () => {
	it("opens a cached item over the tabs at once, without a spinner, and refreshes its label", async () => {
		m.notesFetch.mockReturnValue(new Promise(() => {}))

		void open(note)

		await vi.waitFor(() => expect(m.refreshLabel).toHaveBeenCalledWith(note, "Groceries"))
		expect(leaveToTabs).toHaveBeenCalledTimes(1)
		expect(m.push).toHaveBeenCalledWith(`/note/${uuid}`)
		expect(m.runWithLoading).not.toHaveBeenCalled()
	})

	it("does not open a second copy of what is already in front", async () => {
		useAppStore.setState({ pathname: `/note/${uuid}` })
		await open(note)

		expect(leaveToTabs).not.toHaveBeenCalled()
		expect(m.push).not.toHaveBeenCalled()
		expect(m.refreshLabel).toHaveBeenCalledTimes(1)
	})

	it("opens nothing when an open screen refuses to close", async () => {
		leaveToTabs.mockResolvedValue(false)
		m.notesFetch.mockResolvedValue([{ uuid, title: "Groceries (renamed)" }])
		await open(note)

		expect(m.push).not.toHaveBeenCalled()
		expect(m.refreshLabel).not.toHaveBeenCalled()
	})

	it("looks an uncached item up with a spinner, then opens it", async () => {
		m.notesGet.mockReturnValue(undefined)
		await open(note)

		expect(m.runWithLoading).toHaveBeenCalledTimes(1)
		expect(m.push).toHaveBeenCalledTimes(1)
		expect(m.error).not.toHaveBeenCalled()
	})

	it("says an uncached item is gone when the server does not have it", async () => {
		m.notesGet.mockReturnValue([])
		m.notesFetch.mockResolvedValue([])
		await open(note)

		expect(m.push).not.toHaveBeenCalled()
		expect(m.error).toHaveBeenCalledWith("home_screen_item_gone")
	})

	it.each([
		["chat", chat, 1],
		["directory", directory, 1],
		// The note screen closes itself: a second back would close what is under it.
		["note", note, 0]
	] as const)("closes a cached %s that turns out to be gone", async (_, target, backs) => {
		m.items.set(uuid, { type: "directory", data: { name: "Photos" } })
		m.dirs.set(uuid, { parent: under("root") })
		m.chatsFetch.mockResolvedValue([])
		m.notesFetch.mockResolvedValue([])
		m.getDirOptional.mockResolvedValue(undefined)
		await open(target)

		expect(m.push).toHaveBeenCalledTimes(1)
		expect(m.back).toHaveBeenCalledTimes(backs)
		expect(m.error).toHaveBeenCalledWith("home_screen_item_gone")
	})

	it("closes a cached directory found gone before its push has landed", async () => {
		m.items.set(uuid, { type: "directory", data: { name: "Photos" } })
		m.dirs.set(uuid, { parent: under("root") })
		m.getDirOptional.mockResolvedValue({ uuid, name: "Photos", parent: inTrash })
		// As in the app: the store learns the pathname a moment after the push.
		m.push.mockImplementation((pathname: string) => setTimeout(() => useAppStore.setState({ pathname }), 50))
		await open(directory)

		expect(m.back).toHaveBeenCalledTimes(1)
		expect(m.error).toHaveBeenCalledWith("home_screen_item_gone")
	})

	it("leaves the screen alone when the user already left the gone item", async () => {
		m.chatsFetch.mockImplementation(async () => {
			useAppStore.setState({ pathname: "/tabs/notes" })

			return []
		})
		await open(chat)

		expect(m.back).not.toHaveBeenCalled()
	})

	it("treats a trashed directory as gone", async () => {
		m.getDirOptional.mockResolvedValue({ uuid, name: "Photos", parent: inTrash })
		await open(directory)

		expect(m.push).not.toHaveBeenCalled()
		expect(m.error).toHaveBeenCalledWith("home_screen_item_gone")
	})

	it("treats a directory inside a trashed directory as gone", async () => {
		m.getDirOptional.mockImplementation(async (lookedUp: string) =>
			lookedUp === uuid ? { uuid, name: "Photos", parent: under(parentUuid) } : { uuid: parentUuid, parent: inTrash }
		)
		await open(directory)

		expect(m.getDirOptional).toHaveBeenCalledWith(parentUuid)
		expect(m.push).not.toHaveBeenCalled()
		expect(m.error).toHaveBeenCalledWith("home_screen_item_gone")
	})

	it.each([
		["a live directory", { uuid: parentUuid, parent: under("root") }],
		// Deleted while the child still resolves: undecidable, so not called gone.
		["nothing", undefined]
	])("opens a directory whose parent resolves to %s", async (_, parent) => {
		m.getDirOptional.mockImplementation(async (lookedUp: string) =>
			lookedUp === uuid ? { uuid, name: "Photos", parent: under(parentUuid) } : parent
		)
		await open(directory)

		expect(m.push).toHaveBeenCalledWith(`/tabs/drive/${uuid}`)
		expect(m.error).not.toHaveBeenCalled()
	})

	it("asks nothing more about a directory right under the root", async () => {
		await open(directory)

		expect(m.getDirOptional).toHaveBeenCalledTimes(1)
	})

	it("opens a cached directory of a folder shared out at once, offline too", async () => {
		m.online = false
		m.items.set(uuid, { type: "sharedDirectory", data: { name: "Photos" } })
		m.dirs.set(uuid, { parent: under("root") })
		await open(directory)

		expect(m.push).toHaveBeenCalledWith(`/tabs/drive/${uuid}`)
		expect(m.error).not.toHaveBeenCalled()
	})

	it("does not take a trashed directory from the cache", async () => {
		m.online = false
		m.items.set(uuid, { type: "directory", data: { name: "Photos" } })
		m.dirs.set(uuid, { parent: inTrash })
		await open(directory)

		expect(m.push).not.toHaveBeenCalled()
		expect(m.error).toHaveBeenCalledWith("home_screen_item_offline")
	})

	it("relabels a cached item with the name the server has now", async () => {
		m.chatsFetch.mockResolvedValue([{ uuid, name: "Team (renamed)" }])
		await open(chat)

		expect(m.refreshLabel.mock.calls).toEqual([
			[chat, "Team"],
			[chat, "Team (renamed)"]
		])
		expect(m.push).toHaveBeenCalledTimes(1)
	})

	it("drops a cached open the user tapped another shortcut during", async () => {
		let leave = (_: boolean) => {}

		useAppStore.setState({ pathname: "/drivePreview" })
		m.notesFetch.mockReturnValue(new Promise(() => {}))
		leaveToTabs.mockReturnValueOnce(new Promise(resolve => (leave = resolve)))

		void open(note)
		await vi.waitFor(() => expect(leaveToTabs).toHaveBeenCalledTimes(1))
		await open(chat)
		leave(true)
		await vi.waitFor(() => expect(m.unlocked).toHaveBeenCalledTimes(3))
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(m.push.mock.calls).toEqual([[`/chat/${uuid}`]])
	})

	it("seeds the directory it looked up, so the listing does not look it up again", async () => {
		await open(directory)

		expect(m.cacheNewNormalDir).toHaveBeenCalledTimes(1)
		expect(leaveToTabs).toHaveBeenCalledWith("drive")
		expect(m.push).toHaveBeenCalledWith(`/tabs/drive/${uuid}`)
	})

	it("opens a cached item offline and asks the server nothing", async () => {
		m.online = false
		await open(note)

		expect(m.push).toHaveBeenCalledTimes(1)
		expect(m.notesFetch).not.toHaveBeenCalled()
	})

	it("says an uncached item needs a connection offline", async () => {
		m.online = false
		m.notesGet.mockReturnValue(undefined)
		await open(note)

		expect(m.error).toHaveBeenCalledWith("home_screen_item_offline")
		expect(m.notesFetch).not.toHaveBeenCalled()
	})

	it("never calls an item gone because the lookup failed", async () => {
		m.notesGet.mockReturnValue(undefined)
		m.notesFetch.mockRejectedValue(new Error("network"))
		m.getDirOptional.mockRejectedValue(new Error("network"))
		// The query cache already reported this one.
		await open(note)
		expect(m.error).not.toHaveBeenCalled()

		await open(directory)
		expect(m.error).toHaveBeenCalledTimes(1)
		expect(m.error).not.toHaveBeenCalledWith("home_screen_item_gone")
	})

	it("drops a lookup the user tapped another shortcut during", async () => {
		let release = (_: unknown) => {}

		m.notesGet.mockReturnValue(undefined)
		m.notesFetch.mockReturnValue(new Promise(resolve => (release = resolve)))

		const first = open(note)

		await open(chat)
		release([{ uuid, title: "Groceries" }])
		await first

		expect(m.push.mock.calls).toEqual([[`/chat/${uuid}`]])
	})

	it("waits for the app to be unlocked before showing what a lookup found", async () => {
		let unlock = () => {}

		m.notesGet.mockReturnValue(undefined)
		m.unlocked.mockReturnValueOnce(new Promise(resolve => (unlock = () => resolve(undefined))))

		const opening = open(note)

		await vi.waitFor(() => expect(m.unlocked).toHaveBeenCalled())
		expect(m.push).not.toHaveBeenCalled()

		unlock()
		await opening
		expect(m.push).toHaveBeenCalledTimes(1)
	})

	describe("after the app was left during the open", () => {
		function openUncachedNote(expiresAt: number): { opening: Promise<void>; release: () => void } {
			let release = () => {}

			m.notesGet.mockReturnValue(undefined)
			m.notesFetch.mockReturnValue(new Promise(resolve => (release = () => resolve([{ uuid, title: "Groceries" }]))))

			return { opening: open(note, expiresAt), release: () => release() }
		}

		it("drops it once the tap's time has run out", async () => {
			const { opening, release } = openUncachedNote(Date.now() - 1)

			leaveApp()
			release()
			await opening

			expect(m.push).not.toHaveBeenCalled()
			expect(m.foregroundListeners.size).toBe(0)
		})

		it("says nothing about a gone item once the tap's time has run out", async () => {
			m.chatsFetch.mockResolvedValue([])
			leaveToTabs.mockImplementationOnce(async () => {
				leaveApp()

				return true
			})
			await open(chat, Date.now() - 1)

			expect(m.error).not.toHaveBeenCalled()
		})

		it("goes on within the tap's time", async () => {
			const { opening, release } = openUncachedNote(Date.now() + 1000)

			leaveApp()
			release()
			await opening

			expect(m.push).toHaveBeenCalledWith(`/note/${uuid}`)
		})
	})

	// Only an app that was left is held to the tap's time: a slow open the user stayed with was not abandoned.
	it("goes on after the tap's time while the app stays in front", async () => {
		await open(note, Date.now() - 1)

		expect(m.push).toHaveBeenCalledWith(`/note/${uuid}`)
	})
})

// @vitest-environment happy-dom

// The open note's answer to an edit made elsewhere (components/content onContentEditedRemotely): a clean
// editor takes the event's content without a request, and one being edited holds its sync until the user
// answers.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { EventEmitter } from "eventemitter3"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const { emitter, state, confirm3, refetch, contentUpdate, hold, release, settled, syncDebounced, getContent, editor, attachEditor, keptMine } =
	vi.hoisted(() => ({
		emitter: { current: null as EventEmitter | null },
		state: {
			inflight: {} as Record<string, { timestamp: number; content: string; note: unknown; baseContentHash?: string }[]>,
			cached: "old" as string | undefined,
			readSinceGap: false,
			peekedSinceReconnect: false,
			// What a push of this device that was never answered left in the cloud.
			unanswered: undefined as string | undefined,
			unlocked: Promise.resolve() as Promise<void>
		},
		getContent: vi.fn<() => Promise<string | undefined>>(),
		attachEditor: vi.fn(() => () => undefined),
		editor: {
			onValueChange: null as ((value: string) => Promise<void>) | null,
			onRendererDied: null as (() => void) | null,
			// The seed of every editor mounted, in order: the page reads its props once.
			seeds: [] as string[],
			retry: null as (() => void) | null
		},
		confirm3: vi.fn<() => Promise<"primary" | "destructive" | "cancel">>(),
		refetch: vi.fn<() => Promise<{ isError?: boolean; error?: unknown }>>(() => Promise.resolve({})),
		contentUpdate: vi.fn(),
		hold: vi.fn(),
		release: vi.fn(),
		settled: { current: Promise.resolve() },
		syncDebounced: vi.fn(),
		keptMine: vi.fn()
	}))

const { createNote, surfaces } = vi.hoisted(() => ({
	createNote: vi.fn(),
	// Every error and offline surface drawn, by icon.
	surfaces: [] as string[]
}))

vi.mock("@filen/sdk-rs", () => ({
	NoteType: {
		Text: "text",
		Md: "md",
		Code: "code",
		Rich: "rich",
		Checklist: "checklist"
	}
}))
vi.mock("react-native-reanimated", () => ({ FadeOut: {}, default: {} }))
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: unknown }) => children ?? null }))
vi.mock("@/components/ui/listEmpty", () => ({
	default: ({ action, icon }: { action?: unknown; icon: string }) => {
		surfaces.push(icon)

		return action ?? null
	}
}))
vi.mock("@/components/ui/button", () => ({
	default: ({ onPress }: { onPress: () => void }) => {
		editor.retry = onPress

		return null
	}
}))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: () => null }))
vi.mock("@/components/textEditor", async () => {
	const { useState } = await import("react")

	return {
		default: (props: { initialValue: string; onValueChange: (value: string) => Promise<void>; onRendererDied: () => void }) => {
			useState(() => editor.seeds.push(props.initialValue))
			editor.onValueChange = props.onValueChange
			editor.onRendererDied = props.onRendererDied

			return null
		}
	}
})
vi.mock("@/features/notes/components/content/checklist", () => ({ default: () => null }))
vi.mock("@/features/notes/utils", () => ({ noteTypeToEditorType: () => "text", noteCodeTitleExtension: () => null }))
vi.mock("@/features/notes/checklistView", () => ({ useChecklistHideCompleted: () => [false] }))
vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	default: () => ({ isFetching: false, isPending: false, isError: false, dataUpdatedAt: 1, refetch }),
	noteContentQueryGet: () => state.cached,
	noteContentQueryUpdate: contentUpdate,
	noteContentQueryCancel: () => undefined,
	noteContentQueryDataUpdatedAt: () => 1,
	isNoteContentUnreadable: () => false,
	noteContentQueryReadSinceSocketReconnect: () => state.readSinceGap
}))
vi.mock("@/lib/unlockedForeground", async () => {
	const real = await vi.importActual<typeof import("@/lib/unlockedForeground")>("@/lib/unlockedForeground")

	return {
		whenUnlockedForeground: () => state.unlocked,
		unlockedForegroundGate: { isOpen: () => true, whenOpen: () => state.unlocked },
		// The real toaster, waiting on this file's unlock instead of the app's.
		createUnlockedToaster: (show: (message: string) => void) => {
			const toaster = real.createUnlockedToaster(show)

			return {
				notify: (kind: string, message: string) => {
					void state.unlocked.then(() => toaster.notify(kind, message))
				},
				dispose: toaster.dispose
			}
		}
	}
})
vi.mock("@/features/notes/components/sync", () => ({
	sync: {
		flushToDisk: () => Promise.resolve(true),
		discardInflight: (uuid: string) => {
			const { [uuid]: _discarded, ...rest } = state.inflight

			state.inflight = rest

			return Promise.resolve(true)
		},
		syncDebounced,
		hold,
		attachEditor,
		peekedSince: () => state.peekedSinceReconnect,
		typedOnPush: (_uuid: string, _entry: unknown, hash: string) => state.unanswered !== undefined && hash === `h(${state.unanswered})`,
		keptMine
	}
}))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1 }) }))
vi.mock("@/features/notes/queries/useNotesQuery", () => ({ notesQueryGet: () => [] }))
vi.mock("@/features/notes/store/useNotesInflight.store", async () => {
	const { hasInflightEntries } = await vi.importActual<typeof import("@/features/notes/store/useNotesInflight.store")>(
		"@/features/notes/store/useNotesInflight.store"
	)
	const getState = () => ({
		inflightContent: state.inflight,
		setInflightContent: (updater: (prev: typeof state.inflight) => typeof state.inflight) => {
			state.inflight = updater(state.inflight)
		}
	})

	return {
		hasInflightEntries,
		useNoteHasInflight: (uuid: string) => hasInflightEntries(state.inflight as Parameters<typeof hasInflightEntries>[0], uuid),
		default: Object.assign((selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()), { getState })
	}
})
vi.mock("@/features/notes/store/useNotesOffline.store", () => ({
	default: { getState: () => ({ openContentView: () => undefined, closeContentView: () => undefined }) }
}))
vi.mock("@/lib/events", () => ({
	default: {
		subscribe: (name: string, listener: (payload: unknown) => void) => {
			emitter.current?.on(name, listener)

			return { remove: () => emitter.current?.off(name, listener) }
		}
	}
}))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/prompts", () => ({ default: { confirm3 } }))
vi.mock("@/features/notes/notes", () => ({ default: { create: createNote, getContent } }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({
	runWithLoading: async (fn: () => Promise<unknown>) => ({ success: true, data: await fn() })
}))
vi.mock("@/lib/decryption", () => ({ noteDisplayTitle: () => "" }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	hashNoteContent: (content: string) => `h(${content})`,
	conflictCopyStamp: () => "stamp"
}))

import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import Content from "@/features/notes/components/content"
import alerts from "@/lib/alerts"
import useSocketStore from "@/stores/useSocket.store"
import useAppStore from "@/stores/useApp.store"
import type { Note } from "@/types"

const note = { uuid: "n1", noteType: "text", title: "t", ownerId: 1, participants: [] } as unknown as Note

function edited(content: string | undefined): void {
	emitter.current?.emit("noteContentEdited", { noteUuid: "n1", contentEdited: {}, content })
}

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined
	const promise = new Promise<T>(r => {
		resolve = r
	})

	return { promise, resolve }
}

// A background (or a dropped connection) and the socket coming back.
function socketReconnected(): void {
	act(() => {
		useSocketStore.getState().setState("disconnected")
		useSocketStore.getState().setState("connected")
	})
}

async function flush(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

beforeEach(() => {
	emitter.current = new EventEmitter()
	state.inflight = {}
	state.cached = "old"
	state.readSinceGap = false
	state.peekedSinceReconnect = false
	state.unanswered = undefined
	state.unlocked = Promise.resolve()
	editor.seeds = []
	editor.retry = null
	surfaces.length = 0
	settled.current = Promise.resolve()
	vi.clearAllMocks()
	useSocketStore.setState({ state: "connected", connectedAt: 1 })
	useAppStore.setState({ biometricUnlocked: true })
	hold.mockImplementation(() => ({ settled: settled.current, release }))
	attachEditor.mockImplementation(() => () => undefined)
	render(createElement(Content, { note }))
})

afterEach(() => {
	cleanup()
	emitter.current = null
})

describe("a note edited elsewhere while open", () => {
	it("not being edited: takes the event's content at once, with no request", async () => {
		edited("theirs")
		await flush()

		expect(contentUpdate).toHaveBeenCalledWith({ params: { uuid: "n1" }, updater: "theirs" })
		expect(refetch).not.toHaveBeenCalled()
		expect(alerts.normal).toHaveBeenCalledWith("remote_change_updated")
	})

	it("not being edited, content undecryptable: re-reads it", async () => {
		edited(undefined)
		await flush()

		expect(contentUpdate).not.toHaveBeenCalled()
		expect(refetch).toHaveBeenCalledTimes(1)
	})

	it("being edited: holds the note's sync while asking, and releases it on the answer", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note }] }

		let answer: (value: "cancel") => void = () => undefined

		confirm3.mockReturnValue(new Promise(resolve => (answer = resolve)))

		edited("theirs")
		await flush()

		expect(hold).toHaveBeenCalledWith("n1")
		expect(release).not.toHaveBeenCalled()

		answer("cancel")
		await flush()

		expect(release).toHaveBeenCalledTimes(1)
	})

	it("Load theirs reloads only after a push already sent has landed", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note }] }

		let landed: () => void = () => undefined

		settled.current = new Promise(resolve => (landed = resolve))
		confirm3.mockResolvedValue("destructive")

		edited("theirs")
		await flush()

		expect(refetch).not.toHaveBeenCalled()
		expect(state.inflight["n1"]).toHaveLength(1)

		landed()
		await flush()

		expect(state.inflight["n1"]).toBeUndefined()
		expect(refetch).toHaveBeenCalledTimes(1)
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("Load theirs whose read fails says so instead of leaving the discarded text on screen", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note }] }
		confirm3.mockResolvedValue("destructive")
		refetch.mockResolvedValueOnce({ isError: true, error: new Error("offline") })

		edited("theirs")
		await flush()

		expect(state.inflight["n1"]).toBeUndefined()
		expect(surfaces).toContain("alert-circle-outline")
		expect(editor.seeds).toEqual(["old"])

		act(() => editor.retry?.())

		expect(refetch).toHaveBeenCalledTimes(2)
	})

	it("a clean note whose re-read fails is not announced as updated", async () => {
		refetch.mockResolvedValueOnce({ isError: true, error: new Error("offline") })

		edited(undefined)
		await flush()

		expect(refetch).toHaveBeenCalledTimes(1)
		expect(alerts.normal).not.toHaveBeenCalled()
	})

	it("Save mine as copy keeps the type the edits were written for, not the one the note was changed to", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note }] }
		confirm3.mockResolvedValue("primary")
		cleanup()
		render(createElement(Content, { note: { ...note, noteType: "checklist" } as unknown as Note }))

		edited("<ul></ul>")
		await flush()

		expect(createNote).toHaveBeenCalledWith(expect.objectContaining({ content: "mine", type: "text" }))
	})

	it("Keep mine rebases unsynced edits onto theirs, so their push raises no overwrite warning", async () => {
		state.inflight = {
			n1: [
				{ timestamp: 1, content: "mine 1", note, baseContentHash: "h(old)" },
				{ timestamp: 2, content: "mine 2", note, baseContentHash: "h(old)" }
			]
		}
		confirm3.mockResolvedValue("cancel")

		edited("theirs")
		await flush()

		expect(state.inflight["n1"]?.map(entry => entry.baseContentHash)).toEqual(["h(theirs)", "h(theirs)"])
		expect(state.inflight["n1"]?.map(entry => entry.content)).toEqual(["mine 1", "mine 2"])
		expect(keptMine).toHaveBeenCalledExactlyOnceWith("n1", "h(theirs)")
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("Keep mine over undecryptable content pushes unsynced edits unchecked", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		confirm3.mockResolvedValue("cancel")

		edited(undefined)
		await flush()

		expect(state.inflight["n1"]).toEqual([{ timestamp: 1, content: "mine", note }])
		expect(keptMine).toHaveBeenCalledExactlyOnceWith("n1", undefined)
	})

	it("edits already synced leave the editor clean: takes theirs with no prompt", async () => {
		await act(async () => {
			await editor.onValueChange?.("typed")
		})

		expect(state.inflight["n1"]).toHaveLength(1)

		// The push landed: sync pruned the outbox and wrote the pushed content into the cache.
		state.inflight = {}
		state.cached = "typed"

		edited("theirs")
		await flush()

		expect(confirm3).not.toHaveBeenCalled()
		expect(contentUpdate).toHaveBeenCalledWith({ params: { uuid: "n1" }, updater: "theirs" })
		expect(alerts.normal).toHaveBeenCalledWith("remote_change_updated")
	})

	it("a prompt queued behind Load theirs finds the editor clean: takes theirs, re-queuing nothing", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }

		const first = deferred<"destructive">()

		confirm3.mockReturnValueOnce(first.promise)

		edited("theirs 1")
		await flush()
		edited("theirs 2")
		await flush()

		first.resolve("destructive")
		await flush()
		await flush()

		expect(confirm3).toHaveBeenCalledTimes(1)
		expect(state.inflight["n1"]).toBeUndefined()
		expect(contentUpdate).toHaveBeenCalledWith({ params: { uuid: "n1" }, updater: "theirs 2" })
	})

	it("an edit superseded while it waited is never asked about: the newest one is", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }

		const first = deferred<"cancel">()

		confirm3.mockReturnValueOnce(first.promise).mockResolvedValueOnce("cancel")

		edited("theirs 1")
		await flush()
		edited("theirs 2")
		edited("theirs 3")
		await flush()

		first.resolve("cancel")
		await flush()
		await flush()

		expect(confirm3).toHaveBeenCalledTimes(2)
		expect(state.inflight["n1"]?.map(entry => entry.baseContentHash)).toEqual(["h(theirs 3)"])
	})

	it("after a socket gap, re-reads a clean note once and takes an edit made meanwhile", async () => {
		getContent.mockResolvedValue("theirs")

		socketReconnected()
		await flush()

		expect(getContent).toHaveBeenCalledTimes(1)
		expect(hold).toHaveBeenCalledWith("n1")
		expect(release).toHaveBeenCalledTimes(1)
		expect(contentUpdate).toHaveBeenCalledWith({ params: { uuid: "n1" }, updater: "theirs" })
		expect(alerts.normal).toHaveBeenCalledWith("remote_change_updated")
	})

	it("after a socket gap, an unchanged note is left alone", async () => {
		getContent.mockResolvedValue("old")

		socketReconnected()
		await flush()

		expect(getContent).toHaveBeenCalledTimes(1)
		expect(contentUpdate).not.toHaveBeenCalled()
		expect(alerts.normal).not.toHaveBeenCalled()
	})

	it("after a socket gap, asks when the note moved past the base of unsynced edits", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		getContent.mockResolvedValue("theirs")
		confirm3.mockResolvedValue("cancel")

		socketReconnected()
		await flush()

		expect(confirm3).toHaveBeenCalledTimes(1)
		expect(state.inflight["n1"]?.map(entry => entry.baseContentHash)).toEqual(["h(theirs)"])
	})

	it("after a socket gap, unsynced edits on an unchanged base are not asked about", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		getContent.mockResolvedValue("old")

		socketReconnected()
		await flush()

		expect(confirm3).not.toHaveBeenCalled()
	})

	it("after a socket gap, a push of this device that was never answered is not asked about", async () => {
		state.inflight = { n1: [{ timestamp: 2, content: "mine, more", note, baseContentHash: "h(old)" }] }
		state.unanswered = "mine"
		getContent.mockResolvedValue("mine")

		socketReconnected()
		await flush()

		expect(confirm3).not.toHaveBeenCalled()
		expect(state.inflight["n1"]?.map(entry => entry.baseContentHash)).toEqual(["h(old)"])
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("registers as the note's editor, so a pass hands it an edit found under unsynced edits", () => {
		expect(attachEditor).toHaveBeenCalledWith("n1")
	})

	it("asks only once the app is unlocked and in front, and toasts no earlier", async () => {
		let unlock: () => void = () => undefined

		state.unlocked = new Promise(resolve => (unlock = resolve))
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		confirm3.mockResolvedValue("cancel")

		edited("theirs")
		await flush()

		expect(hold).toHaveBeenCalledWith("n1")
		expect(confirm3).not.toHaveBeenCalled()

		unlock()
		await flush()

		expect(confirm3).toHaveBeenCalledTimes(1)
	})

	it("a clean note takes theirs at once and says so once unlocked", async () => {
		let unlock: () => void = () => undefined

		state.unlocked = new Promise(resolve => (unlock = resolve))

		edited("theirs")
		await flush()

		expect(contentUpdate).toHaveBeenCalledWith({ params: { uuid: "n1" }, updater: "theirs" })
		expect(alerts.normal).not.toHaveBeenCalled()

		unlock()
		await flush()

		expect(alerts.normal).toHaveBeenCalledWith("remote_change_updated")
	})

	it("never asks twice about content the unsynced edits were already kept over", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(theirs)" }] }

		edited("theirs")
		await flush()

		expect(confirm3).not.toHaveBeenCalled()
	})

	it("after a socket gap, reuses the content query's own read instead of reading again", async () => {
		state.readSinceGap = true

		socketReconnected()
		await flush()

		expect(getContent).not.toHaveBeenCalled()
		expect(hold).not.toHaveBeenCalled()
	})

	it("after a socket gap, reuses a pass's peek begun since the reconnect instead of reading again", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		state.peekedSinceReconnect = true

		socketReconnected()
		await flush()

		expect(getContent).not.toHaveBeenCalled()
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("a prompt waiting for the unlock is dropped when the editor closes meanwhile", async () => {
		let unlock: () => void = () => undefined

		state.unlocked = new Promise(resolve => (unlock = resolve))
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }

		edited("theirs")
		await flush()
		cleanup()
		unlock()
		await flush()

		expect(confirm3).not.toHaveBeenCalled()
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("asks through the unlock gate, so the prompt never shows over the lock while it waits its turn", async () => {
		state.inflight = { n1: [{ timestamp: 1, content: "mine", note, baseContentHash: "h(old)" }] }
		confirm3.mockResolvedValue("cancel")

		edited("theirs")
		await flush()

		expect(confirm3).toHaveBeenCalledWith(
			expect.objectContaining({ gate: expect.objectContaining({ isOpen: expect.any(Function), whenOpen: expect.any(Function) }) })
		)
	})
})

describe("a note whose editor WebView died", () => {
	it("starts a new editor on the newest text typed, not on the one it was opened with", async () => {
		await act(async () => {
			await editor.onValueChange?.("typed since")
		})

		act(() => editor.onRendererDied?.())

		expect(editor.seeds).toEqual(["old", "typed since"])
	})

	it("gives up when the renderer keeps dying, keeps the queued edit, and starts again on request", async () => {
		await act(async () => {
			await editor.onValueChange?.("typed since")
		})

		for (let death = 0; death < 4; death++) {
			act(() => editor.onRendererDied?.())
		}

		expect(editor.seeds).toHaveLength(4)
		expect(state.inflight["n1"]?.map(entry => entry.content)).toEqual(["typed since"])

		act(() => editor.retry?.())

		expect(editor.seeds).toHaveLength(5)
		expect(editor.seeds[4]).toBe("typed since")
	})
})

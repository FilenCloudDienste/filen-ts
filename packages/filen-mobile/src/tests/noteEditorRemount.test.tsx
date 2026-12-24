// @vitest-environment happy-dom

// When the open note's editor is remounted, and what it is mounted on: the real content query, inflight store
// and QueryClient, with the SDK read and the editors themselves stubbed.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { EventEmitter } from "eventemitter3"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const { sdk, editor, surfaces, emitter, confirm3, preferences } = vi.hoisted(() => ({
	sdk: { getNoteContent: vi.fn() },
	editor: {
		// Every editor mounted, in order, as `component:type:seed`.
		mounts: [] as string[],
		hideCompleted: undefined as boolean | undefined,
		onChange: null as ((value: string) => Promise<void>) | null
	},
	surfaces: { current: null as string | null, spinner: false, tryAgain: null as (() => void) | null },
	emitter: { current: null as EventEmitter | null },
	confirm3: vi.fn<() => Promise<"primary" | "destructive" | "cancel">>(),
	preferences: { online: true }
}))

vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: sdk }) },
	useStringifiedClient: () => ({ userId: 1 })
}))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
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
vi.mock("@/components/ui/listEmpty", async () => {
	const { useEffect } = await import("react")

	return {
		default: ({ icon, action }: { icon: string; action?: { props: { onPress: () => void } } }) => {
			useEffect(() => {
				surfaces.current = icon
				surfaces.tryAgain = action?.props.onPress ?? null

				return () => {
					surfaces.current = null
					surfaces.tryAgain = null
				}
			}, [icon, action])

			return null
		}
	}
})
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/animated", async () => {
	const { useEffect } = await import("react")

	return {
		AnimatedView: () => {
			useEffect(() => {
				surfaces.spinner = true

				return () => {
					surfaces.spinner = false
				}
			}, [])

			return null
		}
	}
})
vi.mock("@/components/textEditor", async () => {
	const { useState } = await import("react")

	return {
		default: (props: { initialValue: string; type: string; onValueChange: (value: string) => Promise<void> }) => {
			useState(() => editor.mounts.push(`editor:${props.type}:${props.initialValue}`))
			editor.onChange = props.onValueChange

			return null
		}
	}
})
vi.mock("@/features/notes/components/content/checklist", async () => {
	const { useState } = await import("react")

	return {
		default: (props: { initialValue: string; hideCompleted: boolean; onChange: (value: string) => Promise<void> }) => {
			useState(() => editor.mounts.push(`checklist:${props.initialValue}`))
			editor.hideCompleted = props.hideCompleted
			editor.onChange = props.onChange

			return null
		}
	}
})
vi.mock("@/features/notes/utils", () => ({ noteTypeToEditorType: (type: string) => type, noteCodeTitleExtension: () => null }))
vi.mock("@/features/notes/checklistView", () => ({ useChecklistHideCompleted: () => [true] }))
vi.mock("@/lib/unlockedForeground", () => ({
	whenUnlockedForeground: () => Promise.resolve(),
	unlockedForegroundGate: {},
	createUnlockedToaster: () => ({ notify: () => undefined, dispose: () => undefined })
}))
vi.mock("@/features/notes/components/sync", async () => {
	const { default: store } = await import("@/features/notes/store/useNotesInflight.store")

	return {
		sync: {
			flushToDisk: () => Promise.resolve(true),
			discardInflight: (uuid: string) => {
				store.getState().setInflightContent(prev => {
					const { [uuid]: _discarded, ...rest } = prev

					return rest
				})

				return Promise.resolve(true)
			},
			syncDebounced: () => undefined,
			hold: () => ({ settled: Promise.resolve(), release: () => undefined }),
			attachEditor: () => () => undefined,
			peekedSince: () => false,
			typedOnPush: () => false
		}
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
vi.mock("@/features/notes/notes", () => ({ default: {} }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/lib/decryption", () => ({ noteDisplayTitle: () => "" }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => preferences.online }))
vi.mock("@filen/shared", async () => ({ ...(await import("@/tests/mocks/filenShared")), conflictCopyStamp: () => "stamp" }))

import { act, cleanup, render } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import queryClient from "@/queries/client"
import Content from "@/features/notes/components/content"
import useNotesInflightStore from "@/features/notes/store/useNotesInflight.store"
import { notesQueryUpdate } from "@/features/notes/queries/useNotesQuery"
import {
	noteContentQueryDataUpdatedAt,
	noteContentQueryGet,
	noteContentQueryKey,
	noteContentQueryUpdate
} from "@/features/notes/queries/useNoteContent.query"
import type { Note, NoteHistory } from "@/types"

const params = { uuid: "n1" }

let read: { resolve: (body: string | undefined) => void; reject: (error: Error) => void }
let aborted = false

function noteOf(noteType: string): Note {
	return { uuid: "n1", noteType, title: "t", ownerId: 1, participants: [], editedTimestamp: 1n } as unknown as Note
}

function content(noteType: string, history?: { noteType: string; content: string }) {
	return createElement(
		QueryClientProvider,
		{ client: queryClient },
		createElement(Content, { note: noteOf(noteType), history: history as unknown as NoteHistory })
	)
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 10))
	})
}

async function open(noteType = "text") {
	const screen = render(content(noteType))

	await settle()

	return screen
}

async function type(value: string): Promise<void> {
	await act(async () => {
		await editor.onChange?.(value)
	})
}

async function readReturns(body: string | undefined): Promise<void> {
	read.resolve(body)
	await settle()
}

async function readFails(): Promise<void> {
	read.reject(new Error("offline"))
	await settle()
}

async function tapTryAgain(): Promise<void> {
	act(() => surfaces.tryAgain?.())
	await settle()
}

// components/sync after a push: the truth write with the stamp preserved, then the prune.
async function pushLands(): Promise<void> {
	const pushed = useNotesInflightStore.getState().inflightContent["n1"]?.[0]?.content ?? ""

	act(() => {
		noteContentQueryUpdate({ params, updater: pushed, dataUpdatedAt: noteContentQueryDataUpdatedAt(params) })
		useNotesInflightStore.getState().setInflightContent({})
	})
	await settle()
}

beforeEach(() => {
	editor.mounts = []
	editor.hideCompleted = undefined
	editor.onChange = null
	surfaces.current = null
	surfaces.spinner = false
	surfaces.tryAgain = null
	emitter.current = new EventEmitter()
	preferences.online = true
	aborted = false
	confirm3.mockReset()
	queryClient.clear()
	useNotesInflightStore.setState({ inflightContent: {} })
	notesQueryUpdate({ updater: [noteOf("text")] })
	queryClient.setQueryData(noteContentQueryKey(params), "body", { updatedAt: 1000 })
	sdk.getNoteContent.mockReset()
	sdk.getNoteContent.mockImplementation((_note: unknown, options?: { signal?: AbortSignal }) => {
		options?.signal?.addEventListener("abort", () => (aborted = true))

		return new Promise((resolve, reject) => (read = { resolve, reject }))
	})
})

afterEach(() => {
	cleanup()
	emitter.current = null
})

describe("a read finishing under the open editor", () => {
	it("bringing the same body: keeps the editor", async () => {
		await open()
		await readReturns("body")

		expect(noteContentQueryDataUpdatedAt(params)).toBeGreaterThan(1000)
		expect(editor.mounts).toEqual(["editor:text:body"])
	})

	it("bringing another body: repaints a clean note", async () => {
		await open()
		await readReturns("theirs")

		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:theirs"])
	})

	it("is dropped by the first change, which keeps the editor and the cached base", async () => {
		await open()
		await type("body typed")
		await readReturns("theirs")

		expect(aborted).toBe(true)
		expect(noteContentQueryGet(params)).toBe("body")
		expect(editor.mounts).toEqual(["editor:text:body"])

		await pushLands()

		expect(noteContentQueryGet(params)).toBe("body typed")
		expect(editor.mounts).toEqual(["editor:text:body"])
	})

	it("the re-read a remote edit asked for is not dropped by a change, nor repainted over it", async () => {
		await open()
		await readReturns("body")

		emitter.current?.emit("noteContentEdited", { noteUuid: "n1", content: undefined })
		await settle()
		await type("typed")
		await readReturns("theirs")

		expect(aborted).toBe(false)
		expect(noteContentQueryGet(params)).toBe("theirs")
		expect(editor.mounts).toEqual(["editor:text:body"])
	})

	it("the first body of a note never read, an empty one included: mounts an editor on it", async () => {
		queryClient.clear()
		notesQueryUpdate({ updater: [noteOf("checklist")] })

		await open("checklist")
		await readReturns("")

		expect(editor.mounts).toEqual(["checklist:", "checklist:"])
	})

	it("a body going back to the one the editor was mounted on, after an edit: repaints", async () => {
		await open()
		await readReturns("body")
		await type("typed")
		await pushLands()

		act(() => noteContentQueryUpdate({ params, updater: "body" }))
		await settle()

		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:body"])
	})
})

describe("unsynced edits from the last session, merged under the open editor", () => {
	const merge = async (body: string) => {
		act(() => {
			useNotesInflightStore.getState().setInflightContent({
				n1: [{ timestamp: 1, content: body, note: noteOf("text") }]
			})
		})
		await settle()
	}

	it("repaints it with them, and leaves it alone when the read lands after", async () => {
		await open()
		await merge("unsynced")

		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:unsynced"])

		await readReturns("body")
		await type("unsynced typed")
		await pushLands()

		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:unsynced"])
	})

	it("holding the text the editor already has: keeps it", async () => {
		await open()
		await merge("body")

		expect(editor.mounts).toEqual(["editor:text:body"])
	})
})

describe("a restored version", () => {
	it("written before the queued edits are discarded: repaints once they are", async () => {
		await open()
		await readReturns("body")
		await type("typed")

		act(() => noteContentQueryUpdate({ params, updater: "restored" }))
		await settle()

		expect(editor.mounts).toEqual(["editor:text:body"])

		act(() => useNotesInflightStore.getState().setInflightContent({}))
		await settle()

		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:restored"])
	})
})

describe("Load theirs", () => {
	it("repaints also when theirs is what the cache held all along", async () => {
		await open()
		await readReturns("body")
		await type("typed")
		confirm3.mockResolvedValue("destructive")

		emitter.current?.emit("noteContentEdited", { noteUuid: "n1", content: "theirs" })
		await settle()
		await readReturns("body")

		expect(sdk.getNoteContent).toHaveBeenCalledTimes(2)
		expect(aborted).toBe(false)
		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:body"])
	})

	it("failing to read them: the error page until a newer body arrives, not the discarded text", async () => {
		await open()
		await readReturns("body")
		await type("typed")
		confirm3.mockResolvedValue("destructive")

		emitter.current?.emit("noteContentEdited", { noteUuid: "n1", content: "theirs" })
		await settle()
		await readFails()

		expect(surfaces.current).toBe("alert-circle-outline")

		act(() => noteContentQueryUpdate({ params, updater: "theirs" }))
		await settle()

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:theirs"])
	})

	it("trying again after a failed read: the spinner while it runs, and the error page if that fails too", async () => {
		await open()
		await readReturns("body")
		await type("typed")
		confirm3.mockResolvedValue("destructive")

		emitter.current?.emit("noteContentEdited", { noteUuid: "n1", content: "theirs" })
		await settle()
		await readFails()
		await tapTryAgain()

		expect(surfaces.current).toBeNull()
		expect(surfaces.spinner).toBe(true)

		await readFails()

		expect(surfaces.current).toBe("alert-circle-outline")

		await tapTryAgain()
		await readReturns("theirs")

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:theirs"])
	})
})

describe("a failed read", () => {
	it("keeps the cached body on screen", async () => {
		await open()
		await readFails()

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body"])
	})

	it("with nothing to draw: the error page, and offline the unavailable one", async () => {
		queryClient.clear()
		notesQueryUpdate({ updater: [noteOf("text")] })

		const screen = await open()

		await readFails()

		expect(surfaces.current).toBe("alert-circle-outline")

		preferences.online = false
		screen.rerender(content("text"))

		expect(surfaces.current).toBe("cloud-offline-outline")
	})

	it("over a body that does not decrypt: never offers the older cached one for editing", async () => {
		await open()
		await readReturns(undefined)

		expect(surfaces.current).toBe("alert-circle-outline")
		expect(noteContentQueryGet(params)).toBe("body")
		// What the query cache puts in its banner.
		expect(queryClient.getQueryState(noteContentQueryKey(params))?.error?.message).toBe("cannot_decrypt_toast")

		await tapTryAgain()

		expect(surfaces.current).toBeNull()
		expect(surfaces.spinner).toBe(true)
		expect(editor.mounts).toEqual(["editor:text:body"])
	})

	it("after one that found a body that does not decrypt: still the error page, also once reopened, until a body is read", async () => {
		await open()
		await readReturns(undefined)
		await tapTryAgain()
		await readFails()

		expect(surfaces.current).toBe("alert-circle-outline")

		cleanup()
		await open()
		await readFails()

		expect(surfaces.current).toBe("alert-circle-outline")
		expect(editor.mounts).toEqual(["editor:text:body"])

		await tapTryAgain()
		await readReturns("body")

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:body"])

		// Readable again: a failed read is an ordinary one.
		cleanup()
		await open()
		act(() => void queryClient.refetchQueries({ queryKey: noteContentQueryKey(params) }))
		await settle()
		await readFails()

		expect(surfaces.current).toBeNull()
	})

	it("after a body that does not decrypt was replaced from this device: keeps the new body on screen", async () => {
		await open()
		await readReturns(undefined)

		// With the stamp preserved, as after a push.
		act(() => noteContentQueryUpdate({ params, updater: "pushed", dataUpdatedAt: noteContentQueryDataUpdatedAt(params) }))
		await settle()
		act(() => void queryClient.refetchQueries({ queryKey: noteContentQueryKey(params) }))
		await settle()
		await readFails()

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body", "editor:text:pushed"])
	})

	it("after a dropped read that found a body that does not decrypt: keeps the cached body on screen", async () => {
		await open()
		await type("typed")
		await pushLands()
		await readReturns(undefined)
		act(() => void queryClient.refetchQueries({ queryKey: noteContentQueryKey(params) }))
		await settle()
		await readFails()

		expect(surfaces.current).toBeNull()
		expect(editor.mounts).toEqual(["editor:text:body"])
	})
})

describe("the type an editor is shown as", () => {
	it("a history version keeps its own, with all of its checklist items", async () => {
		render(content("text", { noteType: "checklist", content: "<ul></ul>" }))

		expect(editor.mounts).toEqual(["checklist:<ul></ul>"])
		expect(editor.hideCompleted).toBe(false)

		cleanup()
		render(content("checklist", { noteType: "md", content: "# old" }))

		expect(editor.mounts).toEqual(["checklist:<ul></ul>", "editor:md:# old"])
	})

	it("the live checklist still hides completed items", async () => {
		await open("checklist")

		expect(editor.hideCompleted).toBe(true)
	})

	it("changed elsewhere under unsynced edits: applies only once the note is clean, on the newest text", async () => {
		const screen = await open()

		await type("typed")
		screen.rerender(content("rich"))
		await type("typed more")

		expect(editor.mounts).toEqual(["editor:text:body"])
		expect(useNotesInflightStore.getState().inflightContent["n1"]?.map(entry => entry.note.noteType)).toEqual(["text"])

		await pushLands()

		expect(editor.mounts).toEqual(["editor:text:body", "editor:rich:typed more"])
	})
})

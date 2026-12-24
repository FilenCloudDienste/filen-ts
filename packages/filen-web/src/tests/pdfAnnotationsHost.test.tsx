// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { PdfAttachmentInfo } from "@filen/office/core/pdfedit/annotations"
import { PdfEngineError } from "@filen/office/dom/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { annotationStoreOf, type PdfStampPlacement } from "@/features/pdf/annotations/annotationStore"
import { PdfAnnotationsHost } from "@/features/pdf/annotations/annotationsHost"
import type { PdfStampImage } from "@/features/pdf/annotations/stampImage"
import type { PdfEditPhase, PdfEditSwap } from "@/features/pdf/session/swap"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import "@/lib/i18n"

// What the annotation tools' host does beside the Comments panel: lets the temporary hand go, drops a stamp picture no
// longer wanted, and says when the attachments cannot be read.

const picture = vi.hoisted(() => ({
	prepare: vi.fn<(bytes: Uint8Array, name: string) => Promise<PdfStampImage>>(),
	error: vi.fn<(message: string) => void>()
}))

vi.mock("@/features/pdf/annotations/stampImage", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/pdf/annotations/stampImage")>()),
	prepareStampImage: picture.prepare
}))
vi.mock("sonner", () => ({ toast: { error: picture.error } }))
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 288, height: 600 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/office/lib/officeSettings", () => ({
	ensureAuthorName: () => Promise.resolve("Ann"),
	useOfficeSettings: () => ({ authorName: "Ann", authorInitials: null, autosave: true, loaded: true })
}))

const LOADING = "Reading attachments…"
const FAILED = "The attachments of this PDF could not be read."
const ATTACHMENT: PdfAttachmentInfo = { name: "a.txt", size: 1, source: { kind: "document", key: "a.txt" } }
const PLACE: PdfStampPlacement = { page: 0, at: [100, 100], box: [0, 0, 600, 800], source: "device" }

beforeEach(() => {
	// The device's file chooser never opens here: a test chooses the file itself.
	vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined)
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	picture.prepare.mockReset()
	picture.error.mockReset()
})

function editing(read: () => Promise<readonly PdfAttachmentInfo[]> = () => Promise.resolve([]), saving = false): PdfEditPhase {
	const session = {
		engine: { call: (op: string) => (op === "attachments" ? read() : Promise.resolve([])) },
		subscribe: () => () => undefined,
		getSnapshot: () => ({ document: {}, touched: [] })
	} as unknown as PdfEditSessionModel

	return { kind: "editing", session, saving } as unknown as PdfEditPhase
}

function host(first: PdfEditPhase) {
	const listeners = new Set<() => void>()
	let phase = first
	const swap = {
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: () => phase
	} as unknown as PdfEditSwap
	const edit = vi.fn()
	const finish = vi.fn()
	const context = fakeToolContext({ swap, edit, finish })
	const view = render(
		<PdfAnnotationsHost
			context={context}
			document={{} as never}
			active
			phone={false}
		/>
	)

	return {
		edit,
		finish,
		store: annotationStoreOf(swap),
		view,
		enter: (next: PdfEditPhase) => {
			act(() => {
				phase = next

				for (const listener of listeners) listener()
			})
		}
	}
}

describe("the temporary hand", () => {
	it.each([
		["Space is released outside the pages", () => fireEvent.keyUp(document.body, { code: "Space", key: " " })],
		["Space is released with ⌘ held", () => fireEvent.keyUp(document.body, { code: "Space", key: " ", metaKey: true })],
		["the window loses focus", () => fireEvent.blur(window)]
	])("ends when %s", (_name, release) => {
		const { store } = host({ kind: "view" })

		act(() => {
			store.setHand(true)
		})
		act(() => {
			release()
		})

		expect(store.getState().hand).toBe(false)
	})

	it("stays while another key is released", () => {
		const { store } = host({ kind: "view" })

		act(() => {
			store.setHand(true)
		})
		fireEvent.keyUp(document.body, { code: "KeyV", key: "v" })

		expect(store.getState().hand).toBe(true)
	})
})

describe("a stamp picture from this device", () => {
	// Clicks a place on the page and chooses a picture for it, whose preparing the test settles.
	async function choose(open: ReturnType<typeof host>) {
		const settle: { resolve: (image: PdfStampImage) => void; reject: (error: Error) => void } = {
			resolve: () => undefined,
			reject: () => undefined
		}

		picture.prepare.mockImplementationOnce(
			() =>
				new Promise((resolve, reject) => {
					settle.resolve = resolve
					settle.reject = reject
				})
		)
		act(() => {
			open.store.wantImage(PLACE)
		})

		const input = open.view.container.querySelector("input[accept]")

		if (input === null) throw new Error("no picture input")

		fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], "a.png")] } })
		await waitFor(() => {
			expect(picture.prepare).toHaveBeenCalledTimes(1)
		})

		return settle
	}

	it("is placed once prepared", async () => {
		const open = host(editing())
		const { resolve } = await choose(open)

		await act(async () => {
			resolve({ bytes: new Uint8Array([1]), width: 10, height: 10 })
			await Promise.resolve()
		})

		await waitFor(() => {
			expect(open.edit).toHaveBeenCalledTimes(1)
		})
		expect(open.finish).toHaveBeenCalledTimes(1)
	})

	it("is dropped when the viewer closes while it is prepared", async () => {
		const open = host(editing())
		const { resolve } = await choose(open)

		open.view.unmount()
		resolve({ bytes: new Uint8Array([1]), width: 10, height: 10 })
		await new Promise(done => setTimeout(done, 0))

		expect(open.edit).not.toHaveBeenCalled()
		expect(open.finish).not.toHaveBeenCalled()
	})

	it("is told when it cannot be read, and its place dropped", async () => {
		const open = host(editing())
		const { reject } = await choose(open)

		reject(new Error("not a picture"))

		await waitFor(() => {
			expect(picture.error).toHaveBeenCalledTimes(1)
		})
		expect(open.store.getState().imageWanted).toBeNull()
	})

	it("fails silently once another place was clicked, which stays", async () => {
		const open = host(editing())
		const { reject } = await choose(open)
		const newer = { ...PLACE, page: 1 }

		act(() => {
			open.store.wantImage(newer)
		})
		reject(new Error("not a picture"))
		await new Promise(done => setTimeout(done, 0))

		expect(picture.error).not.toHaveBeenCalled()
		expect(open.store.getState().imageWanted).toBe(newer)
	})
})

describe("the attachments dialog", () => {
	it.each(["failed", "poisoned", "reopenFailed"] as const)("says they cannot be read when the editor is %s", kind => {
		const { store, enter } = host({ kind: "starting" } as unknown as PdfEditPhase)

		act(() => {
			store.openAttachments(true)
		})
		expect(screen.getByText(LOADING)).toBeTruthy()

		enter({ kind })
		expect(screen.getByText(FAILED)).toBeTruthy()
		expect(screen.queryByText(LOADING)).toBeNull()

		// Trying again reads.
		enter({ kind: "starting" } as unknown as PdfEditPhase)
		expect(screen.getByText(LOADING)).toBeTruthy()
		expect(screen.queryByText(FAILED)).toBeNull()
	})

	it("says a failed read, and reads again when opened next", async () => {
		const read = vi.fn<() => Promise<readonly PdfAttachmentInfo[]>>(() => Promise.reject(new Error("damaged")))
		const { store } = host(editing(read))

		act(() => {
			store.openAttachments(true)
		})
		await screen.findByText(FAILED)

		read.mockImplementation(() => Promise.resolve([ATTACHMENT]))
		act(() => {
			store.openAttachments(false)
		})
		act(() => {
			store.openAttachments(true)
		})

		await screen.findByText("a.txt")
		expect(screen.queryByText(FAILED)).toBeNull()
		expect(read).toHaveBeenCalledTimes(2)
	})

	// What every read of an engine that is gone answers.
	const closed = () =>
		vi.fn(() => Promise.reject<readonly PdfAttachmentInfo[]>(new PdfEngineError("closed", "the engine was terminated")))

	it("keeps reading while a save replaces the editor, until the new one answers", async () => {
		const read = closed()
		const { store, enter } = host(editing(read, true))

		await act(async () => {
			store.openAttachments(true)
			await new Promise(done => setTimeout(done, 0))
		})
		expect(read).toHaveBeenCalledTimes(1)
		expect(screen.getByText(LOADING)).toBeTruthy()
		expect(screen.queryByText(FAILED)).toBeNull()

		enter(editing(() => Promise.resolve([ATTACHMENT]), true))
		await screen.findByText("a.txt")
	})

	it("says they cannot be read when the editor went without a save", async () => {
		const { store } = host(editing(closed()))

		act(() => {
			store.openAttachments(true)
		})

		await screen.findByText(FAILED)
		expect(screen.queryByText(LOADING)).toBeNull()
	})

	it("offers no removal of a file attachment written directly in its page, which no command can name", async () => {
		const attached = (name: string, id: number, inline?: number): PdfAttachmentInfo => ({
			name,
			size: 1,
			source: { kind: "annotation", ref: { page: 0, id }, ...(inline === undefined ? {} : { inline }) }
		})
		const { store } = host(editing(() => Promise.resolve([attached("a.txt", 7), attached("b.txt", 0, 0), attached("c.txt", 0, 1)])))

		act(() => {
			store.openAttachments(true)
		})
		await screen.findByText("c.txt")

		expect(screen.getAllByRole("button", { name: /^Download/ })).toHaveLength(3)
		expect(screen.getAllByRole("button", { name: /^Remove/ }).map(button => button.getAttribute("aria-label"))).toEqual([
			"Remove a.txt"
		])
	})

	it("keeps its list while it closes", async () => {
		// Closing lasts as long as the dialog's own animation.
		vi.spyOn(HTMLElement.prototype, "getAnimations").mockImplementation(() => [
			{ finished: new Promise(() => undefined), playState: "running", pending: false } as unknown as Animation
		])

		const { store } = host(editing(() => Promise.resolve([ATTACHMENT])))

		act(() => {
			store.openAttachments(true)
		})
		await screen.findByText("a.txt")
		act(() => {
			store.openAttachments(false)
		})

		expect(screen.getByText("a.txt")).toBeTruthy()
		expect(screen.queryByText(LOADING)).toBeNull()
	})
})

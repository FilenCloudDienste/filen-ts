import { describe, expect, it, vi } from "vitest"
import type { PdfCommandResult } from "@filen/office/core/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { applied, placeDrivePicture, postComment } from "@/features/pdf/annotations/annotationActions"
import { PdfAnnotationStore, type PdfComposing, type PdfStampPlacement } from "@/features/pdf/annotations/annotationStore"
import type { PdfStampImage } from "@/features/pdf/annotations/stampImage"
import type { DriveItem } from "@/features/drive/lib/item"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

const picture = vi.hoisted(() => ({ prepare: vi.fn<() => Promise<PdfStampImage>>() }))

vi.mock("@/features/pdf/annotations/stampImage", () => ({ prepareStampImage: picture.prepare }))
vi.mock("@/features/preview/lib/docxImages", () => ({ readDriveFileBytes: () => Promise.resolve(new Uint8Array([1])) }))

// What the editor does with a change: runs it on `session` (its rejection kept, as the host shows it), or drops it.
function contextThat(fate: { readonly session: PdfEditSessionModel } | "drops") {
	const changes: Promise<unknown>[] = []
	const context = fakeToolContext({
		edit: (change, dropped) => {
			if (fate === "drops") dropped?.()
			else changes.push(change(fate.session).catch((error: unknown) => error))
		}
	})

	return { context, changes }
}

function sessionAnswering(
	dispatch: PdfEditSessionModel["dispatch"],
	dispatchText: PdfEditSessionModel["dispatchText"] = vi.fn()
): PdfEditSessionModel {
	return { dispatch, dispatchText } as unknown as PdfEditSessionModel
}

const RESULT = { pages: [0], widgets: [] } as unknown as PdfCommandResult

function fakeStore(textBox = false) {
	return { compose: vi.fn(), selectRef: vi.fn(), mayBeTextBox: vi.fn(() => textBox) }
}

describe("applied", () => {
	it("answers true when the change applies", async () => {
		const { context } = contextThat({ session: sessionAnswering(vi.fn()) })

		expect(await applied(context, () => Promise.resolve(RESULT))).toBe(true)
	})

	it("answers false when the editor refuses the change, which still reaches the host", async () => {
		const { context, changes } = contextThat({ session: sessionAnswering(vi.fn()) })
		const refusal = new Error("refused")

		expect(await applied(context, () => Promise.reject(refusal))).toBe(false)
		expect(await Promise.all(changes)).toEqual([refusal])
	})

	it("answers false when the change is dropped", async () => {
		const { context } = contextThat("drops")
		const change = vi.fn(() => Promise.resolve(RESULT))

		expect(await applied(context, change)).toBe(false)
		expect(change).not.toHaveBeenCalled()
	})
})

describe("postComment", () => {
	const note: PdfComposing = { kind: "note", page: 2, at: [10, 20] }

	it("answers the new note's id, clears composing and selects it", async () => {
		const dispatch = vi.fn(() => Promise.resolve({ ...RESULT, created: { page: 2, id: 41 } }))
		const { context } = contextThat({ session: sessionAnswering(dispatch) })
		const store = fakeStore()

		expect(await postComment(context, store as unknown as PdfAnnotationStore, note, "hello", "Ann")).toBe("41")
		expect(dispatch).toHaveBeenCalledWith("annotations.note", { page: 2, at: [10, 20], text: "hello", author: "Ann" })
		expect(store.compose).toHaveBeenCalledWith(null)
		expect(store.selectRef).toHaveBeenCalledWith({ page: 2, id: 41 })
	})

	it("answers the commented annotation's id for a first note on it", async () => {
		const dispatch = vi.fn(() => Promise.resolve(RESULT))
		const { context } = contextThat({ session: sessionAnswering(dispatch) })
		const store = fakeStore()
		const comment: PdfComposing = { kind: "comment", ref: { page: 1, id: 7 } }

		expect(await postComment(context, store as unknown as PdfAnnotationStore, comment, "first", "Ann")).toBe("7")
		expect(dispatch).toHaveBeenCalledWith("annotations.text", { page: 1, id: 7, text: "first" })
		expect(store.compose).toHaveBeenCalledWith(null)
	})

	it("lays out a text box's new text first", async () => {
		const dispatch = vi.fn(() => Promise.resolve(RESULT))
		const dispatchText = vi.fn(() => Promise.resolve(RESULT))
		const { context } = contextThat({ session: sessionAnswering(dispatch, dispatchText) })
		const store = fakeStore(true)
		const comment: PdfComposing = { kind: "comment", ref: { page: 1, id: 7 } }

		expect(await postComment(context, store as unknown as PdfAnnotationStore, comment, "Привет", "Ann")).toBe("7")
		expect(dispatchText).toHaveBeenCalledWith("annotations.text", { page: 1, id: 7, text: "Привет" })
		expect(dispatch).not.toHaveBeenCalled()
	})

	it("answers null on refusal, composing cleared and nothing selected", async () => {
		const { context } = contextThat({ session: sessionAnswering(() => Promise.reject(new Error("refused"))) })
		const store = fakeStore()

		expect(await postComment(context, store as unknown as PdfAnnotationStore, note, "hello", "Ann")).toBeNull()
		expect(store.compose).toHaveBeenCalledWith(null)
		expect(store.selectRef).not.toHaveBeenCalled()
	})

	it("answers null when dropped and keeps the comment being written", async () => {
		const { context } = contextThat("drops")
		const store = fakeStore()

		expect(await postComment(context, store as unknown as PdfAnnotationStore, note, "hello", "Ann")).toBeNull()
		expect(store.compose).not.toHaveBeenCalled()
		expect(store.selectRef).not.toHaveBeenCalled()
	})
})

describe("placeDrivePicture", () => {
	const wanted: PdfStampPlacement = { page: 1, at: [100, 100], box: [0, 0, 600, 800], source: "filen" }
	const item = { type: "file", data: { uuid: "u", undecryptable: true } } as unknown as DriveItem
	const image = { bytes: new Uint8Array([1]), width: 10, height: 10 } as unknown as PdfStampImage

	// A picture picked in Filen for a clicked place, still being prepared.
	async function picked() {
		const dispatch = vi.fn<PdfEditSessionModel["dispatch"]>(() => Promise.resolve(RESULT))
		const finish = vi.fn()
		const context = { ...contextThat({ session: sessionAnswering(dispatch) }).context, finish }
		const store = new PdfAnnotationStore()
		const picker = new AbortController()
		let prepared: (image: PdfStampImage) => void = () => undefined

		picture.prepare.mockReset()
		picture.prepare.mockImplementation(
			() =>
				new Promise(resolve => {
					prepared = resolve
				})
		)
		store.wantImage(wanted)

		const placed = placeDrivePicture(context, store, wanted, item, picker.signal)

		await vi.waitFor(() => {
			expect(picture.prepare).toHaveBeenCalledTimes(1)
		})

		return {
			dispatch,
			finish,
			store,
			picker,
			placed,
			prepare: () => {
				prepared(image)
			}
		}
	}

	it("places the picture once, the picker closed before the author is asked", async () => {
		const { dispatch, finish, store, placed, prepare } = await picked()
		const waiting: unknown[] = []

		store.setAuthorAsk(() => {
			waiting.push(store.getState().imageWanted)

			return Promise.resolve("Ann")
		})
		prepare()
		await placed

		expect(waiting).toEqual([null])
		expect(dispatch).toHaveBeenCalledTimes(1)
		expect(dispatch).toHaveBeenCalledWith("annotations.image", expect.objectContaining({ page: 1, author: "Ann", image: image.bytes }))
		expect(finish).toHaveBeenCalledTimes(1)
	})

	it("places nothing when the picker closed while the picture was prepared", async () => {
		const { dispatch, finish, store, picker, placed, prepare } = await picked()

		picker.abort()
		store.wantImage(null)
		prepare()
		await placed

		expect(dispatch).not.toHaveBeenCalled()
		expect(finish).not.toHaveBeenCalled()
	})

	it("leaves a newer place waiting for its own picture", async () => {
		const { dispatch, store, placed, prepare } = await picked()
		const newer = { ...wanted, page: 2 }

		store.wantImage(newer)
		prepare()
		await placed

		expect(dispatch).not.toHaveBeenCalled()
		expect(store.getState().imageWanted).toBe(newer)
	})
})

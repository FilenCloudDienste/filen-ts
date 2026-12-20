import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PdfCommandResult } from "@filen/office/core/pdfedit"
import { PDF_ATTACHMENT_MAX_BYTES, PdfEngineError, XFDF_EMPTY, XFDF_INVALID } from "@filen/office/dom/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { placementToolKey } from "@/features/pdf/annotations/annotationTools.logic"
import type { PdfAnnotationStore } from "@/features/pdf/annotations/annotationStore"
import { attachToDocument, placeAttachment, removeAttachment } from "@/features/pdf/annotations/attachments"
import { exportComments, importComments, xfdfFileName } from "@/features/pdf/comments/xfdfExchange"
import { pickFile } from "@/features/pdf/pages/pagesSurface.logic"
import { ATTACH_FILE_TOOL, EXPORT_COMMENTS_TOOL, IMPORT_COMMENTS_TOOL } from "@/features/pdf/tools/comment.tool"
import { downloadBlob } from "@/lib/downloadBlob"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import { toast } from "sonner"

// Attaching files to a PDF (as its attachments or as a file attachment on a page), removing them, and the comments'
// XFDF export: each one editor command or read.

vi.mock("@/lib/downloadBlob", () => ({ downloadBlob: vi.fn() }))
vi.mock("@/features/pdf/pages/pagesSurface.logic", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/pdf/pages/pagesSurface.logic")>()),
	pickFile: vi.fn()
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))

const RESULT = { pages: [1], widgets: [], created: { page: 1, id: 7 } } as unknown as PdfCommandResult

function editing(session: Partial<PdfEditSessionModel>) {
	const changes: Promise<unknown>[] = []
	const edit = vi.fn((change: (live: PdfEditSessionModel) => Promise<unknown>) => {
		changes.push(change(session as PdfEditSessionModel))
	})
	const finish = vi.fn()
	const context = fakeToolContext({ edit, finish })

	return { context, changes, edit, finish }
}

function fakeStore(author: string | null = "Ann") {
	return {
		wantAttachment: vi.fn(),
		selectRef: vi.fn(),
		author: () => Promise.resolve(author)
	}
}

beforeEach(() => {
	vi.clearAllMocks()
})

describe("attaching files", () => {
	it("embeds a chosen file as a document attachment, its bytes moved to the engine", async () => {
		const dispatch = vi.fn(() => Promise.resolve(RESULT))
		const { context, changes } = editing({ dispatch })

		await attachToDocument(context, new File(["hello"], "notes.txt", { type: "text/plain", lastModified: 1000 }))
		await Promise.all(changes)

		expect(dispatch).toHaveBeenCalledWith(
			"annotations.attach",
			{ name: "notes.txt", mime: "text/plain", bytes: new TextEncoder().encode("hello"), modified: 1000 },
			undefined,
			[expect.any(ArrayBuffer)]
		)
	})

	it("places a file attachment where it was wanted and selects it", async () => {
		const dispatch = vi.fn(() => Promise.resolve(RESULT))
		const { context, changes, finish } = editing({ dispatch })
		const store = fakeStore()

		await placeAttachment(context, store as unknown as PdfAnnotationStore, { page: 1, at: [5, 6] }, new File(["x"], "a.bin"))
		await Promise.all(changes)

		expect(store.wantAttachment).toHaveBeenCalledWith(null)
		expect(dispatch).toHaveBeenCalledWith(
			"annotations.fileAttachment",
			expect.objectContaining({ page: 1, at: [5, 6], author: "Ann", name: "a.bin" }),
			undefined,
			[expect.any(ArrayBuffer)]
		)
		expect(store.selectRef).toHaveBeenCalledWith({ page: 1, id: 7 })
		expect(finish).toHaveBeenCalled()
	})

	it("refuses an empty or oversized file without asking the editor", async () => {
		const { context, edit } = editing({})
		const huge = new File(["x"], "big.bin")

		Object.defineProperty(huge, "size", { value: PDF_ATTACHMENT_MAX_BYTES + 1 })

		await attachToDocument(context, new File([], "empty.txt"))
		await attachToDocument(context, huge)

		expect(edit).not.toHaveBeenCalled()
		expect(toast.error).toHaveBeenCalledTimes(2)
	})

	it("does not place when the author is not given", async () => {
		const { context, edit } = editing({})

		await placeAttachment(context, fakeStore(null) as unknown as PdfAnnotationStore, { page: 0, at: [0, 0] }, new File(["x"], "a"))

		expect(edit).not.toHaveBeenCalled()
	})

	it("removes a document attachment by its key and a file attachment annotation by its ref", async () => {
		const dispatch = vi.fn(() => Promise.resolve(RESULT))
		const { context, changes } = editing({ dispatch })

		removeAttachment(context, { kind: "document", key: "a.txt" })
		removeAttachment(context, { kind: "annotation", ref: { page: 2, id: 9 } })
		await Promise.all(changes)

		expect(dispatch.mock.calls).toEqual([
			["annotations.detach", { key: "a.txt" }],
			["annotations.delete", { page: 2, id: 9 }]
		])
	})
})

describe("comments as XFDF", () => {
	it("names the file after the PDF", () => {
		expect(xfdfFileName("Report.PDF")).toBe("Report.xfdf")
		expect(xfdfFileName("notes")).toBe("notes.xfdf")
		expect(xfdfFileName(".pdf")).toBe("comments.xfdf")
	})

	it("exports the engine's XFDF as a download", async () => {
		const call = vi.fn(() => Promise.resolve("<xfdf/>"))
		const { context } = editing({ engine: { call } as unknown as PdfEditSessionModel["engine"] })

		await exportComments(context)

		expect(call).toHaveBeenCalledWith("exportXfdf", { href: "file.pdf" })
		expect(downloadBlob).toHaveBeenCalledWith("file.xfdf", expect.any(Blob))
	})

	it("tells when the export fails", async () => {
		const { context } = editing({ engine: { call: () => Promise.reject(new Error("no")) } as unknown as PdfEditSessionModel["engine"] })

		await exportComments(context)

		expect(downloadBlob).not.toHaveBeenCalled()
		expect(toast.error).toHaveBeenCalled()
	})

	function picking(file: File): void {
		vi.mocked(pickFile).mockImplementation((_accept, onPick) => {
			onPick(file)
		})
	}

	it("imports a chosen file's bytes, unread here and moved to the engine when no text needs laying out (UTF-16 too)", async () => {
		const bytes = new Uint8Array([0xff, 0xfe, 0x3c, 0, 0x78, 0])
		const dispatchText = vi.fn(() => Promise.resolve(RESULT))
		const { context, changes } = editing({ dispatchText })

		picking(new File([bytes], "c.xfdf"))
		importComments(context)
		await vi.waitFor(() => {
			expect(changes).toHaveLength(1)
		})
		await Promise.all(changes)

		expect(dispatchText).toHaveBeenCalledWith("annotations.importXfdf", { xfdf: bytes }, [expect.any(ArrayBuffer)])
		expect(toast.success).toHaveBeenCalled()
	})

	it("tells a file the engine finds no XFDF or no comments in, and leaves other failures to the host", async () => {
		const outcomes: [Error, ReturnType<typeof vi.fn>][] = [
			[new PdfEngineError("badRequest", XFDF_INVALID), vi.mocked(toast.error)],
			[new PdfEngineError("badRequest", XFDF_EMPTY), vi.mocked(toast.info)]
		]

		for (const [error, told] of outcomes) {
			vi.clearAllMocks()

			const { context, changes } = editing({ dispatchText: vi.fn(() => Promise.reject(error)) })

			picking(new File(["x"], "c.xfdf"))
			importComments(context)
			await vi.waitFor(() => {
				expect(changes).toHaveLength(1)
			})
			await expect(Promise.all(changes)).resolves.toEqual([null])
			expect(told).toHaveBeenCalledTimes(1)
		}

		const failed = new PdfEngineError("overBudget", "too big")
		const session = { dispatchText: vi.fn(() => Promise.reject(failed)) } as unknown as PdfEditSessionModel
		const settled: Promise<unknown>[] = []
		const edit = vi.fn((change: (live: PdfEditSessionModel) => Promise<unknown>) => {
			settled.push(
				change(session).then(
					() => null,
					(error: unknown) => error
				)
			)
		})

		picking(new File(["x"], "c.xfdf"))
		importComments(fakeToolContext({ edit }))
		await vi.waitFor(() => {
			expect(settled).toHaveLength(1)
		})
		await expect(Promise.all(settled)).resolves.toEqual([failed])
	})

	it("offers the tools with the commands they dispatch", () => {
		expect(ATTACH_FILE_TOOL.commands).toEqual(["annotations.fileAttachment"])
		expect(IMPORT_COMMENTS_TOOL.commands).toEqual(["annotations.importXfdf"])
		expect(EXPORT_COMMENTS_TOOL.run).toBeDefined()
		expect(placementToolKey("attach", null)).toBe("previewPdfAnnotToolAttachFile")
	})
})

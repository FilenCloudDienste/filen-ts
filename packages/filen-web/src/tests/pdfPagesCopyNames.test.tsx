// @vitest-environment jsdom

import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditSnapshot } from "@filen/office/react/pdfedit"
import { narrowItem } from "@/features/drive/lib/item"
import { PdfPagesController } from "@/features/pdf/pages/pagesController"
import { PdfExtractPanel, PdfReduceToolPanel, PdfSplitPanel } from "@/features/pdf/pages/pagesSurface"
import { PdfPagesSurfaceContext, type PdfPagesSurfaceValue } from "@/features/pdf/pages/pagesSurfaceContext"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { mockFileItem, mockSharedFile } from "@/tests/fixtures/sdk"

// The dialogs that make files of pages: the protection they ask for while the editor has not read the document yet, and
// the names they show. The Extract dialog's name preview reads the names beside the PDF from the tool host (the
// directory the copies are written to), for every kind of item: a shared file's are its own directory's, never the
// drive root's.

describe("the names the Extract dialog shows", () => {
	it("are free among the names the tool host reads for a shared file", async () => {
		const item = narrowItem(
			mockSharedFile({
				meta: {
					type: "decoded",
					data: { name: "shared.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 2_048n, key: "k", version: 2 }
				}
			})
		)
		const takenNames = vi.fn(() => Promise.resolve(new Set(["shared (page 1).pdf"])))
		const controller = new PdfPagesController()

		controller.sync(3)
		controller.select(new Set([0]))

		const surface = {
			controller,
			document: { numPages: 3 } as unknown as PdfDomDocument,
			engine: null,
			snapshot: null,
			item,
			policy: { editable: true, online: true, tools: null, poisoned: false },
			toolContext: { edit: () => undefined, host: { takenNames } } as unknown as PdfToolContext,
			viewRotation: 0,
			online: true,
			ranged: false
		} satisfies PdfPagesSurfaceValue

		expect(item.type).not.toBe("file")

		render(
			<PdfPagesSurfaceContext value={surface}>
				<PdfExtractPanel onClose={() => undefined} />
			</PdfPagesSurfaceContext>
		)

		await waitFor(() => {
			expect(screen.getByText(/shared \(page 1 2\)\.pdf/)).toBeTruthy()
		})
		expect(takenNames).toHaveBeenCalledTimes(1)
	})
})

describe("copies asked for before the editor has read the document", () => {
	const item = mockFileItem()

	function open(panel: (context: PdfToolContext) => ReactNode, method: string | null) {
		const controller = new PdfPagesController()
		const copies = vi.spyOn(controller, "makeCopies").mockResolvedValue(false)
		const draft = vi.spyOn(controller, "openDraft").mockResolvedValue(false)
		const reduce = vi.spyOn(controller, "reduceCopy").mockResolvedValue("failed")
		const edit = vi.fn()
		const toolContext = {
			edit,
			host: { takenNames: () => Promise.resolve(new Set()) }
		} as unknown as PdfToolContext

		controller.sync(3)
		controller.select(new Set([0]))

		render(
			<PdfPagesSurfaceContext
				value={{
					controller,
					document: { numPages: 3, getOutline: () => Promise.resolve(null) } as unknown as PdfDomDocument,
					engine: null,
					snapshot:
						method === null
							? null
							: ({
									state: { encryption: { method, access: "owner" }, signatures: { fields: [] } }
								} as unknown as PdfEditSnapshot),
					item,
					policy: { editable: true, online: true, tools: null, poisoned: false },
					toolContext,
					viewRotation: 0,
					online: true,
					ranged: false
				}}
			>
				{panel(toolContext)}
			</PdfPagesSurfaceContext>
		)

		return { copies, draft, reduce, edit }
	}

	const press = (name: string): void => {
		fireEvent.click(screen.getByRole("button", { name }))
	}
	const extract = (): ReactNode => <PdfExtractPanel onClose={() => undefined} />

	it("ask for the protection an encrypted PDF's copies have by default", () => {
		const { draft, edit } = open(extract, null)

		// Only to have the editor read the document: not a change of it.
		expect(edit).toHaveBeenCalledWith(expect.any(Function), undefined, "read")
		press("Extract")
		expect(draft).toHaveBeenCalledWith(expect.anything(), { protect: true, deletes: [] })
	})

	it("ask for it with one file per page too", () => {
		const { copies } = open(extract, null)

		fireEvent.click(screen.getByRole("switch", { name: "One file per page" }))
		press("Extract")
		expect(copies).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ protect: true }))
	})

	it("ask for it when splitting", () => {
		const { copies } = open(() => <PdfSplitPanel onClose={() => undefined} />, null)

		press("Split")
		expect(copies).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ protect: true }))
	})

	it("ask for it when reducing", () => {
		const { reduce } = open(
			context => (
				<PdfReduceToolPanel
					context={context}
					document={{} as never}
					active
					phone={false}
				/>
			),
			null
		)

		press("Save smaller copy")
		expect(reduce).toHaveBeenCalledWith("balanced", true, expect.anything())
	})

	it("ask for none once the PDF is known to have none", () => {
		const { draft } = open(extract, "None")

		press("Extract")
		expect(draft).toHaveBeenCalledWith(expect.anything(), { protect: false, deletes: [] })
	})
})

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render } from "@testing-library/react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxEditDocument } from "@/features/preview/components/docxEditDocument"
import { createDocxPageStore } from "@/features/preview/components/docxGoTo.logic"
import { PreviewDocumentContext } from "@/features/preview/lib/activeDocumentScope"
import { getActiveDocument } from "@/lib/activeDocument"
import { mockFileItem } from "@/tests/fixtures/sdk"

// Where the open Word document says the user is: the page in view, and no page where none shows.

const SELECTION = { selectedChars: () => 0, selectedText: () => "" }
const EDITOR = { subscribe: () => vi.fn() } as unknown as PagedEditor

async function frames(): Promise<void> {
	await act(async () => {
		await new Promise(resolve =>
			requestAnimationFrame(() => {
				resolve(undefined)
			})
		)
	})
}

afterEach(cleanup)

describe("DocxEditDocument", () => {
	it("gives the page in view, and none before the first page or while Mobile view shows", async () => {
		const pages = createDocxPageStore()
		const item = mockFileItem({ uuid: "aaaa-a-a-a" })
		const view = (reflow: boolean) => (
			<PreviewDocumentContext value={item}>
				<DocxEditDocument
					editor={EDITOR}
					pages={pages}
					selection={SELECTION}
					editable
					reflow={reflow}
				/>
			</PreviewDocumentContext>
		)
		const { rerender } = render(view(false))

		await frames()
		expect(getActiveDocument()?.position).toEqual({})

		act(() => {
			pages.setPage(2, 4)
		})
		await frames()
		expect(getActiveDocument()?.position).toEqual({ page: 3, pages: 4 })

		// The store keeps the page last shown.
		rerender(view(true))
		await frames()
		expect(getActiveDocument()?.position).toEqual({})
	})
})

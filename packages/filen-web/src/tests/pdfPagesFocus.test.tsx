// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import type { PdfCommandResult, PdfEditState } from "@filen/office/core/pdfedit"
import { deleteOrder } from "@filen/office/core/pdfedit/pageOrder"
import { MupdfPdfDocument, PdfEditSessionModel, usePdfEditSession, type PdfEditEngine } from "@filen/office/react/pdfedit"
import type { DriveItem } from "@/features/drive/lib/item"
import { PdfPagesController } from "@/features/pdf/pages/pagesController"
import { PdfOrganisePanel, PdfPagesNotices } from "@/features/pdf/pages/pagesSurface"
import { PdfPagesSurfaceContext } from "@/features/pdf/pages/pagesSurfaceContext"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { previewPdfPages } from "@/locales/en/previewPdf/pages"
import "@/lib/i18n"

// The Organise grid on a real editor session, its engine answering a moment later outside React's test batching: the
// session publishes the new page count before the page operation goes on, as in the app.

i18n.addResourceBundle("en", "preview", previewPdfPages, true, false)

const PAGE = { width: 595, height: 842, label: "" }

interface DispatchArgs {
	readonly command: string
	readonly args: { readonly pages: readonly number[] }
}

function organise(count: number) {
	let pageCount = count
	const drawn: number[] = []
	const state = () =>
		({
			pageCount,
			tagged: false,
			revision: count - pageCount,
			tools: { pages: null },
			restrictions: { owner: false },
			encryption: { method: "None" },
			signatures: { fields: [] }
		}) as unknown as PdfEditState
	const dispatch = async ({ command, args }: DispatchArgs): Promise<PdfCommandResult> => {
		await new Promise(resolve => setTimeout(resolve, 5))

		const from =
			command === "pages.delete"
				? deleteOrder(pageCount, args.pages)
				: Array.from({ length: pageCount }, (_, page) => (args.pages.includes(page) ? [page, -1] : [page])).flat()

		pageCount = from.length

		return { pages: from.flatMap((old, page) => (old === page ? [] : [page])), state: state(), widgets: [] }
	}
	const engine = {
		call: (op: string, args: unknown) =>
			op === "dispatch"
				? dispatch(args as DispatchArgs)
				: Promise.resolve(op === "pages" ? Array.from({ length: (args as { count: number }).count }, () => PAGE) : null),
		queued: (_op: string, args: { readonly page: number }) => {
			drawn.push(args.page)

			return {
				promise: Promise.resolve({ bitmap: { width: 144, height: 204, close: () => undefined } }),
				cancel: () => undefined
			}
		}
	} as unknown as PdfEditEngine
	const session = new PdfEditSessionModel(
		engine,
		MupdfPdfDocument.open(engine, {
			pageCount: count,
			tileSize: 1024,
			facts: { info: null, permissions: null, signatures: null, outline: null }
		}),
		state()
	)
	const controller = new PdfPagesController()

	controller.bind({
		t: i18n.t,
		edit: (change: (of: PdfEditSessionModel) => Promise<unknown>) => void change(session)
	} as never)

	function Organise() {
		const snapshot = usePdfEditSession(session)

		if (snapshot === null) return null

		return (
			<PdfPagesSurfaceContext
				value={{
					controller,
					document: snapshot.document,
					engine,
					snapshot,
					item: {} as DriveItem,
					policy: { editable: true, online: true, tools: snapshot.state.tools, poisoned: false },
					toolContext: {} as PdfToolContext,
					viewRotation: 0,
					online: true,
					ranged: false
				}}
			>
				<PdfPagesNotices />
				<PdfOrganisePanel onClose={() => undefined} />
			</PdfPagesSurfaceContext>
		)
	}

	render(<Organise />)

	return {
		controller,
		drawn,
		option: (page: number, of: number) => screen.getByRole("option", { name: `Page ${String(page)} of ${String(of)}` })
	}
}

const later = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 40))

describe("page changes in the Organise grid", () => {
	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900)
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	// The grid with page `page` (1-based) of eight focused and every thumbnail drawn.
	async function focused(page: number) {
		const grid = organise(8)

		act(() => {
			grid.controller.choose(page - 1)
		})
		// From here on React renders on its own, as in the app.
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false)
		await later()
		grid.option(page, 8).focus()
		grid.drawn.length = 0

		return { ...grid, ids: grid.controller.getSnapshot().ids }
	}

	it("keep the focus, the other pages' ids and the thumbnails before a deleted page", async () => {
		const { controller, drawn, option, ids } = await focused(5)

		fireEvent.keyDown(option(5, 8), { key: "Delete" })
		await later()
		expect(controller.getSnapshot().ids).toEqual(ids.filter((_, index) => index !== 4))
		expect(document.activeElement).toBe(option(5, 7))
		expect(Math.min(...drawn)).toBe(4)

		// The next Delete still reaches the pages.
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Delete" })
		await waitFor(() => {
			expect(within(screen.getByRole("listbox", { name: "Pages" })).getAllByRole("option")).toHaveLength(6)
		})
		expect(controller.getSnapshot().ids).toEqual(ids.filter((_, index) => index !== 4 && index !== 5))
	})

	it("keep the focus and the other pages' ids around a duplicated page", async () => {
		const { controller, drawn, option, ids } = await focused(3)

		controller.duplicate([2])
		await later()

		const next = controller.getSnapshot().ids

		expect(next.filter((_, index) => index !== 3)).toEqual(ids)
		expect(ids).not.toContain(next[3])
		expect(document.activeElement).toBe(option(3, 9))
		expect(Math.min(...drawn)).toBe(3)
	})
})

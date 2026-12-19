// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactElement, type ReactNode } from "react"
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { PdfViewerCommand, PdfViewerState } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import "@/lib/i18n"
import { PDF_SCROLL_ROOM_ANY } from "@/features/preview/lib/pdfScrollRoom.logic"

// The PDF bar's View group: page display (single, two pages, two with a cover), the document's layers when it has
// any, and presentation.

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: (props: { children: ReactNode }) => props.children,
	TooltipTrigger: (props: { render: ReactElement }) => props.render,
	TooltipContent: (props: { children: ReactNode }) => createElement("div", { "data-testid": "tooltip" }, props.children)
}))
vi.mock("@/lib/media/fullscreen", async () => ({
	...(await vi.importActual<typeof import("@/lib/media/fullscreen")>("@/lib/media/fullscreen")),
	fullscreenSupported: () => true
}))

const { usePdfCommandParts } = await import("@/features/preview/components/pdfCommandParts")

const STATE: PdfViewerState = {
	page: 1,
	pageCount: 3,
	scale: 1.5,
	zoom: 100,
	zoomMode: "custom",
	rotation: 0,
	spread: "none",
	presenting: false,
	layers: [],
	find: { open: false, query: "", caseSensitive: false, done: true, count: 0, capped: false, active: -1 }
}

function viewGroup(state: PdfViewerState, dispatch: (command: PdfViewerCommand) => void): ReactNode {
	const { result } = renderHook(() =>
		usePdfCommandParts({
			state,
			dispatch,
			document: {} as PdfDomDocument,
			outline: [],
			findFocus: 0,
			onFindClosed: () => undefined,
			onDownload: null,
			onPrint: undefined,
			onProperties: () => undefined,
			pageInputRef: { current: null },
			scrollRoom: PDF_SCROLL_ROOM_ANY
		})
	)
	const group = result.current.groups.find(entry => entry.id === "view")

	if (group === undefined) throw new Error("no View group")

	return group.content
}

afterEach(() => {
	cleanup()
})

describe("PDF View group", () => {
	it("switches the page display and starts a presentation", async () => {
		const dispatch = vi.fn<(command: PdfViewerCommand) => void>()

		render(<>{viewGroup(STATE, dispatch)}</>)
		expect(screen.queryByRole("button", { name: "Layers" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Page display" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Two pages with cover" }))
		expect(dispatch).toHaveBeenCalledWith({ type: "view.spread", mode: "even" })

		fireEvent.click(screen.getByRole("button", { name: "Presentation" }))
		expect(dispatch).toHaveBeenCalledWith({ type: "view.presentation" })
	})

	it("lists a document's layers, a group's name as a heading, and toggles one", async () => {
		const dispatch = vi.fn<(command: PdfViewerCommand) => void>()
		const state: PdfViewerState = {
			...STATE,
			layers: [
				{ id: null, name: "Floors", depth: 0, visible: true },
				{ id: "2R", name: "Ground", depth: 1, visible: false },
				{ id: "3R", name: "First", depth: 1, visible: true }
			]
		}

		render(<>{viewGroup(state, dispatch)}</>)
		fireEvent.click(screen.getByRole("button", { name: "Layers" }))

		const ground = await screen.findByRole("menuitemcheckbox", { name: "Ground" })

		expect(ground.getAttribute("aria-checked")).toBe("false")
		expect(screen.getByRole("menuitemcheckbox", { name: "First" }).getAttribute("aria-checked")).toBe("true")
		expect(screen.queryByRole("menuitemcheckbox", { name: "Floors" })).toBeNull()
		fireEvent.click(ground)
		expect(dispatch).toHaveBeenCalledWith({ type: "layer.toggle", id: "2R" })
	})
})

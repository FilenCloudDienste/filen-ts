// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import type { PdfOutlineItem } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { PageViewport } from "@filen/office/react/pdfedit"
import { PDF_UNRESTRICTED, PDF_UNSIGNED, toolAvailability } from "@filen/office/core/pdfedit"
import { typedLinkUrl } from "@filen/shared/linkPolicy"
import { LinkOverlay, LinkPanel } from "@/features/pdf/links/linkTool"
import {
	LINK_BOOKMARK_LIMIT,
	linkBookmarkChoices,
	linkDestination,
	linkEditing,
	linkForm,
	linkPage,
	movedLinkRect
} from "@/features/pdf/links/linkTool.logic"
import { PDF_TOOLS } from "@/features/pdf/tools/index"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { previewPdfAnnotations } from "@/locales/en/previewPdf/annotations"
import "@/lib/i18n"

// The link tool: where its dialog's fields say a link goes, the dialog's commands, and its place in the ribbon.

i18n.addResourceBundle("en", "preview", previewPdfAnnotations, true, false)

afterEach(() => {
	cleanup()
	act(() => {
		linkEditing.set(null)
	})
})

const BOOKMARKS: readonly PdfOutlineItem[] = [
	{ title: "Part one", depth: 0, dest: null, index: 0 },
	{ title: "Chapter", depth: 1, dest: "chapter", index: 2 },
	{ title: "Appendix", depth: 0, dest: [{ num: 4, gen: 0 }, { name: "Fit" }], index: 1 }
]

describe("link destinations", () => {
	it("takes only addresses the shared link policy allows, completing bare hosts and email addresses", () => {
		expect(typedLinkUrl(" https://filen.io/docs ")).toBe("https://filen.io/docs")
		expect(typedLinkUrl("filen.io/docs?x=1")).toBe("https://filen.io/docs?x=1")
		expect(typedLinkUrl("ann@example.com")).toBe("mailto:ann@example.com")
		expect(typedLinkUrl("mailto:ann@example.com")).toBe("mailto:ann@example.com")

		for (const refused of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "plain words", "", "https:/x"]) {
			expect(typedLinkUrl(refused)).toBeNull()
		}
	})

	it("takes a page of the document, 1-based as typed", () => {
		expect(linkPage("3", 3)).toBe(2)
		expect(linkPage("0", 3)).toBeNull()
		expect(linkPage("4", 3)).toBeNull()
		expect(linkPage("1.5", 3)).toBeNull()
	})

	it("names a bookmark by its path and title, never a heading without a destination", () => {
		const form = { ...linkForm(null), kind: "bookmark" as const }

		expect(linkDestination({ ...form, bookmark: 1 }, 3, BOOKMARKS)).toEqual({ kind: "bookmark", path: [0, 2], was: "Chapter" })
		expect(linkDestination({ ...form, bookmark: 2 }, 3, BOOKMARKS)).toEqual({ kind: "bookmark", path: [1], was: "Appendix" })
		expect(linkDestination({ ...form, bookmark: 0 }, 3, BOOKMARKS)).toBeNull()
		expect(linkDestination(form, 3, BOOKMARKS)).toBeNull()
	})

	it("offers at most LINK_BOOKMARK_LIMIT bookmarks, counting the rest, and reaches every one through the filter", () => {
		const outline: PdfOutlineItem[] = Array.from({ length: 100_000 }, (_, index) => ({
			title: `Section ${String(index)}`,
			depth: 0,
			dest: index % 2 === 0 ? [index] : null,
			index
		}))
		const { choices, more, total } = linkBookmarkChoices(outline, "")

		expect(choices).toHaveLength(LINK_BOOKMARK_LIMIT)
		expect(choices[1]).toMatchObject({ index: 2 })
		expect(more).toBe(50_000 - LINK_BOOKMARK_LIMIT)
		expect(total).toBe(50_000)
		// A bookmark far past the list is found by its title, in any case; one without a destination never is.
		expect(linkBookmarkChoices(outline, "  section 98766 ")).toEqual({
			choices: [{ item: outline[98_766], index: 98_766 }],
			more: 0,
			total: 50_000
		})
		expect(linkBookmarkChoices(outline, "section 98767")).toMatchObject({ choices: [], more: 0, total: 50_000 })
		expect(linkBookmarkChoices(BOOKMARKS, "")).toMatchObject({ choices: [{ index: 1 }, { index: 2 }], more: 0, total: 2 })
	})

	it("fills the form from a link's target", () => {
		expect(linkForm({ kind: "page", page: 1 })).toMatchObject({ kind: "page", page: "2" })
		expect(linkForm({ kind: "uri", uri: "https://filen.io" })).toMatchObject({ kind: "uri", uri: "https://filen.io" })
		expect(linkForm({ kind: "none" })).toMatchObject({ kind: "uri", uri: "" })
	})

	it("keeps a moved link on its page", () => {
		expect(movedLinkRect([10, 10, 110, 30], 50, 5, [0, 0, 595, 842])).toEqual([60, 15, 160, 35])
		expect(movedLinkRect([10, 10, 110, 30], -50, 900, [0, 0, 595, 842])).toEqual([0, 822, 100, 842])
	})
})

function harness(): { context: PdfToolContext; dispatch: ReturnType<typeof vi.fn> } {
	const dispatch = vi.fn(() => Promise.resolve({}))
	const context = {
		edit: (change: (session: unknown) => Promise<unknown>) => {
			void change({ dispatch })
		},
		editable: true
	} as unknown as PdfToolContext

	return { context, dispatch }
}

const DOCUMENT = { numPages: 3, getOutline: () => Promise.resolve(null) } as unknown as PdfDomDocument

describe("link dialog", () => {
	it("adds a link to a web address over the drawn rect", async () => {
		const { context, dispatch } = harness()

		render(
			<LinkPanel
				context={context}
				document={DOCUMENT}
				active
				phone={false}
			/>
		)
		act(() => {
			linkEditing.set({ kind: "new", page: 1, rect: [10, 20, 130, 44] })
		})

		const add = await screen.findByRole("button", { name: "Add" })

		expect(add).toHaveProperty("disabled", true)
		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "javascript:alert(1)" } })
		expect(screen.getByText("Enter a web address (https://…) or an email address.")).toBeDefined()
		expect(add).toHaveProperty("disabled", true)
		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "filen.io" } })
		fireEvent.click(add)

		expect(dispatch).toHaveBeenCalledWith("links.add", {
			page: 1,
			rect: [10, 20, 130, 44],
			destination: { kind: "uri", uri: "https://filen.io" }
		})
		expect(linkEditing.get()).toBeNull()
	})

	it("points an existing link at a page, or removes it", async () => {
		const { context, dispatch } = harness()
		const link = { page: 0, id: 12, rect: [0, 0, 10, 10] as const, target: { kind: "page" as const, page: 2 }, locked: false }

		render(
			<LinkPanel
				context={context}
				document={DOCUMENT}
				active
				phone={false}
			/>
		)
		act(() => {
			linkEditing.set({ kind: "edit", link })
		})

		const field = await screen.findByLabelText("Page number")

		expect(field).toHaveProperty("value", "3")
		fireEvent.change(field, { target: { value: "2" } })
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(dispatch).toHaveBeenCalledWith("links.set", { page: 0, id: 12, destination: { kind: "page", page: 1 } })

		act(() => {
			linkEditing.set({ kind: "edit", link })
		})
		fireEvent.click(await screen.findByRole("button", { name: "Remove link" }))
		expect(dispatch).toHaveBeenLastCalledWith("links.delete", { page: 0, id: 12 })
	})

	it("reaches a bookmark past the list's limit through the filter field", async () => {
		const { context, dispatch } = harness()
		const outline = Array.from({ length: LINK_BOOKMARK_LIMIT + 500 }, (_, index) => ({
			title: `Section ${String(index)}`,
			dest: `d${String(index)}`,
			items: []
		}))
		const document = { numPages: 3, getOutline: () => Promise.resolve(outline) } as unknown as PdfDomDocument

		render(
			<LinkPanel
				context={context}
				document={document}
				active
				phone={false}
			/>
		)
		act(() => {
			linkEditing.set({ kind: "new", page: 0, rect: [10, 20, 130, 44] })
		})
		fireEvent.click(await screen.findByRole("radio", { name: "Bookmark" }))
		fireEvent.change(await screen.findByLabelText("Filter bookmarks"), { target: { value: "section 1400" } })
		fireEvent.click(screen.getByRole("combobox"))
		fireEvent.click(await screen.findByRole("option", { name: "Section 1400" }))
		fireEvent.click(screen.getByRole("button", { name: "Add" }))

		expect(dispatch).toHaveBeenCalledWith("links.add", {
			page: 0,
			rect: [10, 20, 130, 44],
			destination: { kind: "bookmark", path: [1400], was: "Section 1400" }
		})
	})
})

describe("link surface before the editor has the document", () => {
	it("draws a link in the editor's page space on a page with its own /Rotate, and shows and moves the page's links there", async () => {
		const link = {
			page: 0,
			id: 7,
			rect: [300, 100, 400, 120] as const,
			target: { kind: "uri" as const, uri: "https://filen.io" },
			locked: false
		}
		const dispatch = vi.fn(() => Promise.resolve({}))
		const session = {
			dispatch,
			subscribe: () => () => undefined,
			getSnapshot: () => ({ state: { revision: 1 } }),
			engine: { call: () => Promise.resolve([{ page: 0, links: [link] }]) }
		}
		const context = {
			editable: true,
			swap: { subscribe: () => () => undefined, getSnapshot: () => ({ kind: "view" }) },
			edit: (change: (current: unknown) => Promise<unknown>) => {
				void change(session)
			}
		} as unknown as PdfToolContext

		render(
			<LinkOverlay
				context={context}
				page={0}
				viewport={new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 90 })}
				widgets={null}
				editing={false}
				document={{ getPage: () => Promise.resolve({ rotate: 90 }) } as unknown as PdfDomDocument}
				variant={null}
			/>
		)

		const surface = await screen.findByRole("group")
		const shown = await screen.findByRole("button")

		Reflect.set(surface, "setPointerCapture", () => undefined)
		Reflect.set(shown, "setPointerCapture", () => undefined)
		expect([shown.style.left, shown.style.top, shown.style.width, shown.style.height]).toEqual(["300px", "100px", "100px", "20px"])

		// Kept on the page as it is shown: 800 wide, 600 high.
		fireEvent.pointerDown(shown, { clientX: 310, clientY: 110, button: 0 })
		fireEvent.pointerMove(shown, { clientX: 910, clientY: 130 })
		fireEvent.pointerUp(shown, { clientX: 910, clientY: 130 })
		expect(dispatch).toHaveBeenCalledWith("links.set", { page: 0, id: 7, rect: [700, 120, 800, 140] })

		fireEvent.pointerDown(surface, { clientX: 100, clientY: 50, button: 0 })
		fireEvent.pointerMove(surface, { clientX: 260, clientY: 90 })
		fireEvent.pointerUp(surface, { clientX: 260, clientY: 90 })
		expect(linkEditing.get()).toEqual({ kind: "new", page: 0, rect: [100, 50, 260, 90] })
	})
})

describe("link tool", () => {
	it("is a Tools tab mode tool, offered where annotations may be changed", () => {
		const tool = PDF_TOOLS.find(entry => entry.id === "links.edit")

		expect(tool).toMatchObject({ ribbon: { tab: "tools" }, toolClass: "annotate" })
		expect(tool?.run).toBeUndefined()
		expect(tool?.enabledWhen({ editable: true, online: true, tools: toolAvailability(PDF_UNSIGNED, PDF_UNRESTRICTED) })).toEqual({
			enabled: true
		})
		expect(tool?.enabledWhen({ editable: false, online: true, tools: null }).enabled).toBe(false)
	})
})

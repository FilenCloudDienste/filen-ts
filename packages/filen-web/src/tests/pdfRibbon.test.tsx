// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, createRef, type ReactElement, type ReactNode } from "react"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { EraserIcon, PenLineIcon } from "lucide-react"
import type { PdfViewerState } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import "@/lib/i18n"
import { PDF_SCROLL_ROOM_ANY } from "@/features/preview/lib/pdfScrollRoom.logic"

// The PDF ribbon: the viewer's commands first on Home, each tab's tools in their groups, a mode tool pressed while
// active, a tool not offered carrying its reason, and Undo / Redo / Save / Discard once the document has changes.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 4000, height: 40 }) }))
// The tooltip's parts, flattened: its content renders beside its trigger, so a test reads what it would show.
vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: (props: { children: ReactNode }) => props.children,
	TooltipTrigger: (props: { render: ReactElement }) => props.render,
	TooltipContent: (props: { children: ReactNode }) => createElement("div", { "data-testid": "tooltip" }, props.children)
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const { PdfRibbon } = await import("@/features/pdf/ribbon/pdfRibbon")
const { toolEnabled } = await import("@/features/pdf/tools/registry")
const { pdfToolAction } = await import("@/features/pdf/lib/toolKeys")
const { registerAllActions } = await import("@/lib/keymap/actions")

registerAllActions()

type Props = Parameters<typeof PdfRibbon>[0]
type History = NonNullable<Props["history"]>

const STATE: PdfViewerState = {
	page: 1,
	pageCount: 3,
	scale: 1,
	zoom: 100,
	zoomMode: "custom",
	rotation: 0,
	spread: "none",
	presenting: false,
	layers: [],
	find: { open: false, query: "", caseSensitive: false, done: true, count: 0, capped: false, active: -1 }
}

// The bar reads nothing from the document without an outline.
function documentStub(): PdfDomDocument {
	return { numPages: 3 } as unknown as PdfDomDocument
}

function setup(overrides: Partial<Props>): Props {
	return {
		state: STATE,
		dispatch: vi.fn(),
		document: documentStub(),
		outline: [],
		findFocus: 0,
		onFindClosed: vi.fn(),
		onDownload: null,
		onPrint: undefined,
		onProperties: vi.fn(),
		pageInputRef: createRef<HTMLInputElement>(),
		scrollRoom: PDF_SCROLL_ROOM_ANY,
		tools: [
			{
				id: "draw",
				ribbon: { tab: "home", group: "markup", order: 1 },
				labelKey: "previewPdfUndo",
				icon: PenLineIcon,
				toolClass: "annotate",
				actions: [],
				enabledWhen: () => ({ enabled: true }),
				commands: []
			},
			{
				id: "forms.reset",
				ribbon: { tab: "fillSign", group: "form", order: 900 },
				labelKey: "previewPdfClearForm",
				icon: EraserIcon,
				toolClass: "formFill",
				actions: [],
				enabledWhen: policy => toolEnabled("formFill", policy),
				commands: [],
				run: context => {
					context.finish()
				}
			}
		],
		policy: { editable: true, online: true, tools: null },
		toolContext: fakeToolContext(),
		activeTool: null,
		onActivateTool: vi.fn(),
		onPrefetch: vi.fn(),
		history: null,
		...overrides
	}
}

function history(overrides: Partial<History>): History {
	return {
		dirty: true,
		canUndo: true,
		canRedo: false,
		saving: false,
		canSave: true,
		undo: vi.fn(),
		redo: vi.fn(),
		save: vi.fn(),
		saveAsCopy: vi.fn(),
		discard: vi.fn(),
		...overrides
	}
}

afterEach(() => {
	cleanup()
})

describe("PdfRibbon", () => {
	it("shows every tab and the viewer's commands before the Home tools", () => {
		const props = setup({})

		render(<PdfRibbon {...props} />)

		const tabs = screen.getAllByRole("tab").map(tab => tab.textContent)

		expect(tabs).toEqual(["Home", "Fill & Sign", "Pages", "Protect", "Tools"])

		const commands = screen.getByRole("toolbar", { name: "PDF commands" })
		const groups = Array.from(commands.querySelectorAll("[data-ribbon-group]")).map(group => group.getAttribute("data-ribbon-group"))

		expect(groups[0]).toBe("pages")
		expect(groups.at(-1)).toBe("tool-markup")
	})

	it("activates a mode tool, presses it while active, and prefetches on hover", () => {
		const props = setup({})
		const { rerender } = render(<PdfRibbon {...props} />)
		const draw = screen.getByRole("button", { name: "Undo" })

		fireEvent.pointerOver(draw)
		fireEvent.click(draw)

		expect(props.onPrefetch).toHaveBeenCalled()
		expect(props.onActivateTool).toHaveBeenCalledWith("draw", undefined)

		rerender(
			<PdfRibbon
				{...props}
				activeTool="draw"
			/>
		)

		const pressed = screen.getByRole("button", { name: "Undo" })

		expect(pressed.getAttribute("aria-pressed")).toBe("true")

		fireEvent.click(pressed)

		expect(props.onActivateTool).toHaveBeenLastCalledWith(null, undefined)
	})

	it("shows a tool's key, its first action, in its tooltip", () => {
		const props = setup({})
		const [draw, reset] = props.tools

		if (draw === undefined || reset === undefined) {
			throw new Error("fixture tools missing")
		}

		render(
			<PdfRibbon
				{...props}
				tools={[{ ...draw, actions: [pdfToolAction("annotations.draw", "d", "preview:previewPdfKeyToolDraw")] }, reset]}
			/>
		)

		const tooltip = screen.queryAllByTestId("tooltip").find(content => content.textContent.startsWith("Undo"))

		expect([...(tooltip?.querySelectorAll("[data-slot=kbd]") ?? [])].map(key => key.textContent)).toEqual(["D"])
	})

	it("shows a tool with variants as its chosen variant, with a menu choosing another, and the idle tool pressed", async () => {
		const props = setup({
			tools: [
				{
					id: "select",
					ribbon: { tab: "home", group: "annotate", order: 1 },
					labelKey: "previewPdfAnnotToolSelect",
					icon: PenLineIcon,
					toolClass: "annotate",
					actions: [],
					enabledWhen: () => ({ enabled: true }),
					commands: [],
					idle: true,
					run: context => {
						context.finish()
					}
				},
				{
					id: "markup",
					ribbon: { tab: "home", group: "annotate", order: 2 },
					labelKey: "previewPdfAnnotToolHighlight",
					icon: PenLineIcon,
					toolClass: "annotate",
					actions: [],
					enabledWhen: () => ({ enabled: true }),
					commands: [],
					variants: [
						{ id: "Highlight", labelKey: "previewPdfAnnotToolHighlight", icon: PenLineIcon },
						{ id: "Underline", labelKey: "previewPdfAnnotToolUnderline", icon: EraserIcon }
					]
				}
			],
			toolVariants: { markup: "Underline" }
		})

		render(<PdfRibbon {...props} />)

		expect(screen.getByRole("button", { name: "Select" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(screen.getByRole("button", { name: "Underline" }))
		expect(props.onActivateTool).toHaveBeenLastCalledWith("markup", "Underline")

		// A 24 px target beside the tool, 44 px under a finger.
		expect(screen.getByRole("button", { name: "Highlight options" }).className).toMatch(/(^| )w-6( |$).*pointer-coarse:w-11/)
		fireEvent.click(screen.getByRole("button", { name: "Highlight options" }))

		const item = await screen.findByRole("menuitem", { name: "Highlight" })

		fireEvent.click(item)
		expect(props.onActivateTool).toHaveBeenLastCalledWith("markup", "Highlight")
	})

	it("offers Flatten annotations in the Save menu", async () => {
		const toggle = vi.fn()
		const props = setup({ history: history({ flatten: { on: false, enabled: true, toggle } }) })

		render(<PdfRibbon {...props} />)
		fireEvent.click(screen.getByRole("button", { name: "More save options" }))
		fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Flatten annotations" }))
		expect(toggle).toHaveBeenCalled()
	})

	it("runs an action tool and shows why one is not offered", () => {
		const finish = vi.fn()
		const props = setup({ toolContext: fakeToolContext({ finish }) })
		const { rerender } = render(<PdfRibbon {...props} />)

		fireEvent.click(screen.getByRole("tab", { name: "Fill & Sign" }))
		fireEvent.click(screen.getByRole("button", { name: "Clear form" }))

		expect(finish).toHaveBeenCalled()

		rerender(
			<PdfRibbon
				{...props}
				policy={{ editable: true, online: false, tools: null }}
			/>
		)

		const off = screen.getByRole("button", { name: "Clear form" })

		expect(off.getAttribute("aria-disabled")).toBe("true")
		expect(off.getAttribute("title")).toBeNull()
		expect(document.getElementById(off.getAttribute("aria-describedby") ?? "")?.textContent).toBe("You're offline.")
	})

	it("starts with the pages rail closed and opens and closes it from the Pages tab's toggle", async () => {
		const { usePdfPagesRailOpen } = await import("@/features/pdf/pages/railOpen")
		const seen: boolean[] = []

		function RailProbe() {
			seen.push(usePdfPagesRailOpen())

			return null
		}

		render(
			<>
				<PdfRibbon {...setup({})} />
				<RailProbe />
			</>
		)
		expect(seen.at(-1)).toBe(false)

		fireEvent.click(screen.getByRole("tab", { name: "Pages" }))

		const toggle = screen.getByRole("button", { name: "Page thumbnails" })

		expect(toggle.getAttribute("aria-pressed")).toBe("false")
		fireEvent.click(toggle)
		expect(seen.at(-1)).toBe(true)
		expect(screen.getByRole("button", { name: "Page thumbnails" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(screen.getByRole("button", { name: "Page thumbnails" }))
		expect(seen.at(-1)).toBe(false)
	})

	it("prefetches the editor when Tools is chosen", () => {
		const props = setup({})

		render(<PdfRibbon {...props} />)
		fireEvent.click(screen.getByRole("tab", { name: "Tools" }))

		expect(props.onPrefetch).toHaveBeenCalledTimes(1)
	})

	it("shows Undo, Redo, Save and Discard only once there is history (a save keeps it)", async () => {
		const clean = setup({ history: history({ dirty: false, canUndo: false, canRedo: false }) })
		const { rerender } = render(<PdfRibbon {...clean} />)

		expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull()

		const save = vi.fn()
		const discard = vi.fn()

		rerender(
			<PdfRibbon
				{...clean}
				history={history({ save, discard })}
			/>
		)

		expect(screen.getByRole("button", { name: "Redo" })).toHaveProperty("disabled", true)

		fireEvent.click(screen.getByRole("button", { name: "Save" }))

		expect(save).toHaveBeenCalledTimes(1)

		fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))

		const dialog = await screen.findByRole("alertdialog")

		expect(discard).not.toHaveBeenCalled()

		fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }))

		await waitFor(() => {
			expect(discard).toHaveBeenCalledTimes(1)
		})
	})

	it("for a new document of extracted pages, saves without a separate copy and asks before dropping it", async () => {
		const discard = vi.fn()
		const props = setup({ history: history({ draft: true, discard }) })

		render(<PdfRibbon {...props} />)
		fireEvent.click(screen.getByRole("button", { name: "More save options" }))
		await screen.findByRole("menuitem", { name: /^Save/ })
		expect(screen.queryByRole("menuitem", { name: "Save as copy" })).toBeNull()
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))

		const dialog = await screen.findByRole("alertdialog", { name: "Discard the new PDF?" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }))

		await waitFor(() => {
			expect(discard).toHaveBeenCalledTimes(1)
		})
	})

	it("disables Discard while nothing is unsaved (after a save the history stays)", () => {
		const props = setup({ history: history({ dirty: false, canUndo: true }) })

		render(<PdfRibbon {...props} />)

		const discard = screen.getByRole("button", { name: "Discard changes" })

		expect(discard).toHaveProperty("disabled", true)
		fireEvent.click(discard)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("drops an open Discard question once a save leaves nothing unsaved, and never shows it later", async () => {
		const props = setup({ history: history({}) })
		const { rerender } = render(<PdfRibbon {...props} />)

		fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
		await screen.findByRole("alertdialog")

		rerender(
			<PdfRibbon
				{...props}
				history={history({ dirty: false, canUndo: true })}
			/>
		)
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})

		rerender(
			<PdfRibbon
				{...props}
				history={history({})}
			/>
		)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("keeps Save named Save while a save runs (its spinner is decoration)", () => {
		const props = setup({ history: history({ saving: true, canSave: false }) })

		render(<PdfRibbon {...props} />)

		const save = screen.getByRole("button", { name: "Save" })

		expect(save).toHaveProperty("disabled", true)
		expect(save.getAttribute("aria-busy")).toBe("true")
		expect(within(save).queryByRole("status")).toBeNull()
	})

	it("disables saving while it may not run", () => {
		const props = setup({ history: history({ canSave: false }) })

		render(<PdfRibbon {...props} />)

		expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true)
		expect(screen.getByRole("button", { name: "More save options" })).toHaveProperty("disabled", true)
	})
})

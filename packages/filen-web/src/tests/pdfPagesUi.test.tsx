// @vitest-environment jsdom

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import i18n from "i18next"
import { PdfPagesRail, type PdfPagesRailProps } from "@/features/pdf/pages/pagesRail"
import { PdfExtractDialog, type PdfExtractDialogProps } from "@/features/pdf/pages/extractDialog"
import { PdfSplitDialog, type PdfSplitDialogProps } from "@/features/pdf/pages/splitDialog"
import { PdfCropBar, type PdfCropBarProps } from "@/features/pdf/pages/cropBar"
import { PdfCropOverlay } from "@/features/pdf/pages/cropOverlay"
import { PdfCropToolOverlay, PdfCropToolPanel } from "@/features/pdf/pages/cropTool"
import { PdfPagesController, PDF_CROP_DEFAULTS } from "@/features/pdf/pages/pagesController"
import { rangeAnchor } from "@/features/pdf/pages/organise.logic"
import { PdfPagesSurfaceContext, usePagesView, type PdfPagesSurfaceValue } from "@/features/pdf/pages/pagesSurfaceContext"
import { PdfOrganiseGrid } from "@/features/pdf/pages/organiseGrid"
import { PdfPagesNotices } from "@/features/pdf/pages/pagesSurface"
import { previewPdfPages } from "@/locales/en/previewPdf/pages"
import "@/lib/i18n"

// The standalone page-organisation UI: the pages rail and Organise grid (keys, hover actions, live region,
// thumbnails), the Extract and Split dialogs (plans and names), the crop bar's scopes and the crop handles' keys.

i18n.addResourceBundle("en", "preview", previewPdfPages, true, false)

const PAGES = Array.from({ length: 6 }, (_, index) => ({ id: `p${String(index)}`, width: 595, height: 842 }))

function railProps(overrides: Partial<PdfPagesRailProps> = {}): PdfPagesRailProps {
	return {
		pages: PAGES,
		current: 1,
		selected: new Set<number>(),
		onSelect: vi.fn(),
		onSelectionChange: vi.fn(),
		renderThumbnail: vi.fn(() => Promise.resolve({ width: 96, height: 136, close: () => undefined })),
		layout: "rail",
		editable: true,
		onMove: vi.fn(),
		onRotate: vi.fn(),
		onDelete: vi.fn(),
		...overrides
	}
}

describe("pages rail", () => {
	it("is a listbox of named pages with a roving tab stop", () => {
		render(<PdfPagesRail {...railProps()} />)

		const list = screen.getByRole("listbox", { name: "Pages" })
		const options = within(list).getAllByRole("option")

		expect(options[1]?.getAttribute("aria-label")).toBe("Page 2 of 6")
		expect(options[1]?.getAttribute("tabindex")).toBe("0")
		expect(options[0]?.getAttribute("tabindex")).toBe("-1")
	})

	it("moves with Alt and the arrows, deletes, toggles and selects all", () => {
		const props = railProps({ selected: new Set([1, 2]) })

		render(<PdfPagesRail {...props} />)

		const list = screen.getByRole("listbox", { name: "Pages" })

		fireEvent.keyDown(list, { key: "ArrowDown", altKey: true })
		expect(props.onMove).toHaveBeenCalledWith([1, 2], { by: 1 })
		fireEvent.keyDown(list, { key: "Delete" })
		expect(props.onDelete).toHaveBeenCalledWith([1, 2])
		fireEvent.keyDown(list, { key: " " })
		expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set([2]))
		fireEvent.keyDown(list, { key: "a", ctrlKey: true })
		expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set([0, 1, 2, 3, 4, 5]))
	})

	it("takes no page changes when not editable", () => {
		const props = railProps({ editable: false })

		render(<PdfPagesRail {...props} />)
		fireEvent.keyDown(screen.getByRole("listbox", { name: "Pages" }), { key: "Delete" })
		expect(props.onDelete).not.toHaveBeenCalled()
	})

	it("reads the announcement politely and rotates from a page's hover action in the grid", () => {
		const props = railProps({ layout: "grid", announcement: "Page 3 moved to position 2" })
		const { container } = render(<PdfPagesRail {...props} />)

		expect(screen.getByRole("status").textContent).toBe("Page 3 moved to position 2")

		const rotate = container.querySelector<HTMLElement>("[data-fo-index='2'] [data-pdf-page-action='cw']")

		if (rotate === null) throw new Error("no hover action")

		fireEvent.click(rotate)
		expect(props.onRotate).toHaveBeenCalledWith([2], 90)
	})
})

describe("pages rail ranges", () => {
	function Rail({ controller, layout }: { controller: PdfPagesController; layout: "rail" | "grid" }) {
		const view = usePagesView(controller)

		return (
			<PdfPagesRail
				{...railProps({ layout, current: view.current, selected: view.selected })}
				anchor={rangeAnchor(view.ids, view.anchor, view.selected, view.current)}
				onAnchor={index => {
					controller.setAnchor(index)
				}}
				onSelect={index => {
					controller.choose(index)
				}}
				onSelectionChange={selected => {
					controller.select(selected)
				}}
			/>
		)
	}

	async function rail(layout: "rail" | "grid") {
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(1200)
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900)

		const controller = new PdfPagesController()

		controller.sync(6)
		render(
			<Rail
				controller={controller}
				layout={layout}
			/>
		)
		await act(() => Promise.resolve())

		const list = screen.getByRole("listbox", { name: "Pages" })

		return {
			press: async (key: string, init: object = {}): Promise<number[]> => {
				await act(async () => {
					fireEvent.keyDown(list, { key, ...init })
					await Promise.resolve()
				})

				return [...controller.getSnapshot().selected].sort((a, b) => a - b)
			},
			click: async (index: number, init: object = {}): Promise<number[]> => {
				await act(async () => {
					fireEvent.click(within(list).getByRole("option", { name: `Page ${String(index + 1)} of 6` }), init)
					await Promise.resolve()
				})

				return [...controller.getSnapshot().selected].sort((a, b) => a - b)
			}
		}
	}

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it.each(["rail", "grid"] as const)("grows and shrinks with Shift and the arrows in the %s", async layout => {
		const { press } = await rail(layout)
		const [on, back] = layout === "rail" ? ["ArrowDown", "ArrowUp"] : ["ArrowRight", "ArrowLeft"]

		await press(on, { shiftKey: true })
		await press(on, { shiftKey: true })
		expect(await press(on, { shiftKey: true })).toEqual([0, 1, 2, 3])
		expect(await press(back, { shiftKey: true })).toEqual([0, 1, 2])
		expect(await press(on)).toEqual([])
	})

	it("runs from the page clicked or toggled in to each page clicked with Shift", async () => {
		const { click } = await rail("rail")

		await click(1)
		expect(await click(3, { shiftKey: true })).toEqual([1, 2, 3])
		expect(await click(5, { shiftKey: true })).toEqual([1, 2, 3, 4, 5])
		await click(0)
		// The current page joins what is toggled in, as before.
		expect(await click(3, { ctrlKey: true })).toEqual([0, 3])
		expect(await click(4, { shiftKey: true })).toEqual([3, 4])
		// Toggled out again: a range runs from the current page.
		expect(await click(3, { ctrlKey: true })).toEqual([4])
		expect(await click(5, { shiftKey: true })).toEqual([4, 5])
	})
})

describe("pages rail thumbnails", () => {
	// A 600 px rail: rows of 136 px, the number line and the gap (168 px), so pages 1–4 in view and the others mounted as
	// overscan.
	async function railWith(overrides: Partial<PdfPagesRailProps>): Promise<{ drawn: () => number[]; list: HTMLElement }> {
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(128)

		const renderThumbnail = vi.fn((_page: number) => Promise.resolve({ width: 96, height: 136, close: () => undefined }))

		render(<PdfPagesRail {...railProps({ ...overrides, renderThumbnail })} />)

		await act(async () => {
			for (let k = 0; k < 20; k++) await new Promise(resolve => setTimeout(resolve, 0))
		})

		return {
			drawn: () => [...new Set(renderThumbnail.mock.calls.map(([page]) => page))].sort((a, b) => a - b),
			list: screen.getByRole("listbox", { name: "Pages" })
		}
	}

	async function settle(): Promise<void> {
		await act(async () => {
			for (let k = 0; k < 20; k++) await new Promise(resolve => setTimeout(resolve, 0))
		})
	}

	it("draws every mounted page, the overscan too, for a document held whole", async () => {
		const rail = await railWith({ current: 0 })

		expect(rail.drawn()).toEqual([0, 1, 2, 3, 4, 5])
		vi.restoreAllMocks()
	})

	it("sparing, draws only the pages next to the one shown until the rail is explored, then the pages in view", async () => {
		const rail = await railWith({ current: 1, sparing: true })

		expect(rail.drawn()).toEqual([0, 1, 2])

		fireEvent.wheel(rail.list)
		await settle()

		// Never the overscan: pages 5 and 6 are not in view.
		expect(rail.drawn()).toEqual([0, 1, 2, 3])
		vi.restoreAllMocks()
	})
})

describe("organise grid", () => {
	it("runs its toolbar on the selection and refuses deleting every page", () => {
		const onDuplicate = vi.fn()
		const props = railProps({ selected: new Set([0, 1, 2, 3, 4, 5]) })

		render(
			<PdfOrganiseGrid
				{...props}
				insert={{ onBlank: vi.fn(), onFromFilen: vi.fn(), onFromDevice: vi.fn(), onImage: vi.fn() }}
				onDuplicate={onDuplicate}
				onExtract={vi.fn()}
				onSplit={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const toolbar = screen.getByRole("toolbar", { name: "Page actions" })

		fireEvent.click(within(toolbar).getByRole("button", { name: "Rotate counterclockwise" }))
		expect(props.onRotate).toHaveBeenCalledWith([0, 1, 2, 3, 4, 5], -90)
		fireEvent.click(within(toolbar).getByRole("button", { name: "Duplicate" }))
		expect(onDuplicate).toHaveBeenCalledWith([0, 1, 2, 3, 4, 5])
		const deleteButton = within(toolbar).getByRole("button", { name: "Delete" })

		expect(deleteButton.getAttribute("aria-disabled")).toBe("true")
		expect(document.getElementById(deleteButton.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			"A PDF needs at least one page, so not every page can be deleted."
		)
		fireEvent.click(deleteButton)
		expect(props.onDelete).not.toHaveBeenCalled()
		expect(within(toolbar).getByText("6 pages selected")).toBeTruthy()
	})
})

function copyContext(): Omit<PdfExtractDialogProps, "onExtract" | "onClose"> {
	return {
		name: "report.pdf",
		pageCount: 10,
		selected: [1, 2],
		taken: new Set(["report (pages 2-3).pdf"]),
		encrypted: true,
		ownerAccess: true,
		passwordUnsupported: false,
		signed: true,
		progress: undefined,
		online: true
	}
}

describe("extract dialog", () => {
	it("opens the selection as a new unsaved PDF under a free name, keeping the password", () => {
		const onExtract = vi.fn()

		render(
			<PdfExtractDialog
				{...copyContext()}
				onExtract={onExtract}
				onClose={vi.fn()}
			/>
		)

		expect(screen.getByText("Opens report (pages 2-3 2).pdf, not saved yet")).toBeTruthy()
		expect(screen.getByText("Signatures aren't copied. Where a signature shows on a page, its picture stays.")).toBeTruthy()
		expect(screen.getByText("They're removed from this PDF once the new one is saved.")).toBeTruthy()
		fireEvent.click(screen.getByRole("switch", { name: "Delete pages after extracting" }))
		fireEvent.click(screen.getByRole("button", { name: "Extract" }))
		expect(onExtract).toHaveBeenCalledWith({
			files: [
				{
					ranges: [{ first: 2, last: 3 }],
					name: "report (pages 2-3 2).pdf"
				}
			],
			separate: false,
			deletes: [1, 2],
			protect: true
		})
	})

	it("says Extracting while the new PDF is made, and Saving per file for one file per page", () => {
		const { rerender } = render(
			<PdfExtractDialog
				{...copyContext()}
				progress={{ done: 0, count: 1 }}
				onExtract={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		expect(screen.getByText("Extracting…")).toBeTruthy()
		rerender(
			<PdfExtractDialog
				{...copyContext()}
				onExtract={vi.fn()}
				onClose={vi.fn()}
			/>
		)
		fireEvent.click(screen.getByRole("switch", { name: "One file per page" }))
		expect(screen.getByText("Each page is saved straight away as a PDF of its own.")).toBeTruthy()
		rerender(
			<PdfExtractDialog
				{...copyContext()}
				progress={{ done: 1, count: 2 }}
				onExtract={vi.fn()}
				onClose={vi.fn()}
			/>
		)
		expect(screen.getByText("Saving 1 of 2…")).toBeTruthy()
	})

	it("makes one file per typed page and blocks a password it cannot carry", () => {
		render(
			<PdfExtractDialog
				{...copyContext()}
				passwordUnsupported
				onExtract={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		fireEvent.change(screen.getByRole("textbox", { name: "Pages to extract" }), { target: { value: "4-5" } })
		fireEvent.click(screen.getByRole("switch", { name: "One file per page" }))
		expect(screen.getByText("Saves 2 files, starting with report (page 4).pdf")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Extract" }).hasAttribute("disabled")).toBe(true)
		fireEvent.click(screen.getByRole("switch", { name: "Password-protect the new files" }))
		expect(screen.getByRole("button", { name: "Extract" }).hasAttribute("disabled")).toBe(false)
	})

	it("without owner access keeps the protection, with no switch to leave it off", () => {
		const onExtract = vi.fn()

		render(
			<PdfExtractDialog
				{...copyContext()}
				ownerAccess={false}
				onExtract={onExtract}
				onClose={vi.fn()}
			/>
		)

		expect(screen.queryByRole("switch", { name: "Password-protect the new files" })).toBeNull()
		expect(screen.getByText("The new files keep this PDF's password and restrictions.")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Extract" }))
		expect(onExtract).toHaveBeenCalledWith(expect.objectContaining({ protect: true }))
	})

	it("without owner access cannot make files of a PDF whose password it cannot carry", () => {
		render(
			<PdfExtractDialog
				{...copyContext()}
				ownerAccess={false}
				passwordUnsupported
				onExtract={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		expect(screen.getByText("This PDF's password can't be given to new files, so they can't be made.")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Extract" }).hasAttribute("disabled")).toBe(true)
	})
})

describe("split dialog", () => {
	it("splits by page count into numbered parts, and by bookmarks", () => {
		const onSplit = vi.fn()
		const props: PdfSplitDialogProps = { ...copyContext(), encrypted: false, bookmarks: [0, 4], onSplit, onClose: vi.fn() }

		render(<PdfSplitDialog {...props} />)

		fireEvent.change(screen.getByRole("spinbutton", { name: "Pages per file" }), { target: { value: "4" } })
		expect(screen.getByText("Saves 3 files, starting with report (part 1).pdf")).toBeTruthy()
		fireEvent.click(screen.getByRole("radio", { name: "By bookmarks" }))
		fireEvent.click(screen.getByRole("button", { name: "Split" }))
		expect(onSplit).toHaveBeenCalledWith({
			parts: [
				{ range: { first: 1, last: 4 }, name: "report (part 1).pdf" },
				{ range: { first: 5, last: 10 }, name: "report (part 2).pdf" }
			],
			protect: false
		})
	})

	it("tells an invalid page count apart from an invalid range", () => {
		render(
			<PdfSplitDialog
				{...copyContext()}
				bookmarks={[]}
				onSplit={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const count = screen.getByRole("spinbutton", { name: "Pages per file" })

		for (const value of ["0", "20"]) {
			fireEvent.change(count, { target: { value } })
			expect(screen.getByRole("alert").textContent).toBe("Enter a number of pages from 1 to 10")
			expect(screen.queryByText("Enter pages from 1 to 10, such as 1-3, 7, 10-")).toBeNull()
			expect(count.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id)
		}

		fireEvent.change(screen.getByRole("textbox", { name: "Ranges, one file each" }), { target: { value: "12-15" } })
		expect(screen.getByRole("alert").textContent).toBe("Enter pages from 1 to 10, such as 1-3, 7, 10-")
		expect(count.hasAttribute("aria-describedby")).toBe(false)
	})
})

// The bar with its options held, as the controller holds them for the tool.
function CropBar(props: Omit<PdfCropBarProps, "options" | "onOptions">) {
	const [options, setOptions] = useState(PDF_CROP_DEFAULTS)

	return (
		<PdfCropBar
			{...props}
			options={options}
			onOptions={setOptions}
		/>
	)
}

describe("crop", () => {
	it("applies to the chosen pages and says that cropping only hides", () => {
		const onApply = vi.fn()
		const onRemoveMargins = vi.fn()

		render(
			<CropBar
				pageCount={5}
				current={2}
				selected={[]}
				canApply
				onRemoveMargins={onRemoveMargins}
				onApply={onApply}
				onCancel={vi.fn()}
			/>
		)

		expect(screen.getByText("Cropping hides content; it isn't removed.")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Remove white margins" }))
		expect(onRemoveMargins).toHaveBeenCalledWith([2])
		fireEvent.click(screen.getByRole("switch", { name: "Remove content outside the crop" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(onApply).toHaveBeenCalledWith({ pages: [2], removeOutside: true })
	})

	it("places the crop with the keyboard, announces it, applies and cancels", () => {
		const onChange = vi.fn()
		const onCommit = vi.fn()
		const onCancel = vi.fn()
		const onAnnounce = vi.fn()

		render(
			<PdfCropOverlay
				bounds={[0, 0, 600, 800]}
				scale={0.5}
				rect={[100, 100, 300, 300]}
				onChange={onChange}
				onCommit={onCommit}
				onCancel={onCancel}
				onAnnounce={onAnnounce}
			/>
		)

		const area = screen.getByRole("group", { name: "Crop area" })

		fireEvent.keyDown(area, { key: "ArrowRight", shiftKey: true })
		expect(onChange).toHaveBeenLastCalledWith([110, 100, 310, 300])
		expect(onAnnounce).toHaveBeenLastCalledWith("Crop 200 by 200 points, 110 from the left and 100 from the top")
		// No live region of its own: the editor's one region says it.
		expect(document.querySelector("[aria-live]")).toBeNull()
		// Each handle is a 24 px target (44 px under a finger), whatever the small square drawn.
		expect(screen.getByRole("button", { name: "Top edge of the crop" }).className).toMatch(/(^| )size-6 .*pointer-coarse:size-11/)
		fireEvent.keyDown(screen.getByRole("button", { name: "Top edge of the crop" }), { key: "ArrowDown" })
		expect(onChange).toHaveBeenLastCalledWith([100, 101, 300, 300])
		act(() => {
			fireEvent.keyDown(area, { key: "Enter" })
		})
		expect(onCommit).toHaveBeenCalledTimes(1)
		fireEvent.keyDown(area, { key: "Escape" })
		expect(onCancel).toHaveBeenCalledTimes(1)
	})
})

interface CropView {
	// The page's box in points, as the engine reports it.
	readonly width?: number
	readonly height?: number
	readonly viewRotation?: number
	// The page's own /Rotate as pdf.js reports it (the editor's pages carry it in their box).
	readonly pageRotate?: number
	readonly zoom?: number
	readonly userUnit?: number
	readonly snapshot?: {
		readonly touched: readonly number[]
		readonly state: { readonly canRedo: boolean }
		readonly pending?: number
	} | null
	readonly open?: boolean
}

describe("crop tool", () => {
	beforeEach(() => {
		Element.prototype.setPointerCapture = () => undefined
	})

	afterEach(() => {
		Reflect.deleteProperty(Element.prototype, "setPointerCapture")
	})

	function cropTool(initial: CropView = {}) {
		const controller = new PdfPagesController()
		const crop = vi.spyOn(controller, "crop").mockImplementation(() => undefined)
		const finish = vi.fn()
		const context = { finish, swap: {} } as never
		let shown = initial
		const element = () => {
			const {
				width = 600,
				height = 800,
				viewRotation = 0,
				pageRotate = 0,
				zoom = 1,
				userUnit = 1,
				snapshot = null,
				open = true
			} = shown
			const rotation = (viewRotation + pageRotate) % 360
			const sideways = rotation % 180 === 90
			const viewport = {
				viewBox: [0, 0, width, height],
				rotation,
				userUnit,
				width: (sideways ? height : width) * zoom * userUnit,
				height: (sideways ? width : height) * zoom * userUnit
			} as never
			const surface = { controller, document: { numPages: 6 }, viewRotation, snapshot } as unknown as PdfPagesSurfaceValue

			return (
				<PdfPagesSurfaceContext value={surface}>
					{open ? (
						<>
							<PdfCropToolPanel
								context={context}
								document={{} as never}
								active
								phone={false}
							/>
							{Array.from({ length: 6 }, (_, page) => (
								<PdfCropToolOverlay
									key={page}
									context={context}
									page={page}
									viewport={viewport}
									widgets={null}
									editing
									document={{} as never}
									variant={null}
								/>
							))}
						</>
					) : null}
				</PdfPagesSurfaceContext>
			)
		}
		const { rerender } = render(element())

		return {
			controller,
			crop,
			finish,
			show: (next: CropView): void => {
				shown = { ...shown, ...next }
				rerender(element())
			}
		}
	}

	// Drags the bottom edge up by `by` CSS pixels, which leaves the handle focused.
	function dragBottom(by: number): HTMLElement {
		const handle = screen.getByRole("button", { name: "Bottom edge of the crop" })

		fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 0, clientY: by })
		fireEvent.pointerMove(handle, { pointerId: 1, clientX: 0, clientY: 0 })
		fireEvent.pointerUp(handle, { pointerId: 1 })

		return handle
	}

	function applies(): boolean {
		return !screen.getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled
	}

	const area = (): HTMLElement => screen.getByRole("group", { name: "Crop area" })
	const outside = (): HTMLElement => screen.getByRole("switch", { name: "Remove content outside the crop" })

	it("applies on Enter what Apply would: the chosen pages, and the removal of what lies outside", () => {
		const { controller, crop, finish } = cropTool()

		act(() => {
			controller.setCropOptions({ ...controller.getSnapshot().cropOptions, scope: "all" })
		})
		fireEvent.click(outside())
		fireEvent.keyDown(dragBottom(300), { key: "Enter" })
		expect(crop.mock.calls).toEqual([[[0, 1, 2, 3, 4, 5], { left: 0, top: 0, right: 0, bottom: 300 }, true]])
		expect(finish).toHaveBeenCalledTimes(1)

		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(crop.mock.calls[1]).toEqual(crop.mock.calls[0])
	})

	it("does nothing on Enter and stays open while the typed range is empty or cannot be read", () => {
		const { controller, crop, finish } = cropTool()
		const handle = dragBottom(300)

		act(() => {
			controller.setCropOptions({ ...controller.getSnapshot().cropOptions, scope: "range" })
		})

		for (const range of ["", "9-12"]) {
			fireEvent.change(screen.getByRole("textbox", { name: "Pages to crop" }), { target: { value: range } })
			fireEvent.keyDown(handle, { key: "Enter" })
			expect(applies()).toBe(false)
		}

		expect(crop).not.toHaveBeenCalled()
		expect(finish).not.toHaveBeenCalled()
		fireEvent.change(screen.getByRole("textbox", { name: "Pages to crop" }), { target: { value: "2-3" } })
		fireEvent.keyDown(handle, { key: "Enter" })
		expect(crop).toHaveBeenCalledWith([1, 2], { left: 0, top: 0, right: 0, bottom: 300 }, false)
	})

	it("falls back to this page once the selection it was set to is gone", () => {
		const { controller, crop } = cropTool()

		act(() => {
			controller.select(new Set([2, 3]))
			controller.setCropOptions({ ...controller.getSnapshot().cropOptions, scope: "selected" })
		})
		expect(screen.getByRole("combobox").textContent).toContain("Selected pages")
		act(() => {
			controller.select(new Set([3]))
		})
		expect(screen.getByRole("combobox").textContent).toContain("This page")
		fireEvent.keyDown(dragBottom(300), { key: "Enter" })
		expect(crop).toHaveBeenCalledWith([0], { left: 0, top: 0, right: 0, bottom: 300 }, false)
	})

	it("opens anew with its default options and no crop drawn", () => {
		const { show } = cropTool()

		fireEvent.click(outside())
		dragBottom(300)
		show({ open: false })
		show({ open: true })
		expect(outside().getAttribute("aria-checked")).toBe("false")
		expect(applies()).toBe(false)
		expect(area().style.height).toBe("800px")
	})

	it("says that content stays only while the crop would keep it", () => {
		cropTool()
		dragBottom(300)

		const note = "Cropping hides content; it isn't removed."
		const apply = screen.getByRole("button", { name: "Apply" })
		const described = apply.getAttribute("aria-describedby")

		expect(document.getElementById(described ?? "")?.textContent).toContain("That content stays in the file")
		fireEvent.click(outside())
		expect(screen.queryByText(note)).toBeNull()
		expect(screen.queryByText(/That content stays in the file/)).toBeNull()
		expect(apply.hasAttribute("aria-describedby")).toBe(false)
		fireEvent.click(outside())
		expect(screen.getByText(note)).toBeTruthy()
		expect(apply.getAttribute("aria-describedby")).toBe(described)
	})

	it("leaves a crop drawn before the view was turned out of the turned view", () => {
		for (const viewRotation of [90, 180, 270]) {
			const { crop, finish, show } = cropTool()

			dragBottom(300)
			expect(applies()).toBe(true)
			show({ viewRotation })
			expect(applies()).toBe(false)
			expect(area().style.width).toBe(viewRotation === 180 ? "600px" : "800px")
			expect(area().style.height).toBe(viewRotation === 180 ? "800px" : "600px")
			fireEvent.keyDown(area(), { key: "Enter" })
			expect(crop).not.toHaveBeenCalled()
			expect(finish).not.toHaveBeenCalled()
			cleanup()
		}
	})

	it("does not apply one page's crop from another page", () => {
		const { controller, crop, finish } = cropTool()

		dragBottom(300)
		act(() => {
			controller.setCurrent(2)
		})
		expect(area().style.height).toBe("800px")
		fireEvent.keyDown(area(), { key: "Enter" })
		expect(applies()).toBe(false)
		expect(crop).not.toHaveBeenCalled()
		expect(finish).not.toHaveBeenCalled()
	})

	it("keeps the crop through a zoom, the pages rail opening and the swap to the editor", () => {
		// pdf.js's page: /Rotate 90 and a UserUnit of 2, both already in the editor's box.
		const { controller, crop, show } = cropTool({ width: 400, height: 300, pageRotate: 90, userUnit: 2 })

		dragBottom(300)
		show({ zoom: 2 })
		expect(area().style.height).toBe("1000px")
		show({ zoom: 1 })
		act(() => {
			controller.sync(6)
		})
		show({ width: 600.001, height: 799.999, pageRotate: 0, userUnit: 1, snapshot: { touched: [], state: { canRedo: false } } })
		// The change that started the editor lands on the same page.
		show({ snapshot: { touched: [0], state: { canRedo: false } } })
		expect(applies()).toBe(true)
		expect(area().style.height).toBe("500px")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(crop).toHaveBeenCalledWith([0], { left: 0, top: 0, right: 0, bottom: 300 }, false)
	})

	it("drops the crop with an undo and with a redo, which may turn or move its page", () => {
		const { show } = cropTool({ snapshot: { touched: [0], state: { canRedo: false } } })

		dragBottom(300)
		show({ snapshot: { touched: [0, 1], state: { canRedo: true } } })
		expect(applies()).toBe(false)

		dragBottom(300)
		expect(applies()).toBe(true)
		show({ snapshot: { touched: [0, 1], state: { canRedo: false } } })
		expect(applies()).toBe(false)
	})

	it("does not apply a crop while an undo or redo is on its way", () => {
		const before = { touched: [0], state: { canRedo: false } }
		const { crop, finish, show } = cropTool({ snapshot: { ...before, pending: 0 } })
		const handle = dragBottom(300)

		expect(applies()).toBe(true)
		show({ snapshot: { ...before, pending: 1 } })
		expect(applies()).toBe(false)
		fireEvent.keyDown(handle, { key: "Enter" })
		expect(crop).not.toHaveBeenCalled()
		expect(finish).not.toHaveBeenCalled()
	})

	it("does not apply a crop while a change of the pages is still waiting for the editor", async () => {
		const { controller, crop, finish } = cropTool()
		const waiting: { change: (session: never) => Promise<unknown>; dropped?: () => void }[] = []
		const session = {
			dispatch: () => Promise.resolve({ pages: [0], state: { pageCount: 6, tagged: false } }),
			getSnapshot: () => ({ state: { pageCount: 6 } })
		} as never

		controller.bind({
			t: i18n.t,
			edit: (change: (of: never) => Promise<unknown>, dropped?: () => void) => {
				waiting.push({ change, ...(dropped === undefined ? {} : { dropped }) })
			}
		} as never)
		act(() => {
			controller.sync(6)
		})

		const handle = dragBottom(300)

		act(() => {
			controller.rotate([0], 90)
			controller.move([0], { by: 1 })
		})
		// Neither the crop drawn before nor one drawn meanwhile.
		expect(applies()).toBe(false)
		fireEvent.keyDown(handle, { key: "Enter" })
		dragBottom(100)
		expect(applies()).toBe(false)
		fireEvent.keyDown(handle, { key: "Enter" })
		expect(crop).not.toHaveBeenCalled()
		expect(finish).not.toHaveBeenCalled()

		await act(async () => {
			await waiting[0]?.change(session)
		})
		expect(area().style.height).toBe("800px")
		dragBottom(300)
		expect(applies()).toBe(false)
		// The other change never ran: the pages are as the crop drawn since shows them.
		act(() => {
			waiting[1]?.dropped?.()
		})
		expect(applies()).toBe(true)
		expect(area().style.height).toBe("500px")
	})

	it("drops the crop for good once the page's box is another one", () => {
		const { show } = cropTool()

		dragBottom(300)
		show({ width: 800, height: 600 })
		expect(applies()).toBe(false)
		expect(area().style.height).toBe("600px")
		show({ width: 600, height: 800 })
		expect(applies()).toBe(false)
	})
})

describe("page changes while the pages rail is closed", () => {
	it("keep the page in view the current one, and go in after it", async () => {
		const controller = new PdfPagesController()
		const dispatch = vi.fn((_command: string, args: { readonly pages?: readonly number[]; readonly at?: number }) =>
			Promise.resolve({ pages: args.pages ?? [args.at], state: { pageCount: 4, tagged: false } })
		)
		const session = { dispatch, getSnapshot: () => ({ state: { pageCount: 4 } }) } as never
		const failed = vi.fn()
		const surface = { controller, document: { numPages: 4 } } as unknown as PdfPagesSurfaceValue
		const run = async (change: () => void): Promise<void> => {
			await act(async () => {
				change()
				await Promise.resolve()
			})
		}

		controller.bind({ t: i18n.t, edit: (change: (of: never) => Promise<unknown>) => void change(session), onFailed: failed } as never)
		render(
			<PdfPagesSurfaceContext value={surface}>
				<PdfPagesNotices />
			</PdfPagesSurfaceContext>
		)
		act(() => {
			controller.viewerPage(2, () => true)
		})
		await run(() => {
			controller.crop([2], { left: 0, top: 0, right: 0, bottom: 300 }, false)
		})
		expect(dispatch).toHaveBeenCalledTimes(1)
		expect(controller.getSnapshot().current).toBe(2)
		await run(() => {
			controller.insertBlank()
		})
		expect(dispatch).toHaveBeenLastCalledWith("pages.insertBlank", { at: 3, count: 1 })
		await run(() => {
			controller.remove([3])
		})
		expect(dispatch).toHaveBeenLastCalledWith("pages.delete", { pages: [3] })
		expect(failed).not.toHaveBeenCalled()
	})
})

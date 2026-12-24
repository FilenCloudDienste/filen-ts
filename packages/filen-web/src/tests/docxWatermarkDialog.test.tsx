// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DocxCurrentWatermark, PagedEditor } from "@filen/office/core/docx/paged"
import { watermarkCommand, watermarkForm, watermarkTextValid } from "@/features/preview/components/docxWatermark.logic"
import "@/lib/i18n"

// The Watermark dialog: prefilled with the document's watermark (else Word's CONFIDENTIAL), the text, font and layout
// it sends, removing the watermark, the document's picture kept when none is picked, and a refusal keeping it open.

const state = vi.hoisted(() => ({ current: null as DocxCurrentWatermark | null }))

vi.mock("@filen/office/core/docx/paged", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")),
	currentWatermark: () => state.current
}))

const { DocxWatermarkDialog } = await import("@/features/preview/components/docxWatermarkDialog")

function renderDialog(current: DocxCurrentWatermark | null, applies = true) {
	state.current = current

	const execute = vi.fn(() => applies)
	const onInputDone = vi.fn()
	const media = { addMedia: vi.fn(() => 7), releaseMedia: vi.fn() }

	render(
		<DocxWatermarkDialog
			editor={{ execute } as unknown as PagedEditor}
			readOnly={false}
			enabled
			media={media}
			pictures
			inputRequest={{ type: "page.watermark", nonce: 2 }}
			requestInput={vi.fn()}
			onInputDone={onInputDone}
		/>
	)

	return { execute, onInputDone, media }
}

afterEach(() => {
	cleanup()
})

// A PNG header (16 x 16): the dialog reads its size, never its pixels.
const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 16, 0, 0, 0, 16, 8, 6, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0
])

async function chooseKind(name: string): Promise<void> {
	fireEvent.click(screen.getByRole("combobox", { name: "Watermark" }))
	choose(await screen.findByRole("option", { name }))
}

async function pickPicture(): Promise<void> {
	await chooseKind("Picture")
	fireEvent.change(screen.getByLabelText("Select picture…", { selector: "input" }), {
		target: { files: [new File([PNG], "logo.png", { type: "image/png" })] }
	})
	expect(await screen.findByText("logo.png")).toBeTruthy()
}

function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

const apply = (): HTMLElement => screen.getByRole("button", { name: "Apply" })

describe("DocxWatermarkDialog", () => {
	it("offers Word's watermark and sends the text typed", () => {
		const { execute, onInputDone } = renderDialog(null)

		expect(screen.getByRole<HTMLInputElement>("combobox", { name: "Text" }).value).toBe("CONFIDENTIAL")
		fireEvent.change(screen.getByRole("combobox", { name: "Text" }), { target: { value: "DRAFT" } })
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({
			type: "page.watermark",
			watermark: { kind: "text", text: "DRAFT", font: "Calibri", color: "C0C0C0", semitransparent: true, layout: "diagonal" }
		})
		expect(onInputDone).toHaveBeenCalledWith(2)
	})

	it("refuses empty text and a font it cannot write, and keeps the dialog open on a refusal", () => {
		const { execute, onInputDone } = renderDialog(null, false)

		fireEvent.change(screen.getByRole("combobox", { name: "Text" }), { target: { value: "  " } })
		expect(apply().hasAttribute("disabled")).toBe(true)
		expect(screen.getByText("Enter one line of text, up to 255 characters.")).toBeTruthy()
		fireEvent.change(screen.getByRole("combobox", { name: "Text" }), { target: { value: "SAMPLE" } })
		fireEvent.change(screen.getByRole("textbox", { name: "Font" }), { target: { value: 'Arial";x' } })
		expect(apply().hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByRole("textbox", { name: "Font" }), { target: { value: "Arial" } })
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledTimes(1)
		expect(onInputDone).not.toHaveBeenCalled()
		expect(screen.getByRole("alert").textContent).toBe("The watermark could not be set.")
	})

	it("opens with the document's watermark and removes it", async () => {
		const { execute } = renderDialog({
			kind: "text",
			text: "URGENT",
			font: "Arial",
			color: "FF0000",
			semitransparent: false,
			layout: "horizontal"
		})

		expect(screen.getByRole<HTMLInputElement>("combobox", { name: "Text" }).value).toBe("URGENT")
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Font" }).value).toBe("Arial")
		fireEvent.click(screen.getByRole("combobox", { name: "Watermark" }))
		choose(await screen.findByRole("option", { name: "No watermark" }))
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({ type: "page.watermark", watermark: null })
	})

	it("keeps the document's picture when none is picked", async () => {
		const { execute } = renderDialog({ kind: "picture", washout: true })

		expect(screen.getByText("The document's picture")).toBeTruthy()
		fireEvent.click(screen.getByRole("combobox", { name: "Scale" }))
		choose(await screen.findByRole("option", { name: "200%" }))
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({ type: "page.watermark", watermark: { kind: "picture", scale: 200, washout: true } })
	})

	it("keeps the document's picture at its size when only its washout changes, and sends nothing unchanged", () => {
		const { execute } = renderDialog({ kind: "picture", washout: true })

		expect(screen.getByRole("combobox", { name: "Scale" }).textContent).toContain("Current size")
		expect(apply().hasAttribute("disabled")).toBe(true)
		fireEvent.click(screen.getByRole("switch", { name: "Washout" }))
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({ type: "page.watermark", watermark: { kind: "picture", keepSize: true, washout: false } })
	})

	it("gives back a picture picked when text is applied instead", async () => {
		const { execute, onInputDone, media } = renderDialog(null)

		await pickPicture()
		await chooseKind("Text")
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith(expect.objectContaining({ watermark: expect.objectContaining({ kind: "text" }) as unknown }))
		expect(onInputDone).toHaveBeenCalledTimes(1)
		expect(media.releaseMedia.mock.calls).toEqual([[7]])
	})

	it("gives back a picture picked when the watermark is removed instead", async () => {
		const { execute, media } = renderDialog({ kind: "picture", washout: true })

		await pickPicture()
		await chooseKind("No watermark")
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({ type: "page.watermark", watermark: null })
		expect(media.releaseMedia.mock.calls).toEqual([[7]])
	})

	it("leaves a picture to the watermark that takes it", async () => {
		const { execute, media } = renderDialog(null)

		await pickPicture()
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith(expect.objectContaining({ watermark: expect.objectContaining({ media: 7 }) as unknown }))
		cleanup()
		expect(media.releaseMedia).not.toHaveBeenCalled()
	})

	it("sends nothing for the document's text watermark unchanged", () => {
		renderDialog({ kind: "text", text: "URGENT", font: "Arial", color: "FF0000", semitransparent: false, layout: "horizontal" })

		expect(apply().hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByRole("combobox", { name: "Text" }), { target: { value: "DRAFT" } })
		expect(apply().hasAttribute("disabled")).toBe(false)
	})

	it("puts a watermark only some pages show on every page, unchanged", () => {
		const { execute } = renderDialog({ kind: "picture", washout: true, partial: true })

		expect(apply().hasAttribute("disabled")).toBe(false)
		fireEvent.click(apply())
		expect(execute).toHaveBeenCalledWith({ type: "page.watermark", watermark: { kind: "picture", keepSize: true, washout: true } })
	})
})

describe("watermark form", () => {
	it("sends what the form says, normalized as the editor takes it", () => {
		const form = watermarkForm(null, "CONFIDENTIAL")

		expect(watermarkCommand({ ...form, kind: "none" })).toBeNull()
		expect(watermarkCommand({ ...form, kind: "picture" })).toBeNull()
		expect(
			watermarkCommand({ ...form, kind: "picture", picture: { handle: 3, name: "logo.png" }, scale: 150, washout: false })
		).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", media: 3, scale: 150, washout: false }
		})
		expect(watermarkCommand({ ...form, font: "  Georgia " })).toMatchObject({ watermark: { font: "Georgia" } })
		expect(watermarkCommand({ ...form, text: "TWO\nLINES" })).toBeNull()
		// The document's picture, unchanged: nothing to send; its washout changed: its size kept.
		const own = watermarkForm({ kind: "picture", washout: false }, "CONFIDENTIAL")

		expect(own.scale).toBe("keep")
		expect(watermarkCommand(own)).toBeNull()
		expect(watermarkCommand({ ...own, washout: true })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", keepSize: true, washout: true }
		})
		expect(watermarkCommand({ ...own, scale: "auto" })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", washout: false }
		})
		// Another picture chosen while the size is kept: fitted to the margins.
		expect(watermarkCommand({ ...own, picture: { handle: 4, name: "new.png" } })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", media: 4, washout: false }
		})
	})

	it("takes the text the editor takes", () => {
		expect(watermarkTextValid("DRAFT")).toBe(true)
		expect(watermarkTextValid("x".repeat(256))).toBe(false)
		expect(watermarkTextValid("  ")).toBe(false)

		for (const text of ["TWO\u2028LINES", "A\uFFFE", "A\uD800"]) {
			expect(watermarkTextValid(text)).toBe(false)
		}
	})
})

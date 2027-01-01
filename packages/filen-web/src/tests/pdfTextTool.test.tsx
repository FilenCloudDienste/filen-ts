// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { isValidElement, type ReactNode } from "react"
import { matchPdfFont } from "@filen/office/core/pdfedit/fontMatch"
import { PdfEngineError, TEXT_EDIT_UNSAFE } from "@filen/office/dom/pdfedit"
import { PageViewport, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

// Tools › Edit text and Add text from the keyboard: each page is a focusable target; Enter puts the marker (or the new
// text's box) down, the arrows move it and Enter uses it. A spot without text and a failed read are told, never silent.

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`)
	})
}))

const toastError = vi.fn()
const logError = vi.fn()

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock("@/lib/log", () => ({ log: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/keymap/kbd.logic", () => ({ isMacPlatform: () => false }))

const { AddTextOverlay, EditTextOverlay, TextToolPanel } = await import("@/features/pdf/textEdit/textEditTool")
const { PdfLiveRegion } = await import("@/features/pdf/tools/pdfLiveRegion")

const VIEWPORT = new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 0 })

function setup(
	mode: "edit" | "add",
	textHit: (args: { page: number; point: readonly number[] }) => Promise<unknown>,
	textPrepare: (args: { text: string }) => Promise<unknown> = () => Promise.resolve(null),
	textPreview: () => Promise<unknown> = () => Promise.resolve({ status: "busy" }),
	tagged = false,
	onMissingGlyphs?: () => void
) {
	const calls: unknown[] = []
	const notices: ReactNode[] = []
	const session = {
		engine: {
			call: (op: string, args: { page: number; point: readonly number[]; text: string }) => {
				calls.push([op, args])

				if (op === "textPrepare") return textPrepare(args)
				if (op === "textPreview") return textPreview()

				return op === "textHit" ? textHit(args) : Promise.resolve(null)
			}
		},
		dispatch: (command: string, args: unknown) => {
			calls.push([command, args])

			return Promise.resolve({})
		},
		getSnapshot: () => ({ state: { tagged } }),
		onMissingGlyphs
	} as unknown as PdfEditSessionModel
	const context = fakeToolContext({
		edit: (change, dropped) => {
			void change(session).catch(() => dropped?.())
		},
		notify: notice => {
			notices.push(notice)
		}
	})
	const Overlay = mode === "add" ? AddTextOverlay : EditTextOverlay

	// `shown`: the page is near the view (far off, its overlay is unmounted and the tool's panel stays).
	const tool = (shown: boolean) => (
		<div>
			<PdfLiveRegion owner={context.swap} />
			<TextToolPanel
				context={context}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
			{shown ? (
				<Overlay
					context={context}
					page={2}
					viewport={VIEWPORT}
					widgets={null}
					editing
					document={{} as PdfDomDocument}
					variant={null}
				/>
			) : null}
		</div>
	)
	const { unmount, rerender } = render(tool(true))
	const scrollAway = (): void => {
		rerender(tool(false))
	}
	const scrollBack = (): void => {
		rerender(tool(true))
	}

	return { calls, notices, unmount, scrollAway, scrollBack }
}

const noticeKinds = (notices: readonly ReactNode[]): unknown[] =>
	notices.filter(isValidElement).map(notice => (notice.props as { kind?: unknown }).kind)

describe("text tools from the keyboard", () => {
	it("edits the text under the marker placed with Enter and the arrows", async () => {
		const { calls } = setup("edit", () => Promise.resolve({ kind: "none" }))
		const page = screen.getByRole("application", { name: 'previewPdfTextEditOnPage {"page":3}' })

		expect(page.tabIndex).toBe(0)
		expect(document.getElementById(page.getAttribute("aria-describedby") ?? "")?.textContent).toBe("previewPdfTextEditPlaceHint")

		act(() => {
			page.focus()
		})
		fireEvent.keyDown(page, { key: "Enter" })
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("previewPdfPlacementPosition")
		})
		fireEvent.keyDown(page, { key: "ArrowUp", shiftKey: true })
		fireEvent.keyDown(page, { key: "Enter" })

		// The marker's centre: the page centre, 10 pt up (display space, y down).
		await waitFor(() => {
			expect(calls).toContainEqual(["textHit", { page: 2, point: [300, 390] }])
		})
	})

	it("says there is no text where the marker was used", async () => {
		const { notices } = setup("edit", () => Promise.resolve({ kind: "none" }))
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		await waitFor(() => {
			expect(noticeKinds(notices)).toContain("noText")
		})
	})

	it("tells and logs a hit test that failed", async () => {
		const failure = new Error("engine trap")

		setup("edit", () => Promise.reject(failure))

		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledWith("previewPdfTextEditHitFailed")
		})
		expect(logError).toHaveBeenCalledWith("pdf", expect.any(String), { error: failure })
	})

	it("opens the new text's editor where its box was placed", async () => {
		setup("add", () => Promise.resolve({ kind: "none" }))

		const page = screen.getByRole("application", { name: 'previewPdfTextAddOnPage {"page":3}' })

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "previewPdfTextEditField" })).toBeTruthy()
		})
	})

	// The preview overlay would take a focus lost to nothing, and its Escape closes the file.
	it("gives the page the focus back when the editor closes", async () => {
		setup("add", () => Promise.resolve({ kind: "none" }))

		const page = screen.getByRole("application", { name: 'previewPdfTextAddOnPage {"page":3}' })

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		const field = await screen.findByRole("textbox", { name: "previewPdfTextEditField" })

		expect(document.activeElement).toBe(field)
		fireEvent.keyDown(field, { key: "Escape" })

		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
			expect(document.activeElement).toBe(page)
		})
	})
})

describe("applying a text edit", () => {
	// Add text's editor opened from the keyboard, the text typed and Done pressed.
	async function typeAndApply(text: string): Promise<HTMLTextAreaElement> {
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		fireEvent.input(field, { target: { value: text } })
		fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))

		return field
	}

	it.each([
		["refused as unsafe", () => Promise.reject(new PdfEngineError("notAllowed", TEXT_EDIT_UNSAFE)), "unsafe"],
		["failed", () => Promise.reject(new Error("engine trap")), null]
	])("keeps the editor open with the typed text when the edit is %s", async (_name, prepare, notice) => {
		toastError.mockClear()

		const { notices } = setup("add", () => Promise.resolve({ kind: "none" }), prepare)
		const field = await typeAndApply("A rewritten paragraph")

		await waitFor(() => {
			if (notice === null) expect(toastError).toHaveBeenCalledWith("previewPdfChangeFailed")
			else expect(noticeKinds(notices)).toContain(notice)
		})
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfTextEditDone" }).disabled).toBe(false)
		})
		expect(screen.getByRole("textbox", { name: "previewPdfTextEditField" })).toBe(field)
		expect(field.value).toBe("A rewritten paragraph")
		expect(field.readOnly).toBe(false)
	})

	it("closes the editor once the edit was made", async () => {
		const { calls } = setup(
			"add",
			() => Promise.resolve({ kind: "none" }),
			() => Promise.resolve({})
		)

		await typeAndApply("New text")
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
		})
		expect(calls.some(call => (call as unknown[])[0] === "textEdit.add")).toBe(true)
	})

	it.each([true, false])("tells of characters no font draws once the text was added (%s)", async missing => {
		const told = vi.fn()

		setup(
			"add",
			() => Promise.resolve({ kind: "none" }),
			() => Promise.resolve({ bytes: new Uint8Array(1), missing }),
			undefined,
			false,
			told
		)
		await typeAndApply("Done 👍")
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
		})
		expect(told).toHaveBeenCalledTimes(missing ? 1 : 0)
	})

	it("leaves no refusal notice once a retry after an unsafe refusal was made", async () => {
		let refuse = true
		const { notices } = setup(
			"add",
			() => Promise.resolve({ kind: "none" }),
			() => (refuse ? Promise.reject(new PdfEngineError("notAllowed", TEXT_EDIT_UNSAFE)) : Promise.resolve({}))
		)
		const field = await typeAndApply("Too much")

		await waitFor(() => {
			expect(noticeKinds(notices)).toContain("unsafe")
		})
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfTextEditDone" }).disabled).toBe(false)
		})

		refuse = false
		fireEvent.input(field, { target: { value: "Just right" } })
		fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))

		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
		})
		expect(notices.at(-1)).toBeNull()
	})
})

describe("what Done replaces", () => {
	const LINE = "Hello brave new world"
	const chars = Array.from(LINE, (c, index) => {
		const x = 72 + index * 6

		return { c, x, y: 120, quad: [x, 111, x + 6, 111, x, 123, x + 6, 123] }
	})
	const target = {
		text: LINE,
		chars,
		offsets: chars.map((_char, index) => index),
		frame: { origin: [72, 120], direction: [1, 0], width: null, lineHeight: 14 },
		clear: [60, 390],
		below: 680,
		others: [],
		mixed: false,
		bounds: [72, 111, 72 + chars.length * 6, 123],
		angle: 0,
		size: 12,
		color: 0,
		font: matchPdfFont({ name: "Helvetica", bold: false, italic: false, serif: false, mono: false }),
		fontName: "Helvetica",
		pageWidth: 600,
		pageHeight: 800
	}

	// The texts laid out and the glyphs replaced for `text` typed over the line, each letter 6 pt wide.
	async function replaced(text: string): Promise<{ laidOut: string[]; glyphs: string }> {
		const laidOut: string[] = []
		const { calls, unmount } = setup(
			"edit",
			() => Promise.resolve({ kind: "target", target }),
			args => {
				laidOut.push(args.text)

				return Promise.resolve({ bytes: new Uint8Array(1), width: args.text.length * 6, extents: [[0, args.text.length * 6]] })
			}
		)
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		fireEvent.input(field, { target: { value: text } })
		fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
		})

		unmount()

		const dispatched = calls.find(call => (call as unknown[])[0] === "textEdit.replace") as [string, { chars: { c: string }[] }]

		return { laidOut, glyphs: dispatched[1].chars.map(char => char.c).join("") }
	}

	it.each([["Hello brave\nnew world"], ["Hello brave \nnew world"]])("replaces the whole text for the line break in %j", async text => {
		expect(await replaced(text)).toEqual({ laidOut: [text], glyphs: LINE })
	})

	it("tells of the tags of a tagged document for an edit, not for line breaks typed at the end", async () => {
		const { calls, notices } = setup(
			"edit",
			() => Promise.resolve({ kind: "target", target }),
			args => Promise.resolve({ bytes: new Uint8Array(1), width: args.text.length * 6, extents: [[0, args.text.length * 6]] }),
			undefined,
			true
		)
		const told = (): boolean =>
			notices.some(notice => isValidElement<{ children?: unknown }>(notice) && notice.props.children === "previewPdfTagged")

		for (const text of [`${LINE}\n`, "Hello bold new world"]) {
			const page = screen.getByRole("application")

			fireEvent.keyDown(page, { key: "Enter" })
			fireEvent.keyDown(page, { key: "Enter" })

			const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

			fireEvent.input(field, { target: { value: text } })
			fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))
			await waitFor(() => {
				expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
			})

			const edited = text !== `${LINE}\n`

			expect(calls.some(call => (call as unknown[])[0] === "textEdit.replace")).toBe(edited)
			expect(told()).toBe(edited)
		}
	})

	it("replaces a word alone while the new one fits, else the rest of its line with it", async () => {
		expect(await replaced("Hello bold new world")).toEqual({ laidOut: ["bold"], glyphs: "brave" })
		expect(await replaced("Hello big brave new world")).toEqual({
			laidOut: ["big brave", "big brave new world"],
			glyphs: "brave new world"
		})
	})

	it("says so and keeps the typed text when the change would misplace a table's other cells", async () => {
		const cell = (c: string, x: number, y: number) => ({ c, x, y, quad: [x, y - 9, x + 6, y - 9, x, y + 3, x + 6, y + 3] })
		const table = {
			...target,
			text: "a\nb\nc\nd",
			chars: [cell("a", 72, 120), cell("b", 172, 120), cell("c", 72, 134), cell("d", 172, 134)],
			offsets: [0, 2, 4, 6],
			frame: { ...target.frame, width: 106 },
			clear: [60, 400],
			below: 650,
			others: [],
			mixed: false
		}
		const { calls, notices } = setup(
			"edit",
			() => Promise.resolve({ kind: "target", target: table }),
			({ text }) =>
				Promise.resolve({
					bytes: new Uint8Array(1),
					width: Math.max(...text.split("\n").map(line => line.length * 6)),
					extents: text.split("\n").map(line => [0, line.length * 6])
				})
		)
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		for (const text of ["a\na\nb\nc\nd", "x\ny\nc\nd"]) {
			notices.length = 0
			fireEvent.input(field, { target: { value: text } })
			fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))
			await waitFor(() => {
				expect(noticeKinds(notices)).toContain("crowded")
			})
			await waitFor(() => {
				expect(field.readOnly).toBe(false)
			})
			expect(field.value).toBe(text)
		}

		expect(calls.some(call => (call as unknown[])[0] === "textEdit.replace")).toBe(false)
	})
})

describe("the page under the text editor", () => {
	const TARGET = {
		text: "Hello",
		chars: [{ c: "H", x: 72, y: 120, quad: [72, 111, 80, 111, 72, 123, 80, 123] }],
		offsets: [0],
		frame: { origin: [72, 120], direction: [1, 0], width: null, lineHeight: 14 },
		clear: [60, 390],
		below: 680,
		others: [],
		mixed: false,
		bounds: [72, 111, 100, 123],
		angle: 0,
		size: 12,
		color: 0,
		font: matchPdfFont({ name: "Helvetica", bold: false, italic: false, serif: false, mono: false }),
		fontName: "Helvetica",
		pageWidth: 600,
		pageHeight: 800
	}

	// Closed or handed to a canvas it reads 0 wide.
	class FakeBitmap {
		width = 64
		readonly height = 32
		readonly close = vi.fn(() => {
			this.width = 0
		})
	}

	function openEditor(preview: () => Promise<unknown>) {
		const result = setup("edit", () => Promise.resolve({ kind: "target", target: TARGET }), undefined, preview)
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })

		return result
	}

	it("draws the page without the text under a clear editor, and drops it when the editor closes", async () => {
		vi.stubGlobal("ImageBitmap", FakeBitmap)

		const bitmap = new FakeBitmap()
		const { calls } = openEditor(() => Promise.resolve({ status: "clean", bitmap, tile: [140, 218, 204, 250], scale: 2 }))
		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })
		const patch = document.querySelector<HTMLCanvasElement>("[data-slot=pdf-text-patch]")

		expect(calls).toContainEqual(["textPreview", { page: 2, chars: TARGET.chars, rect: TARGET.bounds, scale: window.devicePixelRatio }])
		// Drawn at 2 device px per point, shown at the view's 1 CSS px per point.
		expect(patch?.style.left).toBe("70px")
		expect(patch?.style.width).toBe("32px")
		expect(field.className).toContain("bg-transparent")

		fireEvent.keyDown(field, { key: "Escape" })
		await waitFor(() => {
			expect(document.querySelector("[data-slot=pdf-text-patch]")).toBeNull()
		})
		expect(bitmap.close).toHaveBeenCalled()
		vi.unstubAllGlobals()
	})

	it("keeps the typed text and draws the page again when its view comes back", async () => {
		vi.stubGlobal("ImageBitmap", FakeBitmap)

		const transfer = vi.fn((bitmap: FakeBitmap) => {
			bitmap.width = 0
		})
		const context = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValue({ transferFromImageBitmap: transfer } as unknown as null)
		let busy = false
		const { calls, scrollAway, scrollBack } = openEditor(() =>
			Promise.resolve(busy ? { status: "busy" } : { status: "clean", bitmap: new FakeBitmap(), tile: [140, 218, 204, 250], scale: 2 })
		)
		const previews = (): number => calls.filter(call => (call as unknown[])[0] === "textPreview").length
		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		fireEvent.input(field, { target: { value: "A rewritten\nparagraph" } })
		expect(transfer).toHaveBeenCalledTimes(1)

		// Busy: the box veils the page's own text, and asks no more than once.
		busy = true
		scrollAway()
		scrollBack()

		const veiled = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		expect(veiled).not.toBe(field)
		expect(veiled.value).toBe("A rewritten\nparagraph")
		expect(veiled.rows).toBe(2)
		expect(document.activeElement).not.toBe(veiled)
		expect(veiled.className).toContain("bg-background/80")
		await waitFor(() => {
			expect(previews()).toBe(2)
		})
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(previews()).toBe(2)

		busy = false
		scrollAway()
		scrollBack()
		await waitFor(() => {
			expect(transfer).toHaveBeenCalledTimes(2)
		})

		const back = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		expect(back.value).toBe("A rewritten\nparagraph")
		expect(back.className).toContain("bg-transparent")
		context.mockRestore()
		vi.unstubAllGlobals()
	})

	it("keeps new text typed on a page scrolled away while its edit failed", async () => {
		let fail: (error: Error) => void = () => undefined
		const { scrollAway, scrollBack } = setup(
			"add",
			() => Promise.resolve({ kind: "none" }),
			() =>
				new Promise((_resolve, reject) => {
					fail = reject
				})
		)
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.input(await screen.findByRole("textbox", { name: "previewPdfTextEditField" }), { target: { value: "Added" } })
		fireEvent.click(screen.getByRole("button", { name: "previewPdfTextEditDone" }))
		scrollAway()
		fail(new Error("engine trap"))
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledWith("previewPdfChangeFailed")
		})
		scrollBack()

		const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		expect(field.value).toBe("Added")
		expect(field.readOnly).toBe(false)
	})

	it("refuses text Done would refuse before the editor opens", async () => {
		const { notices } = openEditor(() => Promise.resolve({ status: "unsafe" }))

		await waitFor(() => {
			expect(noticeKinds(notices)).toContain("unsafe")
		})
		expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
	})

	it("opens a veiled editor when the page could not be drawn", async () => {
		openEditor(() => Promise.resolve({ status: "busy" }))

		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "previewPdfTextEditField" })

		expect(field.className).toContain("bg-background/80")
		expect(document.querySelector("[data-slot=pdf-text-patch]")).toBeNull()
	})

	it("drops an answer that comes once the tool ended, with its drawing", async () => {
		vi.stubGlobal("ImageBitmap", FakeBitmap)

		const bitmap = new FakeBitmap()
		let answer: (preview: unknown) => void = () => undefined
		const { calls, notices, unmount } = openEditor(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)

		await waitFor(() => {
			expect(calls.some(call => (call as unknown[])[0] === "textPreview")).toBe(true)
		})
		unmount()

		const told = notices.length

		answer({ status: "clean", bitmap, tile: [140, 218, 204, 250], scale: 2 })
		await waitFor(() => {
			expect(bitmap.close).toHaveBeenCalledTimes(1)
		})
		expect(notices).toHaveLength(told)

		// The tool chosen again starts without an editor.
		setup("edit", () => Promise.resolve({ kind: "none" }))
		expect(screen.queryByRole("textbox", { name: "previewPdfTextEditField" })).toBeNull()
		vi.unstubAllGlobals()
	})

	it.each([
		["a refusal", () => Promise.resolve({ kind: "refused" })],
		["a failure", () => Promise.reject(new Error("engine trap"))]
	])("tells nothing of %s that comes once the tool ended", async (_name, hit) => {
		toastError.mockClear()

		let answer: () => void = () => undefined
		const { notices, unmount } = setup("edit", () =>
			new Promise<void>(resolve => {
				answer = resolve
			}).then(hit)
		)
		const page = screen.getByRole("application")

		fireEvent.keyDown(page, { key: "Enter" })
		fireEvent.keyDown(page, { key: "Enter" })
		unmount()
		answer()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(noticeKinds(notices)).toEqual([])
		expect(toastError).not.toHaveBeenCalled()
	})
})

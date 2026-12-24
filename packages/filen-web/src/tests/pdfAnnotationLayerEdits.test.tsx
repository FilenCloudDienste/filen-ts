// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import type { PdfAnnotationInfo } from "@filen/office/core/pdfedit/annotations"
import { MupdfPdfDocument, PageViewport, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditPhase, PdfEditSwap } from "@/features/pdf/session/swap"
import type { PdfToolContext, PdfToolOverlayProps } from "@/features/pdf/tools/registry"
import type { PdfPagesController } from "@/features/pdf/pages/pagesController"
import { fakeInstance } from "@/tests/support/fakeInstance"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

// The annotation layer's changes against an editor that answers late, refuses or never comes, an overlay that goes
// away while text is typed, a second pointer, and an input method's keys.

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const overlays = await import("@/features/pdf/annotations/annotationOverlays")
const { annotationStoreOf } = await import("@/features/pdf/annotations/annotationStore")

type Change = (session: PdfEditSessionModel) => Promise<unknown>
type OverlayName = keyof typeof overlays

const TEXT_BOX = {
	id: "9R",
	subtype: "FreeText",
	rect: [100, 600, 300, 640],
	titleObj: { str: "Ada" },
	contentsObj: { str: "Hi" }
}
const SQUARE = { ...TEXT_BOX, id: "4R", subtype: "Square", rect: [100, 600, 200, 700], contentsObj: { str: "" } }

function viewerDocument(annotations: unknown[]): PdfDomDocument {
	const page = {
		rotate: 0,
		getAnnotations: () => Promise.resolve(annotations),
		getTextContent: () => Promise.resolve({ items: [] })
	}

	return { getPage: () => Promise.resolve(page) } as unknown as PdfDomDocument
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

interface Options {
	readonly variant?: string
	readonly annotations?: unknown[]
	readonly document?: PdfDomDocument
	readonly editable?: boolean
	// How a change the layer hands over runs; by default at once, on `session`.
	readonly edit?: (change: Change, dropped: (() => void) | undefined, session: PdfEditSessionModel) => void
	readonly dispatch?: () => Promise<unknown>
	readonly context?: Partial<PdfToolContext>
	// The editor's engine, for what a change reads of the document; by default its reads fail.
	readonly engine?: { readonly call: (op: string) => Promise<unknown> }
}

async function mount(name: OverlayName, options: Options = {}) {
	const commands: [string, unknown][] = []
	const phase: { current: PdfEditPhase } = { current: { kind: "view" } }
	const warm = vi.fn()
	const swap = { warm, getSnapshot: () => phase.current } as unknown as PdfEditSwap
	const dispatch = (command: string, args: unknown) => {
		commands.push([command, args])

		return options.dispatch?.() ?? Promise.resolve({ state: { revision: 1 }, created: { page: 0, id: 77 } })
	}
	const session = {
		dispatch,
		dispatchText: dispatch,
		engine: options.engine ?? { call: () => Promise.reject(new Error("no engine")) },
		getSnapshot: () => ({ state: { revision: 1 } })
	} as unknown as PdfEditSessionModel
	const finish = vi.fn()
	const refused = vi.fn()
	const store = annotationStoreOf(swap)
	const selectRef = vi.spyOn(store, "selectRef")
	const props: PdfToolOverlayProps = {
		context: fakeToolContext({
			swap,
			finish,
			edit: (change, dropped) => {
				if (options.edit === undefined) void change(session).catch(refused)
				else options.edit(change, dropped, session)
			},
			...options.context
		}),
		page: 0,
		viewport: new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 0 }),
		widgets: null,
		editing: false,
		document: options.document ?? viewerDocument(options.annotations ?? []),
		variant: options.variant ?? null
	}
	const element = (shown: OverlayName, editable: boolean, document = props.document) => {
		const Overlay = overlays[shown]

		return (
			<Overlay
				{...props}
				context={{ ...props.context, editable }}
				document={document}
			/>
		)
	}
	const view = render(element(name, options.editable ?? true))
	const layer = (): HTMLElement => {
		const found = view.container.querySelector<HTMLElement>("[data-pdf-annotation-layer]")

		if (found === null) throw new Error("no layer")

		return found
	}

	Element.prototype.setPointerCapture = () => undefined
	await act(flush)

	return {
		commands,
		finish,
		refused,
		store,
		selectRef,
		phase,
		warm,
		view,
		layer,
		editor: () => view.container.querySelector<HTMLTextAreaElement>("textarea"),
		show: (shown: OverlayName, editable = true) => {
			view.rerender(element(shown, editable))
		},
		// The editor takes over, with `annotations` on the page.
		takeOver: (shown: OverlayName, annotations: readonly PdfAnnotationInfo[]) => {
			phase.current = { kind: "editing" } as PdfEditPhase
			vi.spyOn(store, "annotations").mockReturnValue(annotations)
			view.rerender(element(shown, true, Object.create(MupdfPdfDocument.prototype) as PdfDomDocument))
		}
	}
}

type Mounted = Awaited<ReturnType<typeof mount>>

function point(target: HTMLElement, type: "Down" | "Move" | "Up", x: number, y: number, init: PointerEventInit = {}): void {
	fireEvent[`pointer${type}`](target, { clientX: x, clientY: y, button: 0, pointerId: 1, ...init })
}

function click(target: HTMLElement, x: number, y: number, init: PointerEventInit = {}): void {
	point(target, "Down", x, y, init)
	point(target, "Up", x, y, init)
}

function type(mounted: Mounted, text: string): HTMLTextAreaElement {
	const editor = mounted.editor()

	if (editor === null) throw new Error("no editor")

	fireEvent.change(editor, { target: { value: text } })

	return editor
}

afterEach(() => {
	Reflect.deleteProperty(Element.prototype, "setPointerCapture")
})

describe("a one-shot tool whose change waits for the editor", () => {
	it("ends once, when the change is handed over, not when it lands", async () => {
		let land: () => void = () => undefined
		const mounted = await mount("ShapesOverlay", {
			variant: "Square",
			dispatch: () =>
				new Promise(resolve => {
					land = () => {
						resolve({ state: { revision: 1 } })
					}
				})
		})

		point(mounted.layer(), "Down", 100, 100)
		point(mounted.layer(), "Move", 200, 200)
		point(mounted.layer(), "Up", 200, 200)
		await act(flush)

		expect(mounted.commands).toHaveLength(1)
		expect(mounted.finish).toHaveBeenCalledTimes(1)

		land()
		await act(flush)
		expect(mounted.finish).toHaveBeenCalledTimes(1)
	})
})

describe("strokes drawn one after another", () => {
	it("join into one drawing, unless the first one's page moved before it was put there", async () => {
		for (const [page, second] of [
			[0, "annotations.inkStroke"],
			[1, "annotations.ink"]
		] as const) {
			const mounted = await mount("DrawOverlay", {
				dispatch: () => Promise.resolve({ state: { revision: 1 }, created: { page, id: 77 } })
			})

			for (const y of [10, 60]) {
				point(mounted.layer(), "Down", 10, y)
				point(mounted.layer(), "Move", 50, y)
				point(mounted.layer(), "Up", 90, y)
				await act(flush)
			}

			expect(mounted.commands.map(([command]) => command)).toEqual(["annotations.ink", second])
			mounted.view.unmount()
		}
	})
})

describe("a file attachment", () => {
	const ATTACHMENT: PdfAnnotationInfo = {
		page: 0,
		id: 9,
		type: "FileAttachment",
		rect: [100, 100, 120, 120],
		color: [0, 0, 0],
		interiorColor: null,
		opacity: 1,
		width: 1,
		author: "",
		created: null,
		modified: null,
		text: "",
		replyTo: null,
		geometry: null,
		locked: false
	}

	it("is downloaded by a read, from where its page stands by then", async () => {
		const edits: unknown[][] = []
		const followed = vi.fn(() => Promise.resolve())
		const follow = vi.fn(() => followed)
		const mounted = await mount("SelectOverlay", {
			context: {
				pages: fakeInstance<PdfPagesController>({ follow }),
				edit: (...args) => {
					edits.push(args)
				}
			}
		})

		act(() => {
			mounted.store.select(ATTACHMENT)
		})
		await act(flush)
		fireEvent.click(mounted.view.getByRole("button", { name: "previewPdfAnnotAttachmentDownloadAny" }))

		expect(follow).toHaveBeenCalledOnce()
		expect(edits).toEqual([[followed, undefined, "read"]])
	})
})

const LINES = "one\ntwo\nthree\nfour\nfive"

describe("an existing text box's editor", () => {
	const RED = {
		...TEXT_BOX,
		defaultAppearanceData: { fontSize: 24, fontName: "TiRo", fontColor: new Uint8ClampedArray([255, 0, 0]) }
	}

	it("looks like the box and covers it, opened by either tool; a new box's shows the page", async () => {
		for (const tool of ["SelectOverlay", "TextBoxOverlay"] as const) {
			const mounted = await mount(tool, { annotations: [RED] })

			if (tool === "SelectOverlay") fireEvent.doubleClick(mounted.view.getByRole("button"))
			else click(mounted.layer(), 200, 180)

			const style = mounted.editor()?.style

			expect(style?.fontSize).toBe("24px")
			expect(style?.color).toBe("rgb(255, 0, 0)")
			expect(style?.fontFamily).toContain("Times")
			expect(style?.backgroundColor).toBe("rgb(255, 255, 255)")
			mounted.view.unmount()
		}

		const placed = await mount("TextBoxOverlay")

		click(placed.layer(), 300, 300)
		expect(placed.editor()?.style.fontSize).toBe("12px")
		expect(placed.editor()?.style.backgroundColor).toBe("")
	})

	it("is covered by its own fill, or a dark backing under light text", async () => {
		const white = { ...RED.defaultAppearanceData, fontColor: new Uint8ClampedArray([255, 255, 255]) }

		for (const [box, paper] of [
			[{ ...RED, color: new Uint8ClampedArray([0, 0, 128]) }, "rgb(0, 0, 128)"],
			[{ ...RED, defaultAppearanceData: white }, "rgb(64, 64, 64)"]
		] as const) {
			const mounted = await mount("SelectOverlay", { annotations: [box] })

			fireEvent.doubleClick(mounted.view.getByRole("button"))
			expect(mounted.editor()?.style.backgroundColor).toBe(paper)
			mounted.view.unmount()
		}
	})

	// A callout as pdf.js reports it: its rect takes in the leader and the anchor.
	const CALLOUT = { ...RED, it: "FreeTextCallout", rect: [30, 400, 300, 640], hasAppearance: true }
	const READ: PdfAnnotationInfo = {
		page: 0,
		id: 9,
		type: "FreeText",
		rect: [100, 160, 300, 200],
		color: [0, 0, 1],
		interiorColor: null,
		opacity: 1,
		width: 1,
		author: "",
		created: null,
		modified: null,
		text: "Hi",
		replyTo: null,
		geometry: "rect",
		locked: false,
		anchor: [30, 400],
		size: 18,
		font: "TiRo",
		align: "right"
	}

	it("shows the page around a callout until the editor tells its box", async () => {
		const mounted = await mount("SelectOverlay", { annotations: [CALLOUT] })

		fireEvent.doubleClick(mounted.view.getByRole("button"))
		expect(mounted.editor()?.style.backgroundColor).toBe("")
	})

	it("starts the editor, and takes the box's place and look from it, the text typed and its focus kept", async () => {
		for (const [tool, text] of [
			["SelectOverlay", "Hi"],
			["TextBoxOverlay", LINES]
		] as const) {
			const mounted = await mount(tool, { annotations: [CALLOUT] })

			if (tool === "SelectOverlay") fireEvent.doubleClick(mounted.view.getByRole("button"))
			else click(mounted.layer(), 200, 180)

			expect(mounted.warm).toHaveBeenCalled()

			const editor = mounted.editor()

			if (text !== "Hi") type(mounted, text)

			mounted.takeOver(tool, [READ])
			expect(mounted.editor()).toBe(editor)
			expect(document.activeElement).toBe(editor)
			expect(editor?.value).toBe(text)

			const style = editor?.style

			expect(style?.fontSize).toBe("18px")
			expect(style?.color).toBe("rgb(0, 0, 255)")
			expect(style?.textAlign).toBe("right")
			expect(style?.backgroundColor).toBe("rgb(255, 255, 255)")
			expect(Number.parseFloat(style?.left ?? "")).toBeCloseTo((100 / 600) * 100)
			expect(Number.parseFloat(style?.top ?? "")).toBeCloseTo((160 / 800) * 100)
			expect(Number.parseFloat(style?.width ?? "")).toBeCloseTo((200 / 600) * 100)

			const height = (Number.parseFloat(style?.height ?? "") / 100) * 800

			if (text === "Hi") expect(height).toBeCloseTo(40)
			else expect(height).toBeGreaterThanOrEqual(5 * 18 * 1.2)

			mounted.view.unmount()
			await act(flush)
			expect(mounted.commands.map(([command]) => command)).toEqual(text === "Hi" ? [] : ["annotations.text"])
		}
	})
})

describe("a text box that outgrows its size", () => {
	const height = (element: HTMLElement | null): number => (Number.parseFloat(element?.style.height ?? "") / 100) * 800

	it("grows while a new box is typed into, and is placed as tall as shown", async () => {
		for (const [variant, command] of [
			[undefined, "annotations.textBox"],
			["callout", "annotations.callout"]
		] as const) {
			const mounted = await mount("TextBoxOverlay", variant === undefined ? {} : { variant })

			click(mounted.layer(), 300, 300)
			expect(height(mounted.editor())).toBeCloseTo(40)
			type(mounted, LINES)

			const shown = height(mounted.editor())

			expect(shown).toBeGreaterThanOrEqual(5 * 14.4)
			mounted.view.unmount()
			await act(flush)

			const [[name, args] = ["", {}]] = mounted.commands
			const { rect } = args as { rect: readonly number[] }

			expect(name).toBe(command)
			expect((rect[3] ?? 0) - (rect[1] ?? 0)).toBeCloseTo(shown)
		}
	})

	it("takes its new rect along with an existing box's new text, from the box as the editor has it", async () => {
		const box: PdfAnnotationInfo = {
			page: 0,
			id: 9,
			type: "FreeText",
			rect: [100, 160, 300, 200],
			color: [0, 0, 0],
			interiorColor: null,
			opacity: 1,
			width: 0,
			author: "",
			created: null,
			modified: null,
			text: "Hi",
			replyTo: null,
			geometry: "rect",
			locked: false,
			size: 12,
			font: "Helv"
		}
		const call = vi.fn((op: string) =>
			Promise.resolve(op === "annotations" ? [{ page: 0, annotations: [box] }] : [{ width: 600, height: 800, label: "1" }])
		)
		const mounted = await mount("SelectOverlay", { annotations: [TEXT_BOX], engine: { call } })

		fireEvent.doubleClick(mounted.view.getByRole("button"))
		type(mounted, LINES)
		mounted.show("DrawOverlay")
		await act(flush)

		const [[command, args] = ["", {}]] = mounted.commands
		const { rect } = args as { rect: readonly number[] }

		expect(command).toBe("annotations.text")
		expect(rect.slice(0, 3)).toEqual([100, 160, 300])
		expect(rect[3]).toBeGreaterThanOrEqual(160 + 5 * 14.4)
		expect(mounted.commands).toHaveLength(1)

		// Text that fits leaves the box as it is.
		mounted.show("SelectOverlay")
		await act(flush)
		fireEvent.doubleClick(mounted.view.getByRole("button"))
		type(mounted, "Hello")
		mounted.show("DrawOverlay")
		await act(flush)
		expect(mounted.commands[1]).toEqual(["annotations.text", { page: 0, id: 9, text: "Hello" }])
	})
})

describe("a text box whose overlay goes away while it is typed in", () => {
	it("is committed when another tool is picked, which stays, with nothing selected", async () => {
		const mounted = await mount("TextBoxOverlay")

		click(mounted.layer(), 300, 300)
		type(mounted, "A paragraph")
		mounted.show("ShapesOverlay")
		await act(flush)

		expect(mounted.commands).toEqual([["annotations.textBox", expect.objectContaining({ text: "A paragraph" })]])
		expect(mounted.finish).not.toHaveBeenCalled()
		expect(mounted.selectRef).not.toHaveBeenCalled()
	})

	it("is committed when its page scrolls away, a callout with its anchor", async () => {
		const mounted = await mount("TextBoxOverlay", { variant: "callout" })

		click(mounted.layer(), 100, 300)
		type(mounted, "Look here")
		mounted.view.unmount()
		await act(flush)

		expect(mounted.commands).toEqual([["annotations.callout", expect.objectContaining({ text: "Look here", anchor: [100, 300] })]])
	})

	it("commits an existing box's changed text, and nothing when it is unchanged", async () => {
		for (const [text, expected] of [
			["Hi there", [["annotations.text", { page: 0, id: 9, text: "Hi there" }]]],
			["Hi", []]
		] as const) {
			const mounted = await mount("SelectOverlay", { annotations: [TEXT_BOX] })
			const box = mounted.view.getByRole("button")

			fireEvent.doubleClick(box)

			const editor = mounted.editor()

			if (editor === null) throw new Error("no editor")
			if (text !== editor.value) type(mounted, text)

			mounted.show("DrawOverlay")
			await act(flush)
			expect(mounted.commands).toEqual(expected)
			mounted.view.unmount()
		}
	})

	it("is not committed after Escape, nor twice after it ended", async () => {
		const escaped = await mount("TextBoxOverlay")

		click(escaped.layer(), 300, 300)

		const editor = type(escaped, "Dropped")

		// The tool ends in the same event: the overlay goes before it renders the ended edit.
		act(() => {
			fireEvent.keyDown(editor, { key: "Escape" })
			escaped.view.unmount()
		})
		await act(flush)
		expect(escaped.commands).toEqual([])

		const ended = await mount("TextBoxOverlay")

		click(ended.layer(), 300, 300)

		const typed = type(ended, "Once")

		act(() => {
			fireEvent.keyDown(typed, { key: "Enter", ctrlKey: true })
			ended.view.unmount()
		})
		await act(flush)
		expect(ended.commands).toHaveLength(1)
	})

	it("is not committed on an editor whose changes were discarded", async () => {
		const mounted = await mount("TextBoxOverlay", { document: Object.create(MupdfPdfDocument.prototype) as PdfDomDocument })

		click(mounted.layer(), 300, 300)
		type(mounted, "Discarded")
		mounted.phase.current = { kind: "view" }
		mounted.view.unmount()
		await act(flush)

		expect(mounted.commands).toEqual([])
	})
})

function drag(mounted: Mounted): void {
	const target = mounted.view.getAllByRole("button")[0]

	if (target === undefined) throw new Error("no annotation")

	point(target, "Down", 150, 150)
	point(target, "Move", 180, 170)
	point(target, "Up", 180, 170)
}

const selectedRect = (mounted: Mounted) => mounted.store.getState().selected?.rect

describe("moving an annotation the editor does not move", () => {
	it("puts the frame back when the change is refused, and still reports it", async () => {
		const mounted = await mount("SelectOverlay", {
			annotations: [SQUARE],
			dispatch: () => Promise.reject(new Error("notAllowed"))
		})
		const read: PdfAnnotationInfo = {
			page: 0,
			id: 4,
			type: "Square",
			rect: [100, 100, 200, 200],
			color: [0, 0, 0],
			interiorColor: null,
			opacity: 1,
			width: 1,
			author: "",
			created: null,
			modified: null,
			text: "",
			replyTo: null,
			geometry: "rect",
			locked: false
		}

		vi.spyOn(mounted.store, "annotations").mockReturnValue([read])
		drag(mounted)
		expect(selectedRect(mounted)).toEqual([130, 120, 230, 220])
		await act(flush)

		expect(mounted.commands).toHaveLength(1)
		expect(mounted.refused).toHaveBeenCalledTimes(1)
		expect(mounted.store.getState().selected).toBe(read)
	})

	it("puts the frame back when the change is dropped", async () => {
		let drop: (() => void) | undefined
		const mounted = await mount("SelectOverlay", {
			annotations: [SQUARE],
			edit: (_change, dropped) => {
				drop = dropped
			}
		})

		drag(mounted)
		expect(selectedRect(mounted)).toEqual([130, 120, 230, 220])
		act(() => {
			drop?.()
		})

		expect(selectedRect(mounted)).toEqual([100, 100, 200, 200])
	})

	it("selects but never drags where editing isn't allowed, also when that ends mid-drag", async () => {
		const mounted = await mount("SelectOverlay", { annotations: [SQUARE], editable: false })

		drag(mounted)
		expect(selectedRect(mounted)).toEqual([100, 100, 200, 200])

		mounted.show("SelectOverlay", true)

		const target = mounted.view.getAllByRole("button")[0] ?? mounted.layer()

		point(target, "Down", 150, 150)
		point(target, "Move", 180, 170)
		mounted.show("SelectOverlay", false)
		point(target, "Up", 180, 170)

		expect(selectedRect(mounted)).toEqual([100, 100, 200, 200])
		expect(mounted.commands).toEqual([])
	})
})

describe("pointers on the page", () => {
	it("a middle or right click places nothing, nor does a release whose press was elsewhere", async () => {
		const note = await mount("NoteOverlay")

		click(note.layer(), 100, 100, { button: 1 })
		click(note.layer(), 100, 100, { button: 2 })
		point(note.layer(), "Up", 100, 100)
		expect(note.store.getState().composing).toBeNull()

		const attach = await mount("AttachOverlay")

		click(attach.layer(), 100, 100, { button: 1 })
		expect(attach.store.getState().attachWanted).toBeNull()

		const poly = await mount("ShapesOverlay", { variant: "Polygon" })

		click(poly.layer(), 100, 100)
		click(poly.layer(), 300, 100, { button: 2 })
		point(poly.layer(), "Move", 200, 200)
		expect(poly.view.container.querySelector("polygon.fo-pdf-tool-draft")?.getAttribute("points")).toBe("100,100 200,200")
	})

	it("a tap that ended the tool keeps its click off the page below, any other tap has it", async () => {
		const touch = { pointerType: "touch", isPrimary: true }
		// The browser's default of a tap is its mouse events and click, sent once the overlay is gone.
		const tap = async (mounted: Mounted, x: number, y: number): Promise<boolean> => {
			const layer = mounted.layer()

			click(layer, x, y, touch)
			await act(flush)

			if (mounted.finish.mock.calls.length > 0) mounted.show("SelectOverlay")

			return fireEvent.touchEnd(layer)
		}

		for (const [name, variant] of [
			["StampOverlay", "Approved"],
			["ShapesOverlay", "Square"],
			["NoteOverlay", undefined]
		] as const) {
			const mounted = await mount(name, variant === undefined ? {} : { variant })

			expect(await tap(mounted, 100, 100)).toBe(false)
			mounted.view.unmount()
		}

		const poly = await mount("ShapesOverlay", { variant: "Polygon" })

		expect(await tap(poly, 100, 100)).toBe(true)
		expect(await tap(poly, 300, 100)).toBe(true)
		expect(await tap(poly, 300, 300)).toBe(true)
		expect(await tap(poly, 100, 100)).toBe(false)
		expect(poly.commands).toHaveLength(1)

		// A new text box keeps its tap (its editor takes the focus); a tap beside it commits it and ends the tool.
		const textBox = await mount("TextBoxOverlay")

		expect(await tap(textBox, 100, 100)).toBe(true)
		type(textBox, "Typed")
		expect(await tap(textBox, 500, 700)).toBe(false)
		expect(textBox.commands).toHaveLength(1)
	})

	it("a second finger leaves the first one's stroke alone", async () => {
		const mounted = await mount("DrawOverlay")
		const layer = mounted.layer()

		point(layer, "Down", 10, 10, { isPrimary: true, pointerType: "touch" })
		point(layer, "Move", 50, 10, { isPrimary: true, pointerType: "touch" })
		point(layer, "Down", 400, 700, { pointerId: 2, pointerType: "touch" })
		point(layer, "Move", 410, 700, { pointerId: 2, pointerType: "touch" })
		point(layer, "Up", 410, 700, { pointerId: 2, pointerType: "touch" })
		expect(mounted.commands).toEqual([])
		point(layer, "Up", 90, 10, { isPrimary: true, pointerType: "touch" })
		await act(flush)

		expect(mounted.commands).toHaveLength(1)

		const [stroke] = (mounted.commands[0]?.[1] as { readonly strokes: [number, number][][] }).strokes

		expect(stroke?.[0]).toEqual([10, 10])
		expect(stroke?.every(([, y]) => y === 10)).toBe(true)
	})

	it("a pen takes over from the palm resting on the page, and not the other way round", async () => {
		const mounted = await mount("DrawOverlay")
		const layer = mounted.layer()
		const palm = { pointerId: 1, isPrimary: true, pointerType: "touch" }
		const pen = { pointerId: 2, isPrimary: true, pointerType: "pen" }

		point(layer, "Down", 400, 700, palm)
		point(layer, "Down", 10, 10, pen)
		point(layer, "Move", 410, 700, palm)
		point(layer, "Move", 50, 10, pen)
		point(layer, "Up", 410, 700, palm)
		point(layer, "Down", 400, 700, { ...palm, pointerId: 3 })
		point(layer, "Up", 90, 10, pen)
		point(layer, "Up", 400, 700, { ...palm, pointerId: 3 })
		await act(flush)

		expect(mounted.commands).toHaveLength(1)

		const [stroke] = (mounted.commands[0]?.[1] as { readonly strokes: [number, number][][] }).strokes

		expect(stroke?.[0]).toEqual([10, 10])
		expect(stroke?.every(([, y]) => y === 10)).toBe(true)
	})

	it("a press whose end was never seen blocks no later one", async () => {
		const mounted = await mount("NoteOverlay")

		// The same mouse again, and a new touch after a lost one.
		point(mounted.layer(), "Down", 50, 50)
		click(mounted.layer(), 100, 100)
		expect(mounted.store.getState().composing).toMatchObject({ at: [100, 100] })

		point(mounted.layer(), "Down", 50, 50, { pointerId: 5, isPrimary: true, pointerType: "touch" })
		click(mounted.layer(), 200, 200, { pointerId: 6, isPrimary: true, pointerType: "touch" })
		expect(mounted.store.getState().composing).toMatchObject({ at: [200, 200] })

		point(mounted.layer(), "Down", 50, 50, { pointerId: 7, isPrimary: true, pointerType: "touch" })
		fireEvent.lostPointerCapture(mounted.layer(), { pointerId: 7 })
		click(mounted.layer(), 300, 300, { pointerId: 1, isPrimary: true, pointerType: "mouse" })
		expect(mounted.store.getState().composing).toMatchObject({ at: [300, 300] })
	})
})

describe("an input method in a text box", () => {
	it("keeps the box and its text on a composing Escape; a plain one drops it", async () => {
		const mounted = await mount("TextBoxOverlay")

		click(mounted.layer(), 300, 300)

		const editor = type(mounted, "line one")

		fireEvent.keyDown(editor, { key: "Escape", isComposing: true, keyCode: 229 })
		expect(mounted.editor()?.value).toBe("line one")

		fireEvent.keyDown(editor, { key: "Escape" })
		await waitFor(() => {
			expect(mounted.editor()).toBeNull()
		})
		expect(mounted.commands).toEqual([])
	})
})

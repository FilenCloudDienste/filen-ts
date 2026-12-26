// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
import type { TextCommand, TextDefaults } from "../core/presentation/edit/commands/text"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type RunProps, type ShapeRef, type TextBody } from "../core/presentation/model"
import type { TextSeed } from "../core/presentation/output"
import { bodyToDoc, docToBody, presentationTextSchema } from "../core/presentation/text/schema"
import type { TextEditController } from "../react/presentation/edit/text/controller"
import { createTextEditing } from "../react/presentation/edit/text/editing"
import {
	copiedRunProps,
	createFormatPainter,
	disposeFormatPainter,
	formatPainterOf,
	paintRuns,
	seedRunProps,
	type FormatPainterHost
} from "../react/presentation/edit/text/painter"

// The Format Painter for text: it carries a run's look (not its link or language), paints it over a selection or a
// shape's whole text in one step, and turns itself off after one use unless kept on.

const SLIDE = slideRef(256)
const LINUX_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
const MAC_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
const RED = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } as const

const BODY: TextBody = {
	bodyPr: {},
	paragraphs: [
		{
			pPr: {},
			runs: [
				{ kind: "r", text: "Source", rPr: { b: true, sz: 3200, fill: RED, lang: "en-GB" } },
				{ kind: "r", text: " target", rPr: { i: true, lang: "de-DE", hlinkClick: { kind: "url", href: "https://filen.io" } } }
			]
		}
	]
}

const DEFAULTS: TextDefaults = { paragraph: () => ({ defRPr: { sz: 1800, latin: { typeface: "Calibri" } } }) }

function state(from: number, to: number): EditorState {
	const { doc } = bodyToDoc(BODY)
	const base = EditorState.create({ doc, schema: presentationTextSchema })

	return base.apply(base.tr.setSelection(TextSelection.create(doc, from, to)))
}

function run(command: TextCommand, start: EditorState): EditorState {
	let next = start

	command(start, (tr: Transaction) => {
		next = start.apply(tr)
	})

	return next
}

function seed(shape: ShapeRef, runs: readonly RunProps[]): TextSeed {
	return {
		shape,
		revision: 0,
		body: BODY,
		chain: [],
		resolved: [{ pPr: {}, runs }],
		page: {} as TextSeed["page"],
		layout: {} as TextSeed["layout"],
		matrix: []
	}
}

afterEach(() => {
	document.body.replaceChildren()
})

describe("presentation format painter", () => {
	it("copies the first selected character's shown look without its language", () => {
		expect(copiedRunProps(state(1, 9), DEFAULTS)).toEqual({ b: true, sz: 3200, fill: RED, latin: { typeface: "Calibri" } })
	})

	it("copies the look of a field selected alone", () => {
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "Page ", rPr: { b: true } },
						{ kind: "fld", type: "slidenum", id: "{1}", text: "3", rPr: { i: true, sz: 1200, lang: "en-GB" } }
					]
				}
			]
		}
		const { doc } = bodyToDoc(body)
		const base = EditorState.create({ doc, schema: presentationTextSchema })
		const selected = base.apply(base.tr.setSelection(TextSelection.create(doc, 6, 7)))

		expect(copiedRunProps(selected, DEFAULTS)).toEqual({ i: true, sz: 1200, latin: { typeface: "Calibri" } })
	})

	it("paints the look over a selection, keeping the target's link and language", () => {
		const carried = copiedRunProps(state(1, 3), DEFAULTS)
		const painted = run(paintRuns(carried, DEFAULTS), state(7, 14))
		const { origins } = bodyToDoc(BODY)

		expect(docToBody(painted.doc, BODY, origins).paragraphs[0]?.runs[1]).toEqual({
			kind: "r",
			text: " target",
			rPr: {
				b: true,
				sz: 3200,
				fill: RED,
				latin: { typeface: "Calibri" },
				// The carried look is not italic: the target's italic goes.
				i: false,
				lang: "de-DE",
				hlinkClick: { kind: "url", href: "https://filen.io" }
			}
		})
	})

	it("paints the selected shapes' whole text as one step, then turns off", async () => {
		const target: ShapeRef = { slide: SLIDE, id: 7 }
		const source: ShapeRef = { slide: SLIDE, id: 3 }
		const commands: DeckOp[] = []
		const canvas = document.createElement("div")

		canvas.setAttribute("data-fo-shape-edit", "")
		document.body.append(canvas)

		let selected = source
		const host: FormatPainterHost = {
			session: {
				textSeed: shape =>
					Promise.resolve(seed(shape, shape.id === source.id ? [{ u: "sng", sz: 4000, lang: "en-US" }] : [{ sz: 1800 }]))
			},
			text: createTextEditing(),
			targets: () => ({ shapes: [selected], entersText: false }),
			command: op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
			}
		}
		const painter = createFormatPainter(host.text)

		expect(await painter.copy(host)).toBe(true)
		expect(painter.mode).toBe("once")

		selected = target
		canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
		await vi.waitFor(() => {
			expect(commands).toHaveLength(1)
		})

		const op = commands[0]

		expect(op?.family === "text" && op.kind === "setText" ? op.target : undefined).toEqual(target)
		expect(
			op?.family === "text" && op.kind === "setText"
				? op.body.paragraphs[0]?.runs.map(each => ("rPr" in each ? each.rPr : undefined))
				: undefined
		).toEqual([
			{ u: "sng", sz: 4000, b: false, lang: "en-GB" },
			{ u: "sng", sz: 4000, i: false, lang: "de-DE", hlinkClick: { kind: "url", href: "https://filen.io" } }
		])
		expect(painter.mode).toBe("off")
	})

	it("stays on after a paint when kept on, and Esc turns it off", async () => {
		const shape: ShapeRef = { slide: SLIDE, id: 3 }
		const commands: DeckOp[] = []
		const canvas = document.createElement("div")

		canvas.setAttribute("data-fo-shape-edit", "")
		document.body.append(canvas)

		const host: FormatPainterHost = {
			session: { textSeed: ref => Promise.resolve(seed(ref, [{ i: true }])) },
			text: createTextEditing(),
			targets: () => ({ shapes: [shape], entersText: false }),
			command: op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
			}
		}
		const painter = createFormatPainter(host.text)

		await painter.copy(host, true)
		canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
		await vi.waitFor(() => {
			expect(commands).toHaveLength(1)
		})
		expect(painter.mode).toBe("sticky")

		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
		expect(painter.mode).toBe("off")

		// Off: a click on the canvas paints nothing.
		canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
		await new Promise(resolve => setTimeout(resolve, 5))
		expect(commands).toHaveLength(1)
	})

	it.each([
		["a right press", { button: 2 }, LINUX_AGENT, false],
		["a middle press", { button: 1 }, LINUX_AGENT, false],
		["Ctrl+click on a Mac", { ctrlKey: true, pointerType: "mouse" }, MAC_AGENT, false],
		["Ctrl+click elsewhere", { ctrlKey: true, pointerType: "mouse" }, LINUX_AGENT, true]
	] as const)("%s on the canvas or in an open body", async (_name, init, userAgent, paints) => {
		vi.stubGlobal("navigator", { userAgent })

		const canvas = document.createElement("div")
		const body = document.createElement("div")

		canvas.setAttribute("data-fo-shape-edit", "")
		body.setAttribute("data-fo-text-editor", "")
		document.body.append(canvas, body)

		const text = createTextEditing()
		const commands: DeckOp[] = []
		const host: FormatPainterHost = {
			session: { textSeed: ref => Promise.resolve(seed(ref, [{ i: true }])) },
			text,
			targets: () => ({ shapes: [{ slide: SLIDE, id: 7 }], entersText: false }),
			command: op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
			}
		}
		const painter = createFormatPainter(text)
		const click = async (target: Element): Promise<void> => {
			target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, ...init }))
			target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, ...init }))
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		await painter.copy(host)
		await click(canvas)
		expect(commands).toHaveLength(paints ? 1 : 0)
		expect(painter.mode).toBe(paints ? "off" : "once")

		painter.cancel()
		await painter.copy(host)

		const run = vi.fn(() => true)

		text.set({ run, subscribe: () => () => undefined, defaults: DEFAULTS } as unknown as TextEditController)
		await click(body)
		expect(run).toHaveBeenCalledTimes(paints ? 1 : 0)
		expect(painter.mode).toBe(paints ? "off" : "once")
		painter.dispose()
	})

	it("holds a copied format for Paste Formatting without turning the painter on", async () => {
		const source: ShapeRef = { slide: SLIDE, id: 3 }
		const target: ShapeRef = { slide: SLIDE, id: 7 }
		const commands: DeckOp[] = []
		let selected: readonly ShapeRef[] = [source]
		const host: FormatPainterHost = {
			session: {
				textSeed: shape => Promise.resolve(seed(shape, shape.id === source.id ? [{ u: "sng", sz: 4000 }] : [{ sz: 1800 }]))
			},
			text: createTextEditing(),
			targets: () => ({ shapes: selected, entersText: false }),
			command: op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
			}
		}
		const painter = createFormatPainter(host.text)

		// Nothing held yet.
		expect(painter.pasteFormat(host)).toBe(false)
		expect(await painter.copyFormat(host)).toBe(true)
		expect(painter.mode).toBe("off")

		selected = []
		expect(painter.pasteFormat(host)).toBe(false)

		selected = [target]
		expect(painter.pasteFormat(host)).toBe(true)
		await vi.waitFor(() => {
			expect(commands).toHaveLength(1)
		})

		const op = commands[0]

		expect(op?.family === "text" && op.kind === "setText" ? op.target : undefined).toEqual(target)
		expect(
			op?.family === "text" && op.kind === "setText"
				? op.body.paragraphs[0]?.runs.map(each => ("rPr" in each ? each.rPr : undefined))
				: undefined
		).toEqual([
			{ u: "sng", sz: 4000, b: false, lang: "en-GB" },
			{ u: "sng", sz: 4000, i: false, lang: "de-DE", hlinkClick: { kind: "url", href: "https://filen.io" } }
		])

		// Held until the next copy: a second paste paints again.
		expect(painter.pasteFormat(host)).toBe(true)
		await vi.waitFor(() => {
			expect(commands).toHaveLength(2)
		})
	})

	it.each([false, true])("leaves the document alone once its deck is disposed (sticky %s)", async sticky => {
		const shape: ShapeRef = { slide: SLIDE, id: 3 }
		const commands: DeckOp[] = []
		const canvas = document.createElement("div")

		canvas.setAttribute("data-fo-shape-edit", "")
		document.body.append(canvas)

		const text = createTextEditing()
		const host: FormatPainterHost = {
			session: { textSeed: ref => Promise.resolve(seed(ref, [{ i: true }])) },
			text,
			targets: () => ({ shapes: [shape], entersText: false }),
			command: op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
			}
		}
		const painter = formatPainterOf(text)

		expect(await painter.copy(host, sticky)).toBe(true)
		disposeFormatPainter(text)
		expect(painter.mode).toBe("off")

		const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
		const reached = vi.fn()

		document.addEventListener("keydown", reached)
		document.dispatchEvent(escape)
		document.removeEventListener("keydown", reached)
		expect(escape.defaultPrevented).toBe(false)
		expect(reached).toHaveBeenCalledTimes(1)

		canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
		await new Promise(resolve => setTimeout(resolve, 5))
		expect(commands).toHaveLength(0)

		const fresh = formatPainterOf(text)

		expect(fresh).not.toBe(painter)
		expect(fresh.mode).toBe("off")
	})

	it("does not turn on when its deck is disposed while a copy reads the format", async () => {
		const shape: ShapeRef = { slide: SLIDE, id: 3 }
		const text = createTextEditing()
		let resolveSeed: ((value: TextSeed) => void) | undefined
		const host: FormatPainterHost = {
			session: {
				textSeed: () =>
					new Promise<TextSeed>(resolve => {
						resolveSeed = resolve
					})
			},
			text,
			targets: () => ({ shapes: [shape], entersText: false }),
			command: () => Promise.resolve({ ok: true, revision: 1 } as Awaited<ReturnType<FormatPainterHost["command"]>>)
		}
		const painter = formatPainterOf(text)
		const copied = painter.copy(host, true)

		disposeFormatPainter(text)
		resolveSeed?.(seed(shape, [{ i: true }]))
		expect(await copied).toBe(false)
		expect(painter.mode).toBe("off")

		const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })

		document.dispatchEvent(escape)
		expect(escape.defaultPrevented).toBe(false)
	})

	it("swallows a paint's rejected command", async () => {
		const shape: ShapeRef = { slide: SLIDE, id: 3 }
		const canvas = document.createElement("div")
		const command = vi.fn(() => Promise.reject(new Error("closed")))

		canvas.setAttribute("data-fo-shape-edit", "")
		document.body.append(canvas)

		// A rejection nobody handles fails the run (vitest reports unhandled errors).
		const host: FormatPainterHost = {
			session: { textSeed: ref => Promise.resolve(seed(ref, [{ i: true }])) },
			text: createTextEditing(),
			targets: () => ({ shapes: [shape], entersText: false }),
			command
		}
		const painter = createFormatPainter(host.text)

		await painter.copy(host)
		canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
		await vi.waitFor(() => {
			expect(command).toHaveBeenCalledTimes(1)
		})

		await painter.copyFormat(host)
		expect(painter.pasteFormat(host)).toBe(true)
		await vi.waitFor(() => {
			expect(command).toHaveBeenCalledTimes(2)
		})
		await new Promise(resolve => setTimeout(resolve, 5))
	})

	it("carries a shape's first resolved run", () => {
		expect(seedRunProps(seed({ slide: SLIDE, id: 1 }, [{ b: true, hlinkClick: { kind: "url", href: "https://x" } }]))).toEqual({
			b: true
		})
	})
})

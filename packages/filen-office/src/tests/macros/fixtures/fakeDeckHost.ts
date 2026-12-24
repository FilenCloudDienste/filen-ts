import { MacroBridgeClient, type MacroBridgeEnd, type MacroBridgeNext } from "../../../core/macros/bridge/client"
import {
	type MacroCall,
	type MacroDeckBox,
	type MacroDeckLayout,
	type MacroDeckOp,
	type MacroDeckShape,
	type MacroDeckSlide,
	type MacroReply,
	type MacroRunInit,
	type MacroSandboxMessage,
	macroReplyBytes
} from "../../../core/macros/bridge/protocol"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { compileProject } from "../../../core/macros/lang/compile"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { type MacroRunResult, MacroVm } from "../../../core/macros/lang/vm"
import { createMacroPowerPointModel, type MacroPowerPointModel } from "../../../core/macros/model/powerpoint"
import { allBuiltins } from "../builtinsHarness"

// A fake PowerPoint page for the PowerPoint object model's tests: a deck of slides and shapes that answers deck.list
// and deck.apply the way the page does, and logs every call. Every op is checked against the primitive shape of
// MacroDeckOp: an undeclared key, a non-primitive value or an id the deck does not have throws (the model must never
// send one), as the page's arktype schemas would end the run.

// The keys each op may carry (protocol.ts MacroDeckOp), required first.
export const DECK_OP_KEYS: Readonly<
	Record<MacroDeckOp["op"], { readonly required: readonly string[]; readonly optional: readonly string[] }>
> = {
	"text.set": { required: ["op", "slide", "shape", "text"], optional: [] },
	"text.format": { required: ["op", "slide", "shape"], optional: ["bold", "size", "color"] },
	"shape.xfrm": { required: ["op", "slide", "shape"], optional: ["x", "y", "width", "height", "rotation"] },
	"shape.visible": { required: ["op", "slide", "shape", "visible"], optional: [] },
	"shape.name": { required: ["op", "slide", "shape", "name"], optional: [] },
	"shape.delete": { required: ["op", "slide", "shape"], optional: [] },
	"shape.addTextbox": { required: ["op", "slide", "vertical", "x", "y", "width", "height"], optional: [] },
	"slide.add": { required: ["op", "index", "layout"], optional: [] },
	"slide.duplicate": { required: ["op", "slide"], optional: [] },
	"slide.delete": { required: ["op", "slide"], optional: [] }
}

class Refusal extends Error {}

export interface FakeShape {
	id: number
	name: string
	kind: string
	x: number
	y: number
	width: number
	height: number
	rotation: number
	visible: boolean
	text: string | undefined
	lockAspect?: true
	format: { bold?: boolean; size?: number; color?: number }
}

export interface FakeSlide {
	id: number
	// The presentation's own id, where the page gives one.
	slideId?: number
	name: string
	layout: number
	shapes: FakeShape[]
}

function shape(id: number, name: string, text: string | undefined, kind = "sp"): FakeShape {
	return { id, name, kind, x: 914_400, y: 457_200, width: 1_828_800, height: 914_400, rotation: 0, visible: true, text, format: {} }
}

export function defaultDeck(): FakeSlide[] {
	return [
		{ id: 256, name: "Slide1", layout: 0, shapes: [shape(2, "Title 1", "Welcome"), shape(3, "Picture 2", undefined, "pic")] },
		{ id: 257, name: "Slide2", layout: 1, shapes: [shape(2, "Title 1", "Agenda"), shape(3, "Content 2", "One\rTwo")] },
		{ id: 300, name: "Slide3", layout: 1, shapes: [] }
	]
}

export class FakeDeckHost {
	slides: FakeSlide[]
	layouts: MacroDeckLayout[] = [
		{ type: "title", name: "Title Slide" },
		{ type: "obj", name: "Title and Content" },
		{ type: "blank", name: "Blank" }
	]
	readonly log: MacroCall[] = []
	readonly ops: MacroDeckOp[] = []
	readonly dialogs: MacroCall[] = []
	// When set, every deck.apply is refused (protection, view-only).
	readOnly = false
	// When set, an addTextbox adds two shapes (the page applying an edit differently).
	drift = false
	// What else an op does to the deck, as a boxes field of the reply (a text box that grows with its text).
	boxes: ((op: MacroDeckOp) => MacroDeckBox[] | undefined) | undefined = undefined

	constructor(slides: FakeSlide[] = defaultDeck()) {
		this.slides = slides
	}

	lists(): number {
		return this.log.filter(call => call.op === "deck.list").length
	}

	slide(id: number): FakeSlide {
		const found = this.slides.find(s => s.id === id)

		if (found === undefined) {
			throw new Error(`no slide ${id}`)
		}

		return found
	}

	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply } {
		if (message.type !== "call") {
			throw new Error("not a call")
		}

		const call = message.call

		this.log.push(call)

		let reply: MacroReply

		try {
			reply = { outcome: "ok", result: this.serve(call) }
		} catch (error) {
			if (!(error instanceof Refusal)) {
				throw error
			}

			reply = { outcome: "refused", reason: error.message }
		}

		return { seq: message.seq, bytes: macroReplyBytes(reply), reply }
	}

	private list(): { slides: MacroDeckSlide[]; layouts: MacroDeckLayout[] } {
		return {
			layouts: this.layouts.map(layout => ({ ...layout })),
			slides: this.slides.map((s): MacroDeckSlide => ({
				id: s.id,
				...(s.slideId === undefined ? {} : { slideId: s.slideId }),
				name: s.name,
				shapes: s.shapes.map((sh): MacroDeckShape => ({
					id: sh.id,
					name: sh.name,
					kind: sh.kind,
					x: sh.x,
					y: sh.y,
					width: sh.width,
					height: sh.height,
					rotation: sh.rotation,
					visible: sh.visible,
					text: sh.text,
					...(sh.lockAspect === undefined ? {} : { lockAspect: sh.lockAspect })
				}))
			}))
		}
	}

	private serve(call: MacroCall): unknown {
		switch (call.op) {
			case "deck.list":
				return this.list()
			case "deck.apply": {
				const keys = Object.keys(call)

				if (keys.length !== 2 || !Array.isArray(call.ops) || call.ops.length !== 1) {
					throw new Error("deck.apply carries one op and nothing else")
				}

				let boxes: MacroDeckBox[] | undefined

				for (const op of call.ops) {
					checkOp(op)

					if (this.readOnly) {
						throw new Refusal("This presentation is read-only")
					}

					this.ops.push(op)
					this.apply(op)
					boxes = this.boxes?.(op)
				}

				return boxes === undefined ? {} : { boxes }
			}
			case "dialog.msgbox":
				this.dialogs.push(call)

				return { button: 1 }
			default:
				throw new Error(`unexpected ${call.op}`)
		}
	}

	private shapeOf(slideId: number, shapeId: number): FakeShape {
		const found = this.slide(slideId).shapes.find(sh => sh.id === shapeId)

		if (found === undefined) {
			throw new Error(`no shape ${shapeId} on slide ${slideId}`)
		}

		return found
	}

	private apply(op: MacroDeckOp): void {
		switch (op.op) {
			case "text.set": {
				const target = this.shapeOf(op.slide, op.shape)

				if (target.text === undefined) {
					throw new Error("text on a shape without a text frame")
				}

				target.text = op.text
				break
			}
			case "text.format":
				Object.assign(this.shapeOf(op.slide, op.shape).format, {
					...(op.bold === undefined ? {} : { bold: op.bold }),
					...(op.size === undefined ? {} : { size: op.size }),
					...(op.color === undefined ? {} : { color: op.color })
				})
				break
			case "shape.xfrm": {
				const target = this.shapeOf(op.slide, op.shape)

				target.x = op.x ?? target.x
				target.y = op.y ?? target.y
				target.width = op.width ?? target.width
				target.height = op.height ?? target.height
				target.rotation = op.rotation ?? target.rotation
				break
			}
			case "shape.visible":
				this.shapeOf(op.slide, op.shape).visible = op.visible
				break
			case "shape.name":
				this.shapeOf(op.slide, op.shape).name = op.name
				break
			case "shape.delete": {
				const s = this.slide(op.slide)

				this.shapeOf(op.slide, op.shape)
				s.shapes = s.shapes.filter(sh => sh.id !== op.shape)
				break
			}
			case "shape.addTextbox": {
				const s = this.slide(op.slide)
				const id = Math.max(1, ...s.shapes.map(sh => sh.id)) + 1

				s.shapes.push({ ...shape(id, `TextBox ${id - 1}`, ""), x: op.x, y: op.y, width: op.width, height: op.height })

				if (this.drift) {
					s.shapes.push(shape(id + 1, "Extra", ""))
				}

				break
			}
			case "slide.add": {
				if (op.index > this.slides.length) {
					throw new Error("slide index past the end")
				}

				if (op.layout >= this.layouts.length) {
					throw new Refusal("No such layout")
				}

				const id = Math.max(255, ...this.slides.map(s => s.id)) + 1

				this.slides.splice(op.index, 0, { id, name: `Slide${id}`, layout: op.layout, shapes: [shape(2, "Title 1", "")] })
				break
			}
			case "slide.duplicate": {
				const source = this.slide(op.slide)
				const id = Math.max(255, ...this.slides.map(s => s.id)) + 1

				this.slides.splice(this.slides.indexOf(source) + 1, 0, {
					id,
					name: `Slide${id}`,
					layout: source.layout,
					shapes: source.shapes.map(sh => ({ ...sh, format: { ...sh.format } }))
				})
				break
			}
			case "slide.delete":
				this.slide(op.slide)
				this.slides = this.slides.filter(s => s.id !== op.slide)
				break
		}
	}
}

// Throws unless op is exactly a MacroDeckOp: its keys, and primitive values only.
export function checkOp(op: unknown): asserts op is MacroDeckOp {
	if (typeof op !== "object" || op === null || Object.getPrototypeOf(op) !== Object.prototype) {
		throw new Error("an op is a plain object")
	}

	const kind = (op as { op?: unknown }).op
	const spec = typeof kind === "string" && Object.hasOwn(DECK_OP_KEYS, kind) ? DECK_OP_KEYS[kind as MacroDeckOp["op"]] : undefined

	if (spec === undefined) {
		throw new Error(`unknown op ${String(kind)}`)
	}

	const keys = Object.keys(op)

	for (const key of spec.required) {
		if (!keys.includes(key)) {
			throw new Error(`${String(kind)} without ${key}`)
		}
	}

	for (const key of keys) {
		if (!spec.required.includes(key) && !spec.optional.includes(key)) {
			throw new Error(`${String(kind)} with undeclared key ${key}`)
		}

		const value = (op as Record<string, unknown>)[key]

		if (typeof value === "number" ? !Number.isFinite(value) : typeof value !== "string" && typeof value !== "boolean") {
			throw new Error(`${String(kind)}.${key} is not a primitive`)
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Running macros against the fake page

export interface DeckRun {
	readonly result: MacroRunResult
	readonly end: MacroBridgeEnd
	// Debug.Print lines.
	readonly lines: string[]
}

export interface DeckHarness {
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly model: MacroPowerPointModel
	readonly page: FakeDeckHost
	run(options?: { readonly init?: Partial<MacroRunInit>; readonly name?: string }): DeckRun
}

export function deckHarness(
	modules: string | readonly { name: string; source: string; kind?: "standard" | "class" }[],
	page = new FakeDeckHost()
): DeckHarness {
	const client = new MacroBridgeClient()
	const model = createMacroPowerPointModel(client)
	const natives = new Map([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES), ...model.natives])
	const specs = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const program = compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: [] })),
		{ language: "vba", globals: new Set(["err", "doevents", ...natives.keys()]), intrinsics: model.intrinsics }
	)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	const vm = new MacroVm(program, { natives, classes: MACRO_LIBRARY_CLASSES, documentObject: model.documentObject })

	const run = (options: { readonly init?: Partial<MacroRunInit>; readonly name?: string } = {}): DeckRun => {
		const name = options.name ?? "Main"
		const index = vm.program.procedures.findIndex(p => p.name.toLowerCase() === name.toLowerCase())

		if (index < 0) {
			throw new Error(`no procedure ${name}`)
		}

		client.beginRun(vm.ledger)
		model.beginRun({ host: "deck", ...options.init })

		let step = vm.start(index)

		for (let guard = 0; guard < 10_000_000; guard++) {
			if (step.kind === "yield") {
				step = vm.step()
			} else if (step.kind === "host") {
				let message = client.send(step.request)

				for (;;) {
					const next = client.receive(page.answer(message))

					if (next.kind === "send") {
						message = next.message
						continue
					}

					if (next.kind !== "resume") {
						throw new Error(`unexpected ${next.kind}`)
					}

					step = vm.resume(next.bytes, next.reply)
					break
				}
			} else {
				let next: MacroBridgeNext = client.endRun(step.result)

				while (next.kind === "send") {
					next = client.receive(page.answer(next.message))
				}

				if (next.kind !== "ended") {
					throw new Error(`unexpected ${next.kind}`)
				}

				const end = next.end

				model.endRun()

				return { result: step.result, end, lines: step.result.output.split("\n").slice(0, -1) }
			}
		}

		throw new Error("the run did not end")
	}

	return { vm, client, model, page, run }
}

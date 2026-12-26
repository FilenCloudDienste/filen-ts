import { describe, expect, it, vi } from "vitest"
import { rgba } from "../core/drawingml/index"
import { DEFAULT_NUMBERING, selectAllIn, setBullet } from "../core/presentation/edit/commands/text"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type Bullet, type ShapeRef, type TextBody } from "../core/presentation/model"
import type { TextSeed } from "../core/presentation/output"
import { layoutBody } from "../core/presentation/text/body"
import { resolveBody, type BodyContext } from "../core/presentation/text/resolve"
import { transferableLayout } from "../core/presentation/text/transfer"
import { MeasureCache } from "../core/text/index"
import type { CommandResult, PresentationSessionApi } from "../dom/presentation/protocol"
import { TextEditController, TYPING_GROUP_MS } from "../react/presentation/edit/text/controller"
import { replaceSlideText } from "../react/presentation/edit/text/replace"
import { FakeMeasurer, testFont } from "./textFixtures"

const CONTEXT: BodyContext = { listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } }
const ENV = { fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
const SHAPE: ShapeRef = { slide: slideRef(3), id: 2 }

function laid(body: TextBody) {
	const result = layoutBody(resolveBody(body, CONTEXT), { width: 400, height: 300 }, ENV)

	return { page: result.page, layout: transferableLayout(result) }
}

function seedOf(body: TextBody): TextSeed {
	const { page, layout } = laid(body)

	return {
		shape: SHAPE,
		revision: 1,
		body,
		chain: [],
		resolved: body.paragraphs.map(paragraph => ({
			pPr: paragraph.pPr,
			runs: paragraph.runs.map(run => (run.kind === "opaque" ? {} : run.rPr))
		})),
		page,
		layout,
		matrix: [1, 0, 0, 1, 0, 0]
	}
}

function plain(text: string): TextBody {
	return { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: { sz: 1800 } }] }] }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void
	const promise = new Promise<T>(r => {
		resolve = r
	})

	return { promise, resolve }
}

function tick(): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, 0)
	})
}

// A worker whose answers the test releases one by one, in the order a FIFO worker would send them.
function slowSession() {
	const ops: DeckOp[] = []
	const layouts: { body: TextBody; answer: ReturnType<typeof deferred<ReturnType<typeof laid> & { revision: number }>> }[] = []
	const undos: ReturnType<typeof deferred<CommandResult>>[] = []
	const tops: (number | undefined)[] = []
	const opens: (ShapeRef | undefined)[] = []
	const groups: (string | undefined)[] = []
	const api = {
		layoutText: (_shape: ShapeRef, body: TextBody) => {
			const answer = deferred<ReturnType<typeof laid> & { revision: number }>()

			layouts.push({ body, answer })

			return answer.promise
		},
		command: (op: DeckOp, open?: ShapeRef, group?: string): Promise<CommandResult> => {
			ops.push(op)
			opens.push(open)
			groups.push(group)

			return Promise.resolve({
				ok: true,
				revision: ops.length,
				dirty: true,
				...(op.kind === "replace" ? { seed: seedOf(plain("Replaced")) } : {})
			})
		},
		undo: (_open?: ShapeRef, top?: number): Promise<CommandResult> => {
			const answer = deferred<CommandResult>()

			tops.push(top)
			undos.push(answer)
			ops.push({ family: "text", kind: "setAutofitResult", target: SHAPE })

			return answer.promise
		},
		textSeed: () => Promise.resolve(seedOf(plain("x")))
	} as unknown as PresentationSessionApi

	return { api, ops, layouts, undos, tops, opens, groups }
}

function textOf(op: DeckOp | undefined): string | undefined {
	return op?.family === "text" && op.kind === "setText"
		? op.body.paragraphs.map(p => p.runs.map(r => (r.kind === "br" ? "\n" : r.text)).join("")).join("\n")
		: undefined
}

describe("presentation text controller with steps in flight", () => {
	it("a layout answered after an undo's reseed does not paint the undone text", async () => {
		const s = slowSession()
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		controller.dispatch(controller.state.tr.insertText("B", 2), true)

		const undone = controller.step("undo")

		// The first layout answers; the controller sends the newest body (ABTitle) after the undo went out.
		s.layouts[0]?.answer.resolve({ ...laid(s.layouts[0].body), revision: 1 })
		await tick()
		expect(s.layouts).toHaveLength(2)

		s.undos[0]?.resolve({ ok: true, revision: 9, dirty: false, seed: seedOf(plain("Title")) })
		await undone
		expect(controller.state.doc.textContent).toBe("Title")

		s.layouts[1]?.answer.resolve({ ...laid(s.layouts[1].body), revision: 1 })
		await tick()

		// The painted page must be the reseeded document's.
		expect(controller.page.page.sourceTexts).toEqual(["Title"])
	})

	it("an undo of a named step refused as stale is its caller's to tell, any other refusal is told", async () => {
		const s = slowSession()
		const told: string[] = []
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), reason => {
			told.push(reason)
		})
		const undo = async (top: number | undefined, refusal: "stale" | "failed"): Promise<CommandResult> => {
			const answer = controller.undo(top)

			await tick()
			s.undos.at(-1)?.resolve({ ok: false, refusal })

			return answer
		}

		expect(await undo(7, "stale")).toEqual({ ok: false, refusal: "stale" })
		expect(told).toEqual([])
		await undo(7, "failed")
		await undo(undefined, "stale")
		expect(told).toEqual(["failed", "stale"])
		expect(s.tops).toEqual([7, 7, undefined])
	})

	it("text typed while an undo is on its way is kept", async () => {
		const s = slowSession()
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		await controller.flush()

		const undone = controller.step("undo")

		await tick()
		// The user types "Z" at the end before the undo answers.
		controller.dispatch(controller.state.tr.insertText("Z", controller.state.doc.content.size - 1), true)
		s.undos[0]?.resolve({ ok: true, revision: 9, dirty: false, seed: seedOf(plain("Title")) })
		await undone
		await controller.flush()

		const lastSent = s.ops.map(textOf).findLast(text => text !== undefined)

		// The undone "A" stays undone, the "Z" typed meanwhile is kept, and the worker holds the body the view shows.
		expect(controller.state.doc.textContent).toBe("TitleZ")
		expect(lastSent).toBe("TitleZ")
	})

	it("an undo slower than the idle commit: view and worker end on the same body", async () => {
		vi.useFakeTimers()

		try {
			const s = slowSession()
			const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

			controller.dispatch(controller.state.tr.insertText("A", 1), true)
			await controller.flush()

			const undone = controller.step("undo")

			await vi.advanceTimersByTimeAsync(0)
			controller.dispatch(controller.state.tr.insertText("Z", controller.state.doc.content.size - 1), true)
			// The idle commit fires while the undo is still on its way: a setText of the pre-undo body goes after it.
			await vi.advanceTimersByTimeAsync(200)
			s.undos[0]?.resolve({ ok: true, revision: 9, dirty: false, seed: seedOf(plain("Title")) })
			await undone
			await controller.flush()

			const lastSent = textOf(s.ops.filter(op => op.kind === "setText").at(-1))

			// Nothing went after the undo but the body the view shows: the undone text with the key typed meanwhile.
			expect(controller.state.doc.textContent).toBe("TitleZ")
			expect(lastSent).toBe(controller.state.doc.textContent)
		} finally {
			vi.useRealTimers()
		}
	})

	it("a command on the open body sends its pending text first, names the body, and reseeds from the answer", async () => {
		const s = slowSession()
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)

		const result = await controller.command({
			family: "text",
			kind: "replace",
			query: "Title",
			replacement: "Replaced",
			caseSensitive: false,
			targets: [{ target: SHAPE }]
		})

		expect(result.ok).toBe(true)
		expect(s.ops.map(op => op.kind)).toEqual(["setText", "replace"])
		expect(s.opens.at(-1)).toEqual(SHAPE)
		expect(controller.state.doc.textContent).toBe("Replaced")

		// The next key builds on the replaced body.
		controller.dispatch(controller.state.tr.insertText("!", controller.state.doc.content.size - 1), true)
		await controller.flush()
		expect(textOf(s.ops.at(-1))).toBe("Replaced!")
	})

	it("a grouped command on the open body joins its group, names the body, and reseeds the view", async () => {
		const s = slowSession()
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		await controller.command(
			{
				family: "text",
				kind: "replace",
				query: "Title",
				replacement: "Replaced",
				caseSensitive: false,
				targets: [{ target: SHAPE }]
			},
			"macro:run"
		)

		expect(s.groups.at(-1)).toBe("macro:run")
		expect(s.opens.at(-1)).toEqual(SHAPE)
		expect(controller.state.doc.textContent).toBe("Replaced")
	})
})

describe("presentation text controller typing steps", () => {
	it("a pause longer than the history's group delay starts a new undo step", async () => {
		vi.useFakeTimers()

		try {
			const s = slowSession()
			const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

			controller.dispatch(controller.state.tr.insertText("A", 1), true)
			await vi.advanceTimersByTimeAsync(TYPING_GROUP_MS - 100)
			controller.dispatch(controller.state.tr.insertText("B", 2), true)
			await vi.advanceTimersByTimeAsync(TYPING_GROUP_MS + 100)
			controller.dispatch(controller.state.tr.insertText("C", 3), true)
			await controller.flush()

			const bursts = s.ops.map(op => (op.family === "text" && op.kind === "setText" ? op.burst : undefined))

			expect(bursts).toHaveLength(3)
			expect(bursts[1]).toBe(bursts[0])
			expect(bursts[2]).not.toBe(bursts[1])
		} finally {
			vi.useRealTimers()
		}
	})

	it("typing away from where the last typing was starts a new undo step", async () => {
		const s = slowSession()
		const controller = new TextEditController(
			s.api,
			seedOf(plain("Hello World")),
			new MeasureCache(new FakeMeasurer()),
			() => undefined
		)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		await controller.flush()
		controller.dispatch(controller.state.tr.insertText("B", 2), true)
		await controller.flush()
		controller.dispatch(controller.state.tr.insertText("Z", controller.state.doc.content.size - 1), true)
		await controller.flush()

		const bursts = s.ops.map(op => (op.family === "text" && op.kind === "setText" ? op.burst : undefined))

		expect(bursts[1]).toBe(bursts[0])
		expect(bursts[2]).not.toBe(bursts[1])
	})

	it("typing the worker has not received yet is pending until its setText is answered", async () => {
		const s = slowSession()
		const controller = new TextEditController(s.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)
		const heard: boolean[] = []

		controller.subscribe(() => heard.push(controller.pending))
		expect(controller.pending).toBe(false)
		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		expect(controller.pending).toBe(true)

		const sent = controller.flush()

		expect(controller.pending).toBe(true)
		await sent
		expect(controller.pending).toBe(false)
		expect(heard.at(-1)).toBe(false)
	})

	it("keys typed while a refused commit resyncs are kept on the worker's body", async () => {
		let refuse = true
		const s = slowSession()
		const api = {
			...s.api,
			command: (op: DeckOp): Promise<CommandResult> => {
				s.ops.push(op)

				if (refuse) {
					refuse = false

					return Promise.resolve({ ok: false, refusal: "malformed" })
				}

				return Promise.resolve({ ok: true, revision: 2, dirty: true })
			},
			textSeed: () => Promise.resolve(seedOf(plain("Title")))
		} as unknown as PresentationSessionApi
		const controller = new TextEditController(api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)

		const sent = controller.flush()

		controller.dispatch(controller.state.tr.insertText("Z", controller.state.doc.content.size - 1), true)
		await sent
		await tick()
		await controller.flush()

		expect(controller.state.doc.textContent).toBe("TitleZ")
		expect(textOf(s.ops.at(-1))).toBe("TitleZ")
	})

	it.each([
		["an undo", "resolves", "undo"],
		["an undo", "rejects", "undo"],
		["a command", "resolves", "command"],
		["a command", "rejects", "command"]
	] as const)("%s asked for while a refused commit resyncs waits for the resync, which %s", async (_name, seed, kind) => {
		let refuse = true
		let undos = 0
		const s = slowSession()
		const answer = deferred<TextSeed>()
		const late = seed === "resolves" ? answer.promise : answer.promise.then(() => Promise.reject(new Error("no seed")))
		const api = {
			...s.api,
			command: (op: DeckOp): Promise<CommandResult> => {
				s.ops.push(op)

				if (refuse) {
					refuse = false

					return Promise.resolve({ ok: false, refusal: "malformed" })
				}

				return Promise.resolve({ ok: true, revision: 2, dirty: true })
			},
			undo: (): Promise<CommandResult> => {
				undos++

				return Promise.resolve({ ok: true, revision: 3, dirty: true })
			},
			textSeed: () => late
		} as unknown as PresentationSessionApi
		const refused: string[] = []
		const controller = new TextEditController(api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), reason =>
			refused.push(reason)
		)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)

		const sent = controller.flush()

		await tick()
		expect(refused).toEqual(["malformed"])

		// The worker's body is on its way: a character typed, a step asked for, another character.
		controller.dispatch(controller.state.tr.insertText("Y", controller.state.doc.content.size - 1), true)

		const step = kind === "undo" ? controller.undo() : controller.command({ family: "text", kind: "setAutofitResult", target: SHAPE })

		controller.dispatch(controller.state.tr.insertText("Z", controller.state.doc.content.size - 1), true)
		await tick()
		expect(undos).toBe(0)
		answer.resolve(seedOf(plain("Title")))

		const settled = Promise.all([sent, step, controller.flush()]).then(() => "settled")

		expect(await Promise.race([settled, new Promise(resolve => setTimeout(() => resolve("pending"), 200))])).toBe("settled")
		expect((await step).ok).toBe(true)
		expect(undos).toBe(kind === "undo" ? 1 : 0)
		expect(s.ops.filter(op => op.kind === "setAutofitResult")).toHaveLength(kind === "undo" ? 0 : 1)

		// Both characters are in the view and with the worker (over the text it refused, where it could not say its own).
		const kept = seed === "resolves" ? "TitleYZ" : "ATitleYZ"

		expect(controller.state.doc.textContent).toBe(kept)
		expect(
			s.ops
				.filter(op => op.kind === "setText")
				.map(textOf)
				.at(-1)
		).toBe(kept)
		expect(controller.pending).toBe(false)
		await controller.close()
		expect(controller.closed).toBe(true)
	})

	it("reads a paragraph's direction from its level along the chain when it sets none itself", () => {
		const seed = seedOf(plain("שלום"))
		const controller = new TextEditController(
			slowSession().api,
			{ ...seed, chain: [{ rtl: true }], resolved: [{ pPr: { rtl: true }, runs: [{}] }] },
			new MeasureCache(new FakeMeasurer()),
			() => undefined
		)

		expect(controller.rtl).toBe(true)
	})
})

describe("presentation text controller format", () => {
	it("an empty body shows its placeholder's inherited font and size at the caret", () => {
		// A body without paragraphs (an empty ODP placeholder) is seeded as the one empty paragraph the editor shows,
		// resolved along the shape's chain.
		const empty: TextBody = { bodyPr: {}, paragraphs: [] }
		const defRPr = { sz: 4400, latin: { typeface: "Calibri" } }
		const controller = new TextEditController(
			slowSession().api,
			{ ...seedOf(empty), chain: [{ algn: "ctr", defRPr }], resolved: [{ pPr: { algn: "ctr", defRPr }, runs: [] }] },
			new MeasureCache(new FakeMeasurer()),
			() => undefined
		)
		const format = controller.format()

		expect(format.run.sz).toBe(4400)
		expect(format.run.latin?.typeface).toBe("Calibri")
		expect(format.paragraph.algn).toBe("ctr")
	})

	it("shows the kind of list every selected paragraph is in, which its button then turns off", () => {
		const opened = (...bullets: readonly Bullet[]): TextEditController => {
			const controller = new TextEditController(
				slowSession().api,
				seedOf({
					bodyPr: {},
					paragraphs: bullets.map(bullet => ({ pPr: { bullet }, runs: [{ kind: "r", text: "Item", rPr: {} }] }))
				}),
				new MeasureCache(new FakeMeasurer()),
				() => undefined
			)

			controller.dispatch(controller.state.tr.setSelection(selectAllIn(controller.state).selection))

			return controller
		}
		const letters: Bullet = { kind: "autoNum", scheme: "alphaLcPeriod" }
		const char: Bullet = { kind: "char", char: "▪" }
		const none: Bullet = { kind: "none" }
		const controller = opened(DEFAULT_NUMBERING, letters)

		expect(controller.format().paragraph.bullet).toBeUndefined()
		expect(controller.format().list).toBe("numbering")
		controller.run(setBullet(DEFAULT_NUMBERING, controller.defaults))
		expect(controller.body.paragraphs.map(paragraph => paragraph.pPr.bullet)).toEqual([none, none])
		expect(controller.format().list).toBeUndefined()

		expect(opened(char, { kind: "char", char: "•" }).format().list).toBe("bullets")
		expect(opened(char, letters).format().list).toBeUndefined()
		expect(opened(char, none).format().list).toBeUndefined()
	})
})

describe("presentation text controller whose body a step takes away", () => {
	const cell: ShapeRef = { ...SHAPE, cell: { row: 1, col: 0 } }

	function opened() {
		const s = slowSession()
		const told: string[] = []
		const left: (ShapeRef | undefined)[] = []
		const controller = new TextEditController(
			s.api,
			{ ...seedOf(plain("Cell")), shape: { ...SHAPE, cell: { row: 2, col: 0 } } },
			new MeasureCache(new FakeMeasurer()),
			reason => told.push(reason),
			nearest => left.push(nearest)
		)

		return { ...s, told, left, controller }
	}

	it("is closed with nothing sent or refused, what was typed meanwhile dropped, and says where to go on", async () => {
		const { controller, ops, undos, told, left } = opened()
		const undone = controller.step("undo")

		await tick()
		controller.dispatch(controller.state.tr.insertText("Z", 1), true)
		undos[0]?.resolve({ ok: true, revision: 9, dirty: true, gone: { nearest: cell } })
		expect(await undone).toMatchObject({ ok: true })
		expect([controller.closed, controller.pending]).toEqual([true, false])
		expect(left).toEqual([cell])

		// The view's blur, and its close as it unmounts.
		await controller.flush()
		await controller.close()
		expect(ops.map(textOf).filter(text => text !== undefined)).toEqual([])
		expect(told).toEqual([])
	})

	it("sends on what was asked for while that step was on its way", async () => {
		const { controller, undos, left } = opened()
		const steps = [controller.step("undo"), controller.step("undo")]

		await tick()
		undos[0]?.resolve({ ok: true, revision: 9, dirty: true, gone: {} })
		await steps[0]
		await tick()
		expect(undos).toHaveLength(2)
		undos[1]?.resolve({ ok: true, revision: 10, dirty: false })
		expect(await steps[1]).toMatchObject({ ok: true, revision: 10 })
		expect(left).toEqual([undefined])
	})

	it("says where to go on once what was asked for meanwhile is answered, as the last answer names it", async () => {
		const { controller, undos, left } = opened()
		const last: ShapeRef = { ...SHAPE, cell: { row: 0, col: 0 } }
		const steps = [controller.step("undo"), controller.step("undo")]

		await tick()
		undos[0]?.resolve({ ok: true, revision: 9, dirty: true, gone: { nearest: cell } })
		await steps[0]
		await tick()
		expect([controller.closed, left]).toEqual([true, []])
		undos[1]?.resolve({ ok: true, revision: 10, dirty: true, gone: { nearest: last } })
		await steps[1]
		expect(left).toEqual([last])
	})

	it("says nothing once it is being closed (its view gone, or left for another body)", async () => {
		const { controller, undos, told, left } = opened()
		const undone = controller.step("undo")

		await tick()

		const closing = controller.close()

		undos[0]?.resolve({ ok: true, revision: 9, dirty: true, gone: { nearest: cell } })
		await undone
		await closing
		expect([left, told, controller.closed]).toEqual([[], [], true])
	})
})

describe("presentation text controller with a selection transform's replacement", () => {
	it("sends the replacement as one setText of its own burst, after the typing before it", async () => {
		const s = slowSession()
		const controller = new TextEditController(
			s.api,
			seedOf(plain("Hello World")),
			new MeasureCache(new FakeMeasurer()),
			() => undefined
		)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)

		const tr = replaceSlideText(controller.state, { from: 1, to: controller.state.doc.content.size - 1 }, "Hallo Welt")

		expect(tr).not.toBeNull()

		if (tr !== null) controller.dispatch(tr)
		await controller.flush()

		const sets = s.ops.filter(op => op.family === "text" && op.kind === "setText")
		const bursts = sets.map(op => (op.family === "text" && op.kind === "setText" ? op.burst : undefined))

		expect(sets.map(textOf)).toEqual(["AHello World", "Hallo Welt"])
		expect(bursts[1]).not.toBe(bursts[0])
	})
})

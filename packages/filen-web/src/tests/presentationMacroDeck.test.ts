import { describe, expect, it, vi } from "vitest"
import { ITEM_INTS, ItemFlag, ItemInt, ItemKind, type DrawingText, type Paint, type Stroke } from "@filen/office/core/drawingml"
import type { DeckOp, SlideRef, TextPage } from "@filen/office/core/presentation"
import { FRAGMENT_INTS, FragmentInt, FragmentKind, LINE_INTS, LineInt } from "@filen/office/core/text"
import type { CommandResult, MacroDeckSlideInfo, PresentationSessionApi, SlideLayer } from "@filen/office/dom/presentation"
import { MacroBridgeRefusal } from "@/features/office/macros/bridge"
import { macroTriggerHidden } from "@/features/office/macros/runController"
import { DeckMacroHost, deckTriggerShape, type DeckMacroEditor } from "@/features/presentation/lib/macroDeck"

vi.mock("@/lib/log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

// A macro run on a deck: what the sandbox reads of it, every op of a run joining one history group, the group taken
// back when it outgrows the history, the run's step undone only while it is the last thing done, and click triggers on
// hidden or transparent shapes refused.

const SLIDE = 256 as SlideRef
const SIZE = { cx: 12_192_000, cy: 6_858_000 }
// The slide in px: 1280 x 720.
const WIDTH = SIZE.cx / 9525
const HEIGHT = SIZE.cy / 9525

function slideInfo(revision: number, text = "Hello"): MacroDeckSlideInfo {
	return {
		ref: SLIDE,
		revision,
		name: "",
		shapes: [
			{
				id: 2,
				name: "Title 1",
				kind: "placeholder",
				xfrm: { x: 100, y: 200, cx: 3000, cy: 400, rot: 5_400_000, flipH: false, flipV: false },
				hidden: false,
				text
			},
			{ id: 3, name: "Picture 2", kind: "picture", hidden: true, text: undefined }
		]
	}
}

interface Fake {
	readonly host: DeckMacroHost
	readonly mocks: {
		readonly flushText: ReturnType<typeof vi.fn>
		readonly pauseAutosave: ReturnType<typeof vi.fn>
		readonly resumeAutosave: ReturnType<typeof vi.fn>
		readonly setChromeInert: ReturnType<typeof vi.fn>
		readonly focusDocument: ReturnType<typeof vi.fn<() => void>>
		readonly save: ReturnType<typeof vi.fn>
	}
	readonly session: { macroDeck: ReturnType<typeof vi.fn>; command: ReturnType<typeof vi.fn>; undo: ReturnType<typeof vi.fn> }
	readonly editor: DeckMacroEditor
	// The editor's own redo of the last undone step.
	readonly redo: () => void
	revision: number
}

function fake(results: CommandResult[]): Fake {
	// The history's applied and undone steps, each named by an id of its own; the deck was edited before the run.
	const state = { revision: 10, steps: [1], undone: [] as number[], nextStep: 2 }
	const push = (): void => {
		state.steps.push(state.nextStep++)
		state.undone = []
	}
	const session = {
		macroDeck: vi.fn((known?: ReadonlyMap<SlideRef, number>) =>
			Promise.resolve([
				known?.get(SLIDE) === state.revision
					? { ref: SLIDE, revision: state.revision, unchanged: true as const }
					: slideInfo(state.revision)
			])
		),
		command: vi.fn((_op: DeckOp, _open: undefined, _group: string | undefined) => {
			const result = results.shift() ?? { ok: true, revision: state.revision + 1, dirty: true, group: "joined" as const }

			if (result.ok) {
				if (result.group === "started" && result.revision !== state.revision) push()

				state.revision = result.revision
			}

			return Promise.resolve(result)
		}),
		macroText: vi.fn(() => Promise.resolve(null)),
		// `top`: only while that step is on top, as the session's.
		undo: vi.fn((_open?: undefined, top?: number): Promise<CommandResult> => {
			if (top !== undefined && state.steps.at(-1) !== top) return Promise.resolve({ ok: false, refusal: "stale" })

			const step = state.steps.pop()

			if (step !== undefined) state.undone.push(step)

			state.revision++

			return Promise.resolve({ ok: true, revision: state.revision, dirty: false } satisfies CommandResult)
		})
	}
	const mocks = {
		flushText: vi.fn(() => Promise.resolve()),
		pauseAutosave: vi.fn(),
		resumeAutosave: vi.fn(),
		setChromeInert: vi.fn(),
		focusDocument: vi.fn<() => void>(),
		save: vi.fn(() => Promise.resolve())
	}
	const editor: DeckMacroEditor = {
		session: () => session as unknown as PresentationSessionApi,
		deck: () => ({ size: SIZE, format: "pptx" }),
		layouts: () => [{ ref: 300 as SlideRef, master: 299 as SlideRef, type: "title", name: "Title Slide" }],
		editable: () => true,
		revision: () => state.revision,
		step: () => state.steps.at(-1) ?? 0,
		flushText: mocks.flushText,
		command: (op, group) => session.command(op, undefined, group),
		undo: top => session.undo(undefined, top),
		fileName: () => "Quiz.pptm",
		pauseAutosave: mocks.pauseAutosave,
		resumeAutosave: mocks.resumeAutosave,
		setChromeInert: mocks.setChromeInert,
		focusDocument: mocks.focusDocument,
		save: mocks.save
	}

	return {
		host: new DeckMacroHost(editor),
		mocks,
		session,
		editor,
		redo: () => {
			const step = state.undone.pop()

			if (step !== undefined) state.steps.push(step)

			state.revision++
		},
		get revision() {
			return state.revision
		},
		// An edit of the user's: a step of its own.
		set revision(value: number) {
			push()
			state.revision = value
		}
	}
}

const signal = new AbortController().signal
const OP: DeckOp = { family: "shape", kind: "setHidden", slide: SLIDE, shapes: [2], hidden: true }

describe("the deck a macro reads", () => {
	it("lists slides and shapes in EMU and degrees, hidden ones invisible, and the layouts from the editor", async () => {
		const { host } = fake([])
		const listed = await host.bridge.list(signal)

		expect(listed).toEqual({
			slides: [
				{
					id: SLIDE,
					name: "",
					shapes: [
						{
							id: 2,
							name: "Title 1",
							kind: "placeholder",
							x: 100,
							y: 200,
							width: 3000,
							height: 400,
							rotation: 90,
							visible: true,
							text: "Hello"
						},
						{
							id: 3,
							name: "Picture 2",
							kind: "picture",
							x: 0,
							y: 0,
							width: 0,
							height: 0,
							rotation: 0,
							visible: false,
							text: undefined
						}
					]
				}
			]
		})
		expect(host.view.slides()).toEqual([SLIDE])
		expect(host.view.shapeIds(SLIDE)).toEqual(new Set([2, 3]))
		expect(host.view.xfrm({ slide: SLIDE, id: 2 })).toMatchObject({ x: 100, cx: 3000 })
		expect(host.view.layouts()).toEqual([{ ref: 300, type: "title", name: "Title Slide" }])
		expect(host.view.deck.size).toEqual(SIZE)
	})

	it("lists the presentation's slide ids as the last whole read gave them, and the shapes that keep their aspect", async () => {
		const { host, session } = fake([])
		const info = slideInfo(10)

		session.macroDeck.mockResolvedValueOnce([
			{ ...info, slideId: 256, shapes: info.shapes?.map(shape => (shape.id === 3 ? { ...shape, lockAspect: true as const } : shape)) }
		])

		const listed = await host.bridge.list(signal)

		expect(listed).toMatchObject({ slides: [{ id: SLIDE, slideId: 256, shapes: [{ id: 2 }, { id: 3, lockAspect: true }] }] })
		expect(listed instanceof MacroBridgeRefusal ? undefined : listed.slides[0]?.shapes[0]).not.toHaveProperty("lockAspect")

		// A save in between gives an unchanged slide another.
		session.macroDeck.mockResolvedValueOnce([{ ref: SLIDE, revision: 10, unchanged: true, slideId: 300 }])
		expect(await host.bridge.list(signal)).toMatchObject({ slides: [{ id: SLIDE, slideId: 300, shapes: [{ id: 2 }, { id: 3 }] }] })
	})

	it("answers an op with the boxes it changed on its slide, and none when it changed no box", async () => {
		const { host, session } = fake([
			{ ok: true, revision: 11, dirty: true, group: "started" },
			{ ok: true, revision: 12, dirty: true, group: "joined" },
			{ ok: true, revision: 13, dirty: true, group: "joined" }
		])
		const xfrm = { x: 100, y: 150, cx: 3000, cy: 500, rot: 2_700_000, flipH: false, flipV: false }
		const info = slideInfo(11)

		await host.bridge.list(signal)
		host.adapter.beginGroup(() => undefined)
		session.macroDeck.mockResolvedValueOnce([
			{
				...info,
				// The text box grew, and a shape the sandbox has not read came with it.
				shapes: [
					...(info.shapes ?? []).map(shape => (shape.id === 2 ? { ...shape, xfrm } : shape)),
					{ ...info.shapes?.[1], id: 9, xfrm }
				]
			}
		])
		expect(await host.bridge.apply(OP, signal)).toEqual({
			boxes: [{ slide: SLIDE, shape: 2, x: 100, y: 150, width: 3000, height: 500, rotation: 45 }]
		})

		session.macroDeck.mockResolvedValueOnce([{ ...slideInfo(12, "Other"), shapes: [{ ...info.shapes?.[0], text: "Other", xfrm }] }])
		expect(await host.bridge.apply(OP, signal)).toEqual({})

		// An op on the slides themselves: the sandbox lists the deck again.
		expect(await host.bridge.apply({ family: "slide", kind: "duplicate", slide: SLIDE, at: 1 }, signal)).toEqual({})
	})

	it("reads only the slides an op changed again", async () => {
		const { host, session } = fake([{ ok: true, revision: 11, dirty: true, group: "started" }])

		await host.bridge.list(signal)
		host.adapter.beginGroup(() => undefined)
		await host.bridge.apply(OP, signal)

		// Only the op's slide is read again, at revision 11; a later list with nothing changed answers unchanged.
		expect(session.macroDeck).toHaveBeenLastCalledWith(new Map([[SLIDE, 10]]), SLIDE)
		await host.bridge.list(signal)
		expect(session.macroDeck).toHaveBeenLastCalledWith(new Map([[SLIDE, 11]]), undefined)
		expect(host.view.shapeIds(SLIDE)).toEqual(new Set([2, 3]))
	})

	it("reads the whole deck again after an op on the slides themselves", async () => {
		const { host, session } = fake([{ ok: true, revision: 11, dirty: true, group: "started" }])

		await host.bridge.list(signal)
		host.adapter.beginGroup(() => undefined)
		await host.bridge.apply({ family: "slide", kind: "duplicate", slide: SLIDE, at: 1 }, signal)

		expect(session.macroDeck).toHaveBeenLastCalledWith(new Map([[SLIDE, 10]]), undefined)
	})

	it("lets go of the model a run read when the run ends, a read still in flight included", async () => {
		const { host, session } = fake([{ ok: true, revision: 11, dirty: true, group: "started" }])

		host.adapter.beginGroup(() => undefined)
		await host.bridge.list(signal)
		await host.bridge.apply(OP, signal)
		expect(host.view.slides()).toEqual([SLIDE])
		await host.adapter.endGroup("commit")
		expect(host.view.slides()).toEqual([])
		expect(host.view.shapeIds(SLIDE)).toBeUndefined()

		// A list answered after the run ended does not fill the model again.
		host.adapter.beginGroup(() => undefined)

		const listed = host.bridge.list(signal)

		await host.adapter.endGroup("commit")
		await listed
		expect(host.view.slides()).toEqual([])
		expect(session.macroDeck).toHaveBeenCalledTimes(3)
	})
})

describe("a macro run's history group", () => {
	it("sends every op with the run's group, the open text first, and commits one step", async () => {
		const deck = fake([
			{ ok: true, revision: 11, dirty: true, group: "started" },
			{ ok: true, revision: 12, dirty: true, group: "joined" }
		])
		const { host, session, mocks } = deck

		host.adapter.beginGroup(() => undefined)
		expect(await host.bridge.apply(OP, signal)).toEqual({})
		expect(await host.bridge.apply(OP, signal)).toEqual({})

		const groups = session.command.mock.calls.map((call: unknown[]) => call[2])

		expect(groups[0]).toMatch(/^macro:/u)
		expect(groups[1]).toBe(groups[0])
		expect(mocks.flushText).toHaveBeenCalledTimes(1)
		expect(await host.adapter.endGroup("commit")).toBe("changed")

		// [Undo run]: one undo, while the run's step is on top.
		await host.adapter.undoRun()
		expect(session.undo).toHaveBeenCalledTimes(1)
	})

	it("reports a run that changed nothing as unchanged", async () => {
		const { host } = fake([])

		host.adapter.beginGroup(() => undefined)
		expect(await host.adapter.endGroup("commit")).toBe("unchanged")
	})

	it("counts an op still in the session when the run ends (a Stop answered the sandbox meanwhile)", async () => {
		const deck = fake([])
		let answer: (result: CommandResult) => void = () => undefined

		deck.session.command.mockReturnValueOnce(
			new Promise<CommandResult>(resolve => {
				answer = result => {
					deck.revision = 11
					resolve(result)
				}
			})
		)
		deck.host.adapter.beginGroup(() => undefined)

		const applied = deck.host.bridge.apply(OP, signal)

		await vi.waitFor(() => {
			expect(deck.session.command).toHaveBeenCalledTimes(1)
		})

		const ended = deck.host.adapter.endGroup("commit")

		answer({ ok: true, revision: 11, dirty: true, group: "started" })
		expect(await ended).toBe("changed")
		await applied

		// The run is its one step: [Undo run] takes it back.
		await deck.host.adapter.undoRun()
		expect(deck.session.undo).toHaveBeenCalledTimes(1)
	})

	it("refuses [Undo run] once something else was done after the run", async () => {
		const deck = fake([{ ok: true, revision: 11, dirty: true, group: "started" }])

		deck.host.adapter.beginGroup(() => undefined)
		await deck.host.bridge.apply(OP, signal)
		expect(await deck.host.adapter.endGroup("commit")).toBe("changed")

		deck.revision = 20
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
		expect(deck.session.undo).not.toHaveBeenCalled()
	})

	// A run of two ops on a deck, committed as one step.
	async function committed(): Promise<Fake> {
		const deck = fake([
			{ ok: true, revision: 11, dirty: true, group: "started" },
			{ ok: true, revision: 12, dirty: true, group: "joined" }
		])

		deck.host.adapter.beginGroup(() => undefined)
		await deck.host.bridge.apply(OP, signal)
		await deck.host.bridge.apply(OP, signal)
		expect(await deck.host.adapter.endGroup("commit")).toBe("changed")

		return deck
	}

	it("answers [Undo run] without a second undo once the editor's own undo took the run back", async () => {
		const deck = await committed()

		await deck.editor.undo()

		const revision = deck.revision

		await deck.host.adapter.undoRun()
		expect(deck.revision).toBe(revision)
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
		expect(deck.revision).toBe(revision)
	})

	it("refuses [Undo run] once something else was done after the run was undone", async () => {
		const deck = await committed()

		await deck.editor.undo()
		deck.revision++

		const revision = deck.revision

		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
		expect(deck.revision).toBe(revision)
	})

	it("leaves the decision to the session while an undo or an edit is still on its way", async () => {
		const undone = await committed()
		const run = undone.editor.step()

		await undone.editor.undo()
		// The page has not heard of the undo yet.
		vi.spyOn(undone.editor, "step").mockReturnValueOnce(run)

		const { revision } = undone

		await undone.host.adapter.undoRun()
		expect(undone.revision).toBe(revision)

		const edited = await committed()

		vi.spyOn(edited.editor, "step").mockReturnValueOnce(edited.editor.step())
		edited.revision++
		await expect(edited.host.adapter.undoRun()).rejects.toThrow()
		expect(edited.revision).toBe(13)
	})

	it("takes back a run an undo and a redo put on top again", async () => {
		const deck = await committed()

		await deck.editor.undo()
		deck.redo()
		await deck.host.adapter.undoRun()
		expect(deck.session.undo).toHaveBeenCalledTimes(2)
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
	})

	it("keeps [Undo run] answerable after a refused undo", async () => {
		const deck = await committed()

		deck.session.undo.mockResolvedValueOnce({ ok: false, refusal: "failed" })
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
		await deck.host.adapter.undoRun()
		expect(deck.session.undo).toHaveBeenCalledTimes(2)
	})

	it("refuses [Undo run] when a save split the run into two steps", async () => {
		const deck = fake([
			{ ok: true, revision: 11, dirty: true, group: "started" },
			{ ok: true, revision: 12, dirty: true, group: "started" }
		])

		deck.host.adapter.beginGroup(() => undefined)
		await deck.host.bridge.apply(OP, signal)
		await deck.host.bridge.apply(OP, signal)
		expect(await deck.host.adapter.endGroup("commit")).toBe("changed")
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()

		// One of its two steps undone: the other is still there.
		await deck.editor.undo()
		await expect(deck.host.adapter.undoRun()).rejects.toThrow()
	})

	it("stops a run whose group outgrew the history and takes it back as one step", async () => {
		const deck = fake([
			{ ok: true, revision: 11, dirty: true, group: "started" },
			{ ok: false, refusal: "tooLarge", revision: 11 }
		])
		const overflow = vi.fn()

		deck.host.adapter.beginGroup(overflow)
		await deck.host.bridge.apply(OP, signal)

		const refused = await deck.host.bridge.apply(OP, signal)

		expect(refused).toBeInstanceOf(MacroBridgeRefusal)
		expect(overflow).toHaveBeenCalledTimes(1)
		expect(await deck.host.adapter.endGroup("rollback")).toBe("unchanged")
		expect(deck.session.undo).toHaveBeenCalledTimes(1)
	})

	it("refuses every op in a deck that can't be changed here", async () => {
		const deck = fake([])
		const host = new DeckMacroHost({ ...deck.editor, editable: () => false })

		host.adapter.beginGroup(() => undefined)
		expect(await host.bridge.apply(OP, signal)).toBeInstanceOf(MacroBridgeRefusal)
		expect(deck.session.command).not.toHaveBeenCalled()
	})

	it("names the presentation in the run's init and hands the pause, chrome, focus and save to the editor", async () => {
		const { host, mocks } = fake([])

		expect(host.adapter.init(undefined)).toEqual({ host: "deck", workbookName: "Quiz.pptm" })
		host.adapter.pauseAutosave()
		host.adapter.setChromeInert(true)
		host.adapter.focusDocument?.()
		host.adapter.resumeAutosave()
		await host.adapter.save()
		expect(mocks.pauseAutosave).toHaveBeenCalledTimes(1)
		expect(mocks.setChromeInert).toHaveBeenCalledWith(true)
		expect(mocks.focusDocument).toHaveBeenCalledTimes(1)
		expect(mocks.resumeAutosave).toHaveBeenCalledTimes(1)
		expect(mocks.save).toHaveBeenCalledTimes(1)
	})
})

type Item =
	| { readonly fill: Paint; readonly hidden?: boolean }
	| { readonly line: Paint; readonly width: number }
	| { readonly image: number }
	| { readonly picture: number }
	| { readonly glyphs: string; readonly color: number }

interface Run {
	readonly text: string
	readonly paint?: Paint
	readonly alpha?: number
}

// A layer drawn at (x, y) with the given size in slide px: its items (each a path, picture or text item of its own) and
// its text, one line of runs, each in a style of its own.
function layer(
	box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
	items: readonly Item[],
	runs?: readonly Run[]
): SlideLayer {
	const paints: Paint[] = []
	const strokes: Stroke[] = []
	const images: { alpha: number }[] = []
	const texts: DrawingText[] = []
	const itemInts = new Int32Array(items.length * ITEM_INTS).fill(-1)

	items.forEach((item, index) => {
		const i = index * ITEM_INTS

		itemInts[i + ItemInt.FLAGS] = 0
		itemInts[i + ItemInt.COMMAND_COUNT] = 1

		if ("fill" in item) {
			itemInts[i + ItemInt.KIND] = ItemKind.PATH
			itemInts[i + ItemInt.FILL] = paints.push(item.fill) - 1

			if (item.hidden === true) itemInts[i + ItemInt.FLAGS] = ItemFlag.HIDDEN
		} else if ("line" in item) {
			itemInts[i + ItemInt.KIND] = ItemKind.PATH
			itemInts[i + ItemInt.STROKE] = strokes.push({ width: item.width, paint: paints.push(item.line) - 1 } as Stroke) - 1
		} else if ("picture" in item) {
			// A shape whose fill is a picture at this alpha.
			itemInts[i + ItemInt.KIND] = ItemKind.PATH
			itemInts[i + ItemInt.FILL] =
				paints.push({ kind: "image", image: images.push({ alpha: item.picture }) - 1, stretch: undefined, tile: undefined }) - 1
		} else if ("image" in item) {
			itemInts[i + ItemInt.KIND] = ItemKind.IMAGE
			itemInts[i + ItemInt.REF] = images.push({ alpha: item.image }) - 1
		} else {
			itemInts[i + ItemInt.KIND] = ItemKind.TEXT
			itemInts[i + ItemInt.REF] =
				texts.push({
					kind: "glyphs",
					run: { text: item.glyphs, color: item.color },
					positions: null,
					anchor: "start"
				} as DrawingText) - 1
		}
	})

	let text: TextPage | undefined

	if (runs !== undefined) {
		const textPaints: Paint[] = []
		const fragmentInts = new Int32Array(runs.length * FRAGMENT_INTS)
		const lineInts = new Int32Array(LINE_INTS)
		let at = 0

		const styles = runs.map((run, index) => {
			const fi = index * FRAGMENT_INTS

			fragmentInts[fi + FragmentInt.TEXT_START] = at
			at += run.text.length
			fragmentInts[fi + FragmentInt.TEXT_END] = at
			fragmentInts[fi + FragmentInt.STYLE] = index
			fragmentInts[fi + FragmentInt.INFO] = FragmentKind.TEXT

			return {
				color: "FF0000",
				...(run.paint === undefined ? {} : { paint: textPaints.push(run.paint) - 1 }),
				...(run.alpha === undefined ? {} : { alpha: run.alpha })
			}
		})

		lineInts[LineInt.FIRST_FRAGMENT] = 0
		lineInts[LineInt.FRAGMENT_COUNT] = runs.length
		lineInts[LineInt.SOURCE] = 0
		text = {
			page: {
				lineCount: 1,
				fragmentCount: runs.length,
				lineInts,
				fragmentInts,
				sourceTexts: [runs.map(run => run.text).join("")]
			},
			styles,
			paints: textPaints,
			strokes: []
		} as unknown as TextPage
	}

	return {
		shape: { slide: SLIDE, id: 9 },
		matrix: [box.width / 100, 0, 0, box.height / 100, box.x, box.y],
		drawing: { width: 100, height: 100, itemCount: items.length, itemInts, paints, strokes, images, texts },
		...(text === undefined ? {} : { text })
	} as unknown as SlideLayer
}

const solid = (alpha: number): Paint => ({ kind: "solid", color: (0xff0000 * 256 + Math.round(alpha * 255)) >>> 0 })
const FULL = { x: 0, y: 0, width: WIDTH, height: HEIGHT }
const hidden = (shown: SlideLayer): boolean => macroTriggerHidden(deckTriggerShape(shown, SIZE))

describe("a deck trigger's shape as drawn", () => {
	it("refuses a full-slide transparent shape with a macro click action", () => {
		expect(hidden(layer(FULL, []))).toBe(true)
		expect(hidden(layer(FULL, [{ fill: solid(0) }]))).toBe(true)
		expect(hidden(layer(FULL, [{ fill: solid(0.05) }]))).toBe(true)
		// Text that is whitespace, or drawn transparent, shows nothing either.
		expect(hidden(layer(FULL, [], [{ text: "  ", paint: solid(1) }]))).toBe(true)
		expect(hidden(layer(FULL, [], [{ text: "Go", paint: solid(0) }]))).toBe(true)
		expect(hidden(layer(FULL, [], [{ text: "Go", alpha: 0 }]))).toBe(true)
	})

	it("judges each text fragment by its own style: an opaque space beside transparent letters shows nothing", () => {
		expect(
			hidden(
				layer(
					FULL,
					[],
					[
						{ text: "Go", paint: solid(0) },
						{ text: " ", paint: solid(1) },
						{ text: "on", alpha: 0.02 }
					]
				)
			)
		).toBe(true)
	})

	it("counts only paints drawn items use, fills and lines apart, and no hidden item", () => {
		// A transparent fill with an opaque line: the line shows.
		expect(deckTriggerShape(layer(FULL, [{ fill: solid(0) }, { line: solid(1), width: 1 }]), SIZE)).toMatchObject({
			fillAlpha: 0,
			lineAlpha: 1
		})
		// A zero-width line draws nothing.
		expect(hidden(layer(FULL, [{ fill: solid(0) }, { line: solid(1), width: 0 }]))).toBe(true)
		// An opaque fill on a hidden item, and a paint no item draws, show nothing.
		expect(hidden(layer(FULL, [{ fill: solid(1), hidden: true }]))).toBe(true)

		const unused = layer(FULL, [{ fill: solid(0) }])

		expect(hidden({ ...unused, drawing: { ...unused.drawing, paints: [...unused.drawing.paints, solid(1)] } })).toBe(true)
		// A transparent picture, and the drawing's own transparent text, neither.
		expect(hidden(layer(FULL, [{ image: 0.05 }, { glyphs: "Go", color: 0xff000000 }]))).toBe(true)
	})

	it("runs a shape that shows a fill, a line, a picture or text", () => {
		const button = { x: 100, y: 100, width: 200, height: 80 }

		expect(hidden(layer(button, [{ fill: solid(1) }]))).toBe(false)
		expect(hidden(layer(button, [{ line: solid(1), width: 2 }]))).toBe(false)
		expect(hidden(layer(button, [{ picture: 1 }]))).toBe(false)
		expect(hidden(layer(button, [{ image: 1 }]))).toBe(false)
		expect(hidden(layer(button, [], [{ text: "Next", paint: solid(1) }]))).toBe(false)
		expect(hidden(layer(button, [], [{ text: "Next" }]))).toBe(false)
		expect(hidden(layer(button, [{ glyphs: "Next", color: 0xff0000ff }]))).toBe(false)
	})

	it("judges a picture fill by its picture's alpha", () => {
		expect(hidden(layer(FULL, [{ picture: 0 }]))).toBe(true)
		expect(hidden(layer(FULL, [{ picture: 0.05 }]))).toBe(true)
		expect(hidden(layer(FULL, [{ picture: Number.NaN }]))).toBe(true)
		// A picture fill naming no picture draws nothing.
		expect(hidden(layer(FULL, [{ fill: { kind: "image", image: 3, stretch: undefined, tile: undefined } }]))).toBe(true)
		expect(hidden(layer(FULL, [{ fill: { kind: "image", image: -1, stretch: undefined, tile: undefined } }]))).toBe(true)
		// Drawn text filled with a transparent picture shows nothing; with a visible one it shows.
		const filled = (alpha: number): SlideLayer => {
			const drawn = layer(FULL, [{ picture: alpha }, { glyphs: "Go", color: 0xff0000ff }])
			const run = { text: "Go", color: 0xff0000ff }

			return {
				...drawn,
				drawing: {
					...drawn.drawing,
					// The picture item is hidden: only the text's fill is judged.
					itemInts: Int32Array.from(drawn.drawing.itemInts, (value, index) =>
						index === ItemInt.FLAGS ? ItemFlag.HIDDEN : value
					),
					texts: [{ kind: "glyphs", run, fill: 0, positions: null, anchor: "start" } as DrawingText]
				}
			}
		}

		expect(hidden(filled(0))).toBe(true)
		expect(hidden(filled(1))).toBe(false)
		// A text page's style filled with a picture: the page has no picture table, so it shows nothing.
		expect(hidden(layer(FULL, [], [{ text: "Go", paint: { kind: "image", image: 0, stretch: undefined, tile: undefined } }]))).toBe(
			true
		)
	})

	it("judges a group by all its layers draw, within the group's own box", () => {
		const box = { x: 100, y: 100, width: 400, height: 40 }
		const clear = layer(box, [{ fill: solid(0) }])
		const shown = layer(FULL, [{ fill: solid(1) }])
		const labelled = layer(FULL, [], [{ text: "Next" }])

		expect(hidden(clear)).toBe(true)
		expect(hidden({ ...clear, parts: [clear, shown] })).toBe(false)
		expect(hidden({ ...clear, parts: [clear, labelled] })).toBe(false)
		expect(hidden({ ...clear, parts: [clear, clear] })).toBe(true)
		expect(deckTriggerShape({ ...clear, parts: [clear, shown] }, SIZE)).toMatchObject(box)
		expect(macroTriggerHidden(deckTriggerShape({ ...clear, parts: [clear, labelled] }, SIZE, 0.05))).toBe(true)
	})

	it("judges a shape in the slide show at the opacity it shows at", () => {
		const opaque = layer(FULL, [{ fill: solid(1) }, { line: solid(1), width: 2 }, { picture: 1 }], [{ text: "Go" }])

		expect(macroTriggerHidden(deckTriggerShape(opaque, SIZE, 0))).toBe(true)
		expect(macroTriggerHidden(deckTriggerShape(opaque, SIZE, 0.05))).toBe(true)
		expect(macroTriggerHidden(deckTriggerShape(opaque, SIZE, Number.NaN))).toBe(true)
		expect(macroTriggerHidden(deckTriggerShape(opaque, SIZE, 0.5))).toBe(false)
		expect(macroTriggerHidden(deckTriggerShape(opaque, SIZE))).toBe(false)
	})

	it("judges each item at its clips' group opacity: an expanded metafile picture at alpha 0 shows nothing", () => {
		// A metafile picture's a:alphaModFix becomes the opacity of the clip around its expanded, opaque drawing.
		const clipped = (opacities: readonly (number | undefined)[], items: readonly Item[]): SlideLayer => {
			const drawn = layer(FULL, items)
			const clips = opacities.map((opacity, index) => ({
				matrix: [1, 0, 0, 1, 0, 0],
				firstCommand: 0,
				commandCount: 1,
				firstCoord: 0,
				evenOdd: false,
				parent: index - 1,
				...(opacity === undefined ? {} : { opacity })
			}))

			return {
				...drawn,
				drawing: { ...drawn.drawing, clips, itemClips: new Int32Array(items.length).fill(opacities.length - 1) }
			}
		}
		const opaque: readonly Item[] = [
			{ fill: solid(1) },
			{ line: solid(1), width: 2 },
			{ image: 1 },
			{ glyphs: "Go", color: 0xff0000ff }
		]

		expect(hidden(clipped([0], opaque))).toBe(true)
		expect(hidden(clipped([0.05], opaque))).toBe(true)
		expect(hidden(clipped([Number.NaN], opaque))).toBe(true)
		// A parent clip's opacity counts too.
		expect(hidden(clipped([0.2, 0.2], opaque))).toBe(true)
		expect(hidden(clipped([undefined, 0.5], opaque))).toBe(false)
		expect(hidden(clipped([1], [{ image: 1 }]))).toBe(false)
		expect(hidden(clipped([0.01], [{ picture: 1 }]))).toBe(true)
	})

	it("refuses a shape off the slide or of no size", () => {
		expect(hidden(layer({ x: WIDTH + 10, y: 0, width: 100, height: 100 }, [{ fill: solid(1) }]))).toBe(true)
		expect(hidden(layer({ x: 10, y: 10, width: 0, height: 100 }, [{ fill: solid(1) }]))).toBe(true)
	})
})

import { describe, expect, it } from "vitest"
import type { AnimTarget, TimeNode, TimingTree } from "../core/anim/model"
import {
	buildDuration,
	effectDuration,
	effectPreset,
	IdAllocator,
	presetEffect,
	readSequences,
	timedEffect,
	writeSequences,
	type EffectTimingChange,
	type SlideSequences
} from "../core/anim/presets/effects/index"
import { layerElements, textElements } from "../core/anim/runs"
import { compile, instantiate } from "../core/anim/timegraph"
import {
	addEffectsOp,
	effectTimingOp,
	replaceEffectOp,
	slideEffects,
	stepDurations,
	type EffectChoice,
	type EffectRow
} from "../core/presentation/edit/commands/timing"
import { cloneModel } from "../core/presentation/edit/changes"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode } from "../core/presentation/model"
import { shapeById } from "../core/presentation/shapes"
import { planRuns, showLayerIndex } from "../dom/presentation/engine/show"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { animatedSlide, BUDGETS, shape } from "./animFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// An effect after a by-letter or by-word one begins once the last letter or word has ended (ECMA-376 §19.5.49 iterate):
// the group's begin counts the text's elements as the timegraph plays them, in both formats and through the edit ops.

const FORTY = "abcde".repeat(8)
const FADE = preset("entr", 10)

function preset(presetClass: string, id: number) {
	const found = effectPreset(presetClass, id)

	if (found === undefined) throw new Error("no preset")

	return found
}

function textShape(id: number, paragraphs: readonly string[]): ShapeNode {
	return {
		...shape(id),
		text: {
			bodyPr: {},
			paragraphs: paragraphs.map(value => ({ pPr: {}, runs: value === "" ? [] : [{ kind: "r", text: value, rPr: {} }] }))
		}
	}
}

function numbered(node: TimeNode, ids: IdAllocator): TimeNode {
	return { ...node, ctn: { ...node.ctn, id: ids.take(), children: node.ctn.children.map(child => numbered(child, ids)) } } as TimeNode
}

// The begins of the groups of each click of the main sequence.
function groupDelays(timing: TimingTree | undefined): unknown[][] {
	const main = timing?.root.ctn.children.find(child => child.ctn.nodeType === "mainSeq")

	return (main?.ctn.children ?? []).map(click => click.ctn.children.map(group => group.ctn.stCondLst[0]?.delay))
}

const SHAPES = [textShape(2, ["Hi yo", "", "abc \u{1F600} def"]), shape(3)]
const COUNT = textElements(id => shapeById(SHAPES, id)?.text)

function written(effects: readonly { readonly node: TimeNode; readonly start: "click" | "after" }[]): TimingTree {
	const ids = new IdAllocator(new Set())
	const tree = writeSequences(
		{
			main: { effects: effects.map(({ node, start }) => ({ node: numbered(node, ids), start })), clicks: [] },
			interactive: [],
			builds: []
		},
		ids,
		"node",
		COUNT
	)

	if (tree === undefined) throw new Error("no timing")

	return tree
}

// When the show ends the last of what a click plays (ms after the click).
function playedUntil(tree: TimingTree): number {
	const t = instantiate(compile(animatedSlide(tree, SHAPES), showLayerIndex(tree, planRuns(tree, SHAPES)), BUDGETS))
	let end = 0

	t.fire({ kind: "slideBegin" }, 0)
	t.fire({ kind: "next" }, 0)

	for (let at = t.nextActivation(0); at !== undefined && Number.isFinite(at); at = t.nextActivation(at)) end = at

	return end
}

const WHOLE: AnimTarget = { kind: "shape", shape: 2 }
const LAST: AnimTarget = { kind: "text", shape: 2, unit: "para", start: 2, end: 2 }
const CHARS: AnimTarget = { kind: "text", shape: 2, unit: "char", start: 0, end: 2 }

describe("what plays after a by-letter or by-word effect", () => {
	const cases: readonly [string, AnimTarget, { readonly type: "lt" | "wd"; readonly pct: number }, EffectTimingChange, number][] = [
		// "Hi yo" is 5 letters, "abc 😀 def" 9.
		["by letter", WHOLE, { type: "lt", pct: 10_000 }, {}, 500 + 13 * 50],
		["by word", WHOLE, { type: "wd", pct: 10_000 }, {}, 500 + 4 * 50],
		["one paragraph by letter", LAST, { type: "lt", pct: 10_000 }, {}, 500 + 8 * 50],
		["one paragraph by word", LAST, { type: "wd", pct: 20_000 }, {}, 500 + 2 * 100],
		["some characters", CHARS, { type: "lt", pct: 10_000 }, {}, 500 + 2 * 50],
		["delayed", WHOLE, { type: "lt", pct: 10_000 }, { delayMs: 300 }, 300 + 500 + 13 * 50],
		["repeated", WHOLE, { type: "lt", pct: 10_000 }, { repeat: 3 }, (500 + 13 * 50) * 3],
		["reversed and repeated", WHOLE, { type: "wd", pct: 10_000 }, { repeat: 2, autoReverse: true }, (500 + 4 * 50) * 4],
		["one letter at a time", WHOLE, { type: "lt", pct: 100_000 }, { durationMs: 200 }, 200 * 14]
	]

	for (const [name, target, iterate, timing, end] of cases)
		it(`begins with the end of the last element: ${name}`, () => {
			const first = timedEffect(presetEffect({ preset: FADE, target, start: "click", iterate }), timing)
			const next = presetEffect({ preset: FADE, target: { kind: "shape", shape: 3 }, start: "after" })

			expect(playedUntil(written([{ node: first, start: "click" }]))).toBe(end)
			expect(
				groupDelays(
					written([
						{ node: first, start: "click" },
						{ node: next, start: "after" }
					])
				)
			).toEqual([[0, end]])
		})

	it("takes an interval in time as it is, an exit's last step with it, and neither objects nor a text without letters", () => {
		const after = (first: TimeNode): unknown => {
			const next = presetEffect({ preset: FADE, target: { kind: "shape", shape: 3 }, start: "after" })

			return groupDelays(
				written([
					{ node: first, start: "click" },
					{ node: next, start: "after" }
				])
			)[0]?.[1]
		}
		const iterated = (node: TimeNode, iterate: NonNullable<TimeNode["ctn"]["iterate"]>): TimeNode =>
			({ ...node, ctn: { ...node.ctn, iterate } }) as TimeNode
		const out = presetEffect({ preset: preset("exit", 10), target: WHOLE, start: "click" })
		const inShape = (id: number): TimeNode =>
			presetEffect({ preset: FADE, target: { kind: "shape", shape: id }, start: "click", iterate: { type: "lt", pct: 10_000 } })

		expect(after(iterated(out, { type: "wd", interval: { ms: 100 }, backwards: true }))).toBe(500 + 4 * 100)
		expect(after(iterated(out, { type: "el", interval: { ms: 100 }, backwards: false }))).toBe(500)
		expect(after(inShape(3))).toBe(500)
		// A shape the slide does not have.
		expect(after(inShape(9))).toBe(500)
	})

	it("counts the letters and words of the show's run layers as those of the text", () => {
		const targets = [WHOLE, LAST, { ...LAST, start: 0, end: 1 } as AnimTarget, CHARS]

		for (const type of ["lt", "wd"] as const) {
			const tree = written([
				{ node: presetEffect({ preset: FADE, target: WHOLE, start: "click", iterate: { type, pct: 1 } }), start: "click" }
			])
			const layers = layerElements(showLayerIndex(tree, planRuns(tree, SHAPES)))

			for (const target of targets) expect(layers(target, type)).toBe(COUNT(target, type))
		}

		expect(layerElements(undefined)(WHOLE, "lt")).toBe(0)
	})

	it("counts a target's own part of the text, however its range lies in it", () => {
		const para = (start: number, end: number): AnimTarget => ({ ...LAST, start, end }) as AnimTarget
		const char = (start: number, end: number): AnimTarget => ({ ...CHARS, start, end }) as AnimTarget
		// "Hi yo" at 0, "" at 6, "abc 😀 def" at 7 (the last letter at 16).
		const cases: readonly [AnimTarget, number, number][] = [
			[WHOLE, 14, 5],
			[para(0, 9), 14, 5],
			[para(-1, 1), 5, 2],
			[para(1, 1), 0, 0],
			[para(3, 4), 0, 0],
			[char(0, 99), 14, 5],
			[char(3, 7), 3, 2],
			[char(5, 6), 0, 0],
			[char(11, 11), 0, 0],
			[char(11, 12), 1, 1],
			[char(16, 16), 1, 0]
		]

		for (const [target, letters, words] of cases) {
			// Each on its own, so none finds the text split by another.
			expect(textElements(id => shapeById(SHAPES, id)?.text)(target, "wd")).toBe(words)
			expect([COUNT(target, "lt"), COUNT(target, "wd")]).toEqual([letters, words])
		}
	})

	it("reads only the paragraphs it counts, each once, and counts only what another group waits for", () => {
		const reads = [0, 0, 0]
		const paragraphs = reads.map((_, p) => ({
			pPr: {},
			get runs() {
				reads[p] = (reads[p] ?? 0) + 1

				return [{ kind: "r" as const, text: "some words", rPr: {} }]
			}
		}))
		const elements = textElements(() => ({ bodyPr: {}, paragraphs }))

		for (let k = 0; k < 3; k++) expect([elements(LAST, "lt"), elements(LAST, "wd")]).toEqual([10, 2])

		expect(reads).toEqual([0, 0, 1])

		const ids = new IdAllocator(new Set())
		const effect = (start: "click" | "after", p: number) => ({
			node: numbered(
				presetEffect({
					preset: FADE,
					target: { ...LAST, start: p, end: p } as AnimTarget,
					start,
					iterate: { type: "lt", pct: 10_000 }
				}),
				ids
			),
			start
		})
		const asked = new Set<number>()
		const effects = [effect("click", 0), effect("after", 1), effect("after", 2)]
		const write = (list: SlideSequences["main"]["effects"], clicks: SlideSequences["main"]["clicks"] = []): TimingTree | undefined => {
			asked.clear()

			return writeSequences({ main: { effects: list, clicks }, interactive: [], builds: [] }, ids, "node", (target, unit) => {
				if (target.kind === "text") asked.add(target.start)

				return elements(target, unit)
			})
		}
		const read = readSequences(write(effects))

		expect([...asked]).toEqual([0, 1])

		if ("kind" in read) throw new Error(read.detail)

		expect(groupDelays(write([...read.main.effects, effect("after", 1)], read.main.clicks))).toEqual([[0, 950, 1900, 2850]])
		expect([...asked]).toEqual([2])
	})

	it("leaves the effect's own duration alone, and its extra time out of repeats", () => {
		const effect = timedEffect(presetEffect({ preset: FADE, target: WHOLE, start: "click", iterate: { type: "lt", pct: 10_000 } }), {
			repeat: 3,
			delayMs: 100
		})

		expect(effectDuration(effect)).toBe(500)
		expect(buildDuration(effect, COUNT)).toBe(13 * 50)
		expect(buildDuration(presetEffect({ preset: FADE, target: WHOLE, start: "click" }), COUNT)).toBe(0)
	})
})

// --- The edit ops ---

const ODP_PAGE =
	'<draw:page draw:name="a" draw:master-page-name="M">' +
	`<draw:frame draw:name="Text" svg:x="2cm" svg:y="5cm" svg:width="24cm" svg:height="9cm"><draw:text-box><text:p>${FORTY}</text:p><text:p>Two words</text:p></draw:text-box></draw:frame>` +
	'<draw:custom-shape draw:name="Box" svg:x="18cm" svg:y="15cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>' +
	"</draw:page>"

function pptxDeck(timing = ""): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Text", undefined, xfrm(0, 0, 9000000, 1000000), body(para(FORTY) + para("Two words"))) +
					sp(3, "Box", undefined, xfrm(0, 2000000, 1000000, 1000000)),
				...(timing === "" ? {} : { after: timing })
			}
		]
	})
}

type Format = "pptx" | "odp"

async function session(format: Format, bytes = format === "pptx" ? pptxDeck() : odpBytes({ body: ODP_PAGE })) {
	const h = await driveSession(bytes, format)
	const slide = async (): Promise<SlideNode> => {
		const deck = h.session.deck
		const node = await (format === "pptx" ? pptxParts(deck) : odpParts(deck))?.slide(deck.slides[0] ?? (0 as never))

		if (node === undefined) throw new Error("no slide")

		return node as SlideNode
	}
	const rows = async (): Promise<readonly EffectRow[]> => {
		const node = await slide()
		const effects = slideEffects(
			node.timing,
			textElements(id => shapeById(node.shapes, id)?.text)
		)

		if (effects.kind !== "effects") throw new Error(effects.detail)

		return effects.rows
	}
	const run = async (op: DeckOp | undefined): Promise<void> => {
		if (op === undefined) throw new Error("no op")

		expect(await h.command(op)).toMatchObject({ ok: true })
	}
	const first = await slide()
	const idOf = (name: string): number => first.shapes.find(each => each.name === name)?.id ?? -1

	return { h, slide, rows, run, ref: first.ref, textId: idOf("Text"), box: idOf("Box") }
}

const LETTERS: EffectChoice = { preset: FADE, aspect: 4 / 3, iterate: { type: "lt", pct: 10_000 } }
const PLAIN: EffectChoice = { preset: FADE, aspect: 4 / 3 }

describe.each(["pptx", "odp"] as const)("after a by-letter effect of a slide (%s)", format => {
	it("follows Effect Options, timing and removal, and the saved file has it", async () => {
		const s = await session(format)

		await s.run(addEffectsOp(s.ref, [], [{ id: s.textId, paragraphs: 1 }], { ...LETTERS, byParagraph: true }))
		await s.run(addEffectsOp(s.ref, await s.rows(), [{ id: s.box }], PLAIN, "after"))

		// 40 letters, 50 ms apart.
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 2450]])
		expect((await s.rows()).map(row => [row.durationMs, row.buildMs, row.beginMs])).toEqual([
			[500, 1950, 0],
			[500, undefined, 2450]
		])
		expect(stepDurations(await s.rows())).toEqual([0, 2950])

		const saved = await s.h.save()

		if (saved.bytes === undefined) throw new Error("no bytes")

		expect(groupDelays((await (await session(format, saved.bytes)).slide()).timing)).toEqual([[0, 2450]])

		const letters = (await s.rows())[0] as EffectRow

		await s.run(effectTimingOp(s.ref, [letters.id], { repeat: 2, autoReverse: true }))
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 2450 * 4]])
		expect(stepDurations(await s.rows())).toEqual([0, 2450 * 4 + 500])
		await s.run(effectTimingOp(s.ref, [letters.id], { repeat: 1, autoReverse: false }))
		await s.run(replaceEffectOp(s.ref, await s.rows(), (await s.rows())[0] as EffectRow, { ...LETTERS, byParagraph: true }, 2))
		await s.run(
			effectTimingOp(
				s.ref,
				(await s.rows()).slice(1).map(row => row.id),
				{ start: "after" }
			)
		)
		// "Two words" has 9 letters.
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 2450, 2450 + 900]])
		await s.run(replaceEffectOp(s.ref, await s.rows(), (await s.rows())[0] as EffectRow, { ...PLAIN, byParagraph: true }))
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 500, 1000]])
	})

	it("counts the text a paragraph edit leaves", async () => {
		const s = await session(format)

		await s.run(addEffectsOp(s.ref, [], [{ id: s.textId, paragraphs: 2 }], { ...LETTERS, byParagraph: true }, "after"))
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 2450]])

		const edited = cloneModel(shapeById((await s.slide()).shapes, s.textId)?.text)
		const [head, tail] = edited?.paragraphs ?? []

		if (edited === undefined || head === undefined || tail === undefined) throw new Error("no text")

		const { src: _source, ...fresh } = cloneModel(tail)

		// Three letters between the two.
		edited.paragraphs = [head, { ...fresh, runs: [{ kind: "r", text: "new", rPr: {} }] }, tail]
		await s.run({ family: "text", kind: "setText", target: { slide: s.ref, id: s.textId }, body: edited })
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 2450, 2450 + 600]])
	})
})

describe("an imported by-letter build", () => {
	const effect = (id: number, target: number, start: string, iterate: string): string =>
		`<p:par><p:cTn id="${String(id)}" presetID="10" presetClass="entr" presetSubtype="0" fill="hold" nodeType="${start}"><p:stCondLst><p:cond delay="0"/></p:stCondLst>${iterate}<p:childTnLst><p:animEffect transition="in" filter="fade"><p:cBhvr><p:cTn id="${String(id + 1)}" dur="500"/><p:tgtEl><p:spTgt spid="${String(target)}"/></p:tgtEl></p:cBhvr></p:animEffect></p:childTnLst></p:cTn></p:par>`
	const group = (id: number, delay: number, inner: string): string =>
		`<p:par><p:cTn id="${String(id)}" fill="hold"><p:stCondLst><p:cond delay="${String(delay)}"/></p:stCondLst><p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par>`
	const TIMING =
		'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
		'<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>' +
		group(4, 0, effect(5, 2, "clickEffect", '<p:iterate type="lt"><p:tmPct val="10000"/></p:iterate>')) +
		group(7, 777, effect(8, 3, "afterEffect", "")) +
		"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"

	it("keeps the begins it was read with until an effect before them in their click changes", async () => {
		const s = await session("pptx", pptxDeck(TIMING))

		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 777]])
		await s.run(addEffectsOp(s.ref, await s.rows(), [{ id: s.box }], PLAIN))
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 777], [0]])

		const saved = await s.h.save()

		if (saved.bytes === undefined) throw new Error("no bytes")

		expect(text((await entriesOf(saved.bytes)).get("ppt/slides/slide1.xml"))).toContain(group(7, 777, effect(8, 3, "afterEffect", "")))
		await s.run(effectTimingOp(s.ref, [5], { delayMs: 100 }))
		// 40 letters and 9.
		expect(groupDelays((await s.slide()).timing)).toEqual([[0, 100 + 500 + 48 * 50], [0]])
	})
})

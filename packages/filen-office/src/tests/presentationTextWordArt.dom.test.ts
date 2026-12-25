// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
import { patchRunEffects, patchRunLine, setRunWordArt, type TextCommand, type TextDefaults } from "../core/presentation/edit/commands/text"
import type { Effect, RunProps, SlideRef, TextBody } from "../core/presentation/model"
import { runPropsMarkup } from "../core/presentation/render/markup"
import { bodyToDoc, docToBody, presentationTextSchema } from "../core/presentation/text/schema"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { editDeck, shapeById } from "./presentationEditFixtures"

// WordArt on text runs: the outline patched field by field over what the run shows, effects replaced by kind with
// the others kept (inherited ones included), a style set and cleared as one, and the result written as a:rPr.

const SHADOW: Effect = {
	kind: "outerShdw",
	color: { kind: "srgb", rgb: "000000" },
	blurRad: 50_800,
	dist: 38_100,
	dir: 2_700_000,
	algn: "tl",
	rotWithShape: false
}
const GLOW: Effect = { kind: "glow", color: { kind: "scheme", slot: "accent1" }, rad: 63_500 }
const RED = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } as const

function bodyOf(rPr: RunProps): TextBody {
	return { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Title", rPr }] }] }
}

function run(command: TextCommand, source: TextBody): RunProps {
	const { doc, origins } = bodyToDoc(source)
	const base = EditorState.create({ doc, schema: presentationTextSchema })
	const start = base.apply(base.tr.setSelection(TextSelection.create(doc, 1, 6)))
	let next = start

	command(start, (tr: Transaction) => {
		next = start.apply(tr)
	})

	const [first] = docToBody(next.doc, source, origins).paragraphs[0]?.runs ?? []

	if (first?.kind !== "r") throw new Error("no run")

	return first.rPr
}

// A title style that gives its text a glow and a 2 pt red outline.
const STYLED: TextDefaults = { paragraph: () => ({ defRPr: { effects: { effects: [GLOW] }, ln: { w: 25_400, fill: RED } } }) }

describe("WordArt run commands", () => {
	it("a weight alone keeps the shown outline's colour; on text without an outline it takes the text fill", () => {
		expect(run(patchRunLine({ w: 12_700 }, STYLED), bodyOf({})).ln).toEqual({ w: 12_700, fill: RED })
		expect(run(patchRunLine({ dash: "dash" }), bodyOf({ fill: RED })).ln).toEqual({ dash: "dash", fill: RED })
		expect(run(patchRunLine({ w: 9525 }), bodyOf({})).ln).toEqual({
			w: 9525,
			fill: { kind: "solid", color: { kind: "scheme", slot: "tx1" } }
		})
		expect(run(patchRunLine("none", STYLED), bodyOf({ lang: "en-GB" }))).toEqual({ lang: "en-GB", ln: "none" })
	})

	it("a preset dash replaces a custom one (and a custom dash a preset one)", () => {
		const custom = { w: 12_700, fill: RED, custDash: new Float64Array([300_000, 100_000]) }

		expect(run(patchRunLine({ dash: "dash" }), bodyOf({ ln: custom })).ln).toEqual({ w: 12_700, fill: RED, dash: "dash" })
		expect(run(patchRunLine({ custDash: custom.custDash }), bodyOf({ ln: { w: 12_700, fill: RED, dash: "sysDot" } })).ln).toEqual(
			custom
		)
	})

	it("an effect pick replaces only its kinds and keeps the inherited others", () => {
		expect(run(patchRunEffects(["outerShdw", "innerShdw", "prstShdw"], [SHADOW], STYLED), bodyOf({})).effects).toEqual({
			effects: [GLOW, SHADOW]
		})
		expect(run(patchRunEffects(["glow"], [], STYLED), bodyOf({})).effects).toEqual({ effects: [] })
	})

	it("a style sets fill, outline and effects; Clear WordArt drops them and hides what the chain still shows", () => {
		const style = { fill: RED, ln: "none" as const, effects: [SHADOW] }

		expect(run(setRunWordArt(style), bodyOf({ b: true }))).toEqual({ b: true, fill: RED, ln: "none", effects: { effects: [SHADOW] } })
		expect(
			run(setRunWordArt(undefined), bodyOf({ b: true, fill: RED, ln: { w: 12_700, fill: RED }, effects: { effects: [SHADOW] } }))
		).toEqual({ b: true })
		expect(run(setRunWordArt(undefined, STYLED), bodyOf({ ln: "none", effects: { effects: [] } }))).toEqual({
			ln: "none",
			effects: { effects: [] }
		})
		expect(run(setRunWordArt(undefined, STYLED), bodyOf({ fill: RED }))).toEqual({ ln: "none", effects: { effects: [] } })
		expect(run(setRunWordArt(undefined), bodyOf({ i: true }))).toEqual({ i: true })
	})

	it("the result is written as a:rPr children in schema order", () => {
		const rPr = run(patchRunEffects(["outerShdw"], [SHADOW], STYLED), bodyOf({ fill: RED }))
		const markup = runPropsMarkup(rPr, { fill: () => "<a:solidFill/>", line: () => "<a:ln/>" })

		expect(markup).toMatchObject({
			children: ["<a:solidFill/>", expect.stringMatching(/^<a:effectLst><a:glow .*<a:outerShdw /u)]
		})
	})

	it("two effects picked in either order save and stay on the text", async () => {
		const families: readonly Effect[] = [
			SHADOW,
			GLOW,
			{ kind: "softEdge", rad: 31_750 },
			{ kind: "reflection", blurRad: 6350, stA: 50_000, endA: 300, endPos: 35_000, dist: 0, dir: 5_400_000, sy: -100_000 }
		]

		for (const first of families)
			for (const second of families) {
				if (first === second) continue

				const d = await driveSession(editDeck(), "pptx")
				const slide = await pptxParts(d.session.deck)?.slide(d.session.deck.slides[0] as SlideRef)

				if (slide === undefined) throw new Error("no slide")

				const target = { slide: slide.ref, id: 4 }
				const once = run(patchRunEffects([first.kind], [first]), bodyOf({}))
				const body = bodyOf(run(patchRunEffects([second.kind], [second]), bodyOf(once)))

				expect(await d.command({ family: "text", kind: "setText", target, body })).toMatchObject({ ok: true })
				expect((await d.save()).result, `${first.kind}, ${second.kind}`).toMatchObject({ kind: "written" })

				const [held] = shapeById(slide.shapes, 4)?.text?.paragraphs[0]?.runs ?? []

				expect(held?.kind === "r" ? held.rPr.effects?.effects.map(effect => effect.kind).sort() : []).toEqual(
					[first.kind, second.kind].sort()
				)
			}
	})
})

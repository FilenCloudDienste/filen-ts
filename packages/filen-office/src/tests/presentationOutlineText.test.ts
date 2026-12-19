import { describe, expect, it } from "vitest"
import { outlineEditBody, outlineLines, type OutlineLine } from "../core/presentation/edit/commands/outlineText"
import type { Paragraph, RunProps, TextBody } from "../core/presentation/model"
import { outlineOfSlides } from "../dom/presentation/engine/find"
import { editDeck, editHarness } from "./presentationEditFixtures"

// The Outline view's text: each slide's title and body placeholder as lines with list levels, read across the deck,
// and a line's edit written back into its body keeping what the edit did not touch.

const BOLD: RunProps = { b: true }
const PLAIN: RunProps = { lang: "en-GB" }

function body(...paragraphs: Paragraph[]): TextBody {
	return { bodyPr: { anchor: "t" }, paragraphs }
}

function lines(...items: readonly (string | readonly [string, number])[]): OutlineLine[] {
	return items.map(item => (typeof item === "string" ? { text: item, level: 0 } : { text: item[0], level: item[1] }))
}

describe("the outline text of a body", () => {
	it("reads a paragraph a line with its level and its breaks", () => {
		expect(
			outlineLines(
				body(
					{
						pPr: {},
						runs: [
							{ kind: "r", text: "One", rPr: PLAIN },
							{ kind: "br", rPr: PLAIN },
							{ kind: "r", text: "two", rPr: PLAIN }
						]
					},
					{ pPr: { lvl: 2 }, runs: [{ kind: "fld", type: "slidenum", id: "{A}", text: "4", rPr: PLAIN }] }
				)
			)
		).toEqual(lines("One\vtwo", ["4", 2]))
		expect(outlineLines(undefined)).toEqual([])
	})

	it("changes nothing for the lines the body already has", () => {
		const source = body({ pPr: {}, runs: [{ kind: "r", text: "Same", rPr: PLAIN }] })

		expect(outlineEditBody(source, lines("Same"), { levels: true })).toBeUndefined()
		expect(outlineEditBody(undefined, lines(""), { levels: true })).toBeUndefined()
		expect(outlineEditBody(body(), [], { levels: true })).toBeUndefined()
	})

	it("keeps the runs before and after the typed stretch, the typed text taking the replaced character's formatting", () => {
		const source = body({
			pPr: { algn: "ctr" },
			runs: [
				{ kind: "r", text: "Big ", rPr: BOLD },
				{ kind: "r", text: "plan", rPr: PLAIN }
			],
			endRPr: PLAIN
		})
		const edited = outlineEditBody(source, lines("Big new plan"), { levels: true })

		expect(edited).toEqual({
			bodyPr: { anchor: "t" },
			paragraphs: [
				{
					pPr: { algn: "ctr" },
					runs: [
						{ kind: "r", text: "Big ", rPr: BOLD },
						{ kind: "r", text: "new plan", rPr: PLAIN }
					],
					endRPr: PLAIN
				}
			]
		})
		// The source body is never changed.
		expect(source.paragraphs[0]?.runs).toHaveLength(2)
	})

	it("keeps a field outside the edit, and replaces one the edit cuts into with the typed text", () => {
		const field = { kind: "fld", type: "slidenum", id: "{A}", text: "12", rPr: PLAIN } as const
		const source = body({ pPr: {}, runs: [{ kind: "r", text: "Slide ", rPr: PLAIN }, field, { kind: "r", text: " end", rPr: PLAIN }] })

		expect(outlineEditBody(source, lines("Slide 12 the end"), { levels: true })?.paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Slide ", rPr: PLAIN },
			field,
			{ kind: "r", text: " the end", rPr: PLAIN }
		])
		expect(outlineEditBody(source, lines("Slide 13 end"), { levels: true })?.paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Slide 13 end", rPr: PLAIN }
		])
	})

	it("writes a typed break as a:br", () => {
		const source = body({ pPr: {}, runs: [{ kind: "r", text: "AB", rPr: PLAIN }] })

		expect(outlineEditBody(source, lines("A\vB"), { levels: true })?.paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "A", rPr: PLAIN },
			{ kind: "br", rPr: PLAIN },
			{ kind: "r", text: "B", rPr: PLAIN }
		])
	})

	it("adds, removes and re-levels paragraphs, a new one formatted as the paragraph before it", () => {
		const first: Paragraph = { pPr: { lvl: 1, marL: 457_200 }, runs: [{ kind: "r", text: "First", rPr: BOLD }], endRPr: BOLD }
		const second: Paragraph = { pPr: {}, runs: [{ kind: "r", text: "Second", rPr: PLAIN }] }
		const third: Paragraph = { pPr: {}, runs: [{ kind: "r", text: "Third", rPr: PLAIN }] }
		const source = body(first, second, third)

		// A line typed after the first: the others are kept as they are.
		const added = outlineEditBody(source, lines(["First", 1], ["New", 1], "Second", "Third"), { levels: true })

		expect(added?.paragraphs[0]).toBe(first)
		expect(added?.paragraphs[1]).toEqual({
			pPr: { lvl: 1, marL: 457_200 },
			runs: [{ kind: "r", text: "New", rPr: BOLD }],
			endRPr: BOLD
		})
		expect(added?.paragraphs[2]).toBe(second)
		expect(added?.paragraphs[3]).toBe(third)

		// The middle line removed.
		expect(outlineEditBody(source, lines(["First", 1], "Third"), { levels: true })?.paragraphs).toEqual([first, third])

		// Demoted: its own indent moves with the level; promoted to the top: no level written.
		const levelled = outlineEditBody(source, lines(["First", 2], ["Second", 1], "Third"), { levels: true })

		expect(levelled?.paragraphs[0]?.pPr).toEqual({ lvl: 2, marL: 914_400 })
		expect(levelled?.paragraphs[1]?.pPr).toEqual({ lvl: 1 })
		expect(outlineEditBody(source, lines(["First", 1], ["Second", 0], "Third"), { levels: true })).toBeUndefined()
		expect(outlineEditBody(body({ pPr: { lvl: 1 }, runs: [] }), lines(""), { levels: true })?.paragraphs[0]?.pPr).toEqual({})
	})

	it("keeps a title's levels as the body has them", () => {
		const source = body({ pPr: { lvl: 1 }, runs: [{ kind: "r", text: "Title", rPr: PLAIN }] })

		expect(outlineEditBody(source, lines("New title"), { levels: false })?.paragraphs[0]).toEqual({
			pPr: { lvl: 1 },
			runs: [{ kind: "r", text: "New title", rPr: PLAIN }]
		})
	})

	it("gives a placeholder without text of its own a paragraph", () => {
		expect(outlineEditBody(undefined, lines("Typed"), { levels: true })).toEqual({
			bodyPr: {},
			paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Typed", rPr: {} }] }]
		})
	})
})

describe("the outline of a deck", () => {
	it("reads each slide's title and body placeholder, and leaves out slides still at a revision the caller knows", async () => {
		const h = await editHarness(editDeck())
		const read = await outlineOfSlides(h.context)

		expect(
			read.map(slide => [
				slide.index,
				slide.title?.id,
				outlineLines(slide.title?.body),
				slide.body?.id,
				outlineLines(slide.body?.body)
			])
		).toEqual([
			[0, 2, lines("Title"), undefined, []],
			[1, 2, lines("Second"), 3, lines("Text")],
			[2, 2, lines("Third"), undefined, []],
			[3, 2, lines("Fourth"), undefined, []]
		])
		expect(read.every(slide => slide.title?.locked === false)).toBe(true)

		const second = read[1]

		if (second?.body === undefined) throw new Error("no body")

		const known = new Map(read.map(slide => [slide.ref, slide.revision]))
		const edited = outlineEditBody(second.body.body, lines("Text", ["More", 1]), { levels: true })

		if (edited === undefined) throw new Error("no edit")

		const result = await h.command({ family: "text", kind: "setText", target: { slide: second.ref, id: second.body.id }, body: edited })

		expect(result.ok).toBe(true)

		const again = await outlineOfSlides(h.context, known)

		expect(again.map(slide => slide.unchanged === true)).toEqual([true, false, true, true])
		expect(outlineLines(again[1]?.body?.body)).toEqual(lines("Text", ["More", 1]))
		h.close()
	})
})

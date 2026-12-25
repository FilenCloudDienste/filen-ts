import { describe, expect, it } from "vitest"
import { outlineEditBody, outlineLines, type OutlineLine } from "../core/presentation/edit/commands/outlineText"
import type { Paragraph, Run, RunProps, TextBody } from "../core/presentation/model"
import { outlineOfSlides } from "../dom/presentation/engine/find"
import { editDeck, editHarness } from "./presentationEditFixtures"

// The Outline view's text: each slide's title and body placeholder as lines with list levels, read across the deck,
// and a line's edit written back into its body keeping what the edit did not touch.

const BOLD: RunProps = { b: true }
const PLAIN: RunProps = { lang: "en-GB" }
const LINK: RunProps = { ...PLAIN, hlinkClick: { kind: "url", href: "https://example.com/" } }
const EQUATION: Run = { kind: "math", omml: "<m:oMath/>", text: "a+b", rPr: PLAIN }

function body(...paragraphs: Paragraph[]): TextBody {
	return { bodyPr: { anchor: "t" }, paragraphs }
}

function r(text: string, rPr: RunProps = PLAIN): Run {
	return { kind: "r", text, rPr }
}

function paragraph(...runs: Run[]): Paragraph {
	return { pPr: {}, runs }
}

function sourceAt(node: number): { format: "pptx"; part: string; node: number; epoch: number } {
	return { format: "pptx", part: "/ppt/slides/slide1.xml", node, epoch: 0 }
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

	it("keeps the runs before and after the typed stretch, inserted text taking the formatting of the text before it", () => {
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
						{ kind: "r", text: "Big new ", rPr: BOLD },
						{ kind: "r", text: "plan", rPr: PLAIN }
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

describe("several edits of an outline body in one go", () => {
	const alpha = paragraph(r("Alpha"))
	const beta = paragraph(r("Beta"))
	const gamma = paragraph(r("Gamma "), EQUATION)
	const see = paragraph(r("See "), r("docs", LINK))
	const delta = paragraph(r("Delta", BOLD))
	const source = body(alpha, beta, gamma, see, delta)

	it("keeps the lines between an added or a removed line and another edit", () => {
		const added = outlineEditBody(source, lines("Alpha", "New", "Beta", "Gamma a+b", "See docs", "Deltas"), { levels: true })

		expect(added?.paragraphs.map(item => item.runs)).toEqual([
			[r("Alpha")],
			[r("New")],
			[r("Beta")],
			[r("Gamma "), EQUATION],
			[r("See "), r("docs", LINK)],
			[r("Deltas", BOLD)]
		])
		for (const [index, kept] of [
			[0, alpha],
			[2, beta],
			[3, gamma],
			[4, see]
		] as const)
			expect(added?.paragraphs[index]).toBe(kept)

		const removed = outlineEditBody(source, lines("Beta", "Gamma a+b", "See docs", "Deltas"), { levels: true })

		expect(removed?.paragraphs.slice(0, 3)).toEqual([beta, gamma, see])
		expect(removed?.paragraphs[1]).toBe(gamma)
		expect(removed?.paragraphs[3]?.runs).toEqual([r("Deltas", BOLD)])
	})

	it("keeps an edited line's own runs next to an added one", () => {
		expect(outlineEditBody(body(alpha, see), lines("Alpha", "New", "See docs now"), { levels: true })?.paragraphs).toEqual([
			alpha,
			paragraph(r("New")),
			paragraph(r("See "), r("docs", LINK), r(" now"))
		])
	})

	it("keeps the runs between two edits of one line", () => {
		const line = body(paragraph(r("Sum "), EQUATION, r(" of "), r("docs", LINK), r(" here")))

		expect(outlineEditBody(line, lines("Sums a+b of docs there"), { levels: true })?.paragraphs[0]?.runs).toEqual([
			r("Sums "),
			EQUATION,
			r(" of "),
			r("docs", LINK),
			r(" there")
		])
	})

	it("replaces a rewritten line as a whole, no part of it taking a link on", () => {
		const line = body(paragraph(r("See "), r("docs", LINK), r(" for details")))

		expect(outlineEditBody(line, lines("Call our support line"), { levels: true })?.paragraphs[0]?.runs).toEqual([
			r("Call our support line")
		])
	})

	it("pairs a line of another level with its own paragraph, and one of equal text with the paragraph of its level", () => {
		const levelled = outlineEditBody(source, lines("New", "Alpha", "Beta", ["Gamma a+b", 1], "See docs", "Deltas"), { levels: true })

		expect(levelled?.paragraphs[1]).toBe(alpha)
		expect(levelled?.paragraphs[3]).toEqual({ pPr: { lvl: 1 }, runs: gamma.runs })
		expect(levelled?.paragraphs[4]).toBe(see)

		const top = paragraph(r("Same"))
		const nested: Paragraph = { pPr: { lvl: 1 }, runs: [r("Same", BOLD)] }
		const chosen = outlineEditBody(body(alpha, top, nested, beta), lines("Alphas", ["Same", 1], "Betas"), { levels: true })

		expect(chosen?.paragraphs[1]).toBe(nested)
	})

	it("takes a title line's level from the paragraph it is matched to", () => {
		const nested: Paragraph = { pPr: { lvl: 1 }, runs: [r("Nested", BOLD)] }
		const edited = outlineEditBody(body(alpha, nested, beta), lines("Nested", "Betas"), { levels: false })

		expect(edited?.paragraphs[0]).toBe(nested)
		expect(edited?.paragraphs[1]).toEqual(paragraph(r("Betas")))
	})

	it("carries the runs after a split over to the new paragraph, also with text typed there", () => {
		const split: Paragraph = {
			pPr: { lvl: 1, algn: "ctr" },
			runs: [r("Revenue: "), r("$5m", BOLD), r(" see "), r("report", LINK), EQUATION],
			endRPr: BOLD,
			src: { format: "pptx", part: "/ppt/slides/slide1.xml", node: 4, epoch: 0 }
		}
		const { src: _src, ...copied } = split

		expect(
			outlineEditBody(body(alpha, split, beta), lines("Alpha", ["Revenue: ", 1], ["$5m see reporta+b", 1], "Beta"), { levels: true })
				?.paragraphs
		).toEqual([
			alpha,
			{ ...split, runs: [r("Revenue: ")] },
			{ ...copied, runs: [r("$5m", BOLD), r(" see "), r("report", LINK), EQUATION] },
			beta
		])
		expect(
			outlineEditBody(body(split), lines(["Revenue", 1], ["Half", 1], ["About $5m, see reporta+b", 0]), { levels: true })?.paragraphs
		).toEqual([
			{ ...split, runs: [r("Revenue")] },
			{ ...copied, runs: [r("Half")] },
			{ ...copied, pPr: { algn: "ctr" }, runs: [r("About "), r("$5m,", BOLD), r(" see "), r("report", LINK), EQUATION] }
		])
	})

	it("keeps both paragraphs' runs in a joined line", () => {
		const joined = outlineEditBody(
			body(paragraph(r("One ")), paragraph(r("two", BOLD), EQUATION), see),
			lines("One twoa+b", "See docs"),
			{
				levels: true
			}
		)

		expect(joined?.paragraphs).toEqual([paragraph(r("One "), r("two", BOLD), EQUATION), see])
		expect(joined?.paragraphs[1]).toBe(see)

		// Words the two paragraphs repeat.
		expect(
			outlineEditBody(
				body(paragraph(r("new plan "), r("new", BOLD)), paragraph(r(" plan new", LINK))),
				lines("new plan new plan new"),
				{
					levels: true
				}
			)?.paragraphs
		).toEqual([paragraph(r("new plan "), r("new", BOLD), r(" plan new", LINK))])
	})

	it("keeps each line on its own paragraph when neighbouring lines are retyped", () => {
		const heading = (text: string): Paragraph => ({ pPr: { algn: "ctr" }, runs: [r(text, BOLD)], src: sourceAt(1) })
		const sub = (text: string): Paragraph => ({ pPr: { lvl: 1 }, runs: [r(text)], src: sourceAt(2) })

		for (const [before, after] of [
			[
				["Next steps", "Review the draft with the legal team"],
				["What we did in the last quarter", "Shipped version two"]
			],
			[
				["Costs", "Cut the budget"],
				["Grow the team", "Cuts"]
			],
			[
				["Costs", "Cut the travel budget by half"],
				["We will hire five more people", "Done"]
			]
		] as const)
			expect(
				outlineEditBody(body(heading(before[0]), sub(before[1])), lines(after[0], [after[1], 1]), { levels: true })?.paragraphs
			).toEqual([heading(after[0]), sub(after[1])])

		expect(
			outlineEditBody(body(sub("Status"), heading("The plan for the year")), lines(["Done with the first part", 1], "Next"), {
				levels: true
			})?.paragraphs
		).toEqual([sub("Done with the first part"), heading("Next")])
	})

	it("keeps an edited line's runs next to a removed one, whatever words the two have in common", () => {
		const plan: Paragraph = { pPr: {}, runs: [r("Our plan for the next two quarters", BOLD)], src: sourceAt(1) }
		const linked: Paragraph = { pPr: { lvl: 1 }, runs: [r("See "), r("docs", LINK), r(" for details")], src: sourceAt(2) }
		const formula: Paragraph = { pPr: { lvl: 1 }, runs: [r("Formula "), EQUATION], src: sourceAt(2) }

		expect(
			outlineEditBody(body(plan, linked), lines(["See docs for details and the full list of steps", 1]), { levels: true })?.paragraphs
		).toEqual([{ ...linked, runs: [r("See "), r("docs", LINK), r(" for details and the full list of steps")] }])
		expect(outlineEditBody(body(plan, formula), lines(["Formula a+b is the one we use now", 1]), { levels: true })?.paragraphs).toEqual(
			[{ ...formula, runs: [r("Formula "), EQUATION, r(" is the one we use now")] }]
		)
		// As many lines as before: one removed, one added.
		expect(
			outlineEditBody(body(plan, linked), lines(["See docs for all details", 1], ["New", 1]), { levels: true })?.paragraphs[0]
		).toEqual({ ...linked, runs: [r("See "), r("docs", LINK), r(" for all details")] })
	})

	it("tells an added line from the edited one it starts like", () => {
		const report: Paragraph = { pPr: {}, runs: [r("Read", BOLD), r(" the "), r("report", LINK)], src: sourceAt(1) }

		expect(outlineEditBody(body(report), lines("Read the news", "Read the report now"), { levels: true })?.paragraphs).toEqual([
			paragraph(r("Read the news", BOLD)),
			{ ...report, runs: [r("Read", BOLD), r(" the "), r("report", LINK), r(" now")] }
		])
	})

	it("pairs one-word lines with a letter changed next to an added one", () => {
		const linked = paragraph(r("Delta", LINK))

		expect(outlineEditBody(body(alpha, linked), lines("Alpha", "New", "Deltas"), { levels: true })?.paragraphs).toEqual([
			alpha,
			paragraph(r("New")),
			paragraph(r("Delta", LINK), r("s"))
		])
		expect(
			outlineEditBody(body(alpha, delta, paragraph(r("Gamma", LINK))), lines("Alpha", "New", "Deltas", "Gammas"), {
				levels: true
			})?.paragraphs.slice(2)
		).toEqual([paragraph(r("Deltas", BOLD)), paragraph(r("Gamma", LINK), r("s"))])
	})

	it("finds the words of text written without spaces", () => {
		const first = paragraph(r("第一"))
		const linked = paragraph(r("请参阅"), r("文档", LINK), r("了解详情"))

		expect(
			outlineEditBody(body(first, linked), lines("第一", "新的一行", "请参阅文档了解更多详情"), { levels: true })?.paragraphs
		).toEqual([first, paragraph(r("新的一行")), paragraph(r("请参阅"), r("文档", LINK), r("了解更多详情"))])
		expect(outlineEditBody(body(first, linked), lines("请参阅文档了解更多详情"), { levels: true })?.paragraphs[0]?.runs[1]).toEqual(
			r("文档", LINK)
		)
	})

	it("replaces a short word a rewritten line happens to share, and keeps one the text around was moved from", () => {
		const page = body(paragraph(r("Page "), { kind: "fld", type: "slidenum", id: "{A}", text: "3", rPr: PLAIN }))
		const runs = (from: TextBody, text: string): readonly Run[] | undefined =>
			outlineEditBody(from, lines(text), { levels: true })?.paragraphs[0]?.runs

		expect(runs(body(paragraph(r("Read "), r("the", LINK), r(" report"))), "Call the office")).toEqual([r("Call the office")])
		expect(runs(page, "Top 3 results")).toEqual([r("Top 3 results")])
		expect(runs(page, "Slide 3")).toEqual([r("Slide "), page.paragraphs[0]?.runs[1]])
		expect(runs(body(paragraph(r("The very long old intro "), r("docs", LINK))), "docs is where to look now")).toEqual([
			r("docs", LINK),
			r(" is where to look now")
		])
	})

	it("splits a word", () => {
		const long = paragraph(r("See "), r("documentation", LINK), r(" now", BOLD))

		expect(outlineEditBody(body(alpha, long), lines("Alpha", "See doc", "umentation now"), { levels: true })?.paragraphs).toEqual([
			alpha,
			paragraph(r("See "), r("doc", LINK)),
			paragraph(r("umentation", LINK), r(" now", BOLD))
		])
	})

	it("keeps kept content without a text next to added lines", () => {
		const kept: Run = { kind: "opaque", src: sourceAt(9), text: "" }

		expect(outlineEditBody(body(paragraph(kept, r("old thing"))), lines("new", "old things"), { levels: true })?.paragraphs[1]).toEqual(
			paragraph(kept, r("old things"))
		)
		expect(outlineEditBody(body(paragraph(r("old"), kept)), lines("new1", "new2"), { levels: true })?.paragraphs).toEqual([
			paragraph(r("new1"), kept),
			paragraph(r("new2"))
		])
	})

	it("joins lines that start alike, keeping both paragraphs' runs, also with text typed or removed there", () => {
		const phase: Paragraph = { pPr: {}, runs: [r("Phase "), r("1", LINK)], src: sourceAt(1) }
		const start: Paragraph = { pPr: { lvl: 1 }, runs: [r("Phase 2 starts in "), r("May", BOLD)], src: sourceAt(2) }
		const joined = (from: readonly Paragraph[], text: string): readonly Paragraph[] | undefined =>
			outlineEditBody(body(...from), lines(text), { levels: true })?.paragraphs

		expect(joined([phase, start], "Phase 1Phase 2 starts in May")).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r("Phase 2 starts in "), r("May", BOLD)] }
		])
		expect(joined([phase, start], "Phase 1, Phase 2 starts in May")).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(", "), r("Phase 2 starts in "), r("May", BOLD)] }
		])
		expect(joined([phase, start], "Phase 1 starts in May")).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" starts in "), r("May", BOLD)] }
		])

		const heading: Paragraph = { pPr: { algn: "ctr" }, runs: [r("Our plan", BOLD)], src: sourceAt(1) }

		expect(joined([heading, paragraph(r("Our team grows"))], "Our plan Our team grows")).toEqual([
			{ ...heading, runs: [r("Our plan ", BOLD), r("Our team grows")] }
		])
		// Cut from the first line's start on, the second is what is left.
		expect(joined([heading, start], "2 starts in May")?.[0]?.src).toEqual(start.src)
	})

	it("splits a line whose parts start alike into lines of its own formatting, at any number of places", () => {
		const heading: Paragraph = { pPr: { algn: "ctr" }, runs: [r("Highlights", BOLD)], src: sourceAt(1) }
		const phase: Paragraph = { pPr: {}, runs: [r("Phase "), r("1", LINK), r(" Phase 2 starts in May")], src: sourceAt(2) }
		const week: Paragraph = { pPr: { lvl: 1 }, runs: [r("Week 1 "), r("Week 2", LINK)], src: sourceAt(3) }
		const split = (
			from: readonly Paragraph[],
			...items: readonly (string | readonly [string, number])[]
		): readonly Paragraph[] | undefined => outlineEditBody(body(...from), lines(...items), { levels: true })?.paragraphs

		expect(split([heading, phase], "Highlights", "Phase 1 ", "Phase 2 starts in May")).toEqual([
			heading,
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" ")] },
			paragraph(r("Phase 2 starts in May"))
		])
		expect(split([heading, phase], "Highlights", "Phase 1 and", "Phase 2 starts in May")).toEqual([
			heading,
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" and")] },
			paragraph(r("Phase 2 starts in May"))
		])
		expect(split([heading, phase], "Highlights", "Phase 1", "Phase 2", "starts in May")).toEqual([
			heading,
			{ ...phase, runs: [r("Phase "), r("1", LINK)] },
			paragraph(r("Phase 2")),
			paragraph(r("starts in May"))
		])
		expect(split([phase, week], "Phase 1 ", "Phase 2 starts in May", ["Week 1 ", 1], ["Week 2", 1])).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" ")] },
			paragraph(r("Phase 2 starts in May")),
			{ ...week, runs: [r("Week 1 ")] },
			{ pPr: { lvl: 1 }, runs: [r("Week 2", LINK)] }
		])
		// The words on both sides of a line's end replaced by a new end.
		expect(split([phase, week], "Phase 1 Phase 2 starts", ["Week 2", 1])).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" Phase 2 starts")] },
			{ ...week, runs: [r("Week 2", LINK)] }
		])
		// The new line reads as the one after it.
		expect(split([phase, paragraph(r("May", LINK))], "Phase 1 Phase 2 starts in ", "May", "May")).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK), r(" Phase 2 starts in ")] },
			paragraph(r("May")),
			paragraph(r("May", LINK))
		])
		// Words moved over to the next line.
		expect(split([phase, week], "Phase 1", ["Phase 2 starts in May Week 1 Week 2", 1])).toEqual([
			{ ...phase, runs: [r("Phase "), r("1", LINK)] },
			{ ...week, runs: [r("Phase 2 starts in May Week 1 "), r("Week 2", LINK)] }
		])
	})

	it("keeps every paragraph when only levels change, also with repeated and blank lines", () => {
		const equation: Paragraph = { pPr: {}, runs: [r("Formula "), EQUATION], src: sourceAt(3) }
		const linked: Paragraph = { ...see, src: sourceAt(2) }
		const costs: Paragraph = { pPr: {}, runs: [r("Costs", BOLD)], src: sourceAt(1) }
		const nested: Paragraph = { pPr: { lvl: 1 }, runs: [r("Costs")], src: sourceAt(4) }
		const blank: Paragraph = { pPr: {}, runs: [], src: sourceAt(5) }

		for (const paragraphs of [
			[costs, linked, equation, nested],
			[costs, blank, linked, { ...blank, pPr: { lvl: 1 }, src: sourceAt(6) }]
		]) {
			const levelled = (step: number, from: readonly Paragraph[]): readonly Paragraph[] =>
				outlineEditBody(
					body(...from),
					outlineLines(body(...from)).map(line => ({ ...line, level: line.level + step })),
					{ levels: true }
				)?.paragraphs ?? []
			const demoted = levelled(1, paragraphs)

			for (const [index, item] of paragraphs.entries()) {
				expect(demoted[index]?.runs).toBe(item.runs)
				expect(demoted[index]).toEqual({ ...item, pPr: { lvl: (item.pPr.lvl ?? 0) + 1 } })
			}

			expect(levelled(-1, demoted)).toEqual(paragraphs)
		}
	})

	it("keeps a repeated line in its place between edited ones", () => {
		const first = paragraph(r("Costs", BOLD))
		const second = paragraph(r("Costs", LINK))
		const edited = outlineEditBody(body(alpha, first, beta, second), lines("One", "Costs", "Two", "Three"), { levels: true })

		expect(edited?.paragraphs[1]).toBe(first)
		expect(edited?.paragraphs).toHaveLength(4)
	})

	it("formats a line added below one like it as that line, which stays where it is", () => {
		const heading: Paragraph = { pPr: { algn: "ctr" }, runs: [r("Agenda", BOLD)], endRPr: BOLD, src: sourceAt(1) }
		const linked: Paragraph = { pPr: { lvl: 1 }, runs: [r("See "), r("docs", LINK)], src: sourceAt(2) }
		const blank: Paragraph = { pPr: { lvl: 1 }, runs: [], endRPr: PLAIN, src: sourceAt(3) }

		for (const item of [linked, blank])
			for (const last of [[], [alpha]]) {
				const source = body(heading, item, ...last)
				const [first, own, ...rest] = outlineLines(source) as [OutlineLine, OutlineLine, ...OutlineLine[]]
				const paragraphs = outlineEditBody(source, [first, own, own, ...rest], { levels: true })?.paragraphs

				expect(paragraphs).toHaveLength(3 + last.length)
				expect(paragraphs?.[0]).toBe(heading)
				expect(paragraphs?.[1]).toBe(item)
				expect(paragraphs?.[2]?.pPr).toEqual(item.pPr)
				expect(paragraphs?.[2]).not.toHaveProperty("src")
			}
	})

	it("tells paragraphs apart from line feeds and other characters in their text", () => {
		const odd = body(paragraph(r("A\nB\ufdd0"), r("C", BOLD)), paragraph(r("D", LINK)))

		expect(outlineEditBody(odd, lines("A\nB\ufdd0", "C", "D\n\ufdd1"), { levels: true })?.paragraphs).toEqual([
			paragraph(r("A\nB\ufdd0")),
			paragraph(r("C", BOLD)),
			paragraph(r("D", LINK), r("\n\ufdd1"))
		])
	})

	it("always reads back as the lines asked for, each paragraph's source and kept content used once at most", () => {
		let seed = 7
		const pick = <T>(items: readonly T[]): T => {
			seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff

			return items[(seed >>> 8) % items.length] as T
		}
		const words = ["a", "aa", "ab", "b ", " ", "\v", "\u{1f600}", "\u{1f601}", ""] as const

		for (let round = 0; round < 3000; round++) {
			const paragraphs = Array.from({ length: pick([1, 2, 3, 4]) }, (_, index): Paragraph => ({
				pPr: { lvl: pick([0, 1]) },
				runs: Array.from({ length: pick([0, 1, 2, 3]) }, (_run, at): Run => {
					const text = pick(words)
					const src = { format: "pptx", part: "/x", node: 100 + index * 10 + at, epoch: 0 } as const

					if (text === "\v") return { kind: "br", rPr: PLAIN }

					return pick([true, true, false])
						? r(text === "" ? "x" : text, pick([PLAIN, BOLD, LINK]))
						: { kind: "opaque", src, text }
				}),
				src: { format: "pptx", part: "/x", node: index, epoch: 0 }
			}))
			const wanted = outlineLines(body(...paragraphs)).flatMap((line): OutlineLine[] => {
				const cut = pick([0, 1, 2])
				const typed = pick(words)
				const text = [...line.text]

				return pick([
					[line],
					[line, { text: typed, level: 1 }],
					[{ ...line, text: text.slice(0, cut).join("") + typed + text.slice(cut).join("") }],
					[
						{ ...line, text: text.slice(0, cut).join("") },
						{ ...line, text: typed + text.slice(cut).join("") }
					],
					[{ ...line, text: text.slice(cut).join("") }],
					[]
				])
			})
			const asked = wanted.length === 0 ? lines("") : wanted
			const before = body(...paragraphs)
			const edited = outlineEditBody(before, wanted, { levels: true }) ?? before
			const sources = edited.paragraphs.flatMap(item => [
				item.src,
				...item.runs.map(run => (run.kind === "opaque" ? run.src : undefined))
			])
			const nodes = sources.flatMap(src => (src === undefined ? [] : [src.node]))

			expect(outlineLines(edited)).toEqual(asked)
			expect(new Set(nodes).size).toBe(nodes.length)
		}
	})
})

describe("text typed at a link's edge in an outline line", () => {
	const source = body(paragraph(r("See "), r("docs", LINK), r(" end")))
	const runsOf = (from: TextBody, text: string): readonly Run[] | undefined =>
		outlineEditBody(from, lines(text), { levels: true })?.paragraphs[0]?.runs

	it("is not linked before, after or next to the link, also when it starts as the link does", () => {
		expect(runsOf(source, "See the docs end")).toEqual([r("See the "), r("docs", LINK), r(" end")])
		expect(runsOf(source, "See different docs end")).toEqual([r("See different "), r("docs", LINK), r(" end")])
		expect(runsOf(source, "See ddocs end")).toEqual([r("See d"), r("docs", LINK), r(" end")])
		expect(runsOf(source, "See docsX end")).toEqual([r("See "), r("docs", LINK), r("X"), r(" end")])

		const only = body(paragraph(r("docs", LINK)))

		expect(runsOf(only, "The docs")).toEqual([r("The "), r("docs", LINK)])
		expect(runsOf(only, "docs now")).toEqual([r("docs", LINK), r(" now")])
		expect(outlineEditBody(only, lines("docs", "New"), { levels: true })?.paragraphs[1]).toEqual(paragraph(r("New")))
	})

	it("is linked inside the link, and in place of it", () => {
		expect(runsOf(source, "See docks end")).toEqual([r("See "), r("docks", LINK), r(" end")])
		expect(runsOf(source, "See manual end")).toEqual([r("See "), r("manual", LINK), r(" end")])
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

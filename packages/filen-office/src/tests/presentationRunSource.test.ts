import { describe, expect, it } from "vitest"
import type { Paragraph, Run, ShapeNode, SlideNode, SlideRef, TextBody } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { partsOf, text } from "./pptxWriteFixtures"

// What the model does not hold of a run's formatting and links (a gradient's tile rectangle, a picture's adjustments, a
// line's miter limit, a reflection's alignment, a link's ScreenTip) stays with its run through an edit of the
// paragraph: a run typed in, split, moved, or shifted by an edit before it.

type Rel = readonly [string, string, string, string?]
type TextRun = Extract<Run, { kind: "r" }>

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const GRADIENT =
	'<a:gradFill flip="none" rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:path path="circle"><a:fillToRect l="100000" t="100000"/></a:path><a:tileRect r="-100000" b="-100000"/></a:gradFill>'
const PICTURE =
	'<a:blipFill dpi="0" rotWithShape="1"><a:blip r:embed="rId5"><a:alphaModFix amt="40000"/></a:blip><a:srcRect/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
const LINE = '<a:ln w="9525"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:miter lim="800000"/></a:ln>'
const EFFECTS =
	'<a:effectLst><a:reflection blurRad="6350" stA="55000" endA="300" endPos="45500" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/></a:effectLst>'
const UNDERLINE =
	'<a:uLn w="12700"><a:solidFill><a:srgbClr val="123456"/></a:solidFill><a:miter lim="400000"/></a:uLn>' +
	`<a:uFill>${GRADIENT}</a:uFill>`

function run(words: string, inner = "", attributes = ""): string {
	return `<a:r><a:rPr lang="en-GB"${attributes}>${inner}</a:rPr><a:t>${words}</a:t></a:r>`
}

function link(id: string, tip: string): string {
	return `<a:hlinkClick r:id="${id}"${tip === "" ? "" : ` tooltip="${tip}"`}/>`
}

function table(cells: readonly string[]): string {
	return (
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="Table 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		'<p:xfrm><a:off x="100" y="200"/><a:ext cx="1000000" cy="400000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
		`<a:tbl><a:tblPr/><a:tblGrid>${cells.map(() => '<a:gridCol w="500000"/>').join("")}</a:tblGrid><a:tr h="400000">` +
		cells.map(cell => `<a:tc><a:txBody>${body(cell)}</a:txBody><a:tcPr/></a:tc>`).join("") +
		"</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>"
	)
}

type Place = "box" | "cell"

interface Edited {
	// The slide's text body as saved.
	readonly saved: string
	// The markup a copy of the shape made before the save holds.
	readonly copied: string
}

// `source` in a text box or a table's first cell, its body's paragraphs replaced, copied and saved.
async function edited(
	source: string,
	edit: (paragraphs: readonly Paragraph[], others: readonly (readonly Paragraph[])[]) => readonly Paragraph[],
	place: Place = "box",
	rels: readonly Rel[] = [],
	others: readonly string[] = []
): Promise<Edited> {
	const d = await reopened(
		buildPptx({
			slides: [
				{
					shapes:
						place === "cell"
							? table([source, ...others])
							: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(source)) +
								others
									.map((other, index) =>
										sp(10 + index, `Other ${String(index)}`, undefined, xfrm(0, 0, 100, 100), body(other))
									)
									.join(""),
					rels
				}
			],
			defaults: '<Default Extension="png" ContentType="image/png"/>',
			parts: { "ppt/media/image1.png": { data: PNG } }
		}),
		"pptx"
	)
	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	const { shapes } = d.session.deck.nodes.get(slide) as SlideNode
	const shape = shapes[0] as ShapeNode
	const seed = (
		place === "cell" ? (shape.frame?.kind === "table" ? shape.frame.table.rows[0]?.cells[0]?.text : undefined) : shape.text
	) as TextBody
	const around = shapes.slice(1).map(other => other.text?.paragraphs ?? [])
	const target = { slide, id: shape.id, ...(place === "cell" ? { cell: { row: 0, col: 0 } } : {}) }

	expect(shape.lock).toBeUndefined()
	expect(
		await d.command({ family: "text", kind: "setText", target, body: { ...seed, paragraphs: [...edit(seed.paragraphs, around)] } })
	).toMatchObject({ ok: true })

	const made = await clip(d.context, { kind: "shapes", slide, shapes: [shape.id] })

	if (!made.ok || made.clip.kind !== "shapes") throw new Error(`clip: ${JSON.stringify(made)}`)

	const saved = await d.save()

	expect(saved.result.kind).toBe("written")
	expect(await modelVsFile(d, saved.bytes as Uint8Array, "pptx")).toBe("")
	expect((await d.save()).result.kind).toBe("unchanged")

	return {
		saved: text((await partsOf(saved.bytes as Uint8Array)).get("ppt/slides/slide1.xml")),
		copied: text(made.clip.shapes[0]?.raw)
	}
}

function runsOf(paragraphs: readonly Paragraph[]): { paragraph: Paragraph; runs: readonly TextRun[] } {
	const paragraph = paragraphs[0] as Paragraph

	return { paragraph, runs: paragraph.runs as TextRun[] }
}

const count = (markup: string, part: string): number => markup.split(part).length - 1

// The words of `run` from `from` to `to` bold, in pieces of their own.
function bolded(run: TextRun, from: number, to: number): TextRun[] {
	return [
		{ ...run, text: run.text.slice(0, from) },
		{ ...run, text: run.text.slice(from, to), rPr: { ...run.rPr, b: true } },
		{ ...run, text: run.text.slice(to) }
	].filter(piece => piece.text !== "")
}

describe("a run's formatting the model does not hold whole", () => {
	const PAINTS = LINE + GRADIENT + EFFECTS + UNDERLINE
	const rels: readonly Rel[] = [["rId5", "image", "../media/image1.png"]]

	for (const place of ["box", "cell"] as const) {
		it(`typing keeps a run's a:rPr as written (${place})`, async () => {
			const rPr = `<a:rPr lang="en-GB" sz="2400" dirty="0">${PAINTS}</a:rPr>`
			const { saved, copied } = await edited(
				`<a:p><a:r>${rPr}<a:t>WordArt</a:t></a:r></a:p>`,
				paragraphs => {
					const { paragraph, runs } = runsOf(paragraphs)

					return [{ ...paragraph, runs: [{ ...(runs[0] as TextRun), text: "WordArts" }] }]
				},
				place
			)

			for (const markup of [saved, copied]) expect(markup).toContain(`<a:r>${rPr}<a:t>WordArts</a:t></a:r>`)
		})

		it(`every piece of a run keeps its paints when a word in its middle turns bold (${place})`, async () => {
			const { saved, copied } = await edited(
				`<a:p>${run("one two three", PAINTS)}${run(" plain")}</a:p>`,
				paragraphs => {
					const { paragraph, runs } = runsOf(paragraphs)

					return [{ ...paragraph, runs: [...bolded(runs[0] as TextRun, 4, 7), ...runs.slice(1)] }]
				},
				place
			)

			for (const markup of [saved, copied]) {
				expect(count(markup, PAINTS)).toBe(3)
				expect(markup).toContain(`<a:rPr lang="en-GB" b="1">${PAINTS}</a:rPr><a:t>two</a:t>`)
			}
		})
	}

	it("words typed into an empty paragraph take the paints of its end as written", async () => {
		const { saved, copied } = await edited(`<a:p><a:endParaRPr lang="en-GB">${PAINTS}</a:endParaRPr></a:p>`, paragraphs => {
			const paragraph = paragraphs[0] as Paragraph

			return [{ ...paragraph, runs: [{ kind: "r", text: "Typed", rPr: paragraph.endRPr ?? {} }] }]
		})

		for (const markup of [saved, copied]) {
			expect(count(markup, PAINTS)).toBe(2)
			expect(markup).toContain(`<a:r><a:rPr lang="en-GB">${PAINTS}</a:rPr><a:t>Typed</a:t></a:r>`)
		}
	})

	it("a picture fill keeps its adjustments through a split", async () => {
		const { saved } = await edited(
			`<a:p>${run("one two", PICTURE)}</a:p>`,
			paragraphs => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [{ ...paragraph, runs: bolded(runs[0] as TextRun, 4, 7) }]
			},
			"box",
			rels
		)

		expect(count(saved, PICTURE)).toBe(2)
	})

	it("a run shifted by a split before it, and one moved to a new paragraph, keep theirs", async () => {
		const { saved } = await edited(`<a:p>${run("one two ")}${run("three four", GRADIENT)}</a:p>`, paragraphs => {
			const { paragraph, runs } = runsOf(paragraphs)
			const styled = runs[1] as TextRun

			return [
				{ ...paragraph, runs: [...bolded(runs[0] as TextRun, 4, 8), { ...styled, text: "three" }] },
				{ pPr: {}, runs: [{ ...styled, text: " four" }] }
			]
		})

		expect(count(saved, GRADIENT)).toBe(2)
	})

	it("a new fill replaces the source's, the untouched outline and effects stay", async () => {
		const { saved } = await edited(`<a:p>${run("one", LINE + GRADIENT + EFFECTS)}</a:p>`, paragraphs => {
			const { paragraph, runs } = runsOf(paragraphs)
			const only = runs[0] as TextRun

			return [
				{ ...paragraph, runs: [{ ...only, rPr: { ...only.rPr, fill: { kind: "solid", color: { kind: "srgb", rgb: "ABCDEF" } } } }] }
			]
		})

		expect(saved).toContain(`${LINE}<a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill>${EFFECTS}`)
		expect(saved).not.toContain("gradFill")
	})

	it("paints under a prefix declared only around their own run or paragraph are written anew where that does not hold", async () => {
		const declared = 'xmlns:q="http://schemas.openxmlformats.org/drawingml/2006/main"'
		const prefixed = GRADIENT.replace("<a:gradFill", "<q:gradFill").replace("</a:gradFill>", "</q:gradFill>")

		const typed = await edited(`<a:p>${run("one", prefixed).replace("<a:r>", `<a:r ${declared}>`)}</a:p>`, paragraphs => {
			const { paragraph, runs } = runsOf(paragraphs)

			return [{ ...paragraph, runs: [{ ...(runs[0] as TextRun), text: "ones" }] }]
		})
		const moved = await edited(
			`<a:p>${run("one ")}</a:p>`,
			(paragraphs, others) => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [{ ...paragraph, runs: [...runs, ...runsOf(others[0] ?? []).runs] }]
			},
			"box",
			[],
			[`<a:p ${declared}>${run("two", prefixed)}</a:p>`]
		)

		for (const markup of [typed.saved, typed.copied, moved.saved, moved.copied]) expect(count(markup, "<a:gradFill")).toBe(1)
	})
})

describe("a run's link", () => {
	const TWO: readonly Rel[] = [
		["rId7", "hyperlink", "https://budget.example/", "External"],
		["rId8", "hyperlink", "https://plan.example/", "External"]
	]
	const FILES: readonly Rel[] = [
		["rId7", "hyperlink", "file:///C:/budget.xlsx", "External"],
		["rId8", "hyperlink", "file:///C:/plan.docx", "External"]
	]
	const BOTH = `<a:p>${run("Budget", link("rId7", "Budget tip"))}${run(" and ")}${run("Plan", link("rId8", "Plan tip"))}</a:p>`
	const onlyPlan = (paragraphs: readonly Paragraph[]): readonly Paragraph[] => {
		const { paragraph, runs } = runsOf(paragraphs)

		return [{ ...paragraph, runs: runs.slice(2) }]
	}

	for (const place of ["box", "cell"] as const)
		for (const [name, rels] of [
			["web", TWO],
			["file", FILES]
		] as const)
			it(`the second of two ${name} links keeps its own element when the first is deleted (${place})`, async () => {
				const { saved, copied } = await edited(BOTH, onlyPlan, place, rels)

				for (const markup of [saved, copied]) {
					expect(markup).toMatch(/<a:hlinkClick r:id="[^"]+" tooltip="Plan tip"\/><\/a:rPr><a:t>Plan</u)
					expect(markup).not.toContain("Budget tip")
				}
			})

	it("a link keeps its ScreenTip when the run before it is split, and past a new paragraph", async () => {
		const source = `<a:p>${run("See the ")}${run("Plan", link("rId8", "Plan tip"))}</a:p>`

		for (const edit of [
			(paragraphs: readonly Paragraph[]): readonly Paragraph[] => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [{ ...paragraph, runs: [...bolded(runs[0] as TextRun, 4, 7), ...runs.slice(1)] }]
			},
			(paragraphs: readonly Paragraph[]): readonly Paragraph[] => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [
					{ ...paragraph, runs: runs.slice(0, 1) },
					{ pPr: {}, runs: runs.slice(1) }
				]
			}
		])
			expect((await edited(source, edit, "box", TWO)).saved).toMatch(/tooltip="Plan tip"\/><\/a:rPr><a:t>Plan</u)
	})

	it("a link given another target keeps its ScreenTip, one put before it takes none, nor one of another shape's", async () => {
		const retarget = await edited(
			`<a:p>${run("Plan", link("rId8", "Plan tip"))}</a:p>`,
			paragraphs => {
				const { paragraph, runs } = runsOf(paragraphs)
				const only = runs[0] as TextRun

				return [
					{ ...paragraph, runs: [{ ...only, rPr: { ...only.rPr, hlinkClick: { kind: "url", href: "https://new.example/" } } }] }
				]
			},
			"box",
			TWO
		)

		expect(retarget.saved).toContain('tooltip="Plan tip"')
		expect(retarget.saved).not.toContain('r:id="rId8"')

		const before = await edited(
			`<a:p>${run("Plan", link("rId8", "Plan tip"))}</a:p>`,
			paragraphs => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [
					{
						...paragraph,
						runs: [{ kind: "r", text: "New", rPr: { hlinkClick: { kind: "url", href: "https://budget.example/" } } }, ...runs]
					}
				]
			},
			"box",
			TWO,
			[`<a:p>${run("Budget", link("rId7", "Budget tip"))}</a:p>`]
		)

		expect(before.saved).toMatch(/<a:hlinkClick r:id="[^"]+"\/><\/a:rPr><a:t>New</u)
		expect(count(before.saved, "Plan tip")).toBe(1)
		expect(count(before.saved, "Budget tip")).toBe(1)
	})

	it("one of two runs with the same link keeps its ScreenTip when given another target", async () => {
		const { saved, copied } = await edited(
			`<a:p>${run("One", link("rId7", "Tip one"))}${run(" mid ")}${run("Two", link("rId7", "Tip two"))}</a:p>`,
			paragraphs => {
				const { paragraph, runs } = runsOf(paragraphs)
				const first = runs[0] as TextRun

				return [
					{
						...paragraph,
						runs: [
							{ ...first, rPr: { ...first.rPr, hlinkClick: { kind: "url", href: "https://new.example/" } } },
							...runs.slice(1)
						]
					}
				]
			},
			"box",
			TWO
		)

		for (const markup of [saved, copied]) {
			expect(markup).toMatch(/tooltip="Tip one"\/><\/a:rPr><a:t>One</u)
			expect(count(markup, 'r:id="rId7"')).toBe(1)
			expect(count(markup, "Tip two")).toBe(1)
		}
	})

	it("a file link given twice, once in the text's colour, keeps its own when the other is deleted", async () => {
		const coloured =
			'<a:hlinkClick r:id="rId7"><a:extLst><a:ext uri="{A12FA001-AC4F-418D-AE19-62706E023703}">' +
			'<ahyp:hlinkClr xmlns:ahyp="http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor" val="tx"/></a:ext></a:extLst></a:hlinkClick>'

		for (const [first, second] of [
			[link("rId7", ""), coloured],
			[coloured, link("rId7", "")]
		] as const) {
			const { saved, copied } = await edited(
				`<a:p>${run("One", first)}${run(" and ")}${run("Two", second)}</a:p>`,
				onlyPlan,
				"box",
				FILES
			)

			for (const markup of [saved, copied]) expect(markup).toContain(run("Two", second))
		}
	})

	it("a new link put where one was that moved to another paragraph takes nothing of it", async () => {
		const { saved, copied } = await edited(
			`<a:p>${run("Plan", link("rId8", "Plan tip"))}</a:p>`,
			paragraphs => {
				const { paragraph, runs } = runsOf(paragraphs)

				return [
					{
						...paragraph,
						runs: [{ kind: "r", text: "New", rPr: { hlinkClick: { kind: "url", href: "https://new.example/" } } }]
					},
					{ pPr: {}, runs: [...runs] }
				]
			},
			"box",
			TWO
		)

		for (const markup of [saved, copied]) {
			expect(count(markup, "Plan tip")).toBe(1)
			expect(markup).toMatch(/tooltip="Plan tip"\/><\/a:rPr><a:t>Plan</u)
		}
	})

	it("a run whose words and link both change is written with the new link, or none", async () => {
		for (const href of ["https://new.example/", undefined]) {
			const { saved, copied } = await edited(
				`<a:p>${run("Plan", link("rId8", ""))}</a:p>`,
				paragraphs => {
					const { paragraph, runs } = runsOf(paragraphs)
					const { hlinkClick: _link, ...rPr } = (runs[0] as TextRun).rPr

					return [
						{
							...paragraph,
							runs: [
								{ kind: "r", text: "Plans", rPr: href === undefined ? rPr : { ...rPr, hlinkClick: { kind: "url", href } } }
							]
						}
					]
				},
				"box",
				TWO
			)

			for (const markup of [saved, copied]) {
				expect(markup).not.toContain('r:id="rId8"')
				expect(count(markup, "hlinkClick")).toBe(href === undefined ? 0 : 1)
			}
		}
	})
})

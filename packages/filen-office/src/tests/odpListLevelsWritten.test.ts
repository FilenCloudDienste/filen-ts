import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource, memorySink, ZipArchive } from "@filen/office/core/opc"
import { convertPresentation } from "../core/convert/presentation/index"
import { openPptx } from "../core/pptx/package"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Paragraph, ShapeNode, SlideRef } from "../core/presentation/model"
import { AutonumberCounters } from "../core/presentation/text/autonum"
import { review } from "../dom/presentation/engine/review"
import { odpBytes } from "./odpFixtures"
import { reopened } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { body as pptxBody, buildPptx, sp, xfrm } from "./pptxFixtures"

// A bulleted list an ODP save writes anew (here every text body, after a scaled slide size change) is written in the
// form LibreOffice Impress reads: list levels placed by text:space-before and text:min-label-width (Impress has no
// label-alignment mode), and a bullet's size as its text properties' fo:font-size (Impress ignores
// text:bullet-relative-size and draws a bullet without one tiny). Read back, its indents and bullet sizes are the
// session's.

const LIST =
	'<text:list-style style:name="L9"><text:list-level-style-bullet text:level="1" text:bullet-char="■">' +
	'<style:list-level-properties text:space-before="0in" text:min-label-width="0.5in"/>' +
	'<style:text-properties fo:color="#a0558f" fo:font-family="Arial" fo:font-size="100%"/></text:list-level-style-bullet>' +
	'<text:list-level-style-bullet text:level="2" text:bullet-char="■">' +
	'<style:list-level-properties text:space-before="0.5in" text:min-label-width="0.5in"/>' +
	'<style:text-properties fo:color="#a0558f" fo:font-family="Arial" fo:font-size="80%"/></text:list-level-style-bullet></text:list-style>'

const SOURCE = odpBytes({
	automatic: LIST + '<style:style style:name="P9" style:family="paragraph"><style:text-properties fo:font-size="24pt"/></style:style>',
	body:
		'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
		'<draw:text-box><text:list text:style-name="L9"><text:list-item><text:p text:style-name="P9">One</text:p>' +
		'<text:list><text:list-item><text:p text:style-name="P9">Two</text:p></text:list-item></text:list></text:list-item>' +
		"</text:list></draw:text-box></draw:frame></draw:page>"
})

function bodyOf(shapes: readonly ShapeNode[]): ShapeNode {
	return shapes.find(shape => shape.name === "Body") as ShapeNode
}

describe("a bulleted ODP list written anew", () => {
	it("is written in Impress's list form and reads back as the session has it", async () => {
		const d = await driveSession(SOURCE, "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const before = bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs.map(p => p.pPr) ?? []
		const size = {
			family: "design",
			kind: "setSize",
			cx: d.session.deck.size.cx / 2,
			cy: d.session.deck.size.cy / 2,
			scale: "ensureFit"
		} as DeckOp

		expect((await d.command(size)).ok).toBe(true)

		// Indents scale with the text (half the size here), as PowerPoint's Ensure Fit scales them.
		const scaled = bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs.map(p => p.pPr) ?? []

		expect(before.some(pPr => (pPr.marL ?? 0) > 0)).toBe(true)

		for (const [at, pPr] of before.entries()) {
			expect(scaled[at]?.marL).toBe(pPr.marL === undefined ? undefined : Math.round(pPr.marL / 2))
			expect(scaled[at]?.indent).toBe(pPr.indent === undefined ? undefined : Math.round(pPr.indent / 2))
		}

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))

		const content = strFromU8(unzipSync(saved.bytes as Uint8Array)["content.xml"] as Uint8Array)
		const levels = [...content.matchAll(/<text:list-level-style-bullet\b[\s\S]*?<\/text:list-level-style-bullet>/gu)].map(
			match => match[0]
		)

		expect(levels.length).toBeGreaterThan(0)

		for (const level of levels) {
			expect(level).not.toContain("label-alignment")
			expect(level).not.toContain("text:bullet-relative-size")
			expect(level).toMatch(/<style:list-level-properties [^>]*text:min-label-width="/u)
			expect(level).toMatch(/<style:text-properties [^>]*fo:font-size="\d+%"/u)
		}

		const again = await reopened(saved.bytes as Uint8Array, "odp")
		const first = again.session.deck.slides[0] as SlideRef

		await review(again.context, first)

		const after = bodyOf(again.session.deck.nodes.get(first)?.shapes ?? []).text?.paragraphs.map(p => p.pPr)

		const model = bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs.map(p => p.pPr)

		expect(after?.length).toBe(model?.length)

		for (const [at, pPr] of (after ?? []).entries()) {
			const want = model?.[at]

			expect(pPr.marL).toBe(want?.marL)
			expect(pPr.indent).toBe(want?.indent)
			expect(pPr.buSz).toEqual(want?.buSz)
			expect(pPr.bullet).toEqual(want?.bullet)
		}
	})
})

// LibreOffice Impress starts the count anew at every item with a text:start-value and carries on through the items after
// it. It counts on past a list level's text:start-value where an earlier number at the level is as high, so a run's start
// is written on the item it starts at, and on no later one.
describe("an ODP numbered list with a start", () => {
	const level = (depth: number): string =>
		`<text:list-level-style-number text:level="${String(depth)}" style:num-format="1" style:num-suffix=".">` +
		`<style:list-level-properties text:space-before="${String((depth - 1) / 2)}in" text:min-label-width="0.5in"/>` +
		'<style:text-properties fo:font-size="100%"/></text:list-level-style-number>'
	const list = (...items: string[]): string => `<text:list text:style-name="L9">${items.join("")}</text:list>`
	const item = (content: string, start?: number): string =>
		`<text:list-item${start === undefined ? "" : ` text:start-value="${String(start)}"`}><text:p>${content}</text:p></text:list-item>`

	async function open(markup: string) {
		const d = await driveSession(
			odpBytes({
				automatic: `<text:list-style style:name="L9">${level(1)}${level(2)}</text:list-style>`,
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					`<draw:text-box>${markup}</draw:text-box></draw:frame></draw:page>`
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		return { d, slide, shape: bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []) }
	}

	// Each paragraph's start: 1 where a number names none, "none" without a number.
	const starts = (shape: ShapeNode): (number | "none")[] =>
		shape.text?.paragraphs.map(({ pPr }) => (pPr.bullet?.kind === "autoNum" ? (pPr.bullet.startAt ?? 1) : "none")) ?? []

	// The body written with `paragraphs`: the start each item is saved with, and the starts read back.
	async function written(
		{ d, slide, shape }: Awaited<ReturnType<typeof open>>,
		paragraphs: Paragraph[]
	): Promise<{ readonly items: (string | undefined)[]; readonly read: (number | "none")[] }> {
		const body = { ...shape.text, bodyPr: shape.text?.bodyPr ?? {}, paragraphs }

		expect((await d.command({ family: "text", kind: "setText", target: { slide, id: shape.id }, body })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))

		const content = strFromU8(unzipSync(saved.bytes as Uint8Array)["content.xml"] as Uint8Array)

		expect(content).not.toMatch(/<text:list-level-style-number\b[^>]* text:start-value=/u)

		const again = await reopened(saved.bytes as Uint8Array, "odp")
		const first = again.session.deck.slides[0] as SlideRef

		await review(again.context, first)

		return {
			items: [...content.matchAll(/<text:list-item\b([^>]*)>/gu)].map(match => /text:start-value="(\d+)"/u.exec(match[1] ?? "")?.[1]),
			read: starts(bodyOf(again.session.deck.nodes.get(first)?.shapes ?? []))
		}
	}

	const numbered = (lvl: number, startAt?: number): Paragraph => ({
		pPr: {
			...(lvl === 0 ? {} : { lvl }),
			marL: 457_200 * (lvl + 1),
			indent: -457_200,
			bullet: { kind: "autoNum", scheme: "arabicPeriod", ...(startAt === undefined ? {} : { startAt }) }
		},
		runs: [{ kind: "r", text: "x", rPr: {} }]
	})
	const plain = (lvl: number): Paragraph => ({
		pPr: { ...(lvl === 0 ? {} : { lvl }), marL: 457_200 * (lvl + 1), indent: 0, bullet: { kind: "none" } },
		runs: [{ kind: "r", text: "detail", rPr: {} }]
	})
	const bulleted = (lvl: number): Paragraph => ({
		pPr: { lvl, marL: 457_200 * (lvl + 1), indent: -457_200, bullet: { kind: "char", char: "•" } },
		runs: [{ kind: "r", text: "x", rPr: {} }]
	})

	it("reads an item's start for the items after it, up to an unnumbered paragraph", async () => {
		expect(starts((await open(list(item("a"), item("b", 5), item("c")))).shape)).toEqual([1, 5, 5])
		expect(starts((await open(list(item("a", 5), item("b</text:p><text:p>detail"), item("c")))).shape)).toEqual([5, 5, "none", 1])
	})

	it.each([
		["a lower start", list(item("a"), item("b"), item("c", 5), item("d"), item("e", 2), item("f")), [1, 1, 5, 5, 2, 2]],
		[
			"the same start again",
			`${list(item("a", 3), item("b"))}<text:p>plain</text:p>${list(item("c", 3), item("d"))}`,
			[3, 3, "none", 3, 3]
		]
	])("keeps the items the count starts at: %s", async (_name, markup, want) => {
		const opened = await open(markup)

		expect(starts(opened.shape)).toEqual(want)

		const paragraphs = (opened.shape.text?.paragraphs ?? []).map((paragraph, at): Paragraph =>
			at === 0 ? { ...paragraph, runs: [{ kind: "r", text: "edited", rPr: {} }] } : paragraph
		)
		const { items, read } = await written(opened, paragraphs)
		const source = [...markup.matchAll(/<text:list-item\b([^>]*)>/gu)].map(match => /"(\d+)"/u.exec(match[1] ?? "")?.[1])

		expect(items).toEqual(source)
		expect(read).toEqual(want)
	})

	it("writes a run's start again where a nested list opens again or an unnumbered paragraph ends the run", async () => {
		const nested = await written(await open(list(item("a"))), [
			numbered(0, 4),
			numbered(1, 5),
			numbered(1, 5),
			numbered(0, 4),
			numbered(1, 5),
			plain(1),
			numbered(1, 5),
			numbered(1, 5)
		])

		expect(nested).toEqual({ items: ["4", "5", undefined, undefined, "5", "5", undefined], read: [4, 5, 5, 4, 5, "none", 5, 5] })

		const loose = await written(await open(list(item("a"))), [numbered(0), plain(0), numbered(0, 2), numbered(0, 2)])

		expect(loose).toEqual({ items: [undefined, "2", undefined], read: [1, "none", 2, 2] })

		// An empty item shows no number: the first with text has the start too.
		const empty = await written(await open(list(item("a"))), [{ ...numbered(0, 5), runs: [] }, numbered(0, 5), numbered(0, 5)])

		expect(empty).toEqual({ items: ["5", "5", undefined], read: [5, 5, 5] })
	})

	// A list whose nested items differ is written as several: a run that goes on in the next one names the number it is at.
	it.each([
		[
			"nested bullets, then nested numbers",
			[numbered(0, 5), bulleted(1), numbered(0, 5), numbered(1), numbered(0, 5), numbered(0, 5)],
			["5", undefined, undefined, undefined, undefined, "7", undefined],
			[5, "none", 5, 1, 7, 7]
		],
		[
			"a run after an unnumbered paragraph",
			[numbered(0), plain(0), numbered(0, 2), bulleted(1), numbered(0, 2), numbered(1), numbered(0, 2)],
			[undefined, "2", undefined, undefined, undefined, undefined, "4"],
			[1, "none", 2, "none", 2, 1, 4]
		],
		[
			"a nested run after its own unnumbered paragraph",
			[numbered(0), plain(0), numbered(0, 2), numbered(1), plain(1), numbered(1, 2), numbered(0, 2)],
			[undefined, "2", undefined, undefined, "2", "3"],
			[1, "none", 2, 1, "none", 2, 3]
		],
		[
			"an empty item where the run goes on",
			[numbered(0, 5), bulleted(1), numbered(0, 5), numbered(1), { ...numbered(0, 5), runs: [] }, numbered(0, 5)],
			["5", undefined, undefined, undefined, undefined, "7", "7"],
			[5, "none", 5, 1, 7, 7]
		]
	])("goes on counting where the list is written as several: %s", async (_name, paragraphs, items, read) => {
		expect(await written(await open(list(item("a"))), paragraphs as Paragraph[])).toEqual({ items, read })
	})

	// LibreOffice counts on past an unnumbered paragraph, a paragraph outside lists and the start of another list, and
	// counts an empty item (measured headless, exported to PDF).
	it.each([
		[
			"past an unnumbered paragraph",
			[numbered(0), numbered(1), plain(1), numbered(1), numbered(0)],
			[undefined, undefined, "1", undefined],
			[1, 1, "none", 1, 1]
		],
		[
			"an empty item",
			[numbered(0), numbered(0), { ...numbered(0), runs: [] }, numbered(0), numbered(0)],
			[undefined, undefined, undefined, "3", undefined],
			[1, 1, 1, 3, 3]
		],
		["past a paragraph outside lists", [numbered(0), plain(0), numbered(0)], [undefined, "1"], [1, "none", 1]],
		[
			"past a nested list and a paragraph outside lists",
			[numbered(0), numbered(1), plain(0), numbered(0), numbered(1)],
			[undefined, undefined, "1", undefined],
			[1, 1, "none", 1, 1]
		],
		[
			"an empty item before a run that starts at the number after it",
			[numbered(0), numbered(0), { ...numbered(0), runs: [] }, numbered(0), numbered(0, 3)],
			[undefined, undefined, undefined, undefined, "3"],
			[1, 1, 1, 1, 3]
		],
		[
			"a run in the next list before one that starts at the number it is at",
			[numbered(0, 5), bulleted(1), numbered(0, 5), numbered(1), numbered(0, 5), numbered(0, 7)],
			["5", undefined, undefined, undefined, undefined, "5", "7"],
			[5, "none", 5, 1, 5, 7]
		]
	])(
		"writes a start where LibreOffice would count otherwise, unless the app would then read another number: %s",
		async (_name, paragraphs, items, read) => {
			expect(await written(await open(list(item("a"))), paragraphs as Paragraph[])).toEqual({ items, read })
		}
	)
})

// Microsoft's ODP export places a list paragraph by its own margin and a hanging text-indent over a level of
// min-label-width alone: LibreOffice starts the label where the first line starts (margin plus indent), the text a
// label width on.
describe("an ODP list paragraph with its own hanging indent", () => {
	it("reads its label at the first line's start and its text a label width on", async () => {
		const d = await driveSession(
			odpBytes({
				automatic:
					'<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="■">' +
					'<style:list-level-properties text:space-before="0in" text:min-label-width="0.5in"/>' +
					'<style:text-properties fo:font-size="100%"/></text:list-level-style-bullet></text:list-style>' +
					'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.5in" fo:text-indent="-0.5in"/></style:style>',
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					'<draw:text-box><text:list text:style-name="L1"><text:list-item><text:p text:style-name="P1">One</text:p></text:list-item></text:list>' +
					"</draw:text-box></draw:frame></draw:page>"
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const pPr = bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs[0]?.pPr

		expect(pPr?.marL).toBe(457_200)
		expect(pPr?.indent).toBe(-457_200)
		expect(pPr?.buSz).toBe("text")
	})
})

// A list whose style names no level (Microsoft's export writes <text:list-style style:name="…"/> for table cells'
// lists): LibreOffice 7.5 gives it its default bullets (measured: saved again, it writes each level as "●" in OpenSymbol
// at 45%, 0.6 cm a level, a 0.6 cm label), so the reader does, and a save keeps them.
describe("an ODP list whose style names no level", () => {
	it("reads LibreOffice's default bullets", async () => {
		const d = await driveSession(
			odpBytes({
				automatic: '<text:list-style style:name="L0"/>',
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					'<draw:text-box><text:list text:style-name="L0"><text:list-item><text:p>One</text:p>' +
					"<text:list><text:list-item><text:p>Two</text:p></text:list-item></text:list></text:list-item></text:list>" +
					"</draw:text-box></draw:frame></draw:page>"
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const [one, two] = bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs.map(p => p.pPr) ?? []

		expect(one).toMatchObject({
			bullet: { kind: "char", char: "●" },
			buSz: { pct: 45_000 },
			buFont: { typeface: "OpenSymbol" },
			marL: 216_000,
			indent: -216_000
		})
		expect(two).toMatchObject({ bullet: { kind: "char", char: "●" }, marL: 432_000, indent: -216_000 })
	})
})

// A list naming a list style the document doesn't define: LibreOffice draws it as one whose style names no level
// (measured on lo__tdf96708 with the missing style added empty: pixel-identical), not with the master's outline.
describe("an ODP list naming a missing list style", () => {
	it("reads LibreOffice's default bullets", async () => {
		const d = await driveSession(
			odpBytes({
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					'<draw:text-box><text:list text:style-name="Missing"><text:list-item><text:p>One</text:p></text:list-item></text:list>' +
					"</draw:text-box></draw:frame></draw:page>"
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		expect(bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []).text?.paragraphs[0]?.pPr).toMatchObject({
			bullet: { kind: "char", char: "●" },
			marL: 216_000,
			indent: -216_000
		})
	})
})

// A list level places its paragraphs' lines (read/text.ts), so items of one depth at different margins are written as
// lists of their own, each with its list style, as LibreOffice's export of such a text does.
describe("an ODP list whose items at one depth have different margins", () => {
	const STEP = 457_200
	const bullets = (name: string, spaces: readonly string[]): string =>
		`<text:list-style style:name="${name}">${spaces
			.map(
				(space, at) =>
					`<text:list-level-style-bullet text:level="${String(at + 1)}" text:bullet-char="●">` +
					`<style:list-level-properties text:space-before="${space}" text:min-label-width="0.6cm"/>` +
					'<style:text-properties fo:font-size="100%"/></text:list-level-style-bullet>'
			)
			.join("")}</text:list-style>`
	const numbers = `<text:list-style style:name="N">${[1, 2]
		.map(
			at =>
				`<text:list-level-style-number text:level="${String(at)}" style:num-format="1" style:num-suffix=".">` +
				`<style:list-level-properties text:space-before="${String(at - 1)}cm" text:min-label-width="0.6cm"/>` +
				'<style:text-properties fo:font-size="100%"/></text:list-level-style-number>'
		)
		.join("")}</text:list-style>`
	const NESTED =
		'<text:list text:style-name="L"><text:list-item><text:p>AA</text:p></text:list-item><text:list-item><text:p>BB</text:p>' +
		"<text:list><text:list-item><text:p>sub</text:p></text:list-item></text:list></text:list-item>" +
		"<text:list-item><text:p>CC</text:p></text:list-item></text:list>"

	const shown = (shape: ShapeNode) =>
		(shape.text?.paragraphs ?? []).map(({ pPr, runs }) => ({
			text: runs.map(run => ("text" in run ? run.text : "")).join(""),
			lvl: pPr.lvl ?? 0,
			marL: pPr.marL,
			indent: pPr.indent
		}))
	const labels = (shape: ShapeNode): (number | undefined)[] => {
		const counters = new AutonumberCounters()

		return (shape.text?.paragraphs ?? []).map(({ pPr: { bullet, lvl = 0 } }) =>
			bullet?.kind === "autoNum" ? counters.next(lvl, bullet.scheme, bullet.startAt ?? 1) : undefined
		)
	}

	async function body(bytes: Uint8Array) {
		const d = await driveSession(bytes, "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		return { d, slide, shape: () => bodyOf(d.session.deck.nodes.get(slide)?.shapes ?? []) }
	}

	// The shape's text with paragraph `at` changed by `pPr` and typed in, saved: what the session shows and what the
	// saved file reads as.
	async function edited(markup: string, at: number, pPr: (own: Paragraph["pPr"]) => Paragraph["pPr"]) {
		const { d, slide, shape } = await body(
			odpBytes({
				automatic: bullets("L", ["0cm", "0.6cm"]) + bullets("M", ["2cm"]) + bullets("F", ["4cm"]) + numbers,
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					`<draw:text-box>${markup}</draw:text-box></draw:frame></draw:page>`
			})
		)
		const text = shape().text ?? { bodyPr: {}, paragraphs: [] }
		const paragraphs = text.paragraphs.map((paragraph, index): Paragraph =>
			index === at ? { ...paragraph, pPr: pPr(paragraph.pPr), runs: [{ kind: "r", text: "typed", rPr: {} }] } : paragraph
		)

		expect(
			await d.command({ family: "text", kind: "setText", target: { slide, id: shape().id }, body: { ...text, paragraphs } })
		).toEqual(expect.objectContaining({ ok: true }))

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))

		const content = strFromU8(unzipSync(saved.bytes as Uint8Array)["content.xml"] as Uint8Array)

		return { content, session: shape(), file: (await body(saved.bytes as Uint8Array)).shape() }
	}

	it.each([
		["a level deeper beside a nested item (Tab)", 0, STEP, 1],
		["a level up (Shift+Tab)", 2, -STEP, -1],
		["a margin of its own", 1, 864_000, 0]
	])("saves a bullet moved to %s", async (_name, at, by, levels) => {
		const { session, file } = await edited(NESTED, at, pPr => ({
			...pPr,
			lvl: (pPr.lvl ?? 0) + levels,
			marL: Math.max(0, (pPr.marL ?? 0) + by)
		}))

		const moved = shown(session)[at]

		expect(moved?.text).toBe("typed")
		expect(shown(session).some(item => item.lvl === moved?.lvl && item.marL !== moved.marL)).toBe(true)
		expect(shown(file)).toEqual(shown(session))
	})

	// LibreOffice draws the first line of a list header, or of a paragraph after an item's first, at its own fo:text-indent
	// (measured headless, exported to PDF: under levels of either kind, hanging and indented).
	it.each([
		["heading a nested list", NESTED, 2],
		["after a nested item", NESTED.replace("<text:p>sub</text:p>", "<text:p>sub</text:p><text:p>more</text:p>"), 3]
	])("saves a first-line indent of a paragraph without a bullet %s", async (_name, markup, at) => {
		for (const indent of [-360_000, 180_000]) {
			const { session, file } = await edited(markup, at, () => ({ lvl: 1, marL: 720_000, indent, bullet: { kind: "none" } }))

			expect(shown(session)[at]).toEqual({ text: "typed", lvl: 1, marL: 720_000, indent })
			expect(shown(file)).toEqual(shown(session))
		}
	})

	it("gives a level of unbulleted paragraphs alone no margin, which LibreOffice adds to theirs", async () => {
		const { content } = await edited(NESTED, 2, () => ({ lvl: 1, marL: 720_000, indent: 0, bullet: { kind: "none" } }))

		expect(content).toMatch(
			/<text:list-level-style-number text:level="2" style:num-format=""><style:list-level-properties text:space-before="0cm" text:min-label-width="0cm"/u
		)
	})

	it("keeps one list where the margins agree", async () => {
		const { content } = await edited(NESTED, 0, pPr => pPr)

		expect(content.match(/<text:list text:style-name=/gu)).toHaveLength(1)
	})

	it.each([
		["at the first level", 4],
		["at a nested level", 2]
	])("numbers on through items with a margin of their own %s", async (_name, at) => {
		const item = (content: string, nested = ""): string => `<text:list-item><text:p>${content}</text:p>${nested}</text:list-item>`
		const { content, session, file } = await edited(
			`<text:list text:style-name="N">${item("a", `<text:list>${item("a1")}${item("a2")}${item("a3")}</text:list>`)}${item("b")}${item("c")}</text:list>`,
			at,
			pPr => ({ ...pPr, marL: (pPr.marL ?? 0) + STEP })
		)

		expect(shown(file)).toEqual(shown(session))
		expect(labels(session)).toEqual([1, 1, 2, 3, 2, 3])
		expect(labels(file)).toEqual([1, 1, 2, 3, 2, 3])
		expect(content).not.toContain("text:start-value")
	})

	it("edits a text LibreOffice wrote with a list per margin", async () => {
		const { session, file } = await edited(
			["L", "M", "F", "L"]
				.map(name => `<text:list text:style-name="${name}"><text:list-item><text:p>${name}</text:p></text:list-item></text:list>`)
				.join(""),
			3,
			pPr => pPr
		)

		expect(shown(session).map(item => item.marL)).toEqual([216_000, 936_000, 1_656_000, 216_000])
		expect(shown(file)).toEqual(shown(session))
	})

	async function converted(paragraphs: readonly string[]) {
		const bytes = buildPptx({
			slides: [
				{
					shapes: sp(
						2,
						"Body",
						undefined,
						`${xfrm(100_000, 100_000, 5_000_000, 1_000_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
						pptxBody(paragraphs.map(pPr => `<a:p>${pPr}<a:r><a:rPr lang="en-US"/><a:t>x</a:t></a:r></a:p>`).join(""))
					)
				}
			]
		})
		const open = await openPptx(bytesSource(bytes))

		if (open.kind !== "opened") throw new Error(open.reason)

		await open.parts.parseAll()

		const sink = memorySink()
		const result = await convertPresentation(
			open.deck,
			{ format: "pptx", parts: open.parts, source: { archive: await ZipArchive.open(bytesSource(bytes)), package: open.parts.opc } },
			"odp",
			sink,
			{}
		)

		if ("kind" in result) throw new Error(result.reason)

		return { losses: result.losses, shape: (await body(sink.bytes())).shape() }
	}

	it("keeps each bullet's margin when a pptx is converted", async () => {
		const margins = [342_900, 1_828_800, 1_080_000, 342_900]
		const { shape, losses } = await converted(
			margins.map(marL => `<a:pPr marL="${String(marL)}" indent="-342900"><a:buChar char="•"/></a:pPr>`)
		)

		expect(losses).toEqual([])
		// Lengths are written in cm to a few places.
		expect(shown(shape).map(item => Math.round((item.marL ?? 0) / 400))).toEqual(margins.map(marL => Math.round(marL / 400)))
	})

	it("keeps a pptx numbering that names 1 as its start in one list with one that names none", async () => {
		const { shape, losses } = await converted(
			['startAt="1"', "", 'startAt="1"'].map(
				start => `<a:pPr marL="342900" indent="-342900"><a:buAutoNum type="arabicPeriod" ${start}/></a:pPr>`
			)
		)

		expect(losses).toEqual([])
		expect(labels(shape)).toEqual([1, 2, 3])
	})
})

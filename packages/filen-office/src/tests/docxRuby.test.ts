import { describe, expect, it } from "vitest"
import { Item, Region, type DocumentLayout } from "@filen/office/core/docx"
import { docxSpokenParagraphs } from "../core/docx/paged/speech"
import { countSession, docxOutline } from "../core/docx/paged/queries"
import { FRAGMENT_FLOATS, FRAGMENT_INTS, FragmentFlag, FragmentInt, LINE_FLOATS, LINE_INTS, LineInt } from "../core/text/index"
import { STYLES_PART, bodyOf, structureProblems } from "./docxEditFixtures"
import { buildDocx, modelOf, p } from "./docxSynthetic"
import { layOut } from "./layoutFixtures"
import { pagedEditor, settleAll } from "./pagedFixtures"

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

// 10 pt text with a 5 pt phonetic guide raised 9 pt, as Word writes one (Home > Phonetic Guide).
function ruby(
	base: string,
	guide: string,
	properties = '<w:rubyAlign w:val="center"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>'
): string {
	return `<w:r><w:ruby><w:rubyPr>${properties}<w:hpsBaseText w:val="20"/><w:lid w:val="ja-JP"/></w:rubyPr><w:rt><w:r><w:rPr><w:sz w:val="10"/></w:rPr><w:t>${guide}</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>${base}</w:t></w:r></w:rubyBase></w:ruby></w:r>`
}

function run(text: string): string {
	return `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
}

interface Line {
	readonly text: string
	readonly top: number
	readonly height: number
	readonly baseline: number
	readonly x: number
	readonly width: number
	readonly region: number
	// Fragments: text, x, width.
	readonly fragments: readonly { text: string; x: number; width: number }[]
}

function linesOf(layout: DocumentLayout): Line[] {
	const page = layout.pages[0]

	if (page === undefined) throw new Error("a page is laid out")

	const text = page.text
	const out: Line[] = []

	for (let line = 0; line < text.lineCount; line++) {
		const f = line * LINE_FLOATS
		const i = line * LINE_INTS
		const source = text.lineInts[i + LineInt.SOURCE] ?? 0
		const sourceText = page.sourceTexts[source] ?? ""
		const first = text.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0
		const fragments = []

		for (let k = first; k < first + count; k++) {
			fragments.push({
				text: sourceText.slice(text.fragmentInts[k * FRAGMENT_INTS] ?? 0, text.fragmentInts[k * FRAGMENT_INTS + 1] ?? 0),
				x: text.fragmentFloats[k * FRAGMENT_FLOATS] ?? 0,
				width: text.fragmentFloats[k * FRAGMENT_FLOATS + 1] ?? 0
			})
		}

		out.push({
			text: sourceText.slice(text.lineInts[i + LineInt.TEXT_START] ?? 0, text.lineInts[i + LineInt.TEXT_END] ?? 0),
			top: text.lineFloats[f] ?? 0,
			height: text.lineFloats[f + 1] ?? 0,
			baseline: text.lineFloats[f + 2] ?? 0,
			x: text.lineFloats[f + 3] ?? 0,
			width: text.lineFloats[f + 4] ?? 0,
			region: page.sourceRegion(source),
			fragments
		})
	}

	return out
}

async function layoutOf(paragraphs: string): Promise<Line[]> {
	return linesOf(await layOut(buildDocx({ body: `${paragraphs}${SECTION}` })))
}

function fragmentOf(line: Line | undefined, text: string): { x: number; width: number } {
	const fragment = line?.fragments.find(candidate => candidate.text === text)

	if (fragment === undefined) throw new Error(`"${text}" is a fragment of its own`)

	return fragment
}

describe("docx ruby (phonetic guides)", () => {
	it("draws the annotation over its base text and makes the line room for it", async () => {
		const [plain] = await layoutOf(`<w:p>${run("AB XYZW CD")}</w:p>`)
		const lines = await layoutOf(`<w:p>${run("AB ")}${ruby("XYZW", "abc")}${run(" CD")}</w:p>`)
		const body = lines.filter(line => line.region === Region.BODY)
		const guides = lines.filter(line => line.region === Region.GENERATED)

		expect(body.map(line => line.text)).toEqual(["AB XYZW CD"])
		expect(guides.map(line => line.text)).toEqual(["abc"])

		const [line] = body
		const [guide] = guides
		const base = fragmentOf(line, "XYZW")

		if (line === undefined || guide === undefined || plain === undefined) throw new Error("both lines are laid out")

		// 9 pt (12 px) between the baselines, the line taller than the same text without the guide.
		expect(line.baseline - guide.baseline).toBeCloseTo(12, 3)
		expect(line.height).toBeGreaterThan(plain.height)
		expect(guide.top).toBeGreaterThanOrEqual(line.top - 0.01)
		// Centred over the base.
		expect(guide.x + guide.width / 2).toBeCloseTo(base.x + base.width / 2, 3)
		expect(guide.width).toBeLessThan(base.width)
	})

	it("spreads a base narrower than its annotation, and aligns as w:rubyAlign says", async () => {
		const wide = await layoutOf(`<w:p>${run("A ")}${ruby("X", "abcdefghijkl")}${run(" B")}</w:p>`)
		const guide = wide.find(line => line.region === Region.GENERATED)
		const base = fragmentOf(
			wide.find(line => line.region === Region.BODY),
			"X"
		)

		if (guide === undefined) throw new Error("the guide is laid out")

		expect(base.width).toBeCloseTo(guide.width, 3)

		const left = await layoutOf(
			`<w:p>${run("A ")}${ruby("XYZW", "ab", '<w:rubyAlign w:val="left"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const leftGuide = left.find(line => line.region === Region.GENERATED)

		expect(leftGuide?.x).toBeCloseTo(
			fragmentOf(
				left.find(line => line.region === Region.BODY),
				"XYZW"
			).x,
			3
		)

		const spread = await layoutOf(
			`<w:p>${ruby("XYZWXYZW", "ab", '<w:rubyAlign w:val="distributeLetter"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const spreadGuide = spread.find(line => line.region === Region.GENERATED)
		const spreadBase = fragmentOf(
			spread.find(line => line.region === Region.BODY),
			"XYZWXYZW"
		)

		expect(spreadGuide?.x).toBeCloseTo(spreadBase.x, 3)
		expect(spreadGuide?.width).toBeGreaterThan(spreadBase.width - 1)
	})

	it("spreads a base per grapheme cluster, as letter spacing applies", async () => {
		// A supplementary-plane ideograph and one with an ideographic variation selector: one cluster each.
		for (const character of ["\u{20B9F}", "\u845B\u{E0100}"]) {
			const lines = await layoutOf(`<w:p>${run("A ")}${ruby(character, "abcdefghijkl")}${run(" B")}</w:p>`)
			const guide = lines.find(line => line.region === Region.GENERATED)
			const base = fragmentOf(
				lines.find(line => line.region === Region.BODY),
				character
			)

			if (guide === undefined) throw new Error("the guide is laid out")

			expect(base.width).toBeCloseTo(guide.width, 3)
		}

		// A distributed guide of supplementary-plane characters spans its base.
		const spread = await layoutOf(
			`<w:p>${ruby("XYZWXYZWXYZW", "\u{20B9F}\u{20B9F}", '<w:rubyAlign w:val="distributeLetter"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const spreadGuide = spread.find(line => line.region === Region.GENERATED)
		const spreadBase = fragmentOf(
			spread.find(line => line.region === Region.BODY),
			"XYZWXYZWXYZW"
		)
		const last = spreadGuide?.fragments.at(-1)

		if (spreadGuide === undefined || last === undefined) throw new Error("the guide is laid out")

		expect(spreadGuide.x).toBeCloseTo(spreadBase.x, 3)
		expect(spreadGuide.width).toBeCloseTo(last.x + last.width - spreadGuide.x, 3)
		expect(spreadGuide.x + spreadGuide.width).toBeCloseTo(spreadBase.x + spreadBase.width, 3)
		expect(spreadGuide.text).toBe("\u{20B9F}\u{20B9F}")
	})

	it("draws each guide of a paragraph of many over its own base, on every line", async () => {
		const count = 60
		const body = Array.from({ length: count }, (_, k) => `${run("word word ")}${ruby(`B${k}x`, `g${k}`)}`).join("")
		const lines = await layoutOf(`<w:p>${body}</w:p>`)
		const bodyLines = lines.filter(line => line.region === Region.BODY)
		const guides = lines.filter(line => line.region === Region.GENERATED)

		expect(bodyLines.length).toBeGreaterThan(3)
		expect(guides.map(line => line.text)).toEqual(Array.from({ length: count }, (_, k) => `g${k}`))

		for (let k = 0; k < count; k++) {
			const owner = bodyLines.find(line => line.fragments.some(fragment => fragment.text === `B${k}x`))
			const base = fragmentOf(owner, `B${k}x`)
			const guide = guides[k]

			if (owner === undefined || guide === undefined) throw new Error("each ruby is laid out")

			expect(guide.x + guide.width / 2).toBeCloseTo(base.x + base.width / 2, 3)
			expect(owner.baseline - guide.baseline).toBeCloseTo(12, 3)
		}
	})

	it("measures and draws an annotation and a base in capitals as such", async () => {
		const guideOf = async (guide: string, caps: string): Promise<{ width: number; info: number; baseWidth: number }> => {
			const content = ruby("base", guide).replaceAll("<w:t>", `<w:rPr>${caps}<w:sz w:val="10"/></w:rPr><w:t>`)
			const layout = await layOut(
				buildDocx({ body: `<w:p>${content.replace('<w:rPr><w:sz w:val="10"/></w:rPr>', "")}</w:p>${SECTION}` })
			)
			const text = layout.pages[0]?.text
			const lines = linesOf(layout)
			const at = lines.findIndex(line => line.region === Region.GENERATED)
			const first = text?.lineInts[at * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0

			return {
				width: lines[at]?.width ?? 0,
				info: text?.fragmentInts[first * FRAGMENT_INTS + FragmentInt.INFO] ?? 0,
				baseWidth: fragmentOf(
					lines.find(line => line.region === Region.BODY),
					"base"
				).width
			}
		}
		const plain = await guideOf("ABCDEFGHI", "")
		const caps = await guideOf("abcdefghi", "<w:caps/>")
		const small = await guideOf("abcdefghi", "<w:smallCaps/>")

		expect(plain.info & (FragmentFlag.CAPS | FragmentFlag.SMALL_CAPS)).toBe(0)
		expect(caps.width).toBeCloseTo(plain.width, 3)
		expect(caps.info & FragmentFlag.CAPS).not.toBe(0)
		expect(small.width).toBeLessThan(plain.width)
		expect(small.info & FragmentFlag.SMALL_CAPS).not.toBe(0)
		// The base spreads to exactly the annotation's width.
		expect(caps.baseWidth).toBeCloseTo(caps.width, 1)
		expect(small.baseWidth).toBeCloseTo(small.width, 1)
	})

	it("keeps a ruby's base on one line", async () => {
		// Ideographs break between any two: without the ruby the base would wrap after its first characters.
		const base = "漢字漢字漢字漢字"

		for (let words = 20; words < 40; words++) {
			const plain = (await layoutOf(`<w:p>${run("word ".repeat(words))}${run(base)}</w:p>`)).map(line => line.text)

			if (plain.some(text => text.includes(base))) continue

			const lines = await layoutOf(`<w:p>${run("word ".repeat(words))}${ruby(base, "かんじかんじ")}</w:p>`)
			const body = lines.filter(line => line.region === Region.BODY)

			expect(body.map(line => line.text)).toContainEqual(base)
			expect(lines.filter(line => line.region === Region.GENERATED).map(line => line.text)).toEqual(["かんじかんじ"])

			return
		}

		throw new Error("no filler wraps the base")
	})

	it("lays out a ruby without an annotation as its base text alone", async () => {
		const lines = await layoutOf(`<w:p>${run("A ")}${ruby("XYZW", "")}</w:p>`)

		expect(lines.map(line => line.text)).toEqual(["A XYZW"])
		expect(lines.some(line => line.region === Region.GENERATED)).toBe(false)
	})
})

describe("the text of a docx ruby", () => {
	const RUBY = `<w:p>${run("A ")}${ruby("漢字", "かんじ")}${run(" B")}</w:p>`

	it("is its base text, without the annotation", async () => {
		const model = await modelOf({ body: RUBY })
		const part = model.partOf(model.body ?? (undefined as never))
		const paragraph = part.kinds.indexOf(Item.Paragraph)
		const offsets = new Int32Array(part.end(paragraph) - paragraph + 1)

		expect(part.paragraphText(paragraph, undefined, offsets)).toBe("A 漢字 B")
		expect(offsets.every((offset, k) => k === 0 || offset >= (offsets[k - 1] ?? 0))).toBe(true)
		expect(offsets[part.kinds.indexOf(Item.Ruby) - paragraph]).toBe(2)
		expect(offsets[part.end(part.kinds.indexOf(Item.Ruby)) - paragraph]).toBe(4)
		expect(offsets.at(-1)).toBe(6)
		expect(part.paragraphText(part.kinds.indexOf(Item.Ruby))).toBe("漢字")
		expect(structureProblems(await bodyOf({ body: RUBY }))).toEqual([])
	})

	it("counts, names a heading and is read aloud as the same text without the ruby", async () => {
		const styles = STYLES_PART(
			'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>'
		)
		const heading = (content: string) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${content}</w:p>`
		const read = async (word: string) => {
			const { editor } = await pagedEditor(
				buildDocx({
					body: heading(`${run("A ")}${word}${run(" B")}`) + heading(word) + SECTION,
					parts: [styles],
					relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
				})
			)

			await settleAll(editor)

			const session = editor.body.session

			return {
				count: await countSession(session),
				outline: docxOutline(editor).entries.map(entry => entry.text),
				spoken: [...docxSpokenParagraphs(session, 0, session.state.doc.content.size)].map(paragraph => paragraph.text)
			}
		}
		const shown = await read(ruby("漢字", "かんじ"))

		expect(shown.outline).toEqual(["A 漢字 B", "漢字"])
		expect(shown).toEqual(await read(run("漢字")))
	})

	it("is what a header's STYLEREF field and a reference to a paragraph kept as its bytes show", async () => {
		const styles = STYLES_PART(
			'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
				'<w:style w:type="character" w:styleId="Entry"><w:name w:val="Entry"/></w:style>'
		)
		const field = (code: string) =>
			`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run("Stored")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
		// A field character sharing a run with text: a paragraph kept as its bytes.
		const kept = `<w:p><w:bookmarkStart w:id="7" w:name="Target"/>${run("A ")}${ruby("漢字", "かんじ")}<w:r><w:t xml:space="preserve"> B</w:t><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:bookmarkEnd w:id="7"/></w:p>`
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run("A ")}${ruby("漢字", "かんじ")}${run(" B")}</w:p>` +
					`<w:p>${ruby("東京", "とうきょう").replace("<w:r>", '<w:r><w:rPr><w:rStyle w:val="Entry"/></w:rPr>')}</w:p>` +
					kept +
					`<w:p>${field("REF Target \\h")}</w:p>` +
					SECTION.replace("<w:sectPr>", '<w:sectPr><w:headerReference w:type="default" r:id="rId20"/>'),
				headers: { rId20: `<w:p>${field('STYLEREF "Heading 1"')}${run(" | ")}${field("STYLEREF Entry")}</w:p>` },
				parts: [styles],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)

		await settleAll(editor)

		expect(
			linesOf(editor.layout)
				.filter(line => line.region === Region.HEADER)
				.map(line => line.text)
		).toEqual(["A 漢字 B | 東京"])
		expect(editor.session.state.doc.child(2).type.name).toBe("locked_block")
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(editor.session.state.doc.child(3).firstChild?.attrs["result"]).toBe("A 漢字 B")
	})

	it("sizes a table's columns to it", async () => {
		const table = (word: string) =>
			`<w:tbl><w:tblPr><w:tblLayout w:type="autofit"/></w:tblPr><w:tr><w:tc><w:p>${word}</w:p></w:tc><w:tc>${p("other cell")}</w:tc></w:tr></w:tbl><w:p/>`
		const cells = async (word: string) =>
			(await layoutOf(table(word))).filter(line => line.region === Region.BODY).map(line => [line.text, line.x])

		expect(await cells(ruby("WWWWWWWWWW", "abc"))).toEqual(await cells(run("WWWWWWWWWW")))
	})
})

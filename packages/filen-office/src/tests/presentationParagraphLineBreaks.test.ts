import { describe, expect, it } from "vitest"
import { rgba } from "../core/drawingml/index"
import { bytesSource } from "../core/opc/index"
import { paragraphsXml, TEXT_TYPE, type ParaProps, type TextEmitContext } from "../core/ppt/text"
import { openPptx } from "../core/pptx/package"
import { DEFAULT_BODY_PR } from "../core/presentation/inherit"
import { layoutBody } from "../core/presentation/text/body"
import { resolveBody, shapeBodyContext } from "../core/presentation/text/resolve"
import { LINE_INTS, LineInt, MeasureCache } from "../core/text/index"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// Where the lines of a slide's Korean text end, as the file's paragraph properties and its default text style ask.

const KOREAN = "한국어 문장은 띄어쓰기를 사용합니다"
const WORDS = ["한국어 문장은 ", "띄어쓰기를 ", "사용합니다"]
const SYLLABLES = ["한국어 문장은 ", "띄어쓰기를 사", "용합니다"]

// The lines of `paragraphs` at 12 pt in a box 100 px wide, the deck's default text style holding `level`.
async function linesOf(paragraphs: string, level = ""): Promise<string[]> {
	const bytes = buildPptx({
		slides: [{ shapes: sp(2, "Text", undefined, xfrm(0, 0, 952500, 3810000), body(paragraphs)) }],
		presentation: `<p:defaultTextStyle><a:lvl1pPr${level}><a:defRPr lang="ko-KR" sz="1200"/></a:lvl1pPr></p:defaultTextStyle>`
	})
	const opened = await openPptx(bytesSource(bytes))

	if (opened.kind === "refused") throw new Error(opened.reason)

	await opened.parts.parseAll()

	const { deck } = opened
	const [slide] = deck.slides
	const owner = slide === undefined ? undefined : deck.nodes.get(slide)
	const shape = owner?.shapes[0]

	if (owner === undefined || shape?.text === undefined) throw new Error("no text on the slide")

	const context = shapeBodyContext(deck, owner, shape, { color: () => rgba("000000"), typeface: typeface => typeface }, DEFAULT_BODY_PR)
	const { page } = layoutBody(
		resolveBody(shape.text, context),
		{ width: 100, height: 400 },
		{ fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
	).page

	return Array.from({ length: page.lineCount }, (_, line) =>
		(page.sourceTexts[page.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0] ?? "").slice(
			page.lineInts[line * LINE_INTS + LineInt.TEXT_START],
			page.lineInts[line * LINE_INTS + LineInt.TEXT_END]
		)
	)
}

describe("line breaks of Korean slide text", () => {
	it("follow the latinLnBrk of the paragraph, else of the deck's default text style", async () => {
		const text = para(KOREAN)

		expect(await linesOf(text)).toEqual(WORDS)
		expect(await linesOf(text, ' eaLnBrk="0"')).toEqual(WORDS)
		expect(await linesOf(text, ' eaLnBrk="1" latinLnBrk="1"')).toEqual(SYLLABLES)
		expect(await linesOf(para(KOREAN, "", '<a:pPr latinLnBrk="0"/>'), ' eaLnBrk="1" latinLnBrk="1"')).toEqual(WORDS)
	})

	it("follow the word wrap a .ppt paragraph is converted with", async () => {
		const context: TextEmitContext = {
			fonts: [],
			scheme: [],
			style: () => ({ pf: {}, cf: {} }),
			explicitColors: false,
			slideNumber: 1,
			footer: undefined,
			header: undefined,
			date: undefined,
			link: () => ""
		}
		const converted = (pf: ParaProps): string =>
			paragraphsXml(
				{
					type: TEXT_TYPE.other,
					text: KOREAN,
					pfRuns: [{ count: KOREAN.length + 1, level: 0, pf }],
					cfRuns: [],
					fields: [],
					links: []
				},
				context
			)

		expect(await linesOf(converted({}))).toEqual(WORDS)
		expect(await linesOf(converted({ charWrap: false, wordWrap: true }))).toEqual(WORDS)
		expect(await linesOf(converted({ charWrap: true, wordWrap: false }))).toEqual(SYLLABLES)
	})
})

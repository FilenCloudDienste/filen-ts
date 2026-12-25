import { describe, expect, it } from "vitest"
import { children, DEFAULT_PPT_BUDGETS, RecordCounter, RT } from "../core/ppt/records"
import {
	listStyleXml,
	paragraphsOf,
	paragraphsXml,
	readCF,
	readTextBlocks,
	TEXT_TYPE,
	type CharProps,
	type FieldKind,
	type Interaction,
	type ParaProps,
	type TextBlock,
	type TextEmitContext
} from "../core/ppt/text"
import { concat, container, record, utf16 } from "./pptFixtures"

// The DrawingML a body of .ppt text is written as, from blocks and a context built by hand.

const SHADOW = "<a:outerShdw "

function contextOf(styles: Readonly<Record<number, CharProps>> = {}, extra: Partial<TextEmitContext> = {}): TextEmitContext {
	return {
		fonts: [],
		scheme: [],
		style: type => ({ pf: {}, cf: styles[type] ?? {} }),
		explicitColors: false,
		slideNumber: 1,
		footer: undefined,
		header: undefined,
		date: undefined,
		link: (interaction, element = "hlinkClick") =>
			interaction.action === 0 ? "" : `<a:${element} jump="${String(interaction.jump)}"/>`,
		...extra
	}
}

function blockOf(text: string, extra: Partial<TextBlock> = {}): TextBlock {
	return { type: TEXT_TYPE.body, text, pfRuns: [], cfRuns: [], fields: [], links: [], ...extra }
}

function runBlock(cf: CharProps, type: number = TEXT_TYPE.body): TextBlock {
	return blockOf("Hi", { type, cfRuns: [{ count: 3, cf }] })
}

describe("ppt StyleTextProp9 entries", () => {
	// Entry k starts its numbering at k, so a paragraph's start names the entry it took.
	const entries = (count: number): ParaProps[] => Array.from({ length: count }, (_, k) => ({ autoNumberStart: k }))
	const startsOf = (block: TextBlock): (number | undefined)[] => paragraphsOf(block).map(paragraph => paragraph.pf.autoNumberStart)

	it("follow the sequences of runs that share a pp9rt, which wraps after 15", () => {
		// 27 paragraphs of "ab", an entry for each one's text and one for its mark.
		const text = Array.from({ length: 27 }, () => "ab").join("\r")
		const cfRuns = Array.from({ length: 53 }, (_, k) => ({ count: k % 2 === 0 ? 2 : 1, cf: { pp9: k % 16 } }))

		expect(startsOf(blockOf(text, { cfRuns, ext9: entries(53) }))).toEqual(Array.from({ length: 27 }, (_, k) => 2 * k))
	})

	it("keep the numbering of a paragraph past the 16th entry", () => {
		const numbered: ParaProps = { bullet: true, autoNumber: true, autoNumberScheme: 3 }
		const text = Array.from({ length: 18 }, () => "a").join("\r")
		const xml = paragraphsXml(
			blockOf(text, {
				pfRuns: [{ count: 36, level: 0, pf: { bullet: true } }],
				cfRuns: Array.from({ length: 18 }, (_, k) => ({ count: 2, cf: { pp9: k % 16 } })),
				ext9: [{}, ...Array.from({ length: 17 }, () => numbered)]
			}),
			contextOf()
		)

		expect(xml.match(/<a:buChar /gu)).toHaveLength(1)
		expect(xml.match(/<a:buAutoNum type="arabicPeriod"\/>/gu)).toHaveLength(17)
	})

	it("read a missing pp9rt as 0, join equal neighbours, skip empty runs and entries no sequence names", () => {
		const cfRuns = [
			{ count: 1, cf: {} },
			{ count: 1, cf: { pp9: 0 } },
			{ count: 0, cf: { pp9: 9 } },
			{ count: 2, cf: { pp9: 0 } },
			{ count: 2, cf: { pp9: 3 } },
			{ count: 2, cf: { pp9: 1 } }
		]

		// Entries 0 and 3, then 17 (the next one that is 1 modulo 16).
		expect(startsOf(blockOf("a\rb\rc\rd", { cfRuns, ext9: entries(18) }))).toEqual([0, 0, 3, 17])
		expect(startsOf(blockOf("a\rb\rc\rd", { cfRuns, ext9: entries(17) }))).toEqual([0, 0, 3, undefined])
	})

	it("take the first entry in a body without character runs", () => {
		expect(startsOf(blockOf("a\rb", { ext9: entries(2) }))).toEqual([0, 0])
	})

	it("read the style of a run whose index is written past the four bits of its pp9rt", () => {
		// The index of paragraph 16, then 32, in six bits of the masks and of the style; size 24.
		for (const bit of [0x4000, 0x8000]) {
			const cf = concat(new Uint8Array(Uint32Array.of(bit | 0x20000).buffer), new Uint8Array(Uint16Array.of(bit, 24).buffer))

			expect(readCF(cf, 0, cf.length)).toEqual({ cf: { size: 24 }, next: 8 })
		}
	})
})

describe("ppt date fields", () => {
	const typeOf = (kind: FieldKind, extra: Partial<TextEmitContext>, format?: number): string | undefined =>
		/type="(\w+)"/u.exec(
			paragraphsXml(
				blockOf("*", { fields: [{ position: 0, kind, ...(format === undefined ? {} : { format }) }] }),
				contextOf({}, extra)
			)
		)?.[1]

	it("write the header and footer date in the format the context names", () => {
		expect(typeOf("genericDate", { dateFormat: 3 })).toBe("datetime4")
		expect(typeOf("genericDate", { dateFormat: 9 })).toBe("datetime10")
		expect(typeOf("genericDate", {})).toBe("datetime1")
	})

	it("keep a date field's own format and an RTF date's default", () => {
		expect(typeOf("datetime", { dateFormat: 3 }, 8)).toBe("datetime9")
		expect(typeOf("rtfDate", { dateFormat: 3 })).toBe("datetime1")
	})
})

describe("ppt text actions", () => {
	// §2.6.7 and §2.9.56: an InteractiveInfo container and the range it acts on, instance 0 a click, 1 a mouse over.
	const action = (hover: boolean, kind: number, jump: number, start: number, end: number): Uint8Array =>
		concat(
			container(
				RT.interactiveInfo,
				[record(RT.interactiveInfoAtom, Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, kind, 0, jump, 0, 0, 0, 0, 0))],
				hover ? 1 : 0
			),
			record(RT.textInteractiveInfoAtom, new Uint8Array(Uint32Array.of(start, end).buffer), hover ? 1 : 0)
		)
	const xmlOf = (...actions: readonly Uint8Array[]): string => {
		const data = concat(
			record(RT.textHeaderAtom, new Uint8Array(Uint32Array.of(TEXT_TYPE.body).buffer)),
			record(RT.textCharsAtom, utf16("one two")),
			...actions
		)
		const counter = new RecordCounter()
		const [block] = readTextBlocks(
			data,
			children(data, 0, data.length, counter),
			DEFAULT_PPT_BUDGETS,
			parent => children(data, parent.start, parent.end, counter),
			100
		)

		if (block === undefined) throw new Error("no text")

		return paragraphsXml(block, contextOf())
	}

	it("write a click as a:hlinkClick and a mouse over as a:hlinkMouseOver", () => {
		expect(xmlOf(action(false, 3, 1, 0, 3))).toContain('<a:rPr><a:hlinkClick jump="1"/></a:rPr><a:t>one</a:t>')

		const hover = xmlOf(action(true, 3, 2, 0, 3))

		expect(hover).toContain('<a:rPr><a:hlinkMouseOver jump="2"/></a:rPr><a:t>one</a:t>')
		expect(hover).not.toContain("hlinkClick")
	})

	it("keep both actions of a word, the click first", () => {
		const both = '<a:rPr><a:hlinkClick jump="1"/><a:hlinkMouseOver jump="2"/></a:rPr><a:t>one</a:t>'

		expect(xmlOf(action(false, 3, 1, 0, 3), action(true, 3, 2, 0, 3))).toContain(both)
		expect(xmlOf(action(true, 3, 2, 0, 3), action(false, 3, 1, 0, 3))).toContain(both)
	})

	it("keep the mouse over of a word whose click does nothing, over its own range", () => {
		const xml = xmlOf(action(false, 0, 0, 0, 3), action(true, 3, 2, 0, 7))

		expect(xml).toContain('<a:rPr><a:hlinkMouseOver jump="2"/></a:rPr><a:t>one</a:t>')
		expect(xml).toContain('<a:rPr><a:hlinkMouseOver jump="2"/></a:rPr><a:t> two</a:t>')
		expect(xml).not.toContain("hlinkClick")
	})

	it("carry the trigger on the run", () => {
		const interaction: Interaction = { action: 3, jump: 1, hyperlinkType: 0, hyperlink: 0, returns: false, oleVerb: 0 }
		const [paragraph] = paragraphsOf(blockOf("ab", { links: [{ start: 1, end: 2, interaction, hover: true }] }))

		expect(paragraph?.runs.map(run => [run.link, run.hover])).toEqual([
			[undefined, undefined],
			[undefined, interaction]
		])
	})
})

describe("ppt character properties turned off", () => {
	const xmlOf = (cf: CharProps, inherited: CharProps): string => paragraphsXml(runBlock(cf), contextOf({ [TEXT_TYPE.body]: inherited }))

	it("write an empty effect list over an inherited shadow or emboss", () => {
		const off = "<a:p><a:r><a:rPr><a:effectLst/></a:rPr><a:t>Hi</a:t></a:r><a:endParaRPr><a:effectLst/></a:endParaRPr></a:p>"

		expect(xmlOf({ shadow: false }, { shadow: true })).toBe(off)
		expect(xmlOf({ emboss: false }, { emboss: true })).toBe(off)
		expect(xmlOf({ shadow: false, emboss: false }, { shadow: true, emboss: true })).toBe(off)
	})

	it("write nothing where the inherited look stays or there is none", () => {
		expect(xmlOf({ shadow: false }, { emboss: true })).not.toContain("effectLst")
		expect(xmlOf({ emboss: false }, { shadow: true })).not.toContain("effectLst")
		expect(xmlOf({}, { shadow: true })).not.toContain("effectLst")
		expect(xmlOf({ shadow: false, position: 0 }, {})).toContain("<a:rPr/>")
		expect(xmlOf({ position: 0 }, { position: 0 })).toContain("<a:rPr/>")
	})

	it("keep an effect the run sets itself", () => {
		expect(xmlOf({ shadow: true, emboss: false }, { emboss: true })).toContain(SHADOW)
	})

	it("write a zero offset over an inherited one", () => {
		expect(xmlOf({ position: 0 }, { position: 30 })).toContain('<a:rPr baseline="0"/>')
	})

	it("turn off, in a shape's list style, what its type lacks and its family has", () => {
		const styles = { [TEXT_TYPE.title]: { shadow: true, position: 30, color: { rgb: 0xff0000 } } }
		const level = (cf: CharProps, family?: number): string | undefined =>
			/<a:defRPr.*?(?:\/>|<\/a:defRPr>)(?=<\/a:lvl1pPr>)/u.exec(
				listStyleXml(
					TEXT_TYPE.centerTitle,
					contextOf({ ...styles, [TEXT_TYPE.centerTitle]: cf }, { explicitColors: true }),
					undefined,
					family
				)
			)?.[0]

		expect(level({ shadow: false, position: 0 }, TEXT_TYPE.title)).toBe('<a:defRPr baseline="0"><a:effectLst/></a:defRPr>')
		expect(level({}, TEXT_TYPE.title)).toBe('<a:defRPr baseline="0"><a:effectLst/></a:defRPr>')
		expect(level({ shadow: true, position: 30 }, TEXT_TYPE.title)).toContain(SHADOW)
		expect(level({ shadow: false, position: 0 }, TEXT_TYPE.other)).toBe("<a:defRPr/>")
		expect(level({ shadow: false, position: 0 })).toBe("<a:defRPr/>")
	})
})

describe("ppt font alignment", () => {
	it("maps TextFontAlignmentEnum, whose last value is the bottom of the line", () => {
		const alignOf = (fontAlign: number): string | undefined =>
			/fontAlgn="(\w+)"/u.exec(paragraphsXml(blockOf("a", { pfRuns: [{ count: 2, level: 0, pf: { fontAlign } }] }), contextOf()))?.[1]

		expect([0, 1, 2, 3].map(alignOf)).toEqual(["base", "t", "ctr", "b"])
	})
})

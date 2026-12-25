import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxListLevelDefinition } from "@filen/office/core/docx/edit"
import { decodeUtf8, encodeUtf8 } from "@filen/office/core/xml"
import { writeOdt } from "../core/odt/write/writer"
import { pageLines } from "./layoutFixtures"
import { odtBytes, odtLayout, partText, translated } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText } from "./odtWriteFixtures"

// Labels of several levels: LibreOffice's whole patterns (loext:num-list-format) and upper levels without a number.
// Expected labels are LibreOffice 25.8's text export of the same lists, but for patterns not used, which fall back to
// prefix, levels and suffix.

interface Level {
	readonly format: string
	readonly prefix?: string
	readonly suffix?: string
	readonly display?: number
	readonly pattern?: string
	readonly element?: string
}

const levels = (list: readonly Level[], attribute = "loext:num-list-format", element = "text:list-level-style-number"): string =>
	list
		.map(
			({ format, prefix, suffix, display, pattern }, k) =>
				`<${element} text:level="${k + 1}" style:num-format="${format}"${prefix === undefined ? "" : ` style:num-prefix="${prefix}"`}${suffix === undefined ? "" : ` style:num-suffix="${suffix}"`}${display === undefined ? "" : ` text:display-levels="${display}"`}${pattern === undefined ? "" : ` ${attribute}="${pattern}"`}><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="space"/></style:list-level-properties></${element}>`
		)
		.join("")
const style = (list: readonly Level[], attribute?: string): string =>
	`<text:list-style style:name="L1">${levels(list, attribute)}</text:list-style>`
const nested = (depth: number, at = 1): string =>
	`<text:list-item><text:p>x</text:p>${at < depth ? `<text:list>${nested(depth, at + 1)}</text:list>` : ""}</text:list-item>`
const body = (list: readonly Level[]): string => `<text:list text:style-name="L1">${nested(list.length)}</text:list>`
const labels = async (bytes: Uint8Array): Promise<string[]> =>
	pageLines((await odtLayout(bytes)).layout, 0).map(line => line.text.replace(/ ?x$/u, ""))

const FIRST: Level = { format: "1", suffix: "." }
const DASHED: readonly Level[] = [
	FIRST,
	{ format: "a", suffix: ")", display: 2, pattern: "%1%-%2%)" },
	{ format: "1", prefix: "§ ", display: 2, pattern: "§ %2%/%3%" }
]

describe("ODT list labels of several levels", () => {
	it.each<[string, readonly Level[], readonly string[]]>([
		["separators of its own", DASHED, ["1.", "1-a)", "§ a/1"]],
		["parentheses", [FIRST, { format: "a", suffix: ")", display: 2, pattern: "%1%(%2%)" }], ["1.", "1(a)"]],
		["a level left out", [FIRST, FIRST, { format: "1", display: 3, pattern: "%1%.%3%" }], ["1.", "1.", "1.1"]],
		[
			"the first level without a number",
			[{ format: "" }, { format: "1", display: 2 }, { format: "1", suffix: ")", display: 3 }],
			["", "1", "1.1)"]
		],
		["a middle level without a number", [FIRST, { format: "" }, { format: "1", display: 3 }], ["1.", "", "1.1"]],
		[
			"a pattern over a level without a number",
			[
				{ format: "" },
				{ format: "1", display: 2, pattern: "%1%.%2%" },
				{ format: "1", suffix: ")", display: 3, pattern: "%1%.%2%.%3%)" }
			],
			["", "1", "1.1)"]
		],
		["an empty pattern", [FIRST, { format: "1", suffix: ")", display: 2, pattern: "" }], ["1.", "1.1)"]],
		["a pattern naming a deeper level", [FIRST, { format: "1", display: 2, pattern: "%1%-%2%-%3%" }], ["1.", "1.1"]],
		["a pattern with text no label can hold", [FIRST, { format: "1", display: 2, pattern: "%5 %1%-%2%" }], ["1.", "1.1"]]
	])("%s", async (_name, list, expected) => {
		expect(await labels(odtBytes({ automatic: style(list), body: body(list) }))).toEqual(expected)
		expect(await labels(odtBytes({ automatic: style(list, "style:num-list-format"), body: body(list) }))).toEqual(expected)
	})

	it("of the outline style", async () => {
		const translation = await translated({
			styles: `<text:outline-style style:name="Outline">${levels(DASHED, undefined, "text:outline-level-style")}</text:outline-style>`,
			body: '<text:h text:outline-level="1">x</text:h>'
		})

		expect([...partText(translation, "word/numbering.xml").matchAll(/<w:lvlText w:val="([^"]+)"/gu)].map(match => match[1])).toEqual([
			"%1.",
			"%1-%2)",
			"§ %2/%3"
		])
	})

	it.each<[string, readonly Level[], RegExp]>([
		[
			"separators of its own",
			DASHED,
			/text:level="2"[^>]* style:num-suffix="\)" text:display-levels="2" loext:num-list-format="%1%-%2%\)"/u
		],
		[
			"a level without a number above",
			[FIRST, { format: "" }, { format: "1", display: 3 }],
			/text:level="3"[^>]* text:display-levels="3" loext:num-list-format="%1%\.%3%"/u
		]
	])("are kept where a level is set up anew: %s", async (_name, list, written) => {
		const editing = await editOdt(odtBytes({ automatic: style(list), body: body(list) }))
		const numbering = decodeUtf8(editing.source.translation.parts.get("word/numbering.xml") as Uint8Array)
		const edited = numbering.replaceAll('<w:start w:val="1"/>', '<w:start w:val="2"/>')
		const { bytes } = await writeOdt(editing.source, { parts: new Map([["word/numbering.xml", encodeUtf8(edited)]]) })

		expect(await zipPartText(bytes)).toMatch(written)
		expect(await labels(bytes)).toEqual(
			(await labels(odtBytes({ automatic: style(list), body: body(list) }))).map(label =>
				label.replace(/1/gu, "2").replace(/a/gu, "b")
			)
		)
	})

	it("joined with dots are written without a pattern", async () => {
		const list: readonly Level[] = [FIRST, { format: "1", suffix: ".", display: 2 }]
		const editing = await editOdt(odtBytes({ automatic: style(list), body: body(list) }))
		const numbering = decodeUtf8(editing.source.translation.parts.get("word/numbering.xml") as Uint8Array)
		const { bytes } = await writeOdt(editing.source, {
			parts: new Map([["word/numbering.xml", encodeUtf8(numbering.replaceAll('<w:start w:val="1"/>', '<w:start w:val="2"/>'))]])
		})

		expect(await zipPartText(bytes)).not.toContain("num-list-format")
	})

	// Word keeps the "." after a number it does not show, ODF does not.
	it.each<[string, readonly Level[], ReadonlyMap<number, string>, readonly string[]]>([
		["the first", [FIRST, FIRST], new Map([[0, ""]]), ["", "1."]],
		["the first with a text", [FIRST, FIRST], new Map([[0, "Article"]]), ["Article", "1."]],
		["a middle one", [FIRST, FIRST, FIRST], new Map([[1, ""]]), ["1.", "", "1.1."]],
		[
			"the first two",
			[FIRST, FIRST, FIRST],
			new Map([
				[0, ""],
				[1, "."]
			]),
			["", ".", "1."]
		],
		["the first again", [{ format: "" }, { format: "1", display: 2 }], new Map([[0, "."]]), [".", "1."]]
	])("save where a list is defined without a number on %s of its levels", async (_name, list, unnumbered, expected) => {
		const editing = await editOdt(odtBytes({ automatic: style(list), body: body(list) }))
		const { session, editor } = editing
		const define = Array.from({ length: 9 }, (_unused, level): DocxListLevelDefinition => {
			const text = unnumbered.get(level)
			const above = Array.from({ length: level + 1 }, (_one, k) => `%${k + 1}.`).join("")

			return {
				format: text === undefined ? "decimal" : "none",
				text: text ?? above,
				start: 1,
				jc: "left",
				left: 720 * (level + 1),
				hanging: 360
			}
		})

		session.dispatch(
			session.state.tr.setSelection(
				TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1, paragraphAt(editing, list.length - 1) + 1)
			)
		)

		expect(await editor.execute({ type: "list.define", levels: define })).toBe(true)
		expect((await labels((await saveOdt(editing)).bytes)).map(label => label.trimEnd())).toEqual(expected)
	})
})

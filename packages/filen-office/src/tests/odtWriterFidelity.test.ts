import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { TextSelection, type Transaction } from "prosemirror-state"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, encodeUtf8 } from "@filen/office/core/xml"
import { proveOdtWritten, writeOdt } from "../core/odt/write/writer"
import { buildZip } from "./zipBuilder"
import { odtBytes, translated, type OdtParts } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, zipPartText } from "./odtWriteFixtures"
import { PNG } from "./rtfWriteFixtures"
import { splitParagraph } from "../core/docx/paged/index"
import { blankOdt } from "../core/templates/odt"

// Each expectation states what a correct save does.

type Editing = Awaited<ReturnType<typeof editOdt>>
const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>'
function select(e: Editing, from: number, to = from): void {
	e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, from, to)))
}
async function save(parts: OdtParts | Uint8Array, edit: (e: Editing) => Promise<void> | void): Promise<Uint8Array> {
	const e = await editOdt(parts instanceof Uint8Array ? parts : odtBytes({ styles: STYLES, ...parts }))
	await edit(e)
	return (await writeOdt(e.source, await odtEditsOf(e))).bytes
}
const typeAt = (i: number, offset: number, text: string) => (e: Editing) => {
	e.session.dispatch(e.session.state.tr.insertText(text, paragraphAt(e, i) + 1 + offset))
}

describe("ODT writer fidelity", () => {
	it("typed ]]> is escaped (XML 1.0 §2.4): content.xml stays well-formed", async () => {
		const bytes = await save({ body: "<text:p>Code</text:p>" }, typeAt(0, 4, " a[b[0]]>c"))
		expect(await zipPartText(bytes)).not.toContain("]]>")
	})
	it("typing in a paragraph keeps an overlined span's overline", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-width="auto" style:text-overline-color="font-color"/></style:style>',
				body: '<text:p>Hello <text:span text:style-name="T1">overlined</text:span> end</text:p>'
			},
			typeAt(0, 1, "Z")
		)
		expect(await zipPartText(bytes)).toMatch(/<text:span text:style-name="T1">overlined<\/text:span>/u)
	})
	it("typing in a paragraph keeps East Asian bold, italic and size of a span", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="T1" style:family="text"><style:text-properties style:font-weight-asian="bold" style:font-size-asian="20pt" style:font-style-asian="italic"/></style:style>',
				body: '<text:p>Start <text:span text:style-name="T1">漢字かな</text:span> end</text:p>'
			},
			typeAt(0, 1, "Z")
		)
		expect(await zipPartText(bytes)).toContain('<text:span text:style-name="T1">漢字かな</text:span>')
	})
	it("bolding part of a span keeps its untranslated properties (overline, custom escapement)", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-color="font-color" style:text-position="33% 80%" style:font-relief="embossed"/></style:style>',
				body: '<text:p>Hello <text:span text:style-name="T1">overlined words</text:span> end</text:p>'
			},
			async e => {
				const at = paragraphAt(e, 0) + 1
				select(e, at + 6, at + 15)
				await e.editor.execute({ type: "format.bold" })
			}
		)
		const xml = await zipPartText(bytes)
		const bold =
			/<style:style style:name="(T\d+)" style:family="text"><style:text-properties([^>]*fo:font-weight="bold"[^>]*)\/>/u.exec(xml)
		expect(bold?.[2]).toContain("style:text-overline-style")
		expect(bold?.[2]).toContain('style:text-position="33% 80%"')
	})
	it("an alignment change keeps the paragraph's drop cap", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="start"><style:drop-cap style:lines="3" style:length="1"/></style:paragraph-properties></style:style>',
				body: '<text:p text:style-name="P1">Dropped capital paragraph</text:p>'
			},
			async e => {
				// The drop cap's letter is a paragraph of its own: the text after it is the second.
				select(e, paragraphAt(e, 1) + 2)
				await e.editor.execute({ type: "align.center" })
			}
		)
		const xml = await zipPartText(bytes)
		const used = /<text:p text:style-name="([^"]+)">Dropped capital paragraph<\/text:p>/u.exec(xml)?.[1]
		expect(used).toBeDefined()
		expect(new RegExp(`<style:style style:name="${used}"[^>]*>(?:(?!</style:style>).)*<style:drop-cap`, "u").test(xml)).toBe(true)
		expect(new RegExp(`<style:style style:name="${used}"[^>]*>(?:(?!</style:style>).)*fo:text-align="center"`, "u").test(xml)).toBe(
			true
		)
	})
	it("bulleting a middle item keeps the numbering after it continuing (ODF 1.3 Part 3 §19.786: only the preceding list continues)", async () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const bytes = await save(
			{
				automatic: LS,
				body: `<text:list text:style-name="L1">${["one", "two", "three", "four"].map(x => `<text:list-item><text:p>${x}</text:p></text:list-item>`).join("")}</text:list>`
			},
			async e => {
				select(e, paragraphAt(e, 1) + 2)
				await e.editor.execute({ type: "list.bullet" })
			}
		)
		const xml = await zipPartText(bytes)
		// The list holding "three" follows the bullet list: text:continue-numbering continues that one (another style:
		// no continuation, LibreOffice numbers three 1.); only text:continue-list (§19.785) names the first.
		expect(xml).toMatch(/<text:list [^>]*text:continue-list="[^"]+"[^>]*><text:list-item><text:p>three/u)
	})
	it("a one-level numbering format on a list saves as a list style showing that format", async () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const bytes = await save(
			{
				automatic: LS,
				body: `<text:list text:style-name="L1">${["one", "two", "three"].map(x => `<text:list-item><text:p>${x}</text:p></text:list-item>`).join("")}</text:list>`
			},
			async e => {
				select(e, paragraphAt(e, 0) + 2)
				expect(await e.editor.execute({ type: "list.library", format: "lowerLetterParen" })).toBe(true)
			}
		)
		const xml = await zipPartText(bytes)
		const style = /<text:list [^>]*text:style-name="([^"]+)"[^>]*><text:list-item><text:p>one/u.exec(xml)?.[1]

		expect(style).toBeDefined()
		expect(style).not.toBe("L1")
		expect(xml).toMatch(
			new RegExp(
				`<text:list-style [^>]*style:name="${style}"[^>]*><text:list-level-style-number text:level="1" style:num-format="a"[^>]* style:num-suffix="\\)"`,
				"u"
			)
		)
	})
	it("a one-level numbering format on a list the editor made saves as a list style showing that format", async () => {
		const bytes = await save({ body: "<text:p>one</text:p><text:p>two</text:p>" }, async e => {
			select(e, paragraphAt(e, 0) + 1, paragraphAt(e, 1) + 2)
			await e.editor.execute({ type: "list.numbered" })
			select(e, paragraphAt(e, 0) + 2)
			expect(await e.editor.execute({ type: "list.library", format: "upperRomanPeriod" })).toBe(true)
		})
		const xml = await zipPartText(bytes)
		const style = /<text:list [^>]*text:style-name="([^"]+)"[^>]*><text:list-item><text:p>one/u.exec(xml)?.[1]

		expect(style).toBeDefined()
		expect(xml).toMatch(
			new RegExp(
				`<text:list-style [^>]*style:name="${style}"[^>]*><text:list-level-style-number text:level="1" style:num-format="I"[^>]* style:num-suffix="\\."`,
				"u"
			)
		)
	})
	it("refuses a list continuing past another one in a document of ODF 1.0, which has no text:continue-list", async () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const source = await rezip(
			odtBytes({
				styles: STYLES,
				automatic: LS,
				body: `<text:list text:style-name="L1">${["one", "two", "three"].map(x => `<text:list-item><text:p>${x}</text:p></text:list-item>`).join("")}</text:list>`
			}),
			"content.xml",
			xml => xml.replace('office:version="1.3"', 'office:version="1.0"')
		)

		await expect(
			save(source, async e => {
				select(e, paragraphAt(e, 1) + 2)
				await e.editor.execute({ type: "list.bullet" })
			})
		).rejects.toMatchObject({ reason: "list" })
	})
	it("inserting a picture the file already holds (a second session) saves", async () => {
		const insert = async (e: Editing): Promise<void> => {
			select(e, paragraphAt(e, 0) + 3)
			await e.editor.execute({ type: "image.insert", media: e.session.context.media.add(PNG), altText: "dots" } as never)
		}
		const first = await save({ body: "<text:p>One para</text:p>" }, insert)
		await expect(save(first, insert)).resolves.toBeInstanceOf(Uint8Array)
	})
	it("repeated format saves do not pile up unused automatic styles", async () => {
		let bytes = await save({ body: "<text:p>one two three</text:p>" }, async e => {
			const at = paragraphAt(e, 0) + 1
			select(e, at, at + 3)
			await e.editor.execute({ type: "format.bold" })
		})
		for (let round = 0; round < 6; round++) {
			bytes = await save(bytes, async e => {
				const at = paragraphAt(e, 0) + 1
				select(e, at, at + 3)
				await e.editor.execute({ type: "format.bold" })
			})
		}
		const xml = await zipPartText(bytes)
		const defined = [...xml.matchAll(/<style:style style:name="([^"]+)"/gu)].map(m => m[1])
		const used = defined.filter(name => xml.includes(`text:style-name="${name}"`))
		expect(defined.length - used.length).toBeLessThanOrEqual(1)
	})
	it("Enter in a list item that restarts its numbering saves", async () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const bytes = await save(
			{
				automatic: LS,
				body: '<text:list text:style-name="L1"><text:list-item><text:p>one</text:p></text:list-item><text:list-item text:start-value="7"><text:p>seven</text:p></text:list-item><text:list-item><text:p>eight</text:p></text:list-item></text:list>'
			},
			e => {
				select(e, paragraphAt(e, 1) + 4)

				const split = splitParagraph(e.session.state, e.session.formats)

				if (split !== null) e.session.dispatch(split)
			}
		)
		expect(await zipPartText(bytes)).toMatch(/<text:list-item text:start-value="7"><text:p>sev<\/text:p>/u)
	})
	describe("the second list of a list style, which starts anew by itself", () => {
		const level = (n: number, start: string) =>
			`<text:list-level-style-number text:level="${n}" style:num-format="1" style:num-suffix="."${start}><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="${n * 1.27}cm"/></style:list-level-properties></text:list-level-style-number>`
		const style = (start = "") => `<text:list-style style:name="L1">${level(1, start)}${level(2, start)}</text:list-style>`
		const list = (items: string) => `<text:list text:style-name="L1">${items}</text:list>`
		const item = (text: string, inner = "") => `<text:list-item><text:p>${text}</text:p>${inner}</text:list-item>`
		const nested = (name: string) =>
			list(item(`${name} one`, `<text:list>${item(`${name} one one`)}${item(`${name} one two`)}</text:list>`) + item(`${name} two`))
		const flat = (name: string) => list(item(`${name} one`) + item(`${name} two`))
		const enter = (paragraph: number) => (e: Editing) => {
			select(e, paragraphAt(e, paragraph) + 4)

			const split = splitParagraph(e.session.state, e.session.formats)

			if (split === null) throw new Error("no split")

			e.session.dispatch(split)
		}
		const indent = (paragraph: number) => async (e: Editing) => {
			select(e, paragraphAt(e, paragraph) + 2)
			expect(await e.editor.execute({ type: "list.indent" })).toBe(true)
		}
		const lists = (make: (name: string) => string) => `${make("a")}<text:p>between</text:p>${make("b")}`

		it.each([
			["Enter in level 1", nested, enter(5)],
			["Enter in level 2", nested, enter(6)],
			["indent at level 1", nested, indent(8)],
			["indent in a flat list", flat, indent(4)]
		])("%s saves without a start value", async (_name, make, edit) => {
			for (const start of ["", ' text:start-value="5"'])
				expect(await zipPartText(await save({ automatic: style(start), body: lists(make) }, edit))).not.toMatch(
					/<text:list-item[^>]*text:start-value/u
				)
		})
		it("a list whose own start value is another one keeps it", async () => {
			const body = `${nested("a")}<text:p>between</text:p>${nested("b").replace("<text:list-item>", '<text:list-item text:start-value="7">')}`
			const written = await zipPartText(await save({ automatic: style(), body }, enter(5)))

			expect(written).toContain('<text:list-item text:start-value="7"><text:p>b o</text:p>')
			expect(written.match(/<text:list-item[^>]*text:start-value/gu)).toHaveLength(1)
		})
	})
	it("deleting the paragraph that holds a bookmark's start saves", async () => {
		const bytes = await save(
			{
				body: '<text:p>Alpha <text:bookmark-start text:name="bm"/>start</text:p><text:p>Middle para</text:p><text:p>end<text:bookmark-end text:name="bm"/> omega</text:p><text:p>see <text:bookmark-ref text:reference-format="page" text:ref-name="bm">1</text:bookmark-ref></text:p>'
			},
			e => {
				const at = paragraphAt(e, 0)

				e.session.dispatch(e.session.state.tr.delete(at, paragraphAt(e, 1)))
			}
		)
		expect(await zipPartText(bytes)).not.toContain("Alpha")
	})
	it("inserting a row below a row a cell spans into saves", async () => {
		const bytes = await save(
			{
				body:
					'<text:p>Before</text:p><table:table table:name="T"><table:table-column table:number-columns-repeated="2"/>' +
					'<table:table-row><table:table-cell table:number-rows-spanned="2" office:value-type="string"><text:p>span</text:p></table:table-cell><table:table-cell><text:p>b1</text:p></table:table-cell></table:table-row>' +
					"<table:table-row><table:covered-table-cell/><table:table-cell><text:p>b2</text:p></table:table-cell></table:table-row>" +
					"<table:table-row><table:table-cell><text:p>a3</text:p></table:table-cell><table:table-cell><text:p>b3</text:p></table:table-cell></table:table-row></table:table>"
			},
			async e => {
				select(e, paragraphAt(e, 1) + 1)
				await e.editor.execute({ type: "table.row.insertBelow" })
			}
		)
		expect((await zipPartText(bytes)).match(/<table:table-row/gu)?.length).toBe(4)
	})
	it("adding a comment saves it as an annotation", async () => {
		const bytes = await save({ body: "<text:p>Plain para words</text:p>" }, async e => {
			const at = paragraphAt(e, 0) + 1

			select(e, at, at + 5)
			await e.editor.execute({ type: "comment.add", text: 'Note <&> "q"' } as never)
		})
		expect(await zipPartText(bytes)).toMatch(
			/<office:annotation [^>]*>.*Note &lt;&amp;&gt; "q".*<\/office:annotation>Plain<office:annotation-end/u
		)
	})
	it("the translation reports the text properties it does not hold (an overline, East Asian bold apart from Latin)", async () => {
		const reasons = async (properties: string): Promise<number | undefined> =>
			(
				await translated({
					automatic: `<style:style style:name="T1" style:family="text"><style:text-properties ${properties}/></style:style>`,
					body: '<text:p>Start <text:span text:style-name="T1">span</text:span></text:p>'
				})
			).lossy.get("untranslatedText")

		expect(await reasons('style:text-overline-style="solid"')).toBe(1)
		expect(await reasons('style:font-weight-asian="bold"')).toBe(1)
		expect(await reasons('fo:font-weight="bold" style:font-weight-asian="bold" fo:hyphenate="false"')).toBeUndefined()
	})
	describe("formatting the middle of a span keeps its untranslated properties on it and on the text after it", () => {
		const OVERLINE = 'style:text-overline-style="solid" style:text-overline-width="auto" style:text-overline-color="font-color"'
		const ASIAN = 'style:font-size-asian="20pt"'
		const bold = async (e: Editing, from: number, to: number): Promise<void> => {
			select(e, paragraphAt(e, 0) + 1 + from, paragraphAt(e, 0) + 1 + to)
			await e.editor.execute({ type: "format.bold" })
		}
		// The properties of the span around each piece of text saved.
		const pieces = async (properties: string, text: string, edit: (e: Editing) => Promise<void>): Promise<[string, string][]> => {
			const xml = await zipPartText(
				await save(
					{
						automatic: `<style:style style:name="T1" style:family="text"><style:text-properties ${properties}/></style:style>`,
						body: `<text:p>a ${`<text:span text:style-name="T1">${text}</text:span>`} x</text:p>`
					},
					edit
				)
			)

			return [...xml.matchAll(/<text:span text:style-name="([^"]*)">([^<]*)<\/text:span>/gu)].map(([, name = "", value = ""]) => [
				value,
				new RegExp(`<style:style style:name="${name}"[^>]*><style:text-properties([^>]*)/>`, "u").exec(xml)?.[1] ?? ""
			])
		}

		it.each([
			["an overline", OVERLINE, "overlined words"],
			["an East Asian size", ASIAN, "漢字かな漢字"]
		])("%s", async (_name, properties, text) => {
			const saved = await pieces(properties, text, e => bold(e, 4, 6))

			expect(saved.map(([value]) => value)).toEqual([text.slice(0, 2), text.slice(2, 4), text.slice(4)])

			for (const [value, style] of saved) {
				expect(style).toContain(properties.split(" ")[0])
				expect(style.includes("fo:font-weight")).toBe(value === text.slice(2, 4))
			}
		})

		it.each([
			["typed before", async (e: Editing) => typeAt(0, 0, "ZZ")(e), "ov", "er", "lined words"],
			["typed after it in the span", async (e: Editing) => typeAt(0, 12, "ZZ")(e), "ov", "er", "words"],
			[
				"typed before and after",
				async (e: Editing) => {
					typeAt(0, 18, "YY")(e)
					typeAt(0, 0, "ZZ")(e)
				},
				"ov",
				"er",
				"lined words"
			],
			[
				"deleted after",
				async (e: Editing) => {
					const at = paragraphAt(e, 0) + 1

					e.session.dispatch(e.session.state.tr.delete(at + 11, at + 17))
				},
				"ov",
				"er",
				"lined"
			]
		])("with text %s", async (_name, also, first, middle, last) => {
			const saved = await pieces(OVERLINE, "overlined words", async e => {
				await bold(e, 4, 6)
				await also(e)
			})
			const overlined = saved.filter(([, style]) => style.includes("overline-style")).map(([value]) => value)

			expect(overlined[0]).toBe(first)
			expect(overlined[1]).toBe(middle)
			expect(overlined.join("")).toContain(last)
		})
	})
	it("striking text through in a paragraph whose style states no line's type (LibreOffice's form of none) shows", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:text-line-through-style="none" style:text-line-through-type="none"/></style:style>',
				body: '<text:p text:style-name="P1">Start end</text:p>'
			},
			async e => {
				select(e, paragraphAt(e, 0) + 1, paragraphAt(e, 0) + 6)
				expect(await e.editor.execute({ type: "format.strike" })).toBe(true)
			}
		)

		expect(await zipPartText(bytes)).toContain('style:text-line-through-style="solid" style:text-line-through-type="single"')
	})
	it("bolding writes the East Asian weight too (ECMA-376 Part 1 §17.3.2.1: w:b is not complex-script only)", async () => {
		const bytes = await save({ body: "<text:p>Start 漢字かな end</text:p>" }, async e => {
			const at = paragraphAt(e, 0) + 1

			select(e, at + 6, at + 10)
			await e.editor.execute({ type: "format.bold" })
		})
		expect(await zipPartText(bytes)).toMatch(/<style:text-properties[^>]*fo:font-weight="bold"[^>]*style:font-weight-asian="bold"/u)
	})
	describe("a paragraph after a list whose second half goes on with the list's numbering", () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const continues =
			(paragraph: number, split: number, typed?: string) =>
			async (e: Editing): Promise<void> => {
				if (typed !== undefined) typeAt(paragraph, 10, typed)(e)

				select(e, paragraphAt(e, paragraph) + 1 + split)

				const tr = splitParagraph(e.session.state, e.session.formats)

				if (tr === null) throw new Error("no split")

				e.session.dispatch(tr)
				typeAt(paragraph + 1, 0, "more ")(e)
				select(e, paragraphAt(e, paragraph + 1) + 2)
				expect(await e.editor.execute({ type: "list.numbered" })).toBe(true)
				expect(await e.editor.execute({ type: "list.continue" } as never)).toBe(true)
			}
		const NUMBERED = `<text:list text:style-name="L1">${["one", "two"].map(x => `<text:list-item><text:p>${x}</text:p></text:list-item>`).join("")}</text:list>`
		const continued = async (split: number, typed?: string): Promise<string> =>
			zipPartText(await save({ automatic: LS, body: `${NUMBERED}<text:p>alpha beta</text:p>` }, continues(2, split, typed)))

		it("split in the middle", async () => {
			expect(await continued(6)).toMatch(
				/<text:list [^>]*text:continue-numbering="true"[^>]*><text:list-item><text:p[^>]*>more beta<\/text:p>/u
			)
		})
		it("typed in, then Enter at its end", async () => {
			expect(await continued(11, "s")).toMatch(
				/<text:list [^>]*text:continue-numbering="true"[^>]*><text:list-item><text:p[^>]*>more <\/text:p>|<text:list [^>]*text:continue-numbering="true"[^>]*><text:list-item><text:p[^>]*>more<text:s\/><\/text:p>/u
			)
		})
		// text:continue-list is ODF 1.2's: the list before the bullets has no name to go on from here.
		it("split in the middle after a bullet list, in an ODF 1.1 document: refused, saying so", async () => {
			const bullets =
				'<text:list-style style:name="L2"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>'
			const parts = unzipSync(
				odtBytes({
					styles: STYLES,
					automatic: LS + bullets,
					body: `${NUMBERED}<text:list text:style-name="L2"><text:list-item><text:p>dot</text:p></text:list-item></text:list><text:p>alpha beta</text:p>`
				})
			)

			parts["content.xml"] = strToU8(
				strFromU8(parts["content.xml"] ?? new Uint8Array()).replace('office:version="1.3"', 'office:version="1.1"')
			)
			await expect(save(zipSync(parts), continues(3, 6))).rejects.toThrow(/in an ODF 1\.0 or 1\.1 document/u)
		})
	})
	it("a new document's first new font is declared before its automatic styles (ODF 1.3 Part 3 §3.1.3.2)", async () => {
		const xml = await zipPartText(
			await save(await blankOdt({ locale: "en-GB" }), async e => {
				typeAt(0, 0, "Georgia")(e)

				const at = paragraphAt(e, 0) + 1

				select(e, at, at + 7)
				expect(await e.editor.execute({ type: "font.family", family: "Georgia" } as never)).toBe(true)
			})
		)

		expect(xml).toMatch(
			/<office:font-face-decls><style:font-face [^>]*svg:font-family="Georgia"[^>]*\/><\/office:font-face-decls><office:automatic-styles>/u
		)
	})
	it("splitting an overlined span keeps the overline on both halves", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-color="font-color"/></style:style>',
				body: '<text:p>Hello <text:span text:style-name="T1">overlined words</text:span> end</text:p>'
			},
			e => {
				select(e, paragraphAt(e, 0) + 1 + 15)

				const split = splitParagraph(e.session.state, e.session.formats)

				if (split !== null) e.session.dispatch(split)
			}
		)
		const xml = await zipPartText(bytes)

		expect(xml).toContain('<text:span text:style-name="T1">overlined</text:span>')
		expect(xml).toContain('<text:span text:style-name="T1"><text:s/>words</text:span>')
	})
	it("joining a paragraph to the one before keeps its overlined span", async () => {
		const bytes = await save(
			{
				automatic:
					'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-color="font-color"/></style:style>',
				body: '<text:p>First</text:p><text:p>Second <text:span text:style-name="T1">overlined</text:span></text:p>'
			},
			e => {
				const end = paragraphAt(e, 0) + 1 + 5

				e.session.dispatch(e.session.state.tr.delete(end, paragraphAt(e, 1) + 1))
			}
		)

		expect(await zipPartText(bytes)).toContain('<text:p>FirstSecond <text:span text:style-name="T1">overlined</text:span></text:p>')
	})
	describe("deleting text the same as a span's beside it keeps each span on its own characters", () => {
		const OVERLINE =
			'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-color="font-color"/></style:style>'
		const deleting = async (automatic: string, body: string, from: number, to: number): Promise<string> =>
			zipPartText(
				await save({ automatic, body }, e => {
					const at = paragraphAt(e, 0) + 1

					e.session.dispatch(e.session.state.tr.delete(at + from, at + to))
				})
			)

		it("the plain copy before the span", async () => {
			expect(await deleting(OVERLINE, '<text:p>xyz<text:span text:style-name="T1">xyz</text:span></text:p>', 0, 3)).toContain(
				'<text:p><text:span text:style-name="T1">xyz</text:span></text:p>'
			)
		})
		it("the plain copy after the span", async () => {
			expect(await deleting(OVERLINE, '<text:p><text:span text:style-name="T1">xyz</text:span>xyz</text:p>', 3, 6)).toContain(
				'<text:p><text:span text:style-name="T1">xyz</text:span></text:p>'
			)
		})
		it("the span before a plain copy", async () => {
			expect(await deleting(OVERLINE, '<text:p><text:span text:style-name="T1">xyz</text:span>xyz</text:p>', 0, 3)).toContain(
				"<text:p>xyz</text:p>"
			)
		})
		it("the plain copy before a span in the middle", async () => {
			expect(await deleting(OVERLINE, '<text:p>xyz<text:span text:style-name="T1">xyz</text:span>xyz</text:p>', 0, 3)).toContain(
				'<text:p><text:span text:style-name="T1">xyz</text:span>xyz</text:p>'
			)
		})
		it("East Asian bold and size", async () => {
			expect(
				await deleting(
					'<style:style style:name="T2" style:family="text"><style:text-properties style:font-weight-asian="bold" style:font-size-asian="20pt"/></style:style>',
					'<text:p>漢字<text:span text:style-name="T2">漢字</text:span>かな</text:p>',
					0,
					2
				)
			).toContain('<text:p><text:span text:style-name="T2">漢字</text:span>かな</text:p>')
		})
	})
	it("a split keeps the paragraph's xml:id on its first half and gives the second its own", async () => {
		const bytes = await save({ body: '<text:p xml:id="para7">First half second half</text:p>' }, e => {
			select(e, paragraphAt(e, 0) + 1 + 10)

			const split = splitParagraph(e.session.state, e.session.formats)

			if (split !== null) e.session.dispatch(split)
		})
		const xml = await zipPartText(bytes)
		const ids = [...xml.matchAll(/<text:p [^>]*xml:id="([^"]+)"/gu)].map(match => match[1])

		expect(xml).toMatch(/<text:p [^>]*xml:id="para7"[^>]*>First half<\/text:p>/u)
		expect(ids).toHaveLength(2)
		expect(new Set(ids).size).toBe(2)
	})
	it("an edited save drops the preview image of the first page it no longer shows (ODF 1.3 Part 2 §3.8)", async () => {
		const source = odtBytes({
			styles: STYLES,
			body: "<text:p>One para</text:p>",
			extra: [{ name: "Thumbnails/thumbnail.png", data: PNG }]
		})
		const bytes = await save(source, typeAt(0, 3, "X"))
		const archive = await ZipArchive.open(bytesSource(bytes))

		expect(archive.get("Thumbnails/thumbnail.png")).toBeUndefined()
		expect(await zipPartText(bytes, "META-INF/manifest.xml")).not.toContain("Thumbnails")
	})
	it("a second session's tracked change takes an id the first did not", async () => {
		// Typed with tracking on in the last paragraph the editor lets one type in.
		const track = (e: Editing): void => {
			let at = -1

			e.session.state.doc.descendants((node, pos) => {
				if (node.isTextblock && node.textContent.startsWith("Para")) at = pos

				return true
			})
			e.session.context.identity.author = "Filen"
			e.session.context.review.tracking = true
			e.session.dispatch(e.session.state.tr.insertText("Z", at + 3))
			e.session.context.review.tracking = false
		}
		const first = await save({ body: "<text:p>Para one</text:p><text:p>Para two</text:p>" }, track)
		const xml = await zipPartText(await save(first, track))
		const ids = [...xml.matchAll(/<text:changed-region [^>]*xml:id="([^"]+)"/gu)].map(match => match[1])

		expect(ids.length).toBeGreaterThanOrEqual(2)
		expect(new Set(ids).size).toBe(ids.length)
	})
	it("the proof refuses a written file that is not well-formed (XML 1.0 §2.4) however leniently it reads", async () => {
		const e = await editOdt(odtBytes({ styles: STYLES, body: "<text:p>Code</text:p>" }))

		typeAt(0, 4, " more")(e)

		const edits = await odtEditsOf(e)
		const written = (await writeOdt(e.source, edits)).bytes
		const broken = await rezip(written, "content.xml", xml => xml.replace("more", "m]]>ore"))
		const proved = await proveOdtWritten(e.source, edits, broken)

		expect(proved.span).toBe(false)
		expect(proved.whole).not.toBe("done")
	})
	it("the whole proof refuses a written file whose manifest leaves out a picture it holds (Part 2 §3.2)", async () => {
		const e = await editOdt(odtBytes({ styles: STYLES, body: "<text:p>One para</text:p>" }))

		select(e, paragraphAt(e, 0) + 3)
		await e.editor.execute({ type: "image.insert", media: e.session.context.media.add(PNG), altText: "dots" } as never)

		const edits = await odtEditsOf(e)
		const written = (await writeOdt(e.source, edits)).bytes
		const unlisted = await rezip(written, "META-INF/manifest.xml", xml =>
			xml.replace(/<manifest:file-entry manifest:full-path="Pictures[^>]*\/>/u, "")
		)

		expect((await proveOdtWritten(e.source, edits, written)).whole).toBe("done")
		expect((await proveOdtWritten(e.source, edits, unlisted)).whole).toContain("manifest")
	})
	describe("a paragraph with a double border whose lines another one has the other way round", () => {
		const RULED =
			'<style:style style:name="Other" style:family="table-cell"><style:table-cell-properties fo:border="2.6pt double #ff0000" style:border-line-width="0.0069in 0.0138in 0.0154in"/></style:style><style:style style:name="Ruled" style:family="paragraph"><style:paragraph-properties fo:border="2.6pt double #ff0000" style:border-line-width="0.0154in 0.0138in 0.0069in"/></style:style>'
		const TABLE =
			'<table:table table:name="T"><table:table-column/><table:table-row><table:table-cell><text:p>Cell</text:p></table:table-cell></table:table-row></table:table>'
		// The line widths of each paragraph of the saved body, as its style states them.
		const lines = async (bytes: Uint8Array): Promise<string[]> => {
			const content = await zipPartText(bytes)
			const styles = new Map(
				[...content.matchAll(/<style:style style:name="([^"]+)" style:family="paragraph".*?<\/style:style>/gsu)].map(match => [
					match[1],
					/border-line-width(?:-top)?="([^"]*)"/u.exec(match[0])?.[1] ?? ""
				])
			)

			return [...content.replace(/<table:table .*?<\/table:table>/gsu, "").matchAll(/<text:p(?: text:style-name="([^"]*)")?/gu)].map(
				match => styles.get(match[1] ?? "") ?? ""
			)
		}
		const WIDTHS = "0.0154in 0.0138in 0.0069in"

		it("a table inserted at its start, after another one, gives the paragraph between them its border", async () => {
			const bytes = await save({ automatic: RULED, body: `${TABLE}<text:p text:style-name="Ruled">Ruled</text:p>` }, async e => {
				select(e, paragraphAt(e, 0, { intoTables: false }) + 1)
				expect(await e.editor.execute({ type: "table.insert", rows: 2, cols: 2 })).toBe(true)
			})

			expect(await lines(bytes)).toEqual([WIDTHS, WIDTHS])
			expect(await zipPartText(bytes)).toContain('<text:p text:style-name="Ruled">Ruled</text:p>')
			expect((await editOdt(bytes)).locked).toBe(0)
		})

		it.each([
			["Enter at its start", 0, false],
			["Enter at its end", 5, false],
			["a page break in it", 2, true]
		])("%s gives the new paragraph its border", async (_name, offset, page) => {
			const bytes = await save(
				{ automatic: RULED, body: '<text:p>One</text:p><text:p text:style-name="Ruled">Ruled</text:p>' },
				async e => {
					select(e, paragraphAt(e, 1) + 1 + offset)

					if (page) expect(await e.editor.execute({ type: "insert.pageBreak" })).toBe(true)
					else e.session.dispatch(splitParagraph(e.session.state, e.session.formats) as Transaction)
				}
			)

			expect(await lines(bytes)).toEqual(["", WIDTHS, WIDTHS])
		})
	})
	it("the span proof checks styles.xml was copied rather than assuming it", async () => {
		const e = await editOdt(odtBytes({ styles: STYLES, body: "<text:p>One para</text:p><text:p>Two para</text:p>" }))

		typeAt(0, 1, "Z")(e)

		const edits = await odtEditsOf(e)
		const written = (await writeOdt(e.source, edits)).bytes
		const mutated = await rezip(written, "styles.xml", xml => xml.replace('fo:margin-left="2cm"', 'fo:margin-left="7cm"'))

		expect((await proveOdtWritten(e.source, edits, written)).span).toBe(true)
		expect((await proveOdtWritten(e.source, edits, mutated)).span).toBe(false)
	})
})

async function rezip(bytes: Uint8Array, name: string, change: (text: string) => string): Promise<Uint8Array> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const entries = []

	for (const entry of archive.entries) {
		const data = await archive.read(entry)

		entries.push({
			name: entry.name,
			data: entry.name === name ? encodeUtf8(change(decodeUtf8(data))) : data,
			method: entry.method === 0 ? (0 as const) : (8 as const)
		})
	}

	return buildZip(entries)
}

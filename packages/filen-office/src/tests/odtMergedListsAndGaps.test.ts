import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { joinBackward } from "../core/docx/paged/keys"
import { writeOdt } from "../core/odt/write/writer"
import { pageLines } from "./layoutFixtures"
import { odtBytes, odtLayout } from "./odtFixtures"
import { editOdt, odtEditsOf, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Edits of list items that end up like their neighbours, of nested items that each start at a number, and of what stands
// between a section of columns and a block that can only be kept.

const STYLES =
	'<style:style style:name="Standard" style:family="paragraph"/>' +
	'<style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:parent-style-name="Standard" style:default-outline-level="1"/>' +
	'<style:style style:name="Chapter" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Two"/>'
const level = (n: number, format: string): string =>
	`<text:list-level-style-number text:level="${String(n)}" style:num-suffix="." style:num-format="${format}"/>`
const AUTOMATIC =
	`<text:list-style style:name="L1">${level(1, "1")}${level(2, "a")}${level(3, "i")}</text:list-style>` +
	'<style:style style:name="Ce" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="center"/></style:style>' +
	'<style:style style:name="Plain" style:family="section"><style:section-properties/></style:style>' +
	'<style:style style:name="Cols" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>' +
	'<style:style style:name="fr" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#00ff00"/></style:style>'
const MASTERS =
	'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm1"/>'
const p = (text: string, style = "Standard"): string => `<text:p text:style-name="${style}">${text}</text:p>`
const list = (...items: string[]): string => `<text:list text:style-name="L1">${items.join("")}</text:list>`
const item = (inner: string, start = ""): string => `<text:list-item${start}>${inner}</text:list-item>`
const section = (inner: string, style = "Plain", name = "S"): string =>
	`<text:section text:style-name="${style}" text:name="${name}">${inner}</text:section>`

const opened = (body: string): Promise<OdtEditing> => editOdt(odtBytes({ styles: STYLES, automatic: AUTOMATIC, masters: MASTERS, body }))

async function body(e: OdtEditing): Promise<string> {
	const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

	return content.slice(content.indexOf("<office:text>") + 13, content.indexOf("</office:text>"))
}

// Where the `nth` paragraph's text starts.
function start(e: OdtEditing, nth: number): number {
	const at: number[] = []

	e.session.state.doc.descendants((node, pos) => {
		if (node.type.name === "paragraph") at.push(pos + 1)
	})

	return at[nth] ?? -1
}

const select = (e: OdtEditing, from: number, to = from): boolean =>
	e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, from, to)))

describe("a list item made like the one after it, which holds a list", () => {
	const nested = (text: string, style?: string): string => item(p(text, style) + list(item(p("sub"))))

	it.each([
		["plain", (inner: string) => section(inner)],
		["of columns", (inner: string) => section(inner, "Cols")],
		["none", (inner: string) => inner]
	])("saves, in a section: %s", async (_name, around) => {
		const emptied = await opened(around(list(item(p("x")), nested(""))) + p("end"))

		emptied.session.dispatch(emptied.session.state.tr.delete(start(emptied, 0), start(emptied, 0) + 1))
		expect((await body(emptied)).match(/<text:list-item>/gu)).toHaveLength(3)

		const centred = await opened(around(list(item(p("")), nested("", "Ce"))) + p("end"))

		select(centred, start(centred, 0))
		expect(await centred.editor.execute({ type: "align.center" } as DocxEditorCommand)).toBe(true)
		expect(await body(centred)).toContain(">sub</text:p>")

		const headed = await opened(around(list(item(p("x")), nested("x", "Heading_20_1"))) + p("end"))

		select(headed, start(headed, 0))
		expect(await headed.editor.execute({ type: "style.set", style: "heading1" } as DocxEditorCommand)).toBe(true)
		expect(await body(headed)).toContain(">sub</text:p>")
	})
})

describe("a paragraph joined to the empty one before it in an item that starts at a number, in an item that does", () => {
	it.each([
		["in the body", (inner: string) => inner],
		["in a section", (inner: string) => section(inner)]
	])("saves the list otherwise as it was: %s", async (_name, around) => {
		const five = ' text:start-value="5"'
		const inner = (empty: string): string =>
			around(
				list(
					item(
						p("w5") + `<text:list>${item(p("w6") + `<text:list>${item(empty + p("w7"), five)}</text:list>`, five)}</text:list>`
					),
					item(p("w10") + `<text:list>${item(p("w11"))}</text:list>`)
				)
			) + p("end")
		const e = await opened(inner(p("")))
		const joined = joinBackward((select(e, start(e, 3)), e.session.state), e.session.formats)

		if (joined === null || joined === false) throw new Error("not joined")

		e.session.dispatch(joined)
		const written = await body(e)
		const { layout } = await odtLayout(odtBytes({ styles: STYLES, automatic: AUTOMATIC, masters: MASTERS, body: written }))

		expect(written.match(/ text:start-value="5"/gu)).toHaveLength(1)
		// The empty paragraph and its number are gone, the one joined to it has none, as Word leaves it.
		expect(pageLines(layout, 0).map(line => line.text.replace(/\s+/gu, " ").trim())).toEqual([
			"1. w5",
			"e. w6",
			"w7",
			"2. w10",
			"a. w11",
			"end"
		])
	})
})

describe("what stands between a section of columns and a block kept as it is that names the page style in use, deleted", () => {
	const KEPT =
		'<text:p text:style-name="Chapter"><draw:g draw:name="G" text:anchor-type="paragraph" draw:style-name="fr"><draw:custom-shape draw:style-name="fr" svg:x="0cm" svg:y="0cm" svg:width="2cm" svg:height="1cm"><text:p>held</text:p><draw:enhanced-geometry draw:type="rectangle" svg:viewBox="0 0 21600 21600" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N"/></draw:custom-shape></draw:g>kept</text:p>'

	it.each([
		["by itself", KEPT],
		["in a section", section(KEPT, "Plain", "S2")],
		["in a list in a section", section(list(item(KEPT)), "Plain", "S2")]
	])("%s", async (_name, block) => {
		for (const last of ["", p("end")]) {
			const columns = section(p("chapter", "Chapter") + p("in columns"), "Cols", "S1")
			const e = await opened(columns + p("one") + p("two") + block + last)
			let [from, to] = [-1, -1]

			e.session.state.doc.descendants((node, pos) => {
				if (node.type.name !== "paragraph") return
				if (node.textContent === "one") from = pos
				if (node.textContent === "two") to = pos + node.nodeSize
			})

			expect(e.locked).toBeGreaterThan(0)
			expect(e.session.dispatch(e.session.state.tr.delete(from, to))).toBe(true)

			const written = await body(e)

			expect(written).toContain(">held</text:p>")
			expect(written).not.toContain(">one</text:p>")
			expect(written).toContain(">in columns</text:p>")
		}
	})
})

it("a list counts from its level's start after an item of an earlier one was given a number", async () => {
	const body =
		list(
			item(p("A") + `<text:list>${item(p("B"), ' text:start-value="5"')}${item(p("C"))}</text:list>`),
			item(p("D") + `<text:list>${item(p("E"))}${item(p("F"))}</text:list>`),
			item(p("G") + `<text:list>${item(p("H"))}</text:list>`)
		) + p("end")
	const { layout } = await odtLayout(odtBytes({ styles: STYLES, automatic: AUTOMATIC, masters: MASTERS, body }))

	// As LibreOffice numbers them.
	expect(pageLines(layout, 0).map(line => line.text.replace(/\s+/gu, " ").trim())).toEqual([
		"1. A",
		"e. B",
		"f. C",
		"2. D",
		"a. E",
		"b. F",
		"3. G",
		"a. H",
		"end"
	])
})

it("an item that was given a number states it again where it is put below another one", async () => {
	const five = ' text:start-value="5"'
	const e = await opened(
		list(
			item(p("A") + `<text:list>${item(p("B"), five)}${item(p("C"))}</text:list>`),
			item(p("D") + `<text:list>${item(p("E"))}</text:list>`)
		) + p("end")
	)
	const { doc } = e.session.state
	const [c, d] = [doc.child(2), doc.child(3)]
	const at = doc.child(0).nodeSize + doc.child(1).nodeSize

	expect([c.textContent, d.textContent]).toEqual(["C", "D"])
	expect(e.session.dispatch(e.session.state.tr.replaceWith(at, at + c.nodeSize + d.nodeSize, [d, c]))).toBe(true)

	const written = await body(e)
	const { layout } = await odtLayout(odtBytes({ styles: STYLES, automatic: AUTOMATIC, masters: MASTERS, body: written }))

	// (E, of a list of its own before, counts on from it.)
	expect(pageLines(layout, 0).map(line => line.text.replace(/\s+/gu, " ").trim())).toEqual([
		"1. A",
		"e. B",
		"2. D",
		"e. C",
		"f. E",
		"end"
	])
})

describe("a table put before a paragraph of a section, that paragraph deleted", () => {
	// The body with the table standing for the paragraph `text`.
	const replaced = async (inner: string, text: string): Promise<string> => {
		const e = await opened(inner)
		const at = (): number => {
			let found = -1

			e.session.state.doc.descendants((node, pos) => {
				if (found < 0 && node.type.name === "paragraph" && node.textContent === text) found = pos
			})

			return found
		}

		select(e, at() + 1)
		expect(await e.editor.execute({ type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand)).toBe(true)
		e.session.dispatch(e.session.state.tr.delete(at(), at() + (e.session.state.doc.nodeAt(at())?.nodeSize ?? 0)))

		return (await body(e)).replace(/<table:table .*?<\/table:table>/gsu, "[table]")
	}
	const three = p("one") + p("two") + p("three")
	const goesOn = (...items: string[]): string => list(...items).replace('"L1"', '"L1" text:continue-numbering="true"')

	it.each([
		["the first of columns", section(three, "Cols"), "one", section(`[table]${p("two")}${p("three")}`, "Cols")],
		["the middle one", section(three, "Cols"), "two", section(`${p("one")}[table]${p("three")}`, "Cols")],
		["the first of a plain section", section(three), "one", section(`[table]${p("two")}${p("three")}`)],
		["the last of a plain section", section(three), "three", section(`${p("one")}${p("two")}[table]`)],
		[
			"the first of a section in another",
			section(p("zero") + section(three, "Plain", "In") + p("four"), "Cols"),
			"one",
			section(`${p("zero")}${section(`[table]${p("two")}${p("three")}`, "Plain", "In")}${p("four")}`, "Cols")
		],
		[
			"the first item of a list",
			section(list(item(p("one")), item(p("two"))) + p("three"), "Cols"),
			"one",
			section(`[table]${list(item(p("two")))}${p("three")}`, "Cols")
		],
		[
			"the first item of a list after a paragraph",
			section(p("zero") + list(item(p("one")), item(p("two"))), "Cols"),
			"one",
			section(`${p("zero")}[table]${list(item(p("two")))}`, "Cols")
		],
		[
			"an item among others",
			section(list(item(p("one")), item(p("two")), item(p("three")))),
			"two",
			section(`${list(item(p("one")))}[table]${goesOn(item(p("three")))}`)
		],
		[
			"the last item of a list",
			section(list(item(p("one")), item(p("two"))) + p("three"), "Cols"),
			"two",
			section(`${list(item(p("one")))}[table]${p("three")}`, "Cols")
		],
		[
			"an item below another",
			section(list(item(p("one") + list(item(p("two")), item(p("three")))), item(p("four"))), "Cols"),
			"three",
			section(`${list(item(`${p("one")}<text:list>${item(p("two"))}</text:list>`))}[table]${goesOn(item(p("four")))}`, "Cols")
		]
	])("saves in its section: %s", async (_name, inner, text, expected) => {
		expect(await replaced(p("before") + inner + p("after"), text)).toBe(p("before") + expected + p("after"))
	})

	it("saves the table alone, put among a list's items", async () => {
		const e = await opened(section(list(item(p("one")), item(p("two"))), "Cols") + p("after"))

		select(e, start(e, 1))
		expect(await e.editor.execute({ type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand)).toBe(true)
		expect((await body(e)).replace(/<table:table .*?<\/table:table>/gsu, "[table]")).toMatch(
			/^<text:section [^>]*><text:list [^>]*><text:list-item>.*?>one<.*?<\/text:list>\[table\]<text:list [^>]*text:continue-numbering="true"[^>]*><text:list-item>.*?>two<.*?<\/text:section>/u
		)
	})

	it("saves a paragraph put for a table that began it", async () => {
		const cell =
			'<table:table table:name="Old"><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table>'
		const e = await opened(p("before") + section(cell + p("two") + p("three"), "Cols") + p("after"))
		const { doc } = e.session.state
		const at = doc.child(0).nodeSize

		e.session.dispatch(
			e.session.state.tr.replaceWith(
				at,
				at + doc.child(1).nodeSize,
				doc.child(2).type.create(null, e.session.state.schema.text("new"))
			)
		)

		expect(await body(e)).toMatch(
			/^<text:p[^>]*>before<\/text:p><text:section [^>]*><text:p[^>]*>new<\/text:p><text:p[^>]*>two<\/text:p>/u
		)
	})
})

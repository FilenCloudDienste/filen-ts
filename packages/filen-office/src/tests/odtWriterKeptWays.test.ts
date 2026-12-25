import { AllSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { joinBackward, splitParagraph } from "../core/docx/paged/keys"
import { writeOdt } from "../core/odt/write/writer"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, zipPartText } from "./odtWriteFixtures"

// Saves in which a step that writes more of an edit (a block written anew for its style's tab stops or space, a page break
// told to a block, a paragraph paired with one of the source's) comes to a block that can only be kept: the save is then
// made without that step, never refused for it.

const paragraph = (name: string, properties: string, parent = "Standard", more = ""): string =>
	`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${parent}"${more}><style:paragraph-properties ${properties.includes("<") ? `>${properties}</style:paragraph-properties>` : `${properties}/>`}</style:style>`
const stop = (position: string): string => `<style:tab-stops><style:tab-stop style:position="${position}"/></style:tab-stops>`
const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>' +
	'<style:style style:name="Standard" style:family="paragraph"/><style:style style:name="Body" style:family="paragraph" style:parent-style-name="Standard"/>' +
	paragraph("Stops", stop("8cm")) +
	paragraph("Wide", 'fo:margin-left="1cm"') +
	paragraph("Inner", stop("5cm"), "Wide") +
	paragraph("Sub", 'fo:margin-left="1cm"', "Stops") +
	paragraph("Plain", 'fo:text-align="center"', "Sub") +
	paragraph("Level", 'fo:margin-left="0cm"', "Sub") +
	paragraph("Flat", 'fo:text-align="center"', "Stops") +
	paragraph("Deep", 'fo:margin-left="1cm"', "Flat") +
	paragraph("Boxed", 'fo:border="0.5pt solid #000000" fo:padding="0.1cm" fo:widows="2"') +
	paragraph("Left", 'style:writing-mode="lr-tb"') +
	paragraph("Page", 'style:writing-mode="page"') +
	paragraph("Cell", 'fo:text-align="center"', "Left") +
	paragraph("Ends", 'fo:break-after="page"') +
	paragraph("Last", 'fo:text-align="center"', "Ends")
const LIST =
	'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.6cm" fo:margin-left="1.2cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
const AUTOMATIC =
	'<style:style style:name="Cols" style:family="section"><style:section-properties><style:columns fo:column-count="2"/></style:section-properties></style:style>' +
	paragraph("Padded", 'fo:padding="0.2cm" fo:orphans="0"', "Body") +
	paragraph("Celled", 'fo:text-align="end"', "Cell") +
	'<style:style style:name="Paged" style:family="table" style:master-page-name="Two"><style:table-properties style:width="6cm" table:align="left"/></style:style>' +
	'<style:style style:name="Floating" style:family="graphic"><style:graphic-properties style:wrap="run-through"/></style:style>' +
	paragraph("Spaced", 'fo:margin-top="0.3cm"') +
	paragraph("Chapter", stop("3cm"), "Body", ' style:master-page-name="Two"') +
	paragraph("OwnStop", stop("3cm"), "Body") +
	paragraph("Narrow", 'fo:margin-left="0.5cm"', "Inner") +
	["0.1cm 0.2cm 0.3cm", "0.2cm 0.1cm 0.3cm"]
		.map((widths, k) => paragraph(`Double${String(k)}`, `fo:border="0.6cm double #ff0000" style:border-line-width="${widths}"`))
		.join("") +
	LIST +
	LIST.replace("L1", "L2") +
	paragraph("Numbered", 'style:page-number="5"', "Standard", ' style:master-page-name="Standard"') +
	paragraph("Third", "", "Standard", ' style:master-page-name="Three"') +
	paragraph("Named", "", "Standard", ' style:master-page-name="Standard"') +
	paragraph("Other", "", "Standard", ' style:master-page-name="Two"')
const tableStyle = (properties: string): string =>
	`<style:style style:name="T" style:family="table"><style:table-properties style:width="6cm" table:align="left" ${properties}/></style:style>`
const p = (text: string, style = "Standard"): string => `<text:p text:style-name="${style}">${text}</text:p>`
const table = (text: string): string =>
	`<table:table table:name="T" table:style-name="T"><table:table-column/><table:table-row><table:table-cell>${p(text)}</table:table-cell></table:table-row></table:table>`
const columns = (inner: string): string => `<text:section text:style-name="Cols" text:name="S">${inner}</text:section>`
const contents = (...entries: string[]): string =>
	`<text:table-of-content text:name="C"><text:table-of-content-source text:outline-level="2"/><text:index-body>${entries.map(entry => p(entry)).join("")}</text:index-body></text:table-of-content>`

const listed = (inner: string): string => `<text:list text:style-name="L1"><text:list-item>${inner}</text:list-item></text:list>`

// A command (or a key) at the start of a text, what is typed in it, or what stands from there up to another copied (or cut)
// and pasted before a third, or deleted.
type Step = readonly [
	text: string,
	command:
		| DocxEditorCommand
		| string
		| typeof BACKSPACE
		| typeof ENTER
		| { readonly upTo: string; readonly before: string; readonly cut?: true }
		| { readonly deletedTo: string }
]

const BACKSPACE = { key: "Backspace" } as const
const ENTER = { key: "Enter" } as const
const BREAK = { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand
const MASTERS =
	'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm2"/><style:master-page style:name="Three" style:page-layout-name="pm1"/>'

const layout = (name: string, width: string): string =>
	`<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="${width}" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/></style:page-layout>`

const saved = async (body: string, steps: readonly Step[], tableProperties = ""): Promise<string> =>
	zipPartText(await savedBytes(body, steps, tableProperties))

async function savedBytes(body: string, steps: readonly Step[], tableProperties = "", header = ""): Promise<Uint8Array> {
	const e = await editOdt(
		odtBytes({
			styles: STYLES,
			automatic: AUTOMATIC + tableStyle(tableProperties),
			body,
			stylesAutomatic: layout("pm1", "21cm") + layout("pm2", "18cm") + (header === "" ? "" : tableStyle("") + LIST),
			masters: header.startsWith("<style:master-page")
				? header
				: header === ""
					? MASTERS
					: MASTERS.replace("/>", `><style:header>${header}</style:header></style:master-page>`)
		})
	)

	const placeOf = (text: string): number => {
		let from = -1

		e.session.state.doc.descendants((node, pos) => {
			if (from >= 0) return
			// "": the first empty paragraph.
			if (text === "" && node.type.name === "paragraph" && node.content.size === 0) from = pos + 1
			else if (text !== "" && node.isText && node.text?.startsWith(text) === true) from = pos
		})
		expect(from).toBeGreaterThan(0)

		return from
	}

	for (const [text, command] of steps) {
		const from = placeOf(text)

		if (typeof command === "string") {
			e.session.dispatch(e.session.state.tr.insertText(command, from + 1))

			continue
		}

		if ("deletedTo" in command) {
			// Whole paragraphs.
			e.session.dispatch(e.session.state.tr.delete(from - 1, placeOf(command.deletedTo) - 1))

			continue
		}

		if ("upTo" in command && command.cut === true) {
			// Whole paragraphs.
			const { content, size } = e.session.state.doc.slice(from - 1, placeOf(command.upTo) - 1)

			e.session.dispatch(e.session.state.tr.delete(from - 1, from - 1 + size))
			e.session.dispatch(e.session.state.tr.insert(placeOf(command.before) - 1, content))

			continue
		}

		if ("upTo" in command) {
			const slice = e.session.state.doc.slice(from, placeOf(command.upTo))

			const caret = e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, placeOf(command.before)))

			e.session.dispatch(caret.replaceSelection(slice))

			continue
		}

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, from)))

		if ("key" in command) {
			const pressed = (command.key === "Enter" ? splitParagraph : joinBackward)(e.session.state, e.session.formats)

			expect(pressed !== null && pressed !== false && e.session.dispatch(pressed)).toBe(true)

			continue
		}

		expect(await e.editor.execute(command)).toBeTruthy()
	}

	return (await writeOdt(e.source, await odtEditsOf(e))).bytes
}

describe("an ODT save past a block that is only kept", () => {
	const restyle = (styleId: string, definition: object): DocxEditorCommand =>
		({ type: "style.modify", styleId, definition }) as DocxEditorCommand

	it.each([
		["space before", { spaceBefore: 120 }],
		["space after", { spaceAfter: 160 }]
	])("a style given another %s, with a paragraph of it beside a table in a section of columns", async (_name, definition) => {
		for (const [margins, inner] of [
			['fo:margin-top="0.3cm"', p("above", "Spaced") + table("cell")],
			['fo:margin-bottom="0.3cm"', table("cell") + p("below", "Spaced")],
			['fo:margin-top="0.1cm" fo:margin-bottom="0.1cm"', p("above", "Spaced") + table("cell") + p("below", "Spaced")],
			['fo:margin-top="0.3cm"', p("above", "Spaced") + table("one") + p("between", "Spaced") + table("two")]
		] as const) {
			const body = p("one") + columns(inner) + p("end")

			const content = await saved(body, [["one", restyle("Standard", definition)]], margins)

			// (One written anew says the space it shows, which is what it showed.)
			expect(content.replaceAll(/ text:style-name="P\d+"/gu, ' text:style-name="Spaced"')).toContain(columns(inner))
		}
	})

	it("a style based on one with tab stops, a chapter of it with stops of its own after a table", async () => {
		const content = await saved(table("cell") + p("chapter<text:tab/>x", "Chapter") + p("end"), [
			["end", restyle("Body", { basedOn: "Stops" })]
		])

		expect(content).toContain('style:master-page-name="Two"')
		expect(content).toContain(p("chapter<text:tab/>x", "Chapter"))
	})

	it("a style based on one with tab stops, a paragraph of it with stops of its own in a section of columns", async () => {
		const inner = p("a<text:tab/>b", "OwnStop") + table("cell")

		expect(await saved(p("one") + columns(inner) + p("end"), [["one", restyle("Body", { basedOn: "Stops" })]])).toContain(
			columns(inner)
		)
	})

	// Their stops count from the indents the list gives them, which their style alone cannot say.
	const LOCKED = p("x<text:meta>odd</text:meta>", "Body")
	const inList = listed(p("a<text:tab/>b", "Body"))

	it.each([
		["a table", table("cell").replace(p("cell"), inList + LOCKED)],
		["a section of columns", columns(inList + table("cell"))],
		["a list item", listed(p("a<text:tab/>b", "Body") + LOCKED)]
	])("a style given tab stops, a list paragraph of it in %s that can only be kept", async (_name, source) => {
		expect(await saved(p("one") + source + p("end"), [["one", restyle("Body", { basedOn: "Stops" })]])).toContain(source)
	})

	it("a style given tab stops where a list can only be kept, and a section with its end pasted into another", async () => {
		const source = listed(p("a<text:tab/>b", "Body") + LOCKED)
		const body = p("start") + p("chapter", "Third") + p("one") + p("two") + p("numbered", "Numbered") + p("again", "Third") + p("more")
		const content = await saved(body + source, [
			["two", { upTo: "numbered", before: "one" }],
			["more", restyle("Body", { basedOn: "Stops" })]
		])

		expect(content).toContain(source)
		expect(content.replace(/<[^>]*>/gu, " ").replace(/ +/gu, " ")).toContain("start chapter two one two numbered again more")
	})

	it("a table with a page break after it deleted at the start of the document, a section of columns after it", async () => {
		const inner = p("a") + p("b")
		const content = await saved(
			table("cell") + columns(inner) + p("c") + p("d"),
			[["cell", { type: "table.delete" } as DocxEditorCommand]],
			'fo:break-after="page"'
		)

		expect(content).toContain(columns(inner))
		expect(content).not.toContain("<table:table ")
	})

	it("a table with a page break after it, the section starting after it split and set up anew", async () => {
		const content = await saved(
			table("cell") + p("two", "Other") + p("three") + p("four"),
			[
				["three", { type: "page.setup", orientation: "landscape", scope: "section" } as DocxEditorCommand],
				["three", BREAK],
				["four", { type: "page.setup", columns: { count: 2 }, scope: "section" } as DocxEditorCommand]
			],
			'fo:break-after="page"'
		)

		expect(content.replace(/<[^>]*>/gu, " ").replace(/ +/gu, " ")).toContain("cell two three four")
	})

	it("a list item's empty first paragraph joined with its next one, beside a section with a change of its own", async () => {
		const section = (inner: string): string => `<text:section text:name="Plain">${inner}</text:section>`

		for (const [before, after] of [
			["", ""],
			[p("before"), p("after")]
		] as const) {
			const content = await saved(before + listed(p("") + p("one")) + section(p("two") + p("three")) + after, [
				["one", BACKSPACE],
				["two", "x"]
			])

			expect(content).toContain(`${section(p("txwo") + p("three"))}${after}`)
			expect(content).toContain(">one</text:p>")
		}
	})

	it("a list item's empty first paragraph joined with its next one, in a section", async () => {
		const item = (inner: string): string => `<text:list-item>${inner}</text:list-item>`
		const list = (inner: string): string => `<text:list text:style-name="L1">${inner}</text:list>`
		const [zero, two] = [item(p("zero")), item(p("two"))]

		// Without a number: as the list's header, else as a later paragraph of the item before.
		for (const more of ["", p("more")])
			for (const [before, after] of [
				[item(p("") + p("one") + more) + two, `<text:list-header>${p("one")}${more}</text:list-header>${two}`],
				[zero + item(p("") + p("one") + more) + two, item(p("zero") + p("one") + more) + two]
			] as const) {
				const section = (inner: string): string =>
					`<text:section text:name="Plain">${p("start")}${list(inner)}${p("end")}</text:section>`

				expect(await saved(section(before), [["one", BACKSPACE]])).toContain(section(after))
			}
	})

	it("a style given tab stops beside its own, a later paragraph of an edited list item in it", async () => {
		const content = await saved(listed(p("one") + p("later", "Inner")) + p("end"), [
			["one", "x"],
			["end", restyle("Inner", { basedOn: "Stops" })]
		])

		expect(content).toContain(">oxne</text:p>")
		expect(content).toContain(">later</text:p>")
	})

	it("a style with tab stops given another indent, a paragraph of it with one of its own put behind a section break", async () => {
		const content = await saved(p("one") + p("two<text:tab/>x", "Narrow") + p("end"), [
			["end", restyle("Inner", { basedOn: null })],
			["two", BREAK]
		])

		// It counts from the paragraph's own indent, as before.
		expect(content).toMatch(
			/ style:master-page-name="Standard_[^>]*><style:paragraph-properties fo:margin-left="0\.5cm"><style:tab-stops><style:tab-stop style:position="5cm"\/>/u
		)
		expect(content).toContain("two<text:tab/>x</text:p>")
	})

	it("a paragraph with a double border put second in a table that breaks the page, another of the document's double lines as wide", async () => {
		const content = await saved(
			p("one", "Double1") + p("two") + table("cell").replace(p("cell"), p("cell", "Double0")) + p("end"),
			[["cell", ENTER]],
			'fo:break-before="page"'
		)

		expect(content).toMatch(/style:border-line-width-top="0\.1cm 0\.2cm 0\.3cm"/u)
	})

	it("an entry of a table of contents edited, and a section break put before the text after it", async () => {
		const body = p("start") + contents("One", "Two") + p("named", "Named") + p("other", "Other")
		const typed: Step = ["One", "x"]

		for (const steps of [
			[typed, ["named", BREAK]],
			[["named", BREAK], typed]
		] as const) {
			const content = await saved(body, steps)

			expect(content).toContain(">named</text:p>")
			expect(content).toContain(">other</text:p>")
		}
	})

	const styleOf = (markup: string, name: string): string =>
		new RegExp(`<style:style style:name="${name}" .*?</style:style>`, "su").exec(markup)?.[0] ?? ""
	const TABBED = "a<text:tab/>b"
	const ODD = "a<text:meta>odd</text:meta><text:tab/>b"
	const NUMBER = 'x<text:page-number text:select-page="current" style:num-format="i">1</text:page-number>'
	const REBASED = [
		["Standard", ["8cm"]],
		[null, ["8cm"]],
		// Those it is given show where they do, those it had where they did.
		["Inner", ["8cm", "141.75pt"]]
	] as const

	// Stops its style inherits, counted from its indent, are a paragraph's own (they are not its style's in the editor).
	it.each(REBASED)("a style with an indent based on %s, one with tab stops before, in a header", async (basedOn, stops) => {
		for (const wrap of [(inner: string) => inner, (inner: string) => table("cell").replace(p("cell"), inner), listed])
			for (const style of ["Sub", "Plain"]) {
				const header = wrap(p(TABBED, style))
				const styles = await zipPartText(
					await savedBytes(p("one"), [["one", restyle("Sub", { basedOn })]], "", header),
					"styles.xml"
				)

				if (wrap !== listed || basedOn !== "Inner") expect(styles).toContain(header)

				for (const at of stops) expect(styleOf(styles, "Sub")).toContain(`style:position="${at}"`)
			}
	})

	it.each(["Standard", null, "Inner"])("a style based on %s, a style of it with an indent in a header", async basedOn => {
		const header = p(TABBED, "Deep")
		const styles = await zipPartText(await savedBytes(p("one"), [["one", restyle("Flat", { basedOn })]], "", header), "styles.xml")

		expect(styles).toContain(header)
		expect(styleOf(styles, "Deep")).toContain('style:position="8cm"')
	})

	it.each(["Standard", null, "Inner"])("a style based on %s, a list paragraph of it in a header", async basedOn => {
		const styles = await zipPartText(
			await savedBytes(p("one"), [["one", restyle("Flat", { basedOn })]], "", listed(p(TABBED, "Flat"))),
			"styles.xml"
		)

		expect(styles).toContain(`>${TABBED}</text:p>`)
		expect(styles).toContain('style:position="8cm"')
	})

	it.each(REBASED)("a style with an indent based on %s, a paragraph of it that can only be kept", async (basedOn, stops) => {
		for (const style of ["Sub", "Plain"]) {
			const bytes = await savedBytes(p("one") + p(ODD, style) + p("level", "Level"), [["one", restyle("Sub", { basedOn })]])

			expect(await zipPartText(bytes)).toContain(p(ODD, style))

			const styles = await zipPartText(bytes, "styles.xml")

			for (const at of stops) expect(styleOf(styles, "Sub")).toContain(`style:position="${at}"`)

			// One of it that showed them where they are has those of the edit.
			expect(styleOf(styles, "Level").includes("<style:tab-stops/>")).toBe(basedOn !== "Inner")
		}
	})

	it("a style with an indent based on one without its tab stops, a new paragraph of it", async () => {
		const content = await saved(p("one") + p("two"), [
			["one", restyle("Sub", { basedOn: "Standard" })],
			["two", { type: "style.apply", styleId: "Sub" } as DocxEditorCommand]
		])

		expect(content).toMatch(/style:parent-style-name="Sub"[^>]*><style:paragraph-properties><style:tab-stops\/>/u)
	})

	it.each([
		["a table", (inner: string) => table("cell").replace(p("cell"), inner)],
		["a list", (inner: string) => listed(inner)],
		["a section", (inner: string) => columns(inner)],
		[
			"a footnote",
			(inner: string) =>
				p(
					`x<text:note text:id="n" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>${inner}</text:note-body></text:note>`
				).replace("x<", "edited<")
		],
		[
			"a text box",
			(inner: string) =>
				p(
					`edited<draw:frame text:anchor-type="as-char" svg:width="5cm"><draw:text-box fo:min-height="1cm">${inner}</draw:text-box></draw:frame>`
				)
		]
	])("a style with an indent based on another, a paragraph of it that can only be kept beside %s edited", async (name, wrap) => {
		const inner = wrap(p(TABBED, "Sub"))
		const edited = inner.includes("edited") ? inner : wrap(p("edited") + p(TABBED, "Sub"))

		for (const [basedOn] of REBASED) {
			const content = await saved(p("one") + p(NUMBER, "Sub") + edited, [
				["edited", "x"],
				["one", restyle("Sub", { basedOn })]
			])

			expect(content).toContain(p(NUMBER, "Sub"))
			// (A list gives one another indent, from which those the style has now count otherwise.)
			expect(content).toContain(name === "a list" && basedOn === "Inner" ? `>${TABBED}</text:p>` : p(TABBED, "Sub"))
			expect(content).toContain("exdited")
		}
	})

	it.each([
		["Cell", null],
		["Cell", "Page"],
		["Body", "Left"]
	])("a style %s based on %s, its paragraphs in a right-to-left table", async (styleId, basedOn) => {
		const inner = table("cell").replace(p("cell"), p("common", styleId) + p("own", styleId === "Cell" ? "Celled" : "OwnStop"))

		for (const header of ["", inner]) {
			const bytes = await savedBytes(p("one") + inner, [["one", restyle(styleId, { basedOn })]], 'style:writing-mode="rl-tb"', header)
			const read = await zipPartText(bytes)

			expect(read).toContain(">common</text:p>")
			expect(read).toContain(`style:writing-mode="${styleId === "Cell" ? "lr-tb" : "rl-tb"}"`)
		}
	})

	it("a style based on one with borders, a paragraph of it that says a padding alone", async () => {
		const content = await saved(p("one") + p("two", "Padded"), [["one", restyle("Body", { basedOn: "Boxed" })]])

		expect(content).toMatch(/fo:border-top="none"/u)
		expect(content).toMatch(/fo:widows="0"/u)
	})

	describe("a list in a section after a paragraph whose style breaks the page after it", () => {
		const section = (inner: string): string => `<text:section text:name="Plain">${inner}</text:section>`
		const item = (inner: string): string => `<text:list-item>${inner}</text:list-item>`
		const words = (content: string): string[] =>
			[...content.matchAll(/<text:p[^>]*?(?:\/>|>([^<]*)<\/text:p>)/gu)].map(match => match[1] ?? "")

		it.each([
			["continued", '<text:list text:style-name="L1" text:continue-numbering="true">'],
			["of no style", "<text:list>"]
		])("Enter at the start of its first item, %s", async (_name, open) => {
			const content = await saved(
				section(listed(p("one")) + p("q", "Ends") + `${open}${item(p("i1"))}${item(p("i2"))}</text:list>`),
				[["i1", ENTER]]
			)

			expect(words(content)).toEqual(["one", "q", "", "i1", "i2"])
			expect(content).toMatch(/<text:list-item><text:p [^>]*>i1<\/text:p><\/text:list-item><text:list-item><text:p [^>]*>i2</u)
		})

		it.each([
			["an item", item(p("i1")) + item(p("i2", "Last"))],
			["a later paragraph of an item", item(p("i1") + p("i2", "Last"))]
		])("a page break put before the paragraph after %s in it", async (_name, items) => {
			const list = `<text:list text:style-name="L1">${items}</text:list>`

			for (const [before, after] of [
				["", ""],
				[p("before"), p("after")]
			] as const) {
				const content = await saved(before + section(list + p("cc")) + after, [
					["cc", { type: "insert.pageBreak" } as DocxEditorCommand]
				])

				expect(content).toContain(list)
				expect(words(content).filter(word => word !== "")).toEqual([
					...(before === "" ? [] : ["before"]),
					"i1",
					"i2",
					"cc",
					...(after === "" ? [] : ["after"])
				])
			}
		})
	})

	it("a section joined to the next one, which starts at a table the editor shows approximated", async () => {
		const shape = '<draw:rect svg:x="1cm" svg:width="1cm" svg:height="1cm"/>'
		const odd = p(`<draw:g draw:style-name="Floating" text:anchor-type="paragraph">${shape}${shape}</draw:g>odd`)
		const paged = table("cell").replace(p("cell"), odd).replace('table:style-name="T"', 'table:style-name="Paged"')
		const content = await saved(p("start") + paged + p("end"), [["start", { type: "section.deleteBreak" } as DocxEditorCommand]])

		expect(content).toContain(odd)
		expect(content).not.toContain('table:style-name="Paged"')
	})

	it("a section joined to a later one without a first page of its own", async () => {
		const region = (name: string, text: string): string => `<style:${name}>${p(text)}</style:${name}>`
		const page = (name: string, inner: string, next = ""): string =>
			`<style:master-page style:name="${name}" style:page-layout-name="pm1"${next}>${inner}</style:master-page>`
		const bytes = await savedBytes(
			p("one") + p("two", "Other") + p("three", "Third"),
			[["one", { type: "section.deleteBreak" } as DocxEditorCommand]],
			"",
			page("Standard", region("header", "First"), ' style:next-style-name="Two"') +
				page("Two", region("header", "Then")) +
				page("Three", region("footer", "Last"))
		)
		const content = await zipPartText(bytes)
		// (The mark of the paragraph the break ended goes with it.)
		expect(content).toContain(p("onetwo", "Other") + p("three", "Third"))
	})

	it("a paragraph with a double border moved, its page break its neighbour's, another of the document's lines as wide", async () => {
		const content = await saved(p("q", "Ends") + p("box", "Double1") + p("one") + p("two"), [
			["box", { type: "paragraph.move", direction: 1 } as DocxEditorCommand]
		])

		expect(content).toMatch(/>one<\/text:p><text:p text:style-name="(?:Double1|P\d+)">box</u)
		expect(content.match(/line-width(?:-top)?="0\.2cm 0\.1cm 0\.3cm"/gu)?.length ?? 0).toBeGreaterThan(0)
	})

	it("a list that goes on from another cut and pasted behind a list of another style", async () => {
		const again = '<text:list text:style-name="L1" text:continue-numbering="true"><text:list-item>'
		const content = await saved(
			listed(p("one")) +
				p("mid") +
				`${again}${p("two")}</text:list-item></text:list>` +
				p("gap") +
				listed(p("other")).replace("L1", "L2") +
				p("end"),
			[["two", { upTo: "gap", before: "end", cut: true }]]
		)

		expect(content).toMatch(/<text:list text:style-name="L1" xml:id="([^"]+)">.*>other<.*text:continue-list="\1"/su)
	})

	it("a page break put before the empty first item of a list that starts at a number", async () => {
		const items = `<text:list text:style-name="L1"><text:list-item text:start-value="5">${p("")}</text:list-item><text:list-item>${p("two")}</text:list-item></text:list>`
		const content = await saved(p("q", "Ends") + items, [["", { type: "insert.pageBreak" } as DocxEditorCommand]])

		expect(content.match(/text:start-value="5"/gu)).toHaveLength(1)
		expect(content).toContain(">two</text:p>")
	})

	it("a table put before the first paragraph of a table in another's first cell, after a paragraph that ends its page", async () => {
		const inner = table("cell").replaceAll('"T"', '"U"').replace('table:style-name="U"', 'table:style-name="T"')
		const content = await saved(p("q", "Ends") + table("outer").replace(p("outer"), inner + p("outer")) + p("end"), [
			["cell", { type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand]
		])
		const name = / text:style-name="([^"]+)">cell</u.exec(content)?.[1] ?? ""

		expect(styleOf(content, name)).toContain('fo:break-before="page"')
	})

	it("a page setup of a first page and what follows after a table, no empty paragraph added between them", async () => {
		const page = (name: string, next = ""): string =>
			`<style:master-page style:name="${name}" style:page-layout-name="pm1"${next}><style:header>${p(name)}</style:header></style:master-page>`
		const bytes = await savedBytes(
			table("cell") + p("named", "Named") + p("end"),
			[["end", { type: "page.setup", columns: { count: 2 }, scope: "section" } as DocxEditorCommand]],
			'fo:margin-bottom="0.4cm"',
			page("Standard", ' style:next-style-name="Two"') + page("Two")
		)

		expect(await zipPartText(bytes)).toMatch(/<\/table:table><text:p [^>]*>named<\/text:p><text:p [^>]*>end</u)
	})

	it.each([
		["in the section of the list after it", true],
		["before that section", false]
	])("a list deleted %s, which says it goes on", async (_name, within) => {
		const section = (inner: string): string => `<text:section text:name="Plain">${inner}</text:section>`
		const again = `<text:list text:style-name="L1" text:continue-numbering="true"><text:list-item>${p("again")}</text:list-item></text:list>`
		const other = listed(p("other")).replace("L1", "L2")
		const content = await saved(listed(p("first")) + p("mid") + (within ? section(other + again) : other + section(again)) + p("end"), [
			["other", { upTo: "again", before: "end", cut: true }]
		])

		// (Its number starts anew still.)
		expect(content.slice(0, content.indexOf(">again<"))).toMatch(/<text:list text:style-name="L1"><text:list-item><text:p [^>]*$/u)
	})

	const item = (inner: string): string => `<text:list-item>${inner}</text:list-item>`
	const words = (content: string): string[] =>
		[...content.slice(content.indexOf("<office:text")).matchAll(/<text:[ph]\b[^>]*?(?:\/>|>([^<]*)<\/text:[ph]>)/gu)].map(
			match => match[1] ?? ""
		)
	describe("a list that later ones say they go on from, all of it deleted", () => {
		const list = (id: string, ...texts: string[]): string =>
			`<text:list${id} text:style-name="L1">${texts.map(text => item(p(text))).join("")}</text:list>`
		const again = (from: string, text: string, id = ""): string => list(`${id} text:continue-list="${from}"`, text)
		const other = (markup: string): string => markup.replace('"L1"', '"L2"')

		it.each([
			["two after it", list(' xml:id="a"', "one") + p("mid") + again("a", "three") + p("gap") + again("a", "four"), "mid"],
			[
				"one in a table's cell and one after that",
				list(' xml:id="a"', "one") + table("cell").replace(p("cell"), again("a", "three")) + p("gap") + again("a", "four"),
				"three"
			],
			[
				"others between them, which go on from each other",
				list(' xml:id="a"', "one") +
					other(list(' xml:id="b"', "x")) +
					again("a", "three") +
					other(again("b", "y")) +
					again("a", "four") +
					other(again("b", "z")),
				"x"
			],
			["its two items", list(' xml:id="a"', "one", "two") + p("mid") + again("a", "three") + p("gap") + again("a", "four"), "mid"],
			[
				"itself going on from another",
				list(' xml:id="z"', "zero") +
					p("before") +
					again("z", "one", ' xml:id="a"') +
					p("mid") +
					again("a", "three", ' xml:id="c"') +
					p("gap") +
					again("a", "four"),
				"mid"
			]
		])("%s", async (_name, body, next) => {
			const content = await saved(body, [["one", { deletedTo: next }]])

			// (The read back counts as the editor does: writeOdt.)
			expect(words(content)).toEqual(words(`<office:text${body}`).filter(word => word !== "one" && word !== "two"))
		})
	})

	it("paragraphs moved from between two lists, the later of which a third goes on from", async () => {
		const list = (text: string, more = ""): string => `<text:list text:style-name="L1"${more}>${item(p(text))}</text:list>`
		const nested = (text: string): string =>
			item(`${p(text)}<text:list text:style-name="L2">${item(p(`${text}1`))}${item(p(`${text}2`))}</text:list>`)
		const bytes = odtBytes({
			styles: STYLES,
			automatic: AUTOMATIC,
			body: `<text:list text:style-name="L1">${item(p("a"))}${item(p("b"))}</text:list>${p("")}${list("c")}${p("")}${list("d", ' text:continue-numbering="true"')}${p("gap")}<text:list text:style-name="L1">${nested("e")}${nested("f")}</text:list>`
		})
		const e = await editOdt(bytes)
		const places: number[] = []

		e.session.state.doc.descendants((node, pos) => {
			if (node.type.name === "paragraph") places.push(pos + 1)
		})
		// From the empty paragraph before "d" to "e".
		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, places[4] ?? 0, places[7] ?? 0)))
		expect(await e.editor.execute({ type: "paragraph.move", direction: -1 })).toBe(true)

		const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

		expect(words(content)).toEqual(["a", "b", "", "", "d", "gap", "e", "c", "e1", "e2", "f", "f1", "f2"])
	})

	describe("text put in, or taken from, a paragraph that joined the empty one before it in its list item, in a section", () => {
		const typed: Step = ["one", "x"]
		const join: Step = ["one", BACKSPACE]

		it.each([
			["between others", item(p("zero")) + item(p("") + p("one") + p("more")) + item(p("two"))],
			["the first", item(p("") + p("one") + p("more")) + item(p("two"))],
			["the last", item(p("zero")) + item(p("") + p("one"))]
		])("%s", async (_name, items) => {
			const body = `<text:section text:name="Plain">${p("start")}<text:list text:style-name="L1">${items}</text:list>${p("end")}</text:section>`
			const expected = (one: string): string[] =>
				words(`<office:text${body}`)
					.filter(word => word !== "")
					.map(word => (word === "one" ? one : word))

			expect(words(await saved(body, [join, typed]))).toEqual(expected("oxne"))
			expect(words(await saved(body, [typed, ["ox", BACKSPACE]]))).toEqual(expected("oxne"))
		})
	})

	it("Enter in a paragraph of a list without numbers in a section", async () => {
		const body = `<text:section text:name="Plain"><text:list>${item(p("one"))}${item(p("two"))}</text:list></text:section>`

		for (const at of ["one", "two"]) {
			const content = await saved(body, [
				[at, ENTER],
				[at, "x"]
			])

			expect(words(content)).toEqual(at === "one" ? ["", "oxne", "two"] : ["one", "", "txwo"])
			expect(content.match(/<text:list-item>/gu)).toHaveLength(2)
		}
	})

	it("Enter in the middle of a list in a section", async () => {
		const body = (inner: string): string => `<text:section text:name="Plain">${p("start")}${inner}${p("end")}</text:section>`
		const list = `<text:list text:style-name="L1">${["one", "two", "three"].map(text => item(p(text))).join("")}</text:list>`

		expect(words(await saved(body(list), [["two", ENTER]]))).toEqual(["start", "one", "", "two", "three", "end"])
	})

	describe("a tracked deletion that can only be kept", () => {
		const changes = (deleted: string): string =>
			`<text:tracked-changes><text:changed-region text:id="d1"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info>${deleted}</text:deletion></text:changed-region></text:tracked-changes>`
		const mark = '<text:change text:change-id="d1"/>'

		it("holding a list item, Enter at the end and the start of the item before it", async () => {
			const list = (inner: string): string => `<text:list text:style-name="L1">${inner}</text:list>`
			const kept = item(p(mark))

			for (const [at, before] of [
				[4, item(p("one"))],
				[1, ""]
			] as const) {
				const e = await editOdt(
					odtBytes({
						styles: STYLES,
						automatic: AUTOMATIC,
						body: changes(list(item(p("two")))) + list(item(p("one")) + kept) + p("end")
					})
				)

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))

				const pressed = splitParagraph(e.session.state, e.session.formats)

				expect(pressed !== null && e.session.dispatch(pressed)).toBe(true)

				const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

				expect(content).toMatch(
					new RegExp(
						`${before}<text:list-item><text:p[^>]*/></text:list-item>${before === "" ? item(p("one")) : ""}${kept}</text:list>`,
						"u"
					)
				)
			}
		})

		it("between paragraphs, deleted with the paragraph end before it, or a paragraph moved past it", async () => {
			const body = changes(p("gone")) + p("one") + mark + p("two") + p("end")
			const joined = await editOdt(odtBytes({ styles: STYLES, automatic: AUTOMATIC, body }))
			const { state } = joined.session
			let at = -1

			state.doc.descendants((node, pos) => {
				if (node.isText && node.text === "two") at = pos
			})
			joined.session.dispatch(state.tr.delete(4, at))

			const content = await zipPartText((await writeOdt(joined.source, await odtEditsOf(joined))).bytes)

			expect(words(content)).toEqual(["onetwo", "end"])
			// Nor the record of it.
			expect(content).not.toMatch(/text:change(?:d-region)?[ >]/u)

			const moved = await saved(body, [["two", { type: "paragraph.move", direction: -1 } as DocxEditorCommand]])

			expect(moved.slice(moved.indexOf("</text:tracked-changes>"))).toMatch(
				/>one<.*>two<.*<text:change text:change-id="d1"\/>.*>end</su
			)
		})
	})

	describe("a paragraph naming the page style in use after a table, a first page of its own", () => {
		const page = (name: string, inner = "", next = ""): string =>
			`<style:master-page style:name="${name}" style:page-layout-name="pm1"${next}>${inner}</style:master-page>`
		const pages =
			page("Standard", "", ' style:next-style-name="Two"') + page("Two", `<style:header>${p("Book")}</style:header>`) + page("Three")
		const named = p("two", "Named")
		const edit = async (body: string, steps: readonly Step[]): Promise<string> =>
			zipPartText(await savedBytes(p("one", "Named") + p("intro") + table("cell") + body + p("end"), steps, "", pages))

		it.each([
			["typing", "x", 0],
			["Enter", ENTER, 1],
			["a number", { type: "list.numbered" }, 0],
			["its alignment", { type: "align.end" }, 0],
			["its style", { type: "style.apply", styleId: "Body" }, 0],
			["no formatting", { type: "format.clearAll" }, 0],
			["a table", { type: "table.insert", rows: 1, cols: 1 }, undefined],
			["a section break", BREAK, 1],
			["a page setup", { type: "page.setup", orientation: "landscape", scope: "section" }, 0]
		] as const)("%s", async (_name, command, added) => {
			const step: Step = ["two", command as Step[1]]

			for (const body of [named, listed(named), `<draw:rect text:anchor-type="page" svg:width="1cm" svg:height="1cm"/>${named}`]) {
				const content = await edit(body, [step])

				expect(content).toContain(command === "x" ? ">txwo<" : ">two<")
				// No paragraph between the table and it but those the edit puts there.
				if (added !== undefined) expect(words(content).filter(word => word === "")).toHaveLength(added)
			}
		})

		it.each([
			["the table", { type: "table.delete" }],
			["its only row", { type: "table.row.delete" }]
		])("%s before it deleted", async (_name, command) => {
			// The paragraph the editor shows the section end in stays.
			expect(words(await edit(named, [["cell", command as DocxEditorCommand]]))).toEqual(["one", "intro", "", "two", "end"])
		})

		it("it deleted, the paragraph the section before it ends in the last", async () => {
			const body = p("one", "Named") + p("intro") + table("cell") + named + p("end")
			const content = await zipPartText(await savedBytes(body.replace(p("end"), ""), [["two", "x"]], "", pages))

			expect(words(content)).toEqual(["one", "intro", "cell", "txwo"])

			const e = await editOdt(
				odtBytes({
					styles: STYLES,
					automatic: AUTOMATIC + tableStyle(""),
					body: body.replace(p("end"), ""),
					stylesAutomatic: layout("pm1", "21cm"),
					masters: pages
				})
			)
			const { doc } = e.session.state

			e.session.dispatch(e.session.state.tr.delete(doc.content.size - (doc.lastChild?.nodeSize ?? 0), doc.content.size))
			expect(words(await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes))).toEqual(["one", "intro", "cell", ""])
		})

		it("a table before it with a bookmark deleted, another before that", async () => {
			const marked = table("gone").replace(">gone<", '><text:bookmark text:name="Here"/>gone<')
			const content = await edit(marked + named, [["gone", { type: "table.delete" } as DocxEditorCommand]])

			expect(content).toMatch(
				/>cell<\/text:p><\/table:table-cell><\/table:table-row><\/table:table><text:p [^>]*><text:bookmark-start text:name="Here"\/>two</u
			)
		})

		it("in a section of columns, an ODF section before it that ends in a table now", async () => {
			const section = (inner: string, name = "S"): string => `<text:section text:name="${name}">${inner}</text:section>`
			const body =
				section(table("inner") + p("gone")) +
				section(p("too"), "E") +
				table("last") +
				columns(p("x") + p("y")).replace('"S"', '"C"')
			const e = await editOdt(
				odtBytes({
					styles: STYLES,
					automatic: AUTOMATIC + tableStyle(""),
					body: p("one") + body + p("end"),
					stylesAutomatic: layout("pm1", "21cm"),
					masters: pages
				})
			)
			const { doc } = e.session.state
			const range: number[] = []
			let at = 0

			doc.forEach(node => {
				if (["gone", "too", "last"].includes(node.textContent)) range.push(at, at + node.nodeSize)

				at += node.nodeSize
			})
			e.session.dispatch(e.session.state.tr.delete(range[0] ?? 0, range.at(-1) ?? 0))
			expect(words(await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes))).toEqual([
				"one",
				"inner",
				"x",
				"y",
				"end"
			])
		})

		it("a section break before the table, a list after it", async () => {
			expect(words(await edit(named, [["intro", BREAK]]))).toEqual(["one", "", "intro", "cell", "two", "end"])
			expect(words(await edit(listed(named), [["intro", { type: "list.numbered" } as DocxEditorCommand]]))).toEqual([
				"one",
				"intro",
				"cell",
				"two",
				"end"
			])
		})

		// The paragraph a section would end in there is none of the text:section's: it starts a new page alone.
		it("in an ODF section, all of which can be edited", async () => {
			const body = `<text:section text:name="S">${p("a")}${table("inner")}${named}${p("b")}</text:section>`

			expect(words(await edit(body, [["two", "x"]]))).toEqual(["one", "intro", "cell", "a", "inner", "txwo", "b", "end"])
		})

		it.each([
			["the table before it deleted", ["inner", { type: "table.delete" } as DocxEditorCommand], ["a", "two", "b"]],
			["put before that table", ["two", { type: "paragraph.move", direction: -1 } as DocxEditorCommand], ["a", "two", "inner", "b"]],
			["another put between them", ["b", { upTo: "end", before: "two", cut: true }], ["a", "inner", "b", "two"]]
		] as const)("in an ODF section, %s", async (_name, step, inner) => {
			const body = `<text:section text:name="S">${p("a")}${table("inner")}${named}${p("b")}</text:section>`
			const content = await edit(body, [step])
			const paragraph = content.split(/(?=<text:p )/u).find(part => part.includes(">two<")) ?? ""
			const style = styleOf(content, /text:style-name="([^"]+)"/u.exec(paragraph)?.[1] ?? "")

			expect(words(content)).toEqual(["one", "intro", "cell", ...inner, "end"])
			// The page it starts, but no first page.
			expect(style).not.toContain('style:master-page-name="Standard"')
			expect(style).toContain('fo:break-before="page"')
		})

		it("in an ODF section or a list that a table opens, another table before that", async () => {
			const section = `<text:section text:name="S">${table("inner")}${named}${p("b")}</text:section>`
			const list = `<text:list><text:list-item>${table("inner")}${named}</text:list-item></text:list>`

			expect(words(await edit(section, [["inner", { type: "table.delete" } as DocxEditorCommand]]))).toEqual([
				"one",
				"intro",
				"cell",
				"two",
				"b",
				"end"
			])
			expect(words(await edit(section, [["two", { type: "paragraph.move", direction: -1 } as DocxEditorCommand]]))).toEqual([
				"one",
				"intro",
				"cell",
				"two",
				"inner",
				"b",
				"end"
			])
			expect(words(await edit(list, [["two", ENTER]]))).toEqual(["one", "intro", "cell", "inner", "", "two", "end"])
		})

		it("a table that names it and has space below it deleted, the paragraph after it starts the page with that space", async () => {
			const automatic = tableStyle('fo:margin-bottom="0.4cm"').replace(
				'style:family="table"',
				'style:family="table" style:master-page-name="Standard"'
			)
			const e = await editOdt(
				odtBytes({
					styles: STYLES,
					automatic,
					body: p("one") + table("cell") + p("two"),
					stylesAutomatic: layout("pm1", "21cm"),
					masters: pages
				})
			)
			let from = -1

			e.session.state.doc.descendants((node, pos) => {
				if (node.type.name === "table") from = pos
			})
			e.session.dispatch(e.session.state.tr.delete(from, from + (e.session.state.doc.nodeAt(from)?.nodeSize ?? 0)))

			const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)
			const style = styleOf(content, / text:style-name="([^"]+)">two</u.exec(content)?.[1] ?? "")

			expect(style).toContain('style:master-page-name="Standard"')
			expect(style).toContain('fo:margin-top="11.35pt"')
		})

		it("the paragraph its section ends in formatted", async () => {
			const content = await edit(named, [["", { type: "align.end" } as DocxEditorCommand]])

			expect(words(content)).toEqual(["one", "intro", "cell", "", "two", "end"])
		})
	})

	describe("everything selected over a table before another page style", () => {
		const unread =
			'fo:hyphenation-ladder-count="3" fo:hyphenation-keep="page" style:justify-single-word="true" style:punctuation-wrap="simple"'
		const edited = async (properties: string, command: DocxEditorCommand): Promise<string> => {
			const e = await editOdt(
				odtBytes({
					styles: STYLES,
					automatic: AUTOMATIC + tableStyle("") + paragraph("Unread", properties),
					body:
						p("first", "Unread") +
						listed(p("one")) +
						p("between") +
						listed(p("two")).replace("<text:list ", '<text:list text:continue-numbering="true" ') +
						table("cell") +
						p("next", "Other") +
						p("end", "Unread"),
					stylesAutomatic: layout("pm1", "21cm") + layout("pm2", "18cm"),
					masters: MASTERS
				})
			)

			e.session.dispatch(e.session.state.tr.setSelection(new AllSelection(e.session.state.doc)))
			expect(await e.editor.execute(command)).toBe(true)

			return zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)
		}

		it.each([{ type: "align.end" }, { type: "format.bold" }, { type: "paragraph.rightToLeft" }] as const)("$type", async command => {
			const content = await edited(unread, command)

			for (const text of ["first", "end"]) {
				const paragraph = content.split(/(?=<text:p )/u).find(part => part.includes(`>${text}<`)) ?? ""
				const style = styleOf(content, /text:style-name="([^"]+)"/u.exec(paragraph)?.[1] ?? "")

				for (const attribute of unread.split(" ")) expect(style).toContain(attribute)
			}

			expect(content).toContain('text:continue-numbering="true"')
		})

		it("with a shadow and no border", async () => {
			expect(words(await edited('style:shadow="#000000 0in 0in"', { type: "align.end" }))).toContain("cell")
		})
	})

	it.each([
		["a language", 'fo:language="en" fo:country="GB"'],
		["an Asian face", 'style:font-name-asian="MS Gothic"'],
		["a complex face", 'style:font-name-complex="Calibri"'],
		["a complex size", 'style:font-size-complex="8pt"']
	])("a paragraph with %s joined with one without", async (_name, properties) => {
		const bytes = odtBytes({
			styles: '<style:style style:name="Standard" style:family="paragraph"/>',
			automatic: `<style:style style:name="Own" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties ${properties}/></style:style>`,
			body: p("first words", "Own") + p("second words") + p("end")
		})

		// Its text keeps it, the other's has none.
		for (const command of [undefined, { type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand]) {
			const e = await editOdt(bytes)

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, 7, 21)))

			if (command === undefined) e.session.dispatch(e.session.state.tr.deleteSelection())
			else expect(await e.editor.execute(command)).toBe(true)

			const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

			expect(content).toContain(properties)
			expect(content.replace(/<[^>]*>/gu, "")).toContain(command === undefined ? "first words" : "first")
		}
	})

	it("text that leaves its paragraph's face for one script to its common style, in another's paragraph", async () => {
		const face = (properties: string): string => `<style:text-properties ${properties}/></style:style>`
		const bytes = odtBytes({
			styles: `<style:style style:name="Standard" style:family="paragraph">${face('style:font-name-asian="Batang"')}<style:style style:name="Strong" style:family="text"/>`,
			automatic:
				`<style:style style:name="Own" style:family="paragraph" style:parent-style-name="Standard">${face('style:font-name-asian="MS Gothic" style:font-name-complex="Calibri"')}` +
				`<style:style style:name="T1" style:family="text" style:parent-style-name="Strong">${face('style:font-name-complex="Calibri"')}`,
			body: p("first words", "Own") + p('<text:span text:style-name="T1">second words</text:span>') + p("end")
		})
		const e = await editOdt(bytes)

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, 7, 21)))
		e.session.dispatch(e.session.state.tr.deleteSelection())

		const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)
		const name = /<text:span text:style-name="([^"]+)">words</u.exec(content)?.[1] ?? ""

		expect(styleOf(content, name)).toContain('style:font-name-asian="Batang"')
	})

	it("a sequence field moved, or copied, into a section", async () => {
		const field =
			'<text:sequence text:ref-name="n" text:name="Table" text:formula="ooow:Table+1" style:num-format="1">1</text:sequence>'
		const body = `<text:section text:style-name="Cols" text:name="S">${p("a")}${p("b")}</text:section>${table("cell").replace(">cell<", `>cell ${field}<`)}${p("end")}`

		for (const [cut, names] of [
			[true, 1],
			[false, 1]
		] as const) {
			const e = await editOdt(odtBytes({ styles: STYLES, automatic: AUTOMATIC + tableStyle(""), body }))
			let from = -1

			e.session.state.doc.descendants((node, pos) => {
				if (node.type.name === "paragraph" && node.textContent.startsWith("cell")) from = pos + 1
			})

			const to = from + (e.session.state.doc.nodeAt(from - 1)?.content.size ?? 0)
			const slice = e.session.state.doc.slice(from, to)

			if (cut) e.session.dispatch(e.session.state.tr.delete(from, to))

			e.session.dispatch(e.session.state.tr.replace(2, 2, slice))

			const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

			expect(content.match(/<text:sequence /gu)).toHaveLength(cut ? 1 : 2)
			// Its own name once.
			expect(content.match(/ text:ref-name="n"/gu)).toHaveLength(names)
		}
	})

	it("text without the letters' size put before a drop cap in a table's cell", async () => {
		const cap = '<style:drop-cap style:lines="2" style:length="1"/>'
		const e = await editOdt(
			odtBytes({
				styles: STYLES,
				automatic: AUTOMATIC + tableStyle("") + paragraph("Cap", cap),
				body: table("cell").replace(p("cell"), p("Once more", "Cap")) + p("end")
			})
		)
		let at = -1

		e.session.state.doc.descendants((node, pos) => {
			if (node.isText && node.text === "O") at = pos
		})
		e.session.dispatch(e.session.state.tr.insert(at, e.session.state.schema.text("Zz")))

		expect(await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)).toMatch(/>ZzO(?:<[^>]*>)*nce more</u)
	})

	it.each([
		["a table", table("gone")],
		["a paragraph", p("gone")]
	])("%s between a section of columns and what names the page style in use deleted", async (_name, gone) => {
		const paged = tableStyle("")
			.replace('style:name="T"', 'style:name="Again"')
			.replace('style:family="table"', 'style:family="table" style:master-page-name="Standard"')

		for (const [next, steps] of [
			[table("next").replace('table:style-name="T"', 'table:style-name="Again"'), []],
			[p("next", "Named"), []],
			// Its text changed too.
			[p("next", "Named"), [["next", "x"]]]
		] as const) {
			const e = await editOdt(
				odtBytes({
					styles: STYLES,
					automatic: AUTOMATIC + tableStyle("") + paged,
					body: p("one") + columns(p("alpha")) + gone + next + p("end"),
					stylesAutomatic: layout("pm1", "21cm") + layout("pm2", "18cm"),
					masters: MASTERS
				})
			)
			const { doc } = e.session.state
			let at = 0
			let from = -1

			doc.forEach(node => {
				if (node.textContent === "gone") from = at

				at += node.nodeSize
			})
			e.session.dispatch(e.session.state.tr.delete(from, from + doc.resolve(from + 1).node(1).nodeSize))
			for (const [, text] of steps) e.session.dispatch(e.session.state.tr.insertText(text, from + 1))

			const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)

			expect(words(content)).toEqual(["one", "alpha", steps.length === 0 ? "next" : "xnext", "end"])
		}
	})

	it.each(["super 58%", "sub 58%", "0% 100%", ""])("a note put into text of a raised style, its own position %j", async position => {
		for (const type of ["note.insertFootnote", "note.insertEndnote"] as const) {
			const e = await editOdt(
				odtBytes({
					styles: `${STYLES}<style:style style:name="Raised" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties fo:font-size="12pt" style:text-position="25% 100%"/></style:style>`,
					automatic: `<style:style style:name="Own" style:family="paragraph" style:parent-style-name="Raised"><style:text-properties${position === "" ? "" : ` style:text-position="${position}"`}/></style:style>`,
					body: p("before after", "Own")
				})
			)

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, 7)))
			expect(await e.editor.execute({ type })).toBe(true)
			expect(await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)).toMatch(/>before.*<text:note .* after</u)
		}
	})

	it.each([
		["the empty one that starts at a number before it joined", ' text:start-value="5"', "", BACKSPACE, ["one", "two", "end"]],
		["the numbered one before it joined", "", "", BACKSPACE, ["one", "two", "end"]],
		["an empty one put before it", "", "", ENTER, ["one", "", "", "two", "end"]],
		[
			"an empty one put before it, its item starting at a number",
			' text:start-value="5"',
			"first",
			ENTER,
			["one", "first", "", "two", "end"]
		]
	] as const)("a paragraph without a number in a list item, in a section, %s", async (_name, start, first, step, texts) => {
		const list = `<text:list text:style-name="L1"><text:list-item${start}>${p(first)}${p("two")}</text:list-item></text:list>`
		const content = await saved(p("one") + columns(list) + p("end"), [["two", step]])

		expect(words(content)).toEqual(texts)
		expect(content).toContain("<text:section ")
	})

	it("a table with a bookmark deleted before a section of columns that ends in a table", async () => {
		const marked = table("gone").replace(">gone<", '><text:bookmark text:name="Here"/>gone<')
		const section = columns(p("x") + table("cell"))
		const content = await saved(marked + section + p("end"), [["gone", { type: "table.delete" } as DocxEditorCommand]])

		// In the paragraph the text before it ends in, which stays.
		expect(content).toMatch(/<office:text><text:p[^>]*><text:bookmark-start text:name="Here"\/><\/text:p><text:section /u)
		expect(content).toContain(section)
	})

	it("a table put before the first paragraph of a section of columns in another", async () => {
		const body = p("one") + columns(columns(p("two") + p("three")).replace('"S"', '"Inner"') + p("four")) + p("end")
		const content = await saved(body, [["two", { type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand]])

		expect(content).toMatch(/<text:section [^>]*text:name="Inner">(?:<table:table .*<\/table:table>)?<text:p [^>]*>two</u)
		expect(content.indexOf("<table:table ")).toBeGreaterThan(content.indexOf('text:name="Inner"'))
	})

	it("a list item with a number to start at, copied before its list, the paragraph after it changed", async () => {
		const deep = (inner: string): string => item(`<text:list>${inner}</text:list>`)
		const list = `<text:list text:style-name="L1">${deep(`<text:list-item text:start-value="5">${p("five")}</text:list-item>`)}${item(p("one"))}${deep(item(p("six")))}</text:list>`

		for (const steps of [
			[["one", { type: "align.end" }] as unknown as Step],
			[["one", { type: "align.end" }] as unknown as Step, ["six", { upTo: "end", before: "mid" }]]
		] as const) {
			const content = await saved(p("mid") + list + p("end"), steps as readonly Step[])

			expect(content.match(/text:start-value="5"/gu)?.length ?? 0).toBeGreaterThan(0)
			expect(content).toContain(">one</text:p>")
		}
	})

	it("a page number a paragraph states without a page style, the paragraph starting a section of the edit", async () => {
		const automatic = paragraph("Idle", 'style:page-number="7"', "Standard", ' style:master-page-name=""')
		const e = await editOdt(
			odtBytes({
				styles: STYLES,
				automatic,
				body: p("one") + p("two", "Idle") + p("three"),
				stylesAutomatic: layout("pm1", "21cm") + layout("pm2", "18cm"),
				masters: MASTERS
			})
		)
		let at = -1

		e.session.state.doc.descendants((node, pos) => {
			if (node.isText && node.text === "two") at = pos
		})
		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
		expect(await e.editor.execute(BREAK)).toBe(true)

		const content = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes)
		const style = styleOf(content, / text:style-name="([^"]+)">two</u.exec(content)?.[1] ?? "")

		expect(style).toMatch(/style:master-page-name="Standard/u)
		expect(style).not.toContain('style:page-number="7"')
	})
})

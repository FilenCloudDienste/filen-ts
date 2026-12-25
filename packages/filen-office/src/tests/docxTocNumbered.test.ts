import type { Node as ProseMirrorNode } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { docxSchema } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { tocRegions } from "../core/docx/fields/toc"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const nodes = docxSchema.nodes

const LEVELS = [1, 2, 3]
type Numbering = ReturnType<typeof NUMBERING_PART>

// Headings 1 to 3 numbered by one list: each level's text, `format` and first number.
function numbering(text: (level: number) => string, format = "decimal", start = 1): Numbering {
	return NUMBERING_PART(
		'<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>' +
			LEVELS.map(
				level =>
					`<w:lvl w:ilvl="${String(level - 1)}"><w:start w:val="${String(start)}"/><w:numFmt w:val="${format}"/><w:pStyle w:val="Heading${String(level)}"/>` +
					`<w:lvlText w:val="${text(level)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="864" w:hanging="864"/></w:pPr></w:lvl>`
			).join("") +
			'</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
	)
}

function dotted(level: number): string {
	return LEVELS.slice(0, level)
		.map(at => `%${String(at)}`)
		.join(".")
}

const NUMBERING = numbering(dotted)

function styles(toc: string): ReturnType<typeof STYLES_PART> {
	return STYLES_PART(
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
			LEVELS.map(
				level =>
					`<w:style w:type="paragraph" w:styleId="Heading${String(level)}"><w:name w:val="heading ${String(level)}"/><w:basedOn w:val="Normal"/>` +
					`<w:pPr><w:numPr><w:ilvl w:val="${String(level - 1)}"/><w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="${String(level - 1)}"/></w:pPr></w:style>`
			).join("") +
			toc
	)
}

function tocStyle(level: number, pPr: string, rPr = ""): string {
	return `<w:style w:type="paragraph" w:styleId="TOC${String(level)}"><w:name w:val="toc ${String(level)}"/><w:basedOn w:val="Normal"/><w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`
}

const RIGHT = '<w:tab w:val="right" w:leader="dot" w:pos="9350"/>'
const LEFT = (position: number): string => `<w:tab w:val="left" w:pos="${String(position)}"/>`

function heading(level: number, text: string, pPr = ""): string {
	return p(text, `<w:pStyle w:val="Heading${String(level)}"/>${pPr}`)
}

const HEADINGS =
	heading(1, "Introduction") +
	heading(2, "Background") +
	heading(3, "Details") +
	heading(1, "Unnumbered", '<w:numPr><w:numId w:val="0"/></w:numPr>') +
	heading(1, "Results")

// A table of one entry per level, its paragraphs with the tabs `tabs` gives each.
function table(tabs: (level: number) => string): string {
	const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`

	return LEVELS.map(
		level =>
			`<w:p><w:pPr><w:pStyle w:val="TOC${String(level)}"/>${tabs(level) === "" ? "" : `<w:tabs>${tabs(level)}</w:tabs>`}</w:pPr>` +
			(level === 1
				? `${char("begin")}<w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r>${char("separate")}`
				: "") +
			`<w:r><w:t>Old</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>1</w:t></w:r>${level === LEVELS.length ? char("end") : ""}</w:p>`
	).join("")
}

type Opened = Awaited<ReturnType<typeof pagedEditor>>

async function open(body: string, toc = "", list = NUMBERING): Promise<Opened> {
	const opened = await pagedEditor(
		buildDocx({
			body,
			parts: [styles(toc), list],
			relationships: [
				{ id: "rIdS", type: "styles", target: "styles.xml" },
				{ id: "rIdN", type: "numbering", target: "numbering.xml" }
			]
		})
	)

	await settleAll(opened.editor)

	const session = opened.editor.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))

	return opened
}

async function insert(opened: Opened): Promise<void> {
	expect(await opened.editor.execute({ type: "toc.insert", levels: 3, hyperlinks: true })).toBe(true)
	await settleAll(opened.editor)
}

async function rebuild(opened: Opened): Promise<void> {
	expect(await opened.editor.execute({ type: "toc.update", pagesOnly: false })).toBe(true)
	await settleAll(opened.editor)
}

function entryNodes(editor: PagedEditor): { node: ProseMirrorNode; pos: number }[] {
	const [region] = tocRegions(editor.session)
	const out: { node: ProseMirrorNode; pos: number }[] = []

	editor.session.state.doc.nodesBetween(region?.from ?? 0, region?.to ?? 0, (node, pos) => {
		if (node.type === nodes.paragraph) out.push({ node, pos })

		return node.type !== nodes.paragraph
	})

	return out
}

// The entries as "text direct-tabs", a tab as its kind and position.
function tabs(editor: PagedEditor): string[] {
	return entryNodes(editor).map(({ node }) => {
		const stops = (node.attrs["tabs"] as readonly { alignment: string; position: number }[] | null) ?? []

		return `${node.textContent} ${stops.map(stop => `${stop.alignment}:${String(stop.position)}`).join(" ")}`.trim()
	})
}

// Each entry on one line: its end on the line of its start.
function expectOneLine(editor: PagedEditor): void {
	for (const { node, pos } of entryNodes(editor)) {
		const start = editor.body.geometry.locate(pos + 1, 1)
		const end = editor.body.geometry.locate(pos + node.nodeSize - 1, -1)

		expect(start).toBeDefined()
		expect([end?.page, end?.line]).toEqual([start?.page, start?.line])
	}
}

// Each entry on one line that ends at the right stop, where its page number belongs.
function expectPagesAtRight(editor: PagedEditor): void {
	expectOneLine(editor)

	for (const { node, pos } of entryNodes(editor))
		expect(editor.body.geometry.locate(pos + node.nodeSize - 1, -1)?.x, node.textContent).toBeCloseTo((1440 + 9350) / 15, 0)
}

async function reopen(opened: Opened): Promise<Opened> {
	const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array
	const again = await pagedEditor(bytes)

	await settleAll(again.editor)

	return again
}

async function expectReopened(opened: Opened): Promise<void> {
	const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array

	expect(await savedDigest(bytes)).toEqual(pageDigest(opened.editor.layout))
}

describe("tables of contents over numbered headings", () => {
	it("gives each numbered entry of a new table a left stop after its number", async () => {
		const opened = await open(p("Contents") + HEADINGS)

		await insert(opened)
		expect(tabs(opened.editor)).toEqual([
			"1Introduction left:440 right:9350",
			"1.1Background left:880 right:9350",
			"1.1.1Details left:1320 right:9350",
			"Unnumbered right:9350",
			"2Results left:440 right:9350"
		])
		expectOneLine(opened.editor)
		await expectReopened(opened)
	})

	it("adds the left stop alone where the style has the right one, and none where the style has both or a hanging indent", async () => {
		const opened = await open(
			p("Contents") + HEADINGS,
			tocStyle(1, `<w:tabs>${RIGHT}</w:tabs>`) +
				tocStyle(2, `<w:tabs>${LEFT(700)}${RIGHT}</w:tabs>`) +
				tocStyle(3, `<w:tabs>${RIGHT}</w:tabs><w:ind w:left="1500" w:hanging="900"/>`)
		)

		await insert(opened)
		expect(tabs(opened.editor)).toEqual(["1Introduction left:440", "1.1Background", "1.1.1Details", "Unnumbered", "2Results left:440"])
		expectOneLine(opened.editor)
		await expectReopened(opened)
	})

	it("moves the stop past deep indents and wide numbers", async () => {
		const opened = await open(
			p("Contents") + HEADINGS,
			tocStyle(1, "", '<w:sz w:val="72"/>') + tocStyle(2, '<w:ind w:left="2000"/>') + tocStyle(3, "", '<w:sz w:val="96"/>')
		)

		await insert(opened)
		expectOneLine(opened.editor)
		await expectReopened(opened)

		const placed = tabs(opened.editor).map(line => Number(/left:(\d+)/.exec(line)?.[1] ?? 0))

		expect(placed[0]).toBeGreaterThanOrEqual(440)
		expect(placed[1]).toBeGreaterThan(2000)
		expect(placed[2]).toBeGreaterThan(1320)
	})

	it("adds the stop to the tabs of a table made without one when it is rebuilt", async () => {
		const opened = await open(table(() => `<w:tab w:val="clear" w:pos="440"/>${RIGHT}`) + HEADINGS)

		await rebuild(opened)
		expect(tabs(opened.editor)).toEqual([
			"1Introduction left:440 right:9350",
			"1.1Background clear:440 left:880 right:9350",
			"1.1.1Details clear:440 left:1320 right:9350",
			"Unnumbered clear:440 right:9350",
			"2Results left:440 right:9350"
		])
		expectOneLine(opened.editor)
		await expectReopened(opened)
	})

	it("keeps the tabs of a table that has left stops, and of one with no stops at all", async () => {
		const own = await open(table(level => LEFT(500 * level) + RIGHT) + HEADINGS)

		await rebuild(own)
		expect(tabs(own.editor)).toEqual([
			"1Introduction left:500 right:9350",
			"1.1Background left:1000 right:9350",
			"1.1.1Details left:1500 right:9350",
			"Unnumbered right:9350",
			"2Results left:500 right:9350"
		])
		expectPagesAtRight(own.editor)

		const none = await open(table(() => "") + HEADINGS)

		await rebuild(none)
		expect(tabs(none.editor)[0]).toBe("1Introduction")
	})
})

describe("numbers wider than the stop they have", () => {
	const TITLES = ["Law", "Fees", "Cost"].map(title => heading(1, title)).join("")
	const font = (name: string, size = 22): string => `<w:rFonts w:ascii="${name}" w:hAnsi="${name}"/><w:sz w:val="${String(size)}"/>`
	const roman = numbering(() => "%1.", "upperRoman", 7)

	it("keeps the stops of a table whose numbers fit them", async () => {
		const opened = await open(table(() => LEFT(440) + RIGHT) + TITLES, tocStyle(1, "", font("Times New Roman")), roman)

		await rebuild(opened)
		expect(tabs(opened.editor)).toEqual(["VII.Law left:440 right:9350", "VIII.Fees left:440 right:9350", "IX.Cost left:440 right:9350"])
		expectPagesAtRight(opened.editor)

		const hanging = await open(
			table(() => RIGHT) + TITLES,
			tocStyle(1, '<w:ind w:left="440" w:hanging="440"/>', font("Times New Roman")),
			roman
		)

		await rebuild(hanging)
		expect(tabs(hanging.editor)).toEqual(["VII.Law right:9350", "VIII.Fees right:9350", "IX.Cost right:9350"])
		expectPagesAtRight(hanging.editor)
	})

	it("moves the stop when the table's place gives the entry a wider number", async () => {
		const opened = await open(
			TITLES,
			tocStyle(1, `<w:tabs>${LEFT(440)}${RIGHT}</w:tabs>`, font("Times New Roman", 24)),
			numbering(() => "%1.", "upperRoman", 7)
		)
		const session = opened.editor.session

		// In the first heading: its second half counts too, and those after it one further.
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 2)))
		await insert(opened)

		const placed = tabs(opened.editor)

		expect(placed.map(line => line.split(" ")[0])).toEqual(["VII.L", "VIII.aw", "IX.Fees", "X.Cost"])
		expect(placed.slice(0, 2)).toEqual(["VII.L", "VIII.aw clear:440 left:660"])
		expectPagesAtRight(opened.editor)
	})

	it("counts the digits of common fonts at their own width", async () => {
		const opened = await open(
			p("Contents") + heading(1, "Law") + heading(2, "Fees") + heading(3, "Cost"),
			LEVELS.map(level => tocStyle(level, `<w:ind w:left="${String(220 * (level - 1))}"/>`, font("Calibri"))).join(""),
			numbering(level => `${dotted(level)}.`, "decimal", 10)
		)

		await insert(opened)
		expect(tabs(opened.editor)[2]).toBe("10.10.10.Cost left:1320 right:9350")
		expectPagesAtRight(opened.editor)
	})

	it("moves the stop, never leaving a second one a short title could end before", async () => {
		// The table's own stop, and the style's.
		for (const own of [true, false]) {
			const opened = await open(
				table(() => (own ? LEFT(880) + RIGHT : "")) + TITLES,
				tocStyle(1, own ? "" : `<w:tabs>${LEFT(880)}${RIGHT}</w:tabs>`, font("Calibri")),
				numbering(() => "Section %1.")
			)

			await rebuild(opened)

			expectPagesAtRight(opened.editor)

			// One of the style's is cleared, one of the table's own goes.
			for (const line of tabs(opened.editor))
				expect(line).toMatch(own ? /^(?!.*clear:).* left:1100 right:9350$/ : / clear:880 left:1100( right:9350)?$/)

			await expectReopened(opened)
			// Again, from the stops it wrote.
			await rebuild(opened)
			expectPagesAtRight(opened.editor)
		}
	})

	it("moves a hanging indent with it", async () => {
		const opened = await open(
			table(() => RIGHT) + TITLES,
			tocStyle(1, '<w:ind w:left="440" w:hanging="440"/>', font("Times New Roman", 28)),
			roman
		)

		await rebuild(opened)
		expect(tabs(opened.editor)[1]).toBe("VIII.Fees left:660 right:9350")
		expect(entryNodes(opened.editor)[1]?.node.attrs["indent"]).toMatchObject({ start: 660, hanging: 660 })
		expectPagesAtRight(opened.editor)
		await expectReopened(opened)
	})

	it("counts fixed-pitch fonts, bold and character spacing", async () => {
		const body = (level: number): string => heading(level, "Law")

		for (const rPr of [
			font("Courier New"),
			font("Courier New", 24),
			`${font("Arial")}<w:spacing w:val="40"/>`,
			`<w:b/>${font("Arial")}`,
			`${font("Verdana")}<w:b/>`
		]) {
			const opened = await open(
				p("Contents") + body(1) + body(2) + body(2) + body(3) + body(3),
				LEVELS.map(level => tocStyle(level, `<w:ind w:left="${String(220 * (level - 1))}"/>`, rPr)).join(""),
				numbering(dotted, "decimal", 10)
			)

			await insert(opened)
			expect(tabs(opened.editor)[4]).toMatch(/^10\.11\.11Law left:/)
			expectPagesAtRight(opened.editor)
			await rebuild(opened)
			expectPagesAtRight(opened.editor)
		}
	})
})

describe("unnumbered headings among numbered ones", () => {
	const off = '<w:numPr><w:numId w:val="0"/></w:numPr>'
	const font = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/>'
	const MIXED =
		heading(1, "Introduction") +
		heading(2, "Background") +
		heading(2, "FAQ", off) +
		heading(3, "Details") +
		heading(3, "Notes", off) +
		heading(1, "Index", off) +
		heading(1, "Results") +
		heading(1, "FAQ", off)

	it("keeps their page numbers at the right margin when a reopened table is rebuilt", async () => {
		for (const list of [NUMBERING, numbering(level => (level === 1 ? "Chapter %1" : dotted(level)))]) {
			const opened = await open(p("Contents") + MIXED, "", list)

			await insert(opened)
			expectPagesAtRight(opened.editor)

			const placed = tabs(opened.editor)
			const again = await reopen(opened)

			await rebuild(again)
			expect(tabs(again.editor)).toEqual(placed)
			expectPagesAtRight(again.editor)
			await expectReopened(again)
		}
	})

	it("clears the left stops of the style for them alone, whichever entry comes first", async () => {
		const toc = tocStyle(1, `<w:tabs>${LEFT(700)}${RIGHT}</w:tabs>`, font)

		for (const [body, expected] of [
			[heading(1, "FAQ", off) + heading(1, "Results"), ["FAQ clear:700", "1Results"]],
			[heading(1, "Results") + heading(1, "FAQ", off), ["1Results", "FAQ clear:700"]]
		] as const) {
			const opened = await open(p("Contents") + body, toc)

			await insert(opened)
			expect(tabs(opened.editor)).toEqual(expected)
			expectPagesAtRight(opened.editor)

			const again = await reopen(opened)

			await rebuild(again)
			expect(tabs(again.editor)).toEqual(expected)
			expectPagesAtRight(again.editor)
		}
	})

	it("does not give them a hanging indent moved for a number", async () => {
		const list = numbering(() => "Section %1.")
		const body = heading(1, "Results") + heading(1, "Index", off)
		const hanging = '<w:ind w:left="440" w:hanging="440"/>'
		// The style's indent, and the table's own.
		const inStyle = await open(p("Contents") + body, tocStyle(1, hanging, font), list)

		await insert(inStyle)
		expect(entryNodes(inStyle.editor)[0]?.node.attrs["indent"]).toMatchObject({ start: 1100, hanging: 1100 })

		const again = await reopen(inStyle)

		await rebuild(again)
		expect(entryNodes(again.editor).map(({ node }) => node.attrs["indent"] as unknown)).toEqual([
			expect.objectContaining({ start: 1100, hanging: 1100 }),
			null
		])
		expectPagesAtRight(again.editor)
		await expectReopened(again)

		const own = await open(
			table(() => LEFT(1320) + RIGHT).replaceAll("</w:tabs>", '</w:tabs><w:ind w:left="1320" w:hanging="1320"/>') + body,
			tocStyle(1, '<w:ind w:left="200"/>', font),
			list
		)

		await rebuild(own)
		expect(entryNodes(own.editor)[1]?.node.attrs["indent"]).toMatchObject({ start: 0, hanging: 0 })
		expectPagesAtRight(own.editor)
		await expectReopened(own)
	})

	it("keeps the left stops of an entry whose title has tabs of its own", async () => {
		const stops = LEFT(2000) + RIGHT
		const title = `<w:p><w:pPr><w:pStyle w:val="Heading1"/>${off}</w:pPr><w:r><w:t>One</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Two</w:t></w:r></w:p>`
		const opened = await open(table(() => stops).replace("\\u </w:instrText>", "\\u \\w </w:instrText>") + title + title)

		await rebuild(opened)
		expect(tabs(opened.editor)[0]).toBe("OneTwo left:2000 right:9350")
		expectPagesAtRight(opened.editor)
	})
})

describe("tables of figures", () => {
	it("leaves out a sequence field that refers to a bookmark's number", async () => {
		const seq = (code: string): string =>
			`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>` +
			'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
		const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
		const opened = await open(
			p("Figures") +
				`<w:p><w:bookmarkStart w:id="1" w:name="Fig"/>${text("Figure ")}${seq("SEQ Figure \\* ARABIC")}<w:bookmarkEnd w:id="1"/>${text(" Map")}</w:p>` +
				`<w:p>${text("As figure ")}${seq("SEQ Figure Fig \\* ARABIC")}${text(" shows")}</w:p>`
		)

		expect(await opened.editor.execute({ type: "toc.insertFigures", label: "Figure", hyperlinks: true })).toBe(true)
		await settleAll(opened.editor)
		expect(entryNodes(opened.editor).map(entry => entry.node.textContent.trim())).toEqual(["Figure 1 Map", ""])
	})
})

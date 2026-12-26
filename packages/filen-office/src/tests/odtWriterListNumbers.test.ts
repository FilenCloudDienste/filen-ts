import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { AllSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { parseXml, type XmlDocument } from "@filen/office/core/xml"
import { NumberingCounters, PropsStore, parseNumbering, parseStyles } from "../core/docx/index"
import type { DocxEditorCommand } from "../core/docx/edit/index"
import { joinBackward, splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { proveOdtWritten, writeOdt } from "../core/odt/write/writer"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// The numbers a list shows after a save are those it showed in the edit: a w:num taking over in the middle of a list
// restarts one level, its text:list every level unless it goes on (ODF 1.3 Part 3 §19.785, §19.786).

const level = (n: number, start: string): string =>
	`<text:list-level-style-number text:level="${n}" style:num-format="1" style:num-suffix="."${start}${n > 1 ? ` text:display-levels="${n}"` : ""}><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.6cm" fo:margin-left="${n * 1.2}cm"/></style:list-level-properties></text:list-level-style-number>`
const list = (items: string, attributes = ""): string => `<text:list text:style-name="L1"${attributes}>${items}</text:list>`
const sub = (items: string): string => `<text:list>${items}</text:list>`
const item = (text: string, inner = "", attributes = ""): string =>
	`<text:list-item${attributes}><text:p>${text}</text:p>${inner}</text:list-item>`
const START = ' text:start-value="1"'
const SECOND =
	list(item("a", sub(item("b"))) + item("b2")) +
	"<text:p>x</text:p>" +
	list(item("c", sub(item("d") + item("e"))) + item("f") + item("g"))
const NESTED = list(item("a", sub(item("b") + item("c") + item("d", "", START) + item("e"))) + item("f", sub(item("g"))) + item("h"))
const CONTINUED =
	list(item("a") + item("b")) +
	"<text:p>x</text:p>" +
	list(`<text:list-item>${sub(item("c", "", START) + item("d"))}</text:list-item>${item("e")}`, ' text:continue-numbering="true"')

function bytesOf(body: string, start: string): Uint8Array {
	return odtBytes({
		styles: '<style:style style:name="Standard" style:family="paragraph"/>',
		automatic: `<text:list-style style:name="L1">${[1, 2, 3].map(n => level(n, start)).join("")}</text:list-style>`,
		body
	})
}

// Each paragraph's list label and text, as it is laid out.
function labels(parts: ReadonlyMap<string, unknown>): string[] {
	const part = (name: string): XmlDocument | undefined => {
		const bytes = parts.get(`word/${name}.xml`)

		return bytes instanceof Uint8Array ? parseXml(bytes) : undefined
	}
	const store = new PropsStore()
	const styles = part("styles")
	const numbering = part("numbering")
	const body = part("document")

	if (numbering === undefined || body === undefined) throw new Error("no lists")

	const counters = new NumberingCounters(parseNumbering(numbering, store, styles === undefined ? undefined : parseStyles(styles, store)))

	return [...strFromU8(body.raw(body.documentElement())).matchAll(/<w:p[ >][\s\S]*?<\/w:p>/gu)].map(([markup]) => {
		const numId = Number(/<w:numId w:val="(\d+)"/u.exec(markup)?.[1] ?? "0")
		const marker = numId === 0 ? undefined : counters.next(numId, Number(/<w:ilvl w:val="(\d+)"/u.exec(markup)?.[1] ?? "0"))
		const text = [...markup.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)].map(match => match[1]).join("")

		return `${marker === undefined ? "" : `${marker.text} `}${text}`
	})
}

async function edited(
	body: string,
	paragraph: number,
	edit: (editing: OdtEditing) => Promise<unknown>,
	start = ""
): Promise<{ readonly content: string; readonly shown: string[]; readonly saved: string[] }> {
	const editing = await editOdt(bytesOf(body, start))
	const { session } = editing

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, paragraph) + 2)))
	await edit(editing)

	const edits = await odtEditsOf(editing)
	const { bytes } = await writeOdt(editing.source, edits)
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return {
		content: await zipPartText(bytes),
		shown: labels(new Map([...editing.source.translation.parts, ...edits.parts])),
		saved: labels(read.translation.parts)
	}
}

const command = (type: "list.restart" | "list.indent" | "list.outdent") => async (editing: OdtEditing) => {
	expect(await editing.editor.execute({ type })).toBe(true)
}
const typing = async ({ session }: OdtEditing) => session.dispatch(session.state.tr.insertText("Z"))

describe("ODT writer list numbers", () => {
	it("go on past lists the edit empties, a table written in place of the one after them", async () => {
		const cells = ["ff", "gg"].map(cell => `<table:table-cell><text:p>${cell}</text:p></table:table-cell>`).join("")
		const table = `<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/><table:table-row>${cells}</table:table-row></table:table>`
		const body = `${list(item("aa", sub(item("bb"))) + item("cc"))}<text:p>x</text:p>${list(item("dd") + item("ee"))}${table}<text:p>hh</text:p>`
		const { content, shown, saved } = await edited(body, 0, async ({ session, editor }) => {
			const { doc, selection } = session.state
			const end = doc.content.size - doc.child(doc.childCount - 1).nodeSize + 1

			session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, selection.from, end)))
			expect(await editor.execute({ type: "table.insert", rows: 1, cols: 2 })).toBe(true)
		})

		expect(shown).toEqual(["1. a", "", "", "2. hh"])
		expect(saved).toEqual(shown)
		expect(content).not.toMatch(/<text:list(?: [^>]*)?><\/text:list>/u)
	})

	it.each([
		["Restart numbering on a nested item of the second list", SECOND, 6, command("list.restart")],
		["Restart numbering on a nested item of the first list", NESTED, 2, command("list.restart")],
		["indenting a nested item with a start value", NESTED, 3, command("list.indent")],
		["outdenting a nested item with a start value", NESTED, 3, command("list.outdent")],
		["typing in a list that goes on with a nested item with a start value", CONTINUED, 3, typing]
	])("%s keeps the numbers after it", async (_name, body, paragraph, edit) => {
		for (const start of ["", ' text:start-value="3"']) {
			const { shown, saved, content } = await edited(body, paragraph, edit, start)

			expect(saved).toEqual(shown)
			expect(content).toContain('text:continue-numbering="true"')
		}
	})

	it("Restart numbering shows what it restarts and what goes on", async () => {
		const { saved } = await edited(SECOND, 6, command("list.restart"))

		expect(saved).toEqual(["1. a", "1.1. b", "2. b2", "x", "1. c", "1.1. d", "1.1. e", "2. f", "3. g"])
	})

	it("keeps the outer number a restarted nested item shows, with no outer item after it", async () => {
		const { saved, content } = await edited(list(item("a") + item("b", sub(item("c") + item("d")))), 3, command("list.restart"))

		expect(saved).toEqual(["1. a", "2. b", "2.1. c", "2.1. d"])
		// A text:list of its own would show 1.1 to a reader that counts each apart.
		expect(content).toContain('text:continue-numbering="true"')
	})

	it("refuses a written list that starts its outer level anew where the edit's goes on", async () => {
		const editing = await editOdt(bytesOf(SECOND, ""))
		const { session } = editing

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 6) + 1)))
		await command("list.restart")(editing)

		const edits = await odtEditsOf(editing)
		const { bytes } = await writeOdt(editing.source, edits)
		const files = unzipSync(bytes)
		const content = strFromU8(files["content.xml"] ?? new Uint8Array())
		const anew = content.replace(' text:continue-numbering="true"', "")

		expect(anew).not.toBe(content)
		expect((await proveOdtWritten(editing.source, edits, bytes)).whole).toBe("done")
		expect(
			(await proveOdtWritten(editing.source, edits, zipSync({ ...files, "content.xml": strToU8(anew) }, { level: 0 }))).whole
		).toContain("reads back differently")
	})
})

// Levels placed by text:space-before and text:min-label-width (label-width-and-position, Part 3 §20.431), whose text
// starts at their sum from the paragraph's own margin; and the same positions as label-alignment levels.
describe("ODT list levels moved to", () => {
	const levels = (properties: (n: number) => string): string =>
		`<text:list-style style:name="L1">${[1, 2, 3]
			.map(
				n =>
					`<text:list-level-style-number text:level="${n}" style:num-format="1" style:num-suffix=".">${properties(n)}</text:list-level-style-number>`
			)
			.join("")}</text:list-style>`
	const WIDTH = levels(n => `<style:list-level-properties text:space-before="${n * 0.25}in" text:min-label-width="0.25in"/>`)
	const ALIGNED = levels(
		n =>
			`<style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.25in" fo:margin-left="${0.25 + n * 0.25}in"/></style:list-level-properties>`
	)
	const STOP = '<style:tab-stops><style:tab-stop style:position="3in"/></style:tab-stops>'
	const paragraphStyle = (name: string, attributes: string, children = ""): string =>
		`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties${attributes}>${children}</style:paragraph-properties></style:style>`
	const AUTOMATIC =
		paragraphStyle("Own", ' fo:margin-left="1in" fo:margin-right="0in" fo:text-indent="0in"') + paragraphStyle("Stops", "", STOP)
	const styled = (text: string, style: string): string =>
		`<text:list-item><text:p${style === "" ? "" : ` text:style-name="${style}"`}>${text}</text:p></text:list-item>`
	const FLAT = (style = ""): string => list(item("one") + styled("two", style) + item("three"))
	const DEEP = (style = ""): string =>
		list(`<text:list-item><text:p>one</text:p>${sub(styled("two", style))}</text:list-item>${item("three")}`)

	const open = async (level: string, body: string, format?: "docx", margin = "1.01cm"): Promise<OdtEditing> => {
		const editing = await editOdt(
			odtBytes({
				styles: `<style:style style:name="Standard" style:family="paragraph"/>${paragraphStyle("Margin", ` fo:margin-left="${margin}"`)}${paragraphStyle("MarginStops", ` fo:margin-left="${margin}"`, STOP)}`,
				automatic: level + AUTOMATIC,
				body
			}),
			format === undefined ? {} : { format }
		)

		expect(editing.locked).toBe(0)
		editing.session.dispatch(
			editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, 1) + 1))
		)

		return editing
	}
	// [start, first line, tab stops] of the second paragraph as it shows.
	const placed = (editing: OdtEditing): unknown[] => {
		const node = editing.session.state.doc.nodeAt(paragraphAt(editing, 1))

		if (node === null) throw new Error("no paragraph")

		const { indent, tabs } = editing.session.formats.paragraph(node).props

		return [indent.start, indent.firstLine, tabs.map(stop => stop.position)]
	}

	type ListMove = "list.indent" | "list.outdent" | "list.bullet" | "list.numbered" | "list.restart"

	// The second paragraph after `types`, which a save must read back at the same place.
	const after = async (
		editing: OdtEditing,
		...types: readonly ListMove[]
	): Promise<{ readonly shown: unknown[]; readonly content: string }> => {
		for (const type of types) expect(await editing.editor.execute({ type }), type).toBe(true)

		const shown = placed(editing)
		const { bytes } = await saveOdt(editing)

		expect(placed(await editOdt(bytes, { prove: false }))).toEqual(shown)

		return { shown, content: await zipPartText(bytes) }
	}

	// Where the second paragraph shows in the file saved after `types`: until then the levels of a list made here are known
	// to the layout only.
	const reopened = async (editing: OdtEditing, ...types: readonly (ListMove | DocxEditorCommand)[]): Promise<unknown[]> => {
		for (const type of types) expect(await editing.editor.execute(typeof type === "string" ? { type } : type)).toBe(true)

		return placed(await editOdt((await saveOdt(editing)).bytes, { prove: false }))
	}
	// Saved and opened again, the caret in the second paragraph.
	const again = async (editing: OdtEditing): Promise<OdtEditing> => {
		const back = await editOdt((await saveOdt(editing)).bytes, { prove: false })

		back.session.dispatch(back.session.state.tr.setSelection(TextSelection.create(back.session.state.doc, paragraphAt(back, 1) + 1)))

		return back
	}

	it("another level take its place, and a save writes no margin the level adds again", async () => {
		const indented = await after(await open(WIDTH, FLAT()), "list.indent")

		expect(indented.shown).toEqual([1080, -360, []])
		expect(indented.content).not.toContain('fo:margin-left="54pt"')
		expect((await after(await open(WIDTH, DEEP()), "list.outdent")).shown).toEqual([720, -360, []])
		expect((await after(await open(WIDTH, FLAT()), "list.indent", "list.indent", "list.outdent")).shown).toEqual([1080, -360, []])
		expect((await after(await open(ALIGNED, FLAT()), "list.indent")).shown).toEqual([1080, -360, []])
	})

	it("another level keep a margin of their style", async () => {
		// 1.01 cm are 573 twips.
		expect(placed(await open(WIDTH, FLAT("Margin")))).toEqual([1293, -360, []])
		expect((await after(await open(WIDTH, FLAT("Margin")), "list.indent")).shown).toEqual([1653, -360, []])
		expect((await after(await open(WIDTH, DEEP("Margin")), "list.outdent")).shown).toEqual([1293, -360, []])
	})

	it("another level write no margin where lengths are not whole twips", async () => {
		// Each length is rounded before it is added, as the level's own indent is.
		const metric = (first: number, label = "0.5cm"): string =>
			levels(n => `<style:list-level-properties text:space-before="${first + (n - 1) * 0.5}cm" text:min-label-width="${label}"/>`)

		for (const margin of ["0.5cm", "1cm", "1.01cm", "1.5cm"])
			for (const level of [metric(0), metric(0.5), metric(0.63), metric(0, "14.175pt")]) {
				const flat = await open(level, FLAT("Margin"), undefined, margin)
				const first = placed(flat)
				const indented = await after(flat, "list.indent")
				const deep = await open(level, DEEP("Margin"), undefined, margin)

				expect(indented.shown).toEqual(placed(deep))
				expect(indented.content).not.toMatch(/fo:margin-left="[\d.]+pt"/u)

				const outdented = await after(deep, "list.outdent")

				expect(outdented.shown).toEqual(first)
				expect(outdented.content).not.toMatch(/fo:margin-left="[\d.]+pt"/u)
			}
	})

	it("another level keep an indent of their own", async () => {
		for (const level of [WIDTH, ALIGNED]) {
			expect((await after(await open(level, FLAT("Own")), "list.indent")).shown).toEqual([1440, 0, []])
			expect((await after(await open(level, DEEP("Own")), "list.outdent")).shown).toEqual([1440, 0, []])
		}

		// One set in the editor too.
		const editing = await open(WIDTH, FLAT())
		const { session } = editing

		session.dispatch(session.state.tr.setNodeAttribute(paragraphAt(editing, 1), "indent", { start: 1000, hanging: 200 }))
		expect((await after(editing, "list.indent")).shown).toEqual([1000, -200, []])
	})

	it("another level keep their tab stops where they show, which the file counts from the level's margin", async () => {
		// 3 in from the paragraph's margin, which the level's is for label-alignment.
		expect((await after(await open(WIDTH, FLAT("Stops")), "list.indent")).shown).toEqual([1080, -360, [4320]])
		expect((await after(await open(ALIGNED, FLAT("Stops")), "list.indent")).shown).toEqual([1080, -360, [5040]])
		expect((await after(await open(ALIGNED, DEEP("Stops")), "list.outdent")).shown).toEqual([720, -360, [5400]])
	})

	it("another list take its place, and move on with its levels", async () => {
		// A list made here has a definition of its own, whose levels place its items whatever their style's margin.
		for (const style of ["", "Margin"]) {
			expect(await reopened(await open(WIDTH, FLAT(style)), "list.bullet")).toEqual([720, -360, []])
			expect(await reopened(await open(WIDTH, FLAT(style)), "list.bullet", "list.indent")).toEqual([1440, -360, []])
			expect(await reopened(await open(WIDTH, DEEP(style)), "list.bullet", "list.outdent")).toEqual([720, -360, []])
			expect(await reopened(await open(WIDTH, FLAT(style)), "list.indent", "list.bullet")).toEqual([1440, -360, []])
		}

		expect(await reopened(await open(WIDTH, FLAT("Stops")), "list.bullet")).toEqual([720, -360, [4320]])
		expect(await reopened(await open(WIDTH, FLAT("Own")), "list.bullet", "list.indent")).toEqual([1440, 0, []])

		// Saved and opened again, it still moves.
		const editing = await open(WIDTH, FLAT("Margin"))

		expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)

		expect((await after(await again(editing), "list.indent")).shown).toEqual([1440, -360, []])
	})

	it("a list of the document's own levels again go back to their place", async () => {
		// Their siblings', which the level counts from their style's margin: none is written.
		for (const between of [false, true]) {
			let editing = await open(WIDTH, FLAT("Margin"))

			expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)

			if (between) editing = await again(editing)

			const back = await after(editing, "list.numbered")

			expect(back.shown).toEqual([1293, -360, []])
			expect(back.content).not.toMatch(/<style:paragraph-properties[^>]* fo:margin-left="[\d.]+pt"/u)
			expect((await after(editing, "list.indent")).shown).toEqual([1653, -360, []])
		}
	})

	it("another format of their list take its levels, their tab stops staying where they show", async () => {
		const square = { type: "list.library", format: "square" } as DocxEditorCommand
		const defined = {
			type: "list.define",
			levels: [{ format: "decimal", text: "(%1)", start: 1, jc: "left" }]
		} as unknown as DocxEditorCommand

		for (const [style, flat, deep] of [
			["", [], []],
			["Margin", [], []],
			["Stops", [4320], [4320]],
			["MarginStops", [4893], [4893]]
		] as const)
			for (const command of [square, defined]) {
				expect(await reopened(await open(WIDTH, FLAT(style)), command)).toEqual([720, -360, flat])
				expect((await reopened(await open(WIDTH, DEEP(style)), command))[2]).toEqual(deep)
			}

		// Moved on, it takes the next level of the new format's list.
		expect(await reopened(await open(WIDTH, FLAT("Margin")), square, "list.indent")).toEqual([1080, -360, []])
		expect(await reopened(await open(WIDTH, FLAT("Stops")), "list.restart")).toEqual([720, -360, [4320]])
	})

	it("another format of their list keep the tab after each level's label, beside a paragraph's own stops", async () => {
		const stopped = ALIGNED.replace(/ fo:text-indent=/gu, (found: string) => ` text:list-tab-stop-position="0.8in"${found}`)

		expect(stopped).not.toBe(ALIGNED)

		for (const relative of ["true", "false"])
			for (const command of [
				{ type: "list.library", format: "lowerLetterParen" },
				{ type: "list.library", format: "decimalPeriod" },
				{ type: "list.define", levels: [{ format: "decimal", text: "(%1)", start: 1, jc: "left" }] }
			] as unknown as readonly DocxEditorCommand[]) {
				const editing = await editOdt(
					odtBytes({
						automatic: stopped + AUTOMATIC,
						body: DEEP("Stops"),
						settings: `<config:config-item config:name="TabsRelativeToIndent" config:type="boolean">${relative}</config:config-item>`
					})
				)
				const { session, editor } = editing

				session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1)))
				expect(await editor.execute(command)).toBe(true)

				const { bytes } = await saveOdt(editing)
				const content = await zipPartText(bytes)
				const made = content.split("</text:list-style>")[1] ?? ""

				// The levels below the one changed, written anew as they were.
				expect(made.match(/ text:list-tab-stop-position="57\.6pt"/gu)).toHaveLength(2)
				expect(placed(await editOdt(bytes, { prove: false }))[2]).toEqual([1152, relative === "true" ? 5400 : 4320])
			}
	})

	it("another list place them as that list's levels do, in a document with both kinds", async () => {
		const aligned =
			'<text:list-style style:name="L2"><text:list-level-style-bullet text:level="1" text:bullet-char="•"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.25in" fo:margin-left="0.5in"/></style:list-level-properties></text:list-level-style-bullet></text:list-style>'
		const body = `${FLAT("Margin")}<text:p>between</text:p><text:list text:style-name="L2">${styled("bullet", "Margin")}</text:list>`

		expect((await after(await open(WIDTH + aligned, body), "list.bullet")).shown).toEqual([720, -360, []])
	})

	it("no list at all keep their text where it was", async () => {
		for (const level of [WIDTH, ALIGNED]) {
			const editing = await open(level, FLAT())
			const { session } = editing

			expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)

			const left = joinBackward(session.state, session.formats)

			expect(left !== null && left !== false && session.dispatch(left)).toBe(true)
			expect(placed(editing)).toEqual([720, 0, []])
			expect(placed(await again(editing))).toEqual([720, 0, []])
		}
	})

	it("a list of the document take that list's place", async () => {
		const bullets = `<text:list-style style:name="L2">${[1, 2]
			.map(
				n =>
					`<text:list-level-style-bullet text:level="${n}" text:bullet-char="•"><style:list-level-properties text:space-before="${n * 0.5}in" text:min-label-width="0.2in"/></text:list-level-style-bullet>`
			)
			.join("")}</text:list-style>`
		const body = (style: string): string =>
			`${FLAT(style)}<text:p>between</text:p><text:list text:style-name="L2">${item("bullet")}</text:list>`

		expect((await after(await open(WIDTH + bullets, body("")), "list.bullet")).shown).toEqual([1008, -288, []])
		expect((await after(await open(WIDTH + bullets, body("")), "list.bullet", "list.indent")).shown).toEqual([1728, -288, []])
		expect((await after(await open(WIDTH + bullets, body("Margin")), "list.bullet")).shown).toEqual([1581, -288, []])

		// Numbers start a new list on the document's.
		const numbered = (style: string): string =>
			`<text:list text:style-name="L2">${item("one") + styled("two", style)}</text:list><text:p>between</text:p>${list(item("three"))}`

		expect((await after(await open(WIDTH + bullets, numbered("")), "list.numbered")).shown).toEqual([720, -360, []])
		expect((await after(await open(WIDTH + bullets, numbered("Margin")), "list.numbered", "list.indent")).shown).toEqual([
			1653,
			-360,
			[]
		])
	})

	it("another level in a list restarted here", async () => {
		expect((await after(await open(WIDTH, FLAT()), "list.restart", "list.indent")).shown).toEqual([1080, -360, []])
		expect((await after(await open(WIDTH, FLAT("Margin")), "list.restart", "list.indent")).shown).toEqual([1653, -360, []])
	})

	it("another level all move, and none does at the first one", async () => {
		const editing = await open(WIDTH, FLAT())
		const { session, editor } = editing
		const doc = session.state.doc

		expect(await editor.execute({ type: "list.outdent" })).toBe(false)
		expect(session.state.doc).toBe(doc)

		session.dispatch(session.state.tr.setSelection(new AllSelection(session.state.doc)))
		expect((await after(editing, "list.indent")).shown).toEqual([1080, -360, []])
		session.state.doc.forEach(node => expect(node.attrs["indent"]).toEqual({ start: 1080, hanging: 360 }))
	})

	it("another level keep every indent of their own in a .docx", async () => {
		const editing = await open(WIDTH, FLAT(), "docx")

		expect(await editing.editor.execute({ type: "list.indent" })).toBe(true)
		expect(placed(editing)).toEqual([720, -360, []])
	})
})

describe("ODT Enter in a paragraph starting a page", () => {
	it("saves the page break on the first half only", async () => {
		const bytes = odtBytes({
			styles: '<style:style style:name="Standard" style:family="paragraph"/>',
			automatic:
				'<style:style style:name="B" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:break-before="page"/></style:style>',
			body: '<text:p>before</text:p><text:p text:style-name="B">text</text:p>'
		})

		for (const offset of [0, 2, 4]) {
			const editing = await editOdt(bytes)
			const { session } = editing

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 1) + 1 + offset)))

			const split = splitParagraph(session.state, session.formats)

			expect(split !== null && session.dispatch(split)).toBe(true)
			session.dispatch(session.state.tr.insertText("x"))

			const saved = await editOdt((await saveOdt(editing)).bytes, { prove: false })
			const flags: unknown[] = []

			saved.session.state.doc.forEach(node => flags.push(node.attrs["pageBreakBefore"] === true))
			expect(flags, String(offset)).toEqual([false, true, false])
		}
	})
})

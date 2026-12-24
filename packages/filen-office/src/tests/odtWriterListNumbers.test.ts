import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { parseXml, type XmlDocument } from "@filen/office/core/xml"
import { NumberingCounters, PropsStore, parseNumbering, parseStyles } from "../core/docx/index"
import { translateOdt } from "../core/odt/index"
import { proveOdtWritten, writeOdt } from "../core/odt/write/writer"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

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

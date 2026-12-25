import { unzipSync } from "fflate"
import { Fragment, Slice, type Node } from "prosemirror-model"
import { NodeSelection, TextSelection, type Transaction } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { buildDocxModel, openDocxPackage, type DocxPackage } from "@filen/office/core/docx"
import {
	DocxEditorSession,
	docxSchema,
	openDocxEditContext,
	parseDocxEditorCommand,
	replaceAll,
	type DocxEditContext
} from "@filen/office/core/docx/edit"
import { prepareDocxSave, saveDocx } from "@filen/office/core/docx/write"
import { bindingsKnown, boundControls, unmappedKeys } from "../core/docx/forms/binding"
import {
	controlKey,
	controlOf,
	DEFAULT_PLACEHOLDERS,
	prefixMappings,
	simpleBinding,
	sourceControl,
	type ControlState
} from "../core/docx/forms/controls"
import { SetAttrsStep } from "../core/docx/edit/attrs"
import { DEFAULT_EDIT_STRINGS, type DocxEditStrings } from "../core/docx/edit/context"
import { formatControlDate, parseControlDate } from "../core/docx/forms/dates"
import { datePicture } from "../core/docx/fields/evaluate"
import { boundIndex } from "../core/docx/forms/positions"
import { formChecks } from "../core/docx/write/checks/forms"
import { parseXml } from "@filen/office/core/xml"
import { FORMS_AFTER, FORMS_BEFORE, shortDatePicture } from "../core/docx/edit/handlers/forms"
import { REVIEW_TRANSFORMER } from "../core/docx/edit/handlers/review"
import { resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { markCommand } from "../core/docx/edit/invariants/index"
import { NO_SOURCE } from "../core/docx/edit/schema"
import { FORM_HITS } from "../core/docx/forms/hits"
import type { PagedEditor } from "../core/docx/paged/editor"
import { storySessionOf } from "../core/docx/forms/sessions"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"
import { formOps } from "./fuzz/ops/forms"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"

// Content controls and legacy form fields: reading w:sdtPr, form commands, placeholders, locks, data binding,
// repeating sections, new controls, the writer's splices and Gate 2's checks.

const nodes = docxSchema.nodes
const decoder = new TextDecoder()

// The forms transformers around tracked changes, as handlers/index.ts registers them.
function transformer(tr: Transaction, session: DocxEditorSession): Transaction {
	return FORMS_AFTER(REVIEW_TRANSFORMER?.(FORMS_BEFORE(tr, session), session) ?? FORMS_BEFORE(tr, session), session)
}

interface Opened {
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
	readonly session: DocxEditorSession
}

async function open(source: SyntheticDocx | Uint8Array, author?: string, strings?: DocxEditStrings): Promise<Opened> {
	const opened = await openDocxPackage(bytesSource(source instanceof Uint8Array ? source : buildDocx(source)))

	if (!opened.ok) throw new Error(opened.reason)

	const model = await buildDocxModel(opened.package)
	const context = await openDocxEditContext(opened.package, model, {
		...(author === undefined ? {} : { author, clock: () => Date.UTC(2026, 9, 12) }),
		...(strings === undefined ? {} : { strings })
	})

	return { pkg: opened.package, context, session: new DocxEditorSession(context, { transformer }) }
}

async function save(opened: Opened): Promise<Uint8Array> {
	return (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [opened.session] })).bytes as Uint8Array
}

function part(bytes: Uint8Array, name: string): string {
	const entry = unzipSync(bytes)[name]

	if (entry === undefined) throw new Error(`no ${name}`)

	return decoder.decode(entry)
}

function find(session: DocxEditorSession, text: string): number {
	let at = -1

	session.state.doc.descendants((node, pos) => {
		if (at < 0 && node.isText && node.text?.includes(text) === true) at = pos + (node.text?.indexOf(text) ?? 0)

		return at < 0
	})

	if (at < 0) throw new Error(`no "${text}"`)

	return at
}

// Where the last text node holding `text` has it.
function findLast(session: DocxEditorSession, text: string): number {
	let at = -1

	session.state.doc.descendants((node, pos) => {
		if (node.isText && node.text?.includes(text) === true) at = pos + node.text.lastIndexOf(text)
	})

	if (at < 0) throw new Error(`no "${text}"`)

	return at
}

function select(session: DocxEditorSession, from: number, to = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function control(session: DocxEditorSession) {
	return session.snapshot().context.control
}

function run(command: object, session: DocxEditorSession): boolean {
	const parsed = parseDocxEditorCommand(command)

	if (parsed === undefined) throw new Error(`invalid ${JSON.stringify(command)}`)

	return session.execute(parsed)
}

// The revision marks on a node's inline content.
function revisionMarks(node: Node): string[] {
	const out: string[] = []

	node.descendants(child => {
		for (const mark of child.marks)
			if (["insertion", "deletion", "move_from", "move_to", "format_change"].includes(mark.type.name)) out.push(mark.type.name)
	})

	return out
}

const BOOKMARK = '<w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/>'

const CHECKBOX = (checked: boolean, extra = ""): string =>
	`<w:sdt><w:sdtPr><w:tag w:val="agree"/><w:id w:val="101"/>${extra}<w14:checkbox><w14:checked w14:val="${checked ? "1" : "0"}"/>` +
	'<w14:checkedState w14:val="2612" w14:font="MS Gothic"/><w14:uncheckedState w14:val="2610" w14:font="MS Gothic"/></w14:checkbox>' +
	`</w:sdtPr><w:sdtContent><w:r><w:rPr><w:rFonts w:ascii="MS Gothic" w:eastAsia="MS Gothic" w:hint="eastAsia"/></w:rPr><w:t>${checked ? "☒" : "☐"}</w:t></w:r></w:sdtContent></w:sdt>`

const LIST = (kind: "dropDownList" | "comboBox", shown: string, placeholder = false): string =>
	`<w:sdt><w:sdtPr><w:alias w:val="Fruit"/><w:id w:val="102"/>${placeholder ? "<w:showingPlcHdr/>" : ""}<w:${kind}>` +
	'<w:listItem w:value="Choose an item."/><w:listItem w:displayText="Apple" w:value="A"/><w:listItem w:displayText="Pear" w:value="P"/>' +
	`</w:${kind}></w:sdtPr><w:sdtContent><w:r>${placeholder ? '<w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr>' : ""}<w:t>${shown}</w:t></w:r></w:sdtContent></w:sdt>`

const DATE_BLOCK =
	'<w:sdt><w:sdtPr><w:id w:val="103"/><w:showingPlcHdr/><w:date><w:dateFormat w:val="d MMMM yyyy"/><w:lid w:val="en-GB"/>' +
	'<w:storeMappedDataAs w:val="dateTime"/><w:calendar w:val="gregorian"/></w:date></w:sdtPr><w:sdtContent>' +
	'<w:p><w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr><w:t>Click or tap to enter a date.</w:t></w:r></w:p></w:sdtContent></w:sdt>'

const TEXT_PLACEHOLDER = (lock = "", extra = ""): string =>
	`<w:sdt><w:sdtPr><w:id w:val="104"/>${lock === "" ? "" : `<w:lock w:val="${lock}"/>`}<w:placeholder><w:docPart w:val="DefaultPlaceholder_-1854013440"/></w:placeholder>` +
	`<w:showingPlcHdr/>${extra}</w:sdtPr><w:sdtContent><w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr><w:t>Click or tap here to enter text.</w:t></w:r></w:sdtContent></w:sdt>`

const PLACEHOLDER_STYLE =
	'<w:style w:type="character" w:styleId="PlaceholderText"><w:name w:val="Placeholder Text"/><w:rPr><w:color w:val="808080"/></w:rPr></w:style>'

const STYLES = {
	name: "word/styles.xml",
	contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
	data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${PLACEHOLDER_STYLE}</w:styles>`
}

const STYLED = { parts: [STYLES], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] }

function inParagraph(inner: string): string {
	return `<w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r>${inner}<w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p>`
}

describe("content controls: reading", () => {
	it("reads checkbox, list, date, binding, lock, placeholder and repeating section properties", async () => {
		const { session } = await open({
			body:
				inParagraph(CHECKBOX(true)) +
				inParagraph(LIST("dropDownList", "Apple")) +
				DATE_BLOCK +
				inParagraph(
					TEXT_PLACEHOLDER(
						"sdtLocked",
						'<w:dataBinding w:prefixMappings="xmlns:ns0=\'urn:x\'" w:xpath="/ns0:a[1]/ns0:b[2]" w:storeItemID="{11111111-2222-3333-4444-555555555555}"/><w:text w:multiLine="1"/>'
					)
				)
		})
		const part = session.story.part
		const infos = Array.from({ length: part.sdts.count }, (_, row) => sourceControl(part, part.sdts.item[row] ?? -1))

		expect(infos.map(info => info.type)).toEqual(["checkbox", "dropDownList", "date", "plainText"])
		expect(infos[0]?.checkbox).toEqual({
			checked: true,
			checkedChar: 0x2612,
			checkedFont: "MS Gothic",
			uncheckedChar: 0x2610,
			uncheckedFont: "MS Gothic"
		})
		expect(infos[1]?.items).toEqual([
			// Value-only, as Word writes its first entry: kept so when written again.
			{ text: "Choose an item.", value: "Choose an item.", valueOnly: true },
			{ text: "Apple", value: "A" },
			{ text: "Pear", value: "P" }
		])
		expect(infos[2]?.date).toEqual({ iso: null, format: "d MMMM yyyy", lid: "en-GB", calendar: "gregorian", storeAs: "dateTime" })
		expect(infos[2]?.showingPlaceholder).toBe(true)
		expect(infos[3]).toMatchObject({ lock: "sdtLocked", multiLine: true, docPart: "DefaultPlaceholder_-1854013440" })
		expect(simpleBinding(infos[3]?.binding ?? { xpath: "", prefixMappings: "", storeItemID: "" })).toEqual({
			store: "11111111-2222-3333-4444-555555555555",
			steps: [
				{ uri: "urn:x", local: "a", index: 1 },
				{ uri: "urn:x", local: "b", index: 2 }
			],
			key: "11111111-2222-3333-4444-555555555555|{urn:x}a[1]/{urn:x}b[2]"
		})
	})

	it("takes only absolute element paths as bindings it updates", () => {
		const binding = (xpath: string, mappings = "xmlns:ns0='urn:x'") =>
			simpleBinding({ xpath, prefixMappings: mappings, storeItemID: "{11111111-2222-3333-4444-555555555555}" })

		expect(binding("/ns0:a/ns0:b[3]")?.steps.map(step => step.index)).toEqual([1, 3])
		expect(binding("/a[1]/b[1]", "")?.steps.map(step => step.uri)).toEqual(["", ""])
		for (const complex of ["position()<last()-1", "//ns0:a", "/ns0:a[@x='1']", "/ns0:a/text()", "/ns1:a", "/ns0:a/@b", "/ns0:a[0]"])
			expect(binding(complex)).toBeUndefined()
		expect(simpleBinding({ xpath: "/a[1]", prefixMappings: "", storeItemID: "not-a-guid" })).toBeUndefined()
		expect([...prefixMappings("xmlns:ns0='urn:a' xmlns:ns1=\"urn:b\" ")]).toEqual([
			["ns0", "urn:a"],
			["ns1", "urn:b"]
		])
	})
})

describe("content controls: dates", () => {
	it("formats Word date pictures in the control's language and calendar", () => {
		expect(formatControlDate("2026-10-12", "d MMMM yyyy", "en-GB")).toBe("12 October 2026")
		expect(formatControlDate("2026-03-05", "M/d/yyyy", "en-US")).toBe("3/5/2026")
		expect(formatControlDate("2026-03-05", "dd.MM.yy", "de-DE")).toBe("05.03.26")
		expect(formatControlDate("2026-10-12", "dddd, MMMM dd, yyyy", "en-US")).toBe("Monday, October 12, 2026")
		expect(formatControlDate("2026-10-12", "ddd d MMM", "fr-FR")).toBe(
			`${new Intl.DateTimeFormat("fr-FR", { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 9, 12)))} 12 ${new Intl.DateTimeFormat("fr-FR", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 9, 12)))}`
		)
		expect(formatControlDate("2026-10-12", "'Day' d 'of' MMMM", "en-US")).toBe("Day 12 of October")
		expect(formatControlDate("2026-10-12", "h:mm AM/PM", "en-US")).toBe("12:00 AM")
		expect(formatControlDate("2026-10-12", "yyyy", "ko-KR", "korea")).toBe("4359")
		expect(formatControlDate("2026-10-12", null, "en-US")).toBe("10/12/2026")
		expect(formatControlDate("2026-10-12", "d/M/yyyy", "not a tag!")).toBe("12/10/2026")
	})
})

describe("content controls: commands", () => {
	it("toggles a checkbox with its glyph and font, writes w14:checked and undoes", async () => {
		const opened = await open({ body: inParagraph(CHECKBOX(false)) })
		const session = opened.session

		select(session, find(session, "☐"))
		expect(control(session)).toMatchObject({ kind: "control", type: "checkbox", checked: false, tag: "agree", locked: null })
		expect(session.snapshot().enabled["control.check"]).toBe(true)
		expect(run({ type: "control.check" }, session)).toBe(true)
		expect(control(session)?.checked).toBe(true)
		expect(find(session, "☒")).toBeGreaterThan(0)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w14:checked w14:val="1"/>')
		expect(xml).toContain("<w:t>☒</w:t>")
		expect(xml).toContain('<w:id w:val="101"/>')

		expect(run({ type: "history.undo" }, session)).toBe(true)
		expect(find(session, "☐")).toBeGreaterThan(0)
		expect(control(session)?.checked).toBe(false)
	})

	it("does not let typing change a checkbox, a drop-down list or locked content", async () => {
		const { session } = await open({
			body: inParagraph(CHECKBOX(false)) + inParagraph(LIST("dropDownList", "Apple")) + inParagraph(TEXT_PLACEHOLDER("contentLocked"))
		})

		const box = find(session, "☐")

		expect(session.dispatch(session.state.tr.insertText("x", box, box + 1))).toBe(false)
		// Next to it is outside it.
		expect(session.dispatch(session.state.tr.insertText("x", box + 1))).toBe(true)

		for (const text of ["Apple", "Click or tap"]) {
			const at = find(session, text) + 1

			expect(session.dispatch(session.state.tr.insertText("x", at))).toBe(false)
		}

		// Formatting locked content is editing it too; formatting a checkbox is not.
		const locked = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.addMark(locked, locked + 5, docxSchema.marks.bold.create({ value: true })))).toBe(false)

		expect(session.dispatch(session.state.tr.addMark(box, box + 1, docxSchema.marks.bold.create({ value: true })))).toBe(true)
	})

	it("keeps a control locked against deletion, and deletes an unlocked one with the text around it", async () => {
		const { session } = await open({ body: inParagraph(TEXT_PLACEHOLDER("sdtLocked")) + inParagraph(TEXT_PLACEHOLDER()) })
		const first = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.delete(first - 3, first + 35))).toBe(false)

		const second = session.state.doc.textContent.lastIndexOf("Click or tap")

		expect(second).toBeGreaterThan(0)

		const at = (() => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (node.isText && node.text?.startsWith("Click or tap") === true) found = pos
			})

			return found
		})()

		expect(session.dispatch(session.state.tr.delete(at - 3, at + 34))).toBe(true)
		expect(session.state.doc.textContent.match(/Click or tap/g)?.length).toBe(1)
	})

	it("chooses a list entry: its display text, w:lastValue, the placeholder gone", async () => {
		const opened = await open({ body: inParagraph(LIST("dropDownList", "Choose an item.", true)), ...STYLED })
		const session = opened.session

		select(session, find(session, "Choose") + 2)
		expect(control(session)).toMatchObject({ type: "dropDownList", placeholder: true, title: "Fruit", value: null })
		expect(run({ type: "control.choose", value: "missing" }, session)).toBe(false)
		expect(run({ type: "control.choose", value: "P" }, session)).toBe(true)
		expect(control(session)).toMatchObject({ value: "P", placeholder: false })

		const pear = find(session, "Pear")
		const marks = session.state.doc.nodeAt(pear)?.marks.map(mark => mark.type.name) ?? []

		expect(marks).not.toContain("char_style")

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w:dropDownList w:lastValue="P">')
		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).toContain("<w:t>Pear</w:t>")

		// The value-only entry shows the placeholder again.
		select(session, find(session, "Pear") + 1)
		expect(run({ type: "control.choose", value: "Choose an item." }, session)).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: true, value: null })
	})

	it("saves the choice of a list entry without a value of its own", async () => {
		const list = LIST("dropDownList", "Choose an item.", true).replace(
			/<w:listItem [^>]*w:value="P"[^>]*\/>/,
			'<w:listItem w:displayText="Pear"/>'
		)
		const opened = await open({ body: inParagraph(list), ...STYLED })
		const session = opened.session

		expect(list).toContain('<w:listItem w:displayText="Pear"/>')
		select(session, find(session, "Choose") + 2)
		expect(run({ type: "control.choose", value: "" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w:dropDownList w:lastValue="">')
		expect(xml).toContain("<w:t>Pear</w:t>")
	})

	it("sets a block date control's date, formatted as its picture says, and clears it, keeping the last date", async () => {
		const opened = await open({ body: DATE_BLOCK, ...STYLED })
		const session = opened.session

		select(session, find(session, "Click") + 2)
		expect(control(session)).toMatchObject({ type: "date", placeholder: true, dateFormat: "d MMMM yyyy" })
		expect(run({ type: "control.date", iso: "2026-10-12" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe("12 October 2026")
		expect(control(session)).toMatchObject({ date: "2026-10-12", placeholder: false })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w:date w:fullDate="2026-10-12T00:00:00Z">')
		expect(xml).not.toContain("showingPlcHdr")

		select(session, 3)
		expect(run({ type: "control.clear" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe("Click or tap to enter a date.")
		// The last date stays as w:fullDate under the placeholder.
		expect(control(session)).toMatchObject({ date: "2026-10-12", placeholder: true })

		const cleared = part(await save(opened), "word/document.xml")

		expect(cleared).toContain('<w:date w:fullDate="2026-10-12T00:00:00Z">')
		expect(cleared).toContain("showingPlcHdr")
	})
})

describe("content controls: placeholders", () => {
	it("turns a placeholder into text once part of it is deleted (w:showingPlcHdr and its style go)", async () => {
		const opened = await open({ body: inParagraph(TEXT_PLACEHOLDER()), ...STYLED })
		const session = opened.session
		const at = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.delete(at, at + 6))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before or tap here to enter text. after")
		expect(control((select(session, find(session, "or tap") + 1), session))).toMatchObject({ placeholder: false })
		expect(session.state.doc.nodeAt(find(session, "or tap"))?.marks.some(mark => mark.type.name === "char_style")).toBe(false)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")
		expect(xml).toContain("or tap here to enter text.")
	})

	it("gives an equation put in for a placeholder no placeholder style", async () => {
		const opened = await open({ body: inParagraph(TEXT_PLACEHOLDER()), ...STYLED })
		const session = opened.session

		select(session, find(session, "Click") + 2)
		expect(run({ type: "equation.insert", latex: "x", display: false }, session)).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: false })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")
		expect(xml).toContain('<m:r><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr><m:t>x</m:t></m:r>')
	})

	it("turns a placeholder into text once part of it is deleted as a tracked change", async () => {
		const opened = await open({ body: inParagraph(TEXT_PLACEHOLDER()), ...STYLED }, "Ada")
		const session = opened.session

		opened.context.review.tracking = true

		const at = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.delete(at + 1, at + 5))).toBe(true)
		expect(control((select(session, find(session, "or tap") + 1), session))).toMatchObject({ placeholder: false })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")
		expect(xml).toMatch(/<w:del [^>]*><w:r>(?:<w:rPr><\/w:rPr>)?<w:delText>lick<\/w:delText><\/w:r><\/w:del>/)
	})

	it("turns a placeholder into text once a comment is anchored in it", async () => {
		const opened = await pagedEditor(buildDocx({ body: inParagraph(TEXT_PLACEHOLDER()), ...STYLED }))
		const { editor } = opened

		opened.context.identity.author = "Ada"
		opened.context.identity.now = () => Date.UTC(2026, 9, 12)

		const session = editor.session
		const at = find(session, "Click or tap")

		select(session, at + 1, at + 5)
		expect(await editor.execute({ type: "comment.add", text: "Which?" })).toBe(true)
		expect(session.state.doc.textContent).toContain("Click or tap here to enter text.")
		expect(control((select(session, find(session, "or tap") + 1), session))).toMatchObject({ placeholder: false })

		const xml = part(
			(await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })).bytes as Uint8Array,
			"word/document.xml"
		)

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")
		expect(xml).toContain("<w:commentReference")
	})

	it("turns a block control's placeholder into text once part of it is deleted, and shows it again once emptied", async () => {
		const block =
			'<w:sdt><w:sdtPr><w:id w:val="105"/><w:showingPlcHdr/></w:sdtPr><w:sdtContent><w:p><w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr>' +
			"<w:t>Click or tap here to enter text.</w:t></w:r></w:p></w:sdtContent></w:sdt>"
		const opened = await open({ body: block, ...STYLED })
		const session = opened.session
		const at = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.delete(at, at + 6))).toBe(true)
		expect(control((select(session, find(session, "or tap") + 1), session))).toMatchObject({ placeholder: false })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")

		const rest = find(session, "or tap")

		expect(session.dispatch(session.state.tr.delete(rest, rest + "or tap here to enter text.".length))).toBe(true)
		expect(session.state.doc.textContent).toBe("Click or tap here to enter text.")
		expect(control((select(session, find(session, "Click") + 1), session))).toMatchObject({ placeholder: true })
	})

	it("types over a placeholder (its text, style and flag go) and brings it back once emptied", async () => {
		const opened = await open({ body: inParagraph(TEXT_PLACEHOLDER()), ...STYLED })
		const session = opened.session
		const at = find(session, "Click or tap") + 5

		expect(session.dispatch(session.state.tr.insertText("Ada", at))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Ada after")
		expect(control((select(session, find(session, "Ada") + 1), session))).toMatchObject({ placeholder: false })

		const ada = find(session, "Ada")

		expect(session.state.doc.nodeAt(ada)?.marks.some(mark => mark.type.name === "char_style")).toBe(false)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain("showingPlcHdr")
		expect(xml).not.toContain("PlaceholderText")

		expect(session.dispatch(session.state.tr.delete(ada, ada + 3))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Click or tap here to enter text. after")

		const back = find(session, "Click or tap")

		expect(session.state.doc.nodeAt(back)?.marks.find(mark => mark.type.name === "char_style")?.attrs["styleId"]).toBe(
			"PlaceholderText"
		)
		select(session, back + 1)
		expect(control(session)).toMatchObject({ placeholder: true })

		const again = part(await save(opened), "word/document.xml")

		expect(again).toContain("<w:showingPlcHdr/>")
		expect(again).toContain('<w:rStyle w:val="PlaceholderText"/>')
	})

	it("empties a block control to its placeholder, and removes a temporary control once typed into", async () => {
		const temporary = TEXT_PLACEHOLDER("", "<w:temporary/>").replace(
			/<w:sdtContent>(.*)<\/w:sdtContent>/,
			"<w:sdtContent><w:p>$1</w:p></w:sdtContent>"
		)
		const opened = await open({ body: p("x") + temporary + p("y"), ...STYLED })
		const session = opened.session
		const at = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.insertText("Typed", at, at + 31))).toBe(true)
		expect(session.state.doc.child(1).type).toBe(nodes.paragraph)
		expect(session.state.doc.textContent).toBe("xTypedy")
		expect(part(await save(opened), "word/document.xml")).not.toContain("<w:sdt>")
	})

	it("adds Word's Placeholder Text style to a document without it, for new controls and placeholders brought back", async () => {
		const opened = await open({
			body: p("Name ") + inParagraph(TEXT_PLACEHOLDER().replace('<w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr>', ""))
		})
		const session = opened.session

		expect(opened.context.styles.byName("Placeholder Text", "character")).toBeUndefined()

		// Typed over and emptied: the placeholder comes back in Word's style.
		const at = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.insertText("Ada", at, at + 32))).toBe(true)
		expect(session.dispatch(session.state.tr.delete(find(session, "Ada"), find(session, "Ada") + 3))).toBe(true)
		expect(
			session.state.doc.nodeAt(find(session, "Click or tap"))?.marks.find(mark => mark.type.name === "char_style")?.attrs["styleId"]
		).toBe("PlaceholderText")

		// A new control shows its placeholder in it too.
		select(session, find(session, "Name") + 5)
		expect(run({ type: "control.insert", kind: "plainText" }, session)).toBe(true)

		const bytes = await save(opened)
		const styles = part(bytes, "word/styles.xml")

		// docx4j__loadAndSave.docx (Word 16): basedOn the default character style, priority 99, semi-hidden.
		expect(styles).toContain(
			'<w:style w:type="character" w:styleId="PlaceholderText"><w:name w:val="Placeholder Text"/><w:uiPriority w:val="99"/>' +
				'<w:semiHidden/><w:rPr><w:color w:val="666666"/></w:rPr></w:style>'
		)
		expect(part(bytes, "word/document.xml").match(/<w:rStyle w:val="PlaceholderText"\/>/g)).toHaveLength(2)

		// Typed over again: the style goes from the content, and from the save once nothing uses it.
		const back = find(session, "Click or tap")

		expect(session.dispatch(session.state.tr.insertText("Bo", back, back + 32))).toBe(true)
		expect(session.state.doc.nodeAt(find(session, "Bo"))?.marks.some(mark => mark.type.name === "char_style")).toBe(false)
	})

	it("keeps a document's own placeholder style", async () => {
		const opened = await open({ body: p("Name "), ...STYLED })
		const session = opened.session

		select(session, find(session, "Name") + 5)
		expect(run({ type: "control.insert", kind: "plainText" }, session)).toBe(true)

		const bytes = await save(opened)

		expect(part(bytes, "word/styles.xml").match(/w:styleId="PlaceholderText"/g)).toHaveLength(1)
		expect(part(bytes, "word/styles.xml")).toContain('<w:color w:val="808080"/>')
	})
})

describe("content controls: data binding", () => {
	const ITEM = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><root xmlns="urn:x"><name>Old</name><other>keep</other></root>'
	const PROPS =
		'<?xml version="1.0" encoding="UTF-8" standalone="no"?><ds:datastoreItem ds:itemID="{11111111-2222-3333-4444-555555555555}" ' +
		'xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs/></ds:datastoreItem>'
	const BOUND = (xpath: string, text: string, id: string): string =>
		`<w:sdt><w:sdtPr><w:id w:val="${id}"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${xpath}" ` +
		`w:storeItemID="{11111111-2222-3333-4444-555555555555}"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>${text}</w:t></w:r></w:sdtContent></w:sdt>`
	const spec = (body: string): SyntheticDocx => ({
		body,
		relationships: [{ id: "rIdX", type: "customXml", target: "../customXml/item1.xml" }],
		parts: [
			{ name: "customXml/item1.xml", data: ITEM },
			{
				name: "customXml/itemProps1.xml",
				contentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml",
				data: PROPS
			},
			{
				name: "customXml/_rels/item1.xml.rels",
				data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps1.xml"/></Relationships>'
			}
		]
	})

	it("writes a simple bound control's new value into its custom XML node", async () => {
		const opened = await open(spec(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "5"))))
		const session = opened.session
		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)

		const bytes = await save(opened)

		expect(part(bytes, "customXml/item1.xml")).toBe(ITEM.replace("<name>Old</name>", "<name>New</name>"))
		expect(
			boundControls(session.story.part, session.state.doc).get(
				"s" +
					String(
						session.state.doc
							.child(0)
							.child(1)
							.marks.find(mark => mark.type.name === "content_control")?.attrs["src"]
					)
			)?.value
		).toBe("New")
	})

	it("saves a bound control's value although an unrelated custom XML item cannot be read", async () => {
		const broken = spec(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "5")))
		const opened = await open({
			...broken,
			relationships: [...(broken.relationships ?? []), { id: "rIdY", type: "customXml", target: "../customXml/item2.xml" }],
			parts: [
				...(broken.parts ?? []),
				{ name: "customXml/item2.xml", data: "<root><unclosed></root>" },
				{
					name: "customXml/itemProps2.xml",
					contentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml",
					data: "<ds:datastoreItem"
				},
				{
					name: "customXml/_rels/item2.xml.rels",
					data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps2.xml"/></Relationships>'
				}
			]
		})
		const session = opened.session

		await bindingsKnown(opened.context)
		expect(unmappedKeys(opened.context).size).toBe(0)

		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)
		expect(part(await save(opened), "customXml/item1.xml")).toBe(ITEM.replace("<name>Old</name>", "<name>New</name>"))
	})

	it("takes a binding whose own custom XML item cannot be read as unmapped, its controls not kept alike", async () => {
		const unreadableItem = spec(
			inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")) + inParagraph(BOUND("/ns0:root/ns0:name", "Old", "8"))
		)
		const opened = await open({
			...unreadableItem,
			parts: (unreadableItem.parts ?? []).map(entry => (entry.name === "customXml/item1.xml" ? { ...entry, data: "<root" } : entry))
		})
		const session = opened.session

		await bindingsKnown(opened.context)
		expect(unmappedKeys(opened.context).size).toBe(1)

		const first = find(session, "Old")

		select(session, first, first + 3)
		expect(session.dispatch(session.state.tr.insertText("One"))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before One afterBefore Old after")
	})

	it("locks a control bound by a path the editor does not update", async () => {
		const { session } = await open(spec(inParagraph(BOUND("/ns0:root[1]/ns0:name[last()]", "Old", "6"))))
		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(control(session)?.locked).toBe("bound")
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(false)
		expect(session.dispatch(session.state.tr.insertText("N", at + 1))).toBe(false)
	})

	it("shows an edited value in the story's other controls bound to the node", async () => {
		const opened = await open(
			spec(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")) + inParagraph(BOUND("/ns0:root/ns0:name", "Old", "8")))
		)
		const session = opened.session
		const first = find(session, "Old")

		select(session, first, first + 3)
		expect(session.dispatch(session.state.tr.insertText("One"))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before One afterBefore One after")

		expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>One</name>")
		expect(run({ type: "history.undo" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Old afterBefore Old after")
	})

	const withHeader = (body: string, header: string): SyntheticDocx => ({
		...spec(body + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>'),
		headers: { rIdH: header }
	})

	it("keeps controls bound to one node in different stories alike as either is edited, undo included", async () => {
		const opened = await open(
			withHeader(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")), inParagraph(BOUND("/ns0:root/ns0:name", "Old", "8")))
		)
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = opened.session
		const header = new DocxEditorSession(opened.context, { transformer, story })
		const at = find(body, "Old")

		select(body, at, at + 3)
		expect(body.dispatch(body.state.tr.insertText("One"))).toBe(true)
		expect(header.state.doc.textContent).toBe("Before One after")
		// The header's change is no undo step of its own.
		expect(run({ type: "history.undo" }, header)).toBe(false)

		const there = find(header, "One")

		select(header, there, there + 3)
		expect(header.dispatch(header.state.tr.insertText("Two"))).toBe(true)
		expect(body.state.doc.textContent).toBe("Before Two after")

		const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array

		expect(part(bytes, "customXml/item1.xml")).toContain("<name>Two</name>")
		expect(part(bytes, "word/document.xml")).toContain("<w:t>Two</w:t>")
		expect(part(bytes, "word/header1.xml")).toContain("<w:t>Two</w:t>")

		// Undoing the header's edit takes the body back with it; the body's own undo then takes both to the start.
		expect(run({ type: "history.undo" }, header)).toBe(true)
		expect(body.state.doc.textContent).toBe("Before One after")
		expect(run({ type: "history.undo" }, body)).toBe(true)
		expect(header.state.doc.textContent).toBe("Before Old after")
		expect(body.state.doc.textContent).toBe("Before Old after")
		expect(run({ type: "history.redo" }, body)).toBe(true)
		expect(header.state.doc.textContent).toBe("Before One after")

		// Emptied: the placeholder in both.
		const one = find(body, "One")

		expect(body.dispatch(body.state.tr.delete(one, one + 3))).toBe(true)
		expect(header.state.doc.textContent).toBe(body.state.doc.textContent)
	})

	it("keeps a comment's range end and reference in a bound control whose value another control changes", async () => {
		const binding =
			'<w:dataBinding w:prefixMappings="xmlns:ns0=\'urn:x\'" w:xpath="/ns0:root/ns0:name" w:storeItemID="{11111111-2222-3333-4444-555555555555}"/>'
		const anchored =
			'<w:p><w:commentRangeStart w:id="0"/><w:r><w:t xml:space="preserve">Before </w:t></w:r>' +
			`<w:sdt><w:sdtPr><w:id w:val="9"/>${binding}<w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Old</w:t></w:r>` +
			'<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:sdtContent></w:sdt></w:p>'
		const opened = await open({
			...spec(anchored + inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7"))),
			comments: '<w:comment w:id="0" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
		})
		const session = opened.session
		const at = findLast(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)

		const anchors: string[] = []

		session.state.doc.descendants(node => {
			if (node.type === nodes.marker || node.type === nodes.comment_ref) anchors.push(String(node.attrs["kind"] ?? "reference"))
		})
		expect(session.state.doc.textContent).toBe("Before NewBefore New after")
		expect(anchors).toEqual(["commentRangeStart", "commentRangeEnd", "reference"])
		expect(part(await save(opened), "word/document.xml")).toContain('<w:commentRangeEnd w:id="0"/>')
	})

	it("passes a bound value once to a span another story holds under two controls bound to the node", async () => {
		const binding =
			'<w:dataBinding w:prefixMappings="xmlns:ns0=\'urn:x\'" w:xpath="/ns0:root/ns0:name" w:storeItemID="{11111111-2222-3333-4444-555555555555}"/>'
		const nested =
			`<w:sdt><w:sdtPr><w:id w:val="9"/>${binding}<w:text/></w:sdtPr><w:sdtContent>` +
			`<w:sdt><w:sdtPr><w:id w:val="10"/>${binding}<w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Old</w:t></w:r></w:sdtContent></w:sdt>` +
			"</w:sdtContent></w:sdt>"
		const opened = await open(withHeader(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")), inParagraph(nested)))
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = opened.session
		const header = new DocxEditorSession(opened.context, { transformer, story })
		const at = find(body, "Old")

		select(body, at, at + 3)
		expect(body.dispatch(body.state.tr.insertText("Kraków"))).toBe(true)
		expect(header.state.doc.textContent).toBe("Before Kraków after")
	})

	it("keeps a pasted copy of a bound control showing the node's value, and in step with the original", async () => {
		const opened = await open(spec(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")) + p("End")))
		const session = opened.session
		const first = session.state.doc.child(0)

		// Typed over first, then the paragraph pasted (with the control in it) after the last one.
		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("Ann"))).toBe(true)

		const copy = session.state.doc.child(0)

		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, copy.nodeSize)))).toBe(true)
		expect(first.textContent).toBe("Before Old after")
		expect(session.state.doc.textContent).toBe("Before Ann afterEndBefore Ann after")

		// Either one edited: the other follows.
		const pos = findLast(session, "Ann")

		expect(pos).toBeGreaterThan(find(session, "Ann"))
		select(session, pos, pos + 3)
		expect(session.dispatch(session.state.tr.insertText("Bob"))).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Bob afterEndBefore Bob after")
		expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>Bob</name>")
	})

	it("shows a bound value in a block control holding a table as one paragraph, as Word refreshes it", async () => {
		const table =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
			'<w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>' +
			p("Old") +
			"</w:tc></w:tr></w:tbl>"
		const block = (id: string, content: string): string =>
			`<w:sdt><w:sdtPr><w:id w:val="${id}"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="/ns0:root[1]/ns0:name[1]" ` +
			`w:storeItemID="{11111111-2222-3333-4444-555555555555}"/></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`
		const opened = await open(spec(block("11", table) + p("x") + block("12", p("Old"))))
		const session = opened.session
		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)

		const last = session.state.doc.child(2)

		expect(last.textContent).toBe("New")
		expect(last.childCount).toBe(1)

		// Typed in the plain one: the table holder becomes one paragraph showing it.
		const there = findLast(session, "New")

		select(session, there, there + 3)
		expect(session.dispatch(session.state.tr.insertText("Two"))).toBe(true)
		expect(session.state.doc.child(0).firstChild?.type.name).toBe("paragraph")
		expect(session.state.doc.textContent).toBe("TwoxTwo")

		const saved = await save(opened)

		expect(part(saved, "word/document.xml")).not.toContain("<w:tbl>")
		expect(part(saved, "customXml/item1.xml")).toContain("<name>Two</name>")
	})

	it("passes on a tracked edit's value untracked, and the value its rejection leaves", async () => {
		const opened = await open(
			withHeader(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")), inParagraph(BOUND("/ns0:root/ns0:name", "Old", "8"))),
			"Ann Author"
		)
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = opened.session
		const header = new DocxEditorSession(opened.context, { transformer, story })
		const at = find(body, "Old")

		opened.context.review.tracking = true
		select(body, at, at + 3)
		expect(body.dispatch(body.state.tr.insertText("New"))).toBe(true)
		expect(header.state.doc.textContent).toBe("Before New after")

		let revisions = 0

		header.state.doc.descendants(node => {
			if (node.marks.some(mark => mark.type.name === "insertion" || mark.type.name === "deletion")) revisions++
		})
		expect(revisions).toBe(0)

		const outcome = resolveChanges(body, storyReviewIndex(body), { all: true }, false)

		expect(outcome.tr).not.toBeNull()
		body.dispatch(outcome.tr as Transaction)
		expect(body.state.doc.textContent).toBe("Before Old after")
		expect(header.state.doc.textContent).toBe("Before Old after")
	})

	it("passes a bound value to the stories a paged editor has not opened yet", async () => {
		const bytes = buildDocx(
			withHeader(inParagraph(BOUND("/ns0:root[1]/ns0:name[1]", "Old", "7")), inParagraph(BOUND("/ns0:root/ns0:name", "Old", "8")))
		)
		const { editor, context, pkg } = await pagedEditor(bytes)
		const story = context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		expect(storySessionOf(context, story.index)).toBeDefined()

		const session = editor.session
		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("One"))).toBe(true)
		expect(editor.storySession(story.index)?.state.doc.textContent).toBe("Before One after")
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(editor.storySession(story.index)?.state.doc.textContent).toBe("Before Old after")
		expect(editor.execute({ type: "history.redo" })).toBe(true)
		await settleAll(editor)

		const saved = (await saveDocx({ pkg, context, sessions: editor.sessions })).bytes as Uint8Array

		expect(part(saved, "word/header1.xml")).toContain("<w:t>One</w:t>")
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(saved))
		editor.dispose()
	})
})

describe("content controls: pasted copies", () => {
	it("keeps a pasted copy of a block control a control with its properties and state, under no id of its own", async () => {
		const opened = await open({ body: DATE_BLOCK + p("End"), ...STYLED })
		const session = opened.session

		select(session, find(session, "Click") + 2)
		expect(run({ type: "control.date", iso: "2026-10-12" }, session)).toBe(true)

		const block = session.state.doc.child(0)

		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, block.nodeSize)))).toBe(true)
		select(session, findLast(session, "October") + 1)
		expect(control(session)).toMatchObject({ type: "date", date: "2026-10-12", placeholder: false })
		expect(run({ type: "control.date", iso: "2026-11-01" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe("12 October 2026End1 November 2026")

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:sdt>/g)).toHaveLength(2)
		expect(xml.match(/<w:id w:val="103"\/>/g)).toHaveLength(1)
		expect(xml).toContain('<w:date w:fullDate="2026-10-12T00:00:00Z">')
		expect(xml).toContain('<w:date w:fullDate="2026-11-01T00:00:00Z">')
	})

	it("keeps a pasted copy of a run-level control one control of its own", async () => {
		const opened = await open({ body: inParagraph(LIST("dropDownList", "Apple")) })
		const session = opened.session
		const paragraph = session.state.doc.child(0)

		select(session, paragraph.nodeSize - 1)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, paragraph.nodeSize)))).toBe(true)

		const copy = findLast(session, "Apple")

		select(session, copy + 1)
		expect(control(session)).toMatchObject({ type: "dropDownList" })
		expect(run({ type: "control.choose", value: "P" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Apple afterBefore Pear after")

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:dropDownList/g)).toHaveLength(2)
		expect(xml.match(/<w:id w:val="102"\/>/g)).toHaveLength(1)
	})
})

describe("content controls: repeating sections", () => {
	const SECTION =
		'<w:sdt><w:sdtPr><w:id w:val="200"/><w15:repeatingSection/></w:sdtPr><w:sdtContent>' +
		'<w:sdt><w:sdtPr><w:id w:val="201"/><w15:repeatingSectionItem/></w:sdtPr><w:sdtContent>' +
		p("Item text") +
		'<w:p><w:r><w:t xml:space="preserve">Name: </w:t></w:r>' +
		TEXT_PLACEHOLDER() +
		"</w:p></w:sdtContent></w:sdt></w:sdtContent></w:sdt>"

	it("adds an item as a copy of the current one and removes it again", async () => {
		const opened = await open({ body: p("x") + SECTION + p("y"), ...STYLED })
		const session = opened.session

		select(session, find(session, "Item text") + 2)
		expect(session.snapshot().enabled["control.item.add"]).toBe(true)
		expect(session.snapshot().enabled["control.item.remove"]).toBe(false)
		expect(run({ type: "control.item.add" }, session)).toBe(true)
		expect(session.state.doc.child(1).childCount).toBe(2)

		// The copy's text control is a control: typing replaces its placeholder.
		const second = session.state.doc.textContent.lastIndexOf("Click")
		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.isText && node.text?.startsWith("Click") === true) at = pos
		})
		expect(second).toBeGreaterThan(0)
		expect(session.dispatch(session.state.tr.insertText("Bo", at + 2))).toBe(true)

		// The copy's inline control is written new.
		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w15:repeatingSectionItem\/>/g)?.length).toBe(2)
		expect(xml.match(/<w:id w:val="201"\/>/g)?.length).toBe(1)
		expect(xml).toContain("<w:t>Bo</w:t>")

		const reopened = await open(await save(opened))

		expect(reopened.session.state.doc.textContent).toContain("Name: Bo")

		select(session, find(session, "Bo"))
		expect(session.snapshot().enabled["control.item.remove"]).toBe(true)
		expect(run({ type: "control.item.remove" }, session)).toBe(true)
		expect(session.state.doc.child(1).childCount).toBe(1)
		expect(session.snapshot().enabled["control.item.remove"]).toBe(false)
	})

	it("inserts a repeating section around the selected paragraphs", async () => {
		const opened = await open({ body: p("one") + p("two") + p("three") })
		const session = opened.session

		select(session, find(session, "one"), find(session, "two") + 2)
		expect(run({ type: "control.insert", kind: "repeatingSection" }, session)).toBe(true)
		expect(session.state.doc.child(0).type).toBe(nodes.sdt)
		expect(controlOf(session.story.part, session.state.doc.child(0))?.type).toBe("repeatingSection")

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toMatch(
			/<w:sdtPr><w:id w:val="-?\d+"\/><w15:repeatingSection\/><\/w:sdtPr><w:sdtContent><w:sdt><w:sdtPr><w:id w:val="-?\d+"\/><w15:repeatingSectionItem\/>/
		)

		const reopened = await open(await save(opened))
		const info = controlOf(reopened.session.story.part, reopened.session.state.doc.child(0))

		expect(info?.type).toBe("repeatingSection")
	})

	it("gives the controls of an added item made in the session identities of their own, one per control", async () => {
		const opened = await open({ body: p("one two") + p("end") })
		const session = opened.session
		const keys = (): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type === nodes.sdt) out.push(controlKey(node))

				const mark = node.marks.find(entry => entry.type.name === "content_control")

				if (mark !== undefined && !out.includes(controlKey(mark))) out.push(controlKey(mark))
			})

			return out
		}

		select(session, find(session, "one"), find(session, "one") + 7)
		expect(run({ type: "control.insert", kind: "plainText" }, session)).toBe(true)

		// Bold over part of it: the control spans two text leaves.
		const at = find(session, "two")

		expect(session.dispatch(session.state.tr.addMark(at, at + 3, docxSchema.marks.bold.create({ value: true })))).toBe(true)
		select(session, find(session, "one"), find(session, "one") + 7)
		expect(run({ type: "control.insert", kind: "repeatingSection" }, session)).toBe(true)

		// Section, item and one text control.
		expect(keys()).toHaveLength(3)

		select(session, find(session, "one") + 1)
		expect(run({ type: "control.item.add" }, session)).toBe(true)
		// The second item and its text control (still one control over two leaves) are new.
		expect(new Set(keys()).size).toBe(5)
		expect(keys()).toHaveLength(5)

		// A third item copied from the second.
		select(session, findLast(session, "one") + 1)
		expect(run({ type: "control.item.add" }, session)).toBe(true)
		expect(new Set(keys()).size).toBe(7)
		expect(keys()).toHaveLength(7)

		const ids = [...part(await save(opened), "word/document.xml").matchAll(/<w:id w:val="(-?\d+)"\/>/g)].map(match => match[1])

		expect(ids).toHaveLength(7)
		expect(new Set(ids).size).toBe(7)
	})
})

describe("content controls: tracked changes", () => {
	it("records a checkbox change as one control holding the deleted and inserted glyphs", async () => {
		const opened = await open({ body: inParagraph(CHECKBOX(false)), settings: "<w:trackRevisions/>" }, "Ann Lee")
		const session = opened.session

		select(session, find(session, "☐"))
		expect(run({ type: "control.check" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:sdt>/g)?.length).toBe(1)
		expect(xml).toMatch(/<w:del [^>]*><w:r>.*<w:delText>☐<\/w:delText>.*<w:ins [^>]*><w:r>.*<w:t>☒<\/w:t>/)
	})
})

const PICTURE_XML =
	'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="a.png"/>' +
	'<pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm>' +
	'<a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>' +
	"</a:graphic></wp:inline></w:drawing></w:r>"
const PICTURE_CONTROL = `<w:p><w:sdt><w:sdtPr><w:id w:val="300"/><w:picture/></w:sdtPr><w:sdtContent>${PICTURE_XML}</w:sdtContent></w:sdt></w:p>`

describe("content controls: tracked form commands", () => {
	it("gives all of a checkbox's content the state the latest toggle wrote, deleted glyphs included", async () => {
		const box =
			'<w:p><w:r><w:t xml:space="preserve">Check: </w:t></w:r><w:sdt><w:sdtPr><w:id w:val="5"/><w14:checkbox><w14:checked w14:val="0"/></w14:checkbox>' +
			"</w:sdtPr><w:sdtContent><w:r><w:t>☐</w:t></w:r></w:sdtContent></w:sdt></w:p>"
		const opened = await open({ body: p("x") + box }, "Ann Lee")
		const session = opened.session
		const states = (): string[] => {
			const out: string[] = []

			session.state.doc.child(1).forEach(child => {
				for (const mark of child.marks) if (mark.type.name === "content_control") out.push(JSON.stringify(mark.attrs["state"]))
			})

			return out
		}

		opened.context.review.tracking = true

		for (const checked of [true, false, true]) {
			select(session, session.state.doc.child(0).nodeSize + 9)
			expect(run({ type: "control.check" }, session)).toBe(true)
			expect(new Set(states())).toEqual(new Set([JSON.stringify({ checked, placeholder: false })]))
		}

		await save(opened)
	})
})

describe("content controls: form commands on content with anchors and revisions", () => {
	const DATE = (content: string, showing = false): string =>
		`<w:sdt><w:sdtPr><w:id w:val="40"/>${showing ? "<w:showingPlcHdr/>" : ""}<w:date${showing ? "" : ' w:fullDate="2026-05-01T00:00:00Z"'}>` +
		'<w:dateFormat w:val="d MMMM yyyy"/><w:lid w:val="en-GB"/><w:storeMappedDataAs w:val="dateTime"/><w:calendar w:val="gregorian"/></w:date>' +
		`</w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`
	const COMMENTED = (shown: string): string =>
		`<w:commentRangeStart w:id="0"/><w:r><w:t>${shown}</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>`
	const COMMENTS = '<w:comment w:id="0" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
	const inside = (control: string, first: string, last = ""): string =>
		control.replace("<w:sdtContent>", `<w:sdtContent>${first}`).replace("</w:sdtContent>", `${last}</w:sdtContent>`)

	it("toggles a checkbox with a bookmark in it both ways, tracked or not", async () => {
		for (const box of [inside(CHECKBOX(false), BOOKMARK), inside(CHECKBOX(false), "", BOOKMARK)])
			for (const tracking of [false, true]) {
				const opened = await open({ body: inParagraph(box) }, "Ann Lee")
				const session = opened.session

				opened.context.review.tracking = tracking

				for (const checked of [true, false]) {
					select(session, findLast(session, checked ? "☐" : "☒"))
					expect(run({ type: "control.check" }, session)).toBe(true)
					expect(control(session)?.checked).toBe(checked)

					const xml = part(await save(opened), "word/document.xml")

					expect(xml.match(/<w:sdt>/g)).toHaveLength(1)
					expect(xml).toContain(`<w14:checked w14:val="${checked ? "1" : "0"}"/>`)
					expect(xml).toContain(`<w:t>${checked ? "☒" : "☐"}</w:t>`)
					expect(xml).toContain('w:name="_GoBack"')
				}
			}
	})

	it("saves the date, choice and placeholder set in controls with a comment or bookmark in them", async () => {
		const dated = await open({ body: inParagraph(DATE(COMMENTED("1 May 2026"))), comments: COMMENTS })

		select(dated.session, find(dated.session, "1 May") + 2)
		expect(run({ type: "control.date", iso: "2026-06-02" }, dated.session)).toBe(true)

		let xml = part(await save(dated), "word/document.xml")

		expect(xml).toContain('<w:date w:fullDate="2026-06-02T00:00:00Z">')
		expect(xml).toContain('<w:commentRangeEnd w:id="0"/>')
		expect(xml.match(/<w:sdt>/g)).toHaveLength(1)

		select(dated.session, find(dated.session, "2 June") + 2)
		expect(run({ type: "control.clear" }, dated.session)).toBe(true)
		xml = part(await save(dated), "word/document.xml")
		expect(xml).toContain("<w:showingPlcHdr/>")
		expect(xml.match(/<w:sdt>/g)).toHaveLength(1)

		const empty = await open({ body: inParagraph(DATE(`<w:r><w:t>Pick a date</w:t></w:r>${BOOKMARK}`, true)) })

		select(empty.session, find(empty.session, "Pick") + 2)
		expect(run({ type: "control.date", iso: "2026-06-02" }, empty.session)).toBe(true)
		xml = part(await save(empty), "word/document.xml")
		expect(xml).toContain('<w:date w:fullDate="2026-06-02T00:00:00Z">')
		expect(xml).not.toContain("showingPlcHdr")

		const list = await open({ body: inParagraph(inside(LIST("dropDownList", "Apple"), "", BOOKMARK)) })

		select(list.session, find(list.session, "Apple") + 2)
		expect(run({ type: "control.choose", value: "P" }, list.session)).toBe(true)
		expect(part(await save(list), "word/document.xml")).toContain('<w:dropDownList w:lastValue="P">')
	})

	it("keeps the state of a control nested in one written with an anchor in it", async () => {
		const nested = `<w:sdt><w:sdtPr><w:id w:val="41"/></w:sdtPr><w:sdtContent>${BOOKMARK}</w:sdtContent></w:sdt>`
		const opened = await open({ body: inParagraph(inside(CHECKBOX(false), "", nested)) })
		const session = opened.session

		select(session, find(session, "☐"))
		expect(run({ type: "control.check" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:sdt>/g)).toHaveLength(2)
		expect(xml).toMatch(/<w:id w:val="41"\/><\/w:sdtPr><w:sdtContent><w:bookmarkStart [^>]*><w:bookmarkEnd [^>]*><\/w:sdtContent>/)
		expect(xml).toContain('<w14:checked w14:val="1"/>')
	})

	it("writes an untracked value as live text after a tracked one", async () => {
		const steps: [string, string, object, object, string][] = [
			[CHECKBOX(false), "☐", { type: "control.check" }, { type: "control.check" }, "☐"],
			[
				LIST("dropDownList", "Apple"),
				"Apple",
				{ type: "control.choose", value: "P" },
				{ type: "control.choose", value: "A" },
				"Apple"
			],
			[
				DATE("<w:r><w:t>1 May 2026</w:t></w:r>"),
				"1 May",
				{ type: "control.date", iso: "2026-06-02" },
				{ type: "control.date", iso: "2026-07-03" },
				"3 July 2026"
			]
		]

		for (const [control, shown, tracked, untracked, value] of steps) {
			const opened = await open({ body: inParagraph(control) }, "Ann Lee")
			const session = opened.session

			opened.context.review.tracking = true
			select(session, find(session, shown))
			expect(run(tracked, session)).toBe(true)
			expect(new Set(revisionMarks(session.state.doc))).toEqual(new Set(["deletion", "insertion"]))

			opened.context.review.tracking = false
			expect(run(untracked, session)).toBe(true)
			expect(session.state.doc.textContent).toBe(`Before ${value} after`)
			expect(revisionMarks(session.state.doc)).toEqual([])
			expect(part(await save(opened), "word/document.xml")).toContain(`<w:t>${value}</w:t>`)
		}
	})

	it("writes over content that is all deleted as live text in its formatting", async () => {
		const deleted =
			'<w:del w:id="70" w:author="Bob" w:date="2020-01-01T00:00:00Z"><w:r><w:rPr><w:b/></w:rPr><w:delText>1 May 2026</w:delText></w:r></w:del>'
		const opened = await open({ body: inParagraph(DATE(deleted)) })
		const session = opened.session

		select(session, find(session, "1 May") + 2)
		expect(run({ type: "control.date", iso: "2026-07-03" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toMatch(/<w:r><w:rPr><w:b\/><\/w:rPr><w:t>3 July 2026<\/w:t><\/w:r>/)
		expect(xml).not.toContain("<w:del ")
	})

	it("keeps a control's formatting when its content starts with a proofing mark or an anchor", async () => {
		for (const first of ['<w:proofErr w:type="spellStart"/>', BOOKMARK, '<w:commentRangeStart w:id="0"/>']) {
			const list = LIST("dropDownList", "Apple").replace("<w:r><w:t>", '<w:r><w:rPr><w:b/><w:sz w:val="40"/></w:rPr><w:t>')
			const last = first.includes("comment") ? '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>' : ""
			const opened = await open({ body: inParagraph(inside(list, first, last)), comments: COMMENTS })
			const session = opened.session

			select(session, find(session, "Apple") + 2)
			expect(run({ type: "control.choose", value: "P" }, session)).toBe(true)
			expect(part(await save(opened), "word/document.xml"), first).toMatch(
				/<w:r><w:rPr><w:b\/><w:sz w:val="40"\/><\/w:rPr><w:t>Pear<\/w:t><\/w:r>/
			)
		}
	})
})

describe("content controls: pictures", () => {
	it("lets a picture control's picture be replaced (Change Picture) and nothing typed into it", async () => {
		const { session } = await open({ body: PICTURE_CONTROL, settings: '<w:documentProtection w:edit="forms" w:enforcement="1"/>' })
		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.drawing) at = pos
		})

		const drawing = session.state.doc.nodeAt(at)

		if (drawing === null) throw new Error("no picture")

		select(session, at)
		expect(control(session)).toMatchObject({ type: "picture" })
		expect(session.dispatch(session.state.tr.insertText("x", at, at + 1))).toBe(false)
		expect(session.dispatch(session.state.tr.replaceWith(at, at + 1, drawing))).toBe(true)
	})
})

describe("content controls: Gate 2", () => {
	it("refuses a checkbox whose glyph is not its state's", async () => {
		const opened = await open({ body: inParagraph(CHECKBOX(false)) })
		const session = opened.session
		const at = find(session, "☐")
		const mark = session.state.doc.nodeAt(at)?.marks.find(item => item.type.name === "content_control")

		if (mark === undefined) throw new Error("no control")

		const state: ControlState = { checked: true }
		const tr = session.state.tr
			.removeMark(at, at + 1, mark)
			.addMark(at, at + 1, docxSchema.marks.content_control.create({ ...mark.attrs, state }))

		expect(session.dispatch(markCommand(tr))).toBe(true)
		await expect(prepareDocxSave({ pkg: opened.pkg, context: opened.context, sessions: [session] })).rejects.toMatchObject({
			reason: "content"
		})
	})
})

describe("content controls: new controls", () => {
	it("inserts each kind of inline control and writes it new", async () => {
		const opened = await open({ body: p("Name ") })
		const session = opened.session
		const end = find(session, "Name") + 5

		for (const kind of ["plainText", "richText", "checkbox", "date", "comboBox"] as const) {
			select(session, end)
			expect(
				run(
					kind === "comboBox"
						? { type: "control.insert", kind, items: [{ text: "Yes", value: "Y" }] }
						: { type: "control.insert", kind },
					session
				)
			).toBe(true)
		}

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:sdt>/g)?.length).toBe(5)
		expect(xml).toContain("<w:text/>")
		expect(xml).toContain('<w14:checked w14:val="0"/>')
		// Word's "Choose an item." entry first.
		expect(xml).toContain(
			'<w:comboBox><w:listItem w:value="Choose an item."/><w:listItem w:displayText="Yes" w:value="Y"/></w:comboBox>'
		)
		expect(xml).toContain('<w:dateFormat w:val="M/d/yyyy"/>')

		const reopened = await open(await save(opened))
		const types: string[] = []

		reopened.session.state.doc.descendants(node => {
			for (const mark of node.marks)
				if (mark.type.name === "content_control" && !types.includes(mark.attrs["type"] as string))
					types.push(mark.attrs["type"] as string)
		})
		expect(types.sort()).toEqual(["checkbox", "comboBox", "date", "richText", "text"])
	})

	it("makes a picture control only around a selected picture", async () => {
		const { session } = await open({ body: p("x") })

		select(session, 1)
		expect(run({ type: "control.insert", kind: "picture" }, session)).toBe(false)
	})

	it("fills in legacy form fields: check box, drop-down and text", async () => {
		const field = (code: string, ffData: string, result = ""): string =>
			`<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="F"/><w:enabled/><w:calcOnExit w:val="0"/>${ffData}</w:ffData></w:fldChar></w:r>` +
			`<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
		const opened = await open({
			body:
				`<w:p>${field("FORMCHECKBOX", '<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>')}</w:p>` +
				`<w:p>${field("FORMDROPDOWN", '<w:ddList><w:listEntry w:val="Red"/><w:listEntry w:val="Blue"/></w:ddList>')}</w:p>` +
				`<w:p>${field("FORMTEXT", "<w:textInput/>", "<w:r><w:t>old</w:t></w:r>")}</w:p>`,
			settings: '<w:documentProtection w:edit="forms" w:enforcement="1"/>'
		})
		const session = opened.session
		const fields: number[] = []

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) fields.push(pos)
		})

		const at = (index: number): boolean =>
			session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, fields[index] ?? 0)))

		at(0)
		expect(control(session)).toMatchObject({ kind: "field", type: "checkbox", checked: false })
		expect(run({ type: "control.check" }, session)).toBe(true)
		at(1)
		expect(run({ type: "control.choose", value: "Blue" }, session)).toBe(true)
		at(2)
		expect(run({ type: "control.text", text: "new value" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w:checkBox><w:sizeAuto/><w:default w:val="0"/><w:checked w:val="1"/></w:checkBox>')
		expect(xml).toContain('<w:ddList><w:result w:val="1"/><w:listEntry w:val="Red"/>')
		expect(xml).toContain("<w:t>new value</w:t>")
		expect(xml).not.toContain("<w:t>old</w:t>")
	})

	const LEGACY_CHECKBOX =
		'<w:p><w:bookmarkStart w:id="0" w:name="Check1"/><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Check1"/><w:enabled/>' +
		'<w:calcOnExit w:val="0"/><w:helpText w:type="text" w:val="Tick &amp; go"/><w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox></w:ffData></w:fldChar></w:r>' +
		'<w:r><w:instrText xml:space="preserve"> FORMCHECKBOX </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
		'<w:r><w:fldChar w:fldCharType="end"/></w:r><w:bookmarkEnd w:id="0"/><w:r><w:t xml:space="preserve"> Agree</w:t></w:r></w:p>'

	function legacyFields(session: DocxEditorSession): number[] {
		const out: number[] = []

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) out.push(pos)
		})

		return out
	}

	it("takes a legacy form field without w:enabled as one that can be filled in", async () => {
		const locked = async (enabled: string): Promise<readonly [string | null | undefined, boolean]> => {
			const { session } = await open({
				body:
					`<w:p><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="F"/>${enabled}<w:checkBox><w:sizeAuto/></w:checkBox></w:ffData></w:fldChar></w:r>` +
					'<w:r><w:instrText xml:space="preserve"> FORMCHECKBOX </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
			})
			let at = 0

			session.state.doc.descendants((node, pos) => {
				if (node.type === nodes.field) at = pos
			})
			session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, at)))

			return [control(session)?.locked, run({ type: "control.check" }, session)]
		}

		expect(await locked("")).toEqual([null, true])
		expect(await locked("<w:enabled/>")).toEqual([null, true])
		expect(await locked('<w:enabled w:val="0"/>')).toEqual(["disabled", false])
	})

	it("keeps a pasted copy of a legacy form field a form field, its w:ffData with it", async () => {
		const opened = await open({ body: LEGACY_CHECKBOX + p("End") })
		const session = opened.session
		const paragraph = session.state.doc.child(0)

		// The paragraph copied into the last one, as a host's paste or a drag-copy without the sanitiser does.
		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, paragraph.nodeSize)))).toBe(true)

		const [original, copy] = legacyFields(session)

		if (original === undefined || copy === undefined) throw new Error("no copy")

		expect(session.state.doc.nodeAt(copy)?.attrs["src"]).toBe(NO_SOURCE)
		session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, copy)))
		// Its bookmark stays with the original: Word shows a copy's empty.
		expect(control(session)).toMatchObject({ kind: "field", type: "checkbox", checked: false, tag: null })
		expect(run({ type: "control.check" }, session)).toBe(true)
		expect(control(session)).toMatchObject({ kind: "field", checked: true })
		session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, original)))
		expect(control(session)).toMatchObject({ kind: "field", checked: false, tag: "Check1" })
	})

	it("writes a pasted legacy form field with its w:ffData, the bookmark staying with the original", async () => {
		const opened = await open({ body: LEGACY_CHECKBOX + p("End") })
		const session = opened.session
		const paragraph = session.state.doc.child(0)

		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, paragraph.nodeSize)))).toBe(true)

		const copy = legacyFields(session)[1]

		if (copy === undefined) throw new Error("no copy")

		session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, copy)))
		expect(run({ type: "control.check" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		// As Word writes pasted copies (govuk__S62A_Questionnaire, poi__form_footnotes): the same w:name, one bookmark.
		expect(xml.match(/<w:name w:val="Check1"\/>/g)).toHaveLength(2)
		expect(xml.match(/<w:bookmarkStart [^>]*w:name="Check1"/g)).toHaveLength(1)
		expect(xml).toContain(
			'<w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Check1"/><w:enabled/><w:calcOnExit w:val="0"/>' +
				'<w:helpText w:type="text" w:val="Tick &amp; go"/><w:checkBox><w:sizeAuto/><w:default w:val="0"/><w:checked w:val="1"/></w:checkBox></w:ffData></w:fldChar>'
		)

		const reopened = await open(await save(opened))
		const fields = legacyFields(reopened.session)
		const tags = fields.map(at => {
			reopened.session.dispatch(reopened.session.state.tr.setSelection(NodeSelection.create(reopened.session.state.doc, at)))

			return control(reopened.session)?.tag
		})

		// Reopened, the copy (no bookmark of its name) shows none either.
		expect(tags).toEqual(["Check1", null])
	})
	it("lets a press toggle a legacy check box pasted into a header that holds no fields of its own", async () => {
		const opened = await open({
			body: LEGACY_CHECKBOX + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: p("Head") }
		})
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = opened.session.state.doc
		const header = new DocxEditorSession(opened.context, { transformer, story })

		expect(header.story.part.fields.count).toBe(0)
		expect(header.story.part.sdts.count).toBe(0)
		select(header, 1)
		expect(header.dispatch(header.state.tr.replaceSelection(body.slice(0, body.child(0).nodeSize)))).toBe(true)

		const at = legacyFields(header)[0]

		if (at === undefined) throw new Error("no pasted field")

		expect(header.state.doc.nodeAt(at)?.attrs["src"]).toBe(NO_SOURCE)

		// The press lands on the field: only what the provider asks of the editor.
		const box = { page: 0, x: 10, y: 10, width: 10, height: 10 }
		const editor = {
			session: header,
			activeStory: story.index,
			hitTest: () => ({ pos: at }),
			rangeRects: (from: number, to: number) => (from === at && to === at + 1 ? [box] : [])
		} as unknown as PagedEditor

		expect(FORM_HITS[0]?.hit(editor, 0, 15, 15)).toMatchObject({ kind: "control", part: "checkbox", pos: at })
	})
})

describe("forms fuzz ops", () => {
	it("registers ops for both harnesses", () => {
		expect(formOps.some(op => op.harness === "paged")).toBe(true)
		expect(formOps.some(op => op.harness === "damage")).toBe(true)
	})
})

describe("content controls: edge cases", () => {
	const ITEM = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><root xmlns="urn:x"><name>Old</name><other>keep</other></root>'
	const STORE = "{11111111-2222-3333-4444-555555555555}"
	const bound = (xpath: string, text: string, id: string, kind = "<w:text/>"): string =>
		`<w:sdt><w:sdtPr><w:id w:val="${id}"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${xpath}" w:storeItemID="${STORE}"/>${kind}` +
		`</w:sdtPr><w:sdtContent><w:r><w:t>${text}</w:t></w:r></w:sdtContent></w:sdt>`
	const NAME = "/ns0:root[1]/ns0:name[1]"
	const withItem = (body: string, item = ITEM): SyntheticDocx => ({
		body,
		relationships: [{ id: "rIdX", type: "customXml", target: "../customXml/item1.xml" }],
		parts: [
			{ name: "customXml/item1.xml", data: item },
			{
				name: "customXml/itemProps1.xml",
				contentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml",
				data: `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ds:datastoreItem ds:itemID="${STORE}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs/></ds:datastoreItem>`
			},
			{
				name: "customXml/_rels/item1.xml.rels",
				data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps1.xml"/></Relationships>'
			}
		]
	})
	const text = (session: DocxEditorSession): string => session.state.doc.textContent

	it("pastes into a plain text control as plain text, so controls bound to one node keep one value", async () => {
		const opened = await open(withItem(inParagraph(bound(NAME, "Old", "7")) + p("End")))
		const session = opened.session
		const paragraph = session.state.doc.child(0)

		select(session, find(session, "Old") + 1)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(0, paragraph.nodeSize)))).toBe(true)

		let controls = 0

		session.state.doc.descendants(node => {
			if (node.marks.some(mark => mark.type.name === "content_control" && mark.attrs["src"] === NO_SOURCE)) controls++
		})
		expect(controls).toBe(0)
		expect(text(session)).toBe("Before OBefore Old afterld afterEnd")
		expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>OBefore Old afterld</name>")
	})

	it("takes a line break into a one-line plain text control as a space, and refuses a break alone", async () => {
		const line =
			'<w:sdt><w:sdtPr><w:id w:val="9"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Ada Lovelace</w:t></w:r></w:sdtContent></w:sdt>'
		const { session } = await open({ body: inParagraph(line) })
		const at = find(session, "Lovelace")

		expect(session.dispatch(session.state.tr.replaceWith(at, at, nodes.break.create({ type: "textWrapping" })))).toBe(false)
		expect(
			session.dispatch(
				session.state.tr.replaceWith(at, at, [
					docxSchema.text("x"),
					nodes.break.create({ type: "textWrapping" }),
					docxSchema.text("y")
				])
			)
		).toBe(true)
		expect(session.state.doc.textContent).toBe("Before Ada x yLovelace after")
	})

	it("keeps hyphens and symbols that come into a plain text control, as content or as plain text", async () => {
		const plain = '<w:sdt><w:sdtPr><w:id w:val="9"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Value</w:t></w:r></w:sdtContent></w:sdt>'
		const hyphen = (soft: boolean) => nodes.hyphen.create({ soft })
		const words = (extra: readonly Node[] = []): Node[] => [
			docxSchema.text("well"),
			hyphen(false),
			docxSchema.text("known"),
			hyphen(true),
			docxSchema.text("x"),
			...extra
		]
		const opened = await open({ body: inParagraph(plain) })
		const session = opened.session

		expect(session.dispatch(session.state.tr.insert(find(session, "Value") + 5, words()))).toBe(true)
		expect(part(await save(opened), "word/document.xml")).toMatch(
			/<w:sdtContent><w:r><w:t>Value<\/w:t><\/w:r><w:r><w:t>well<\/w:t><w:noBreakHyphen\/><w:t>known<\/w:t><w:softHyphen\/><w:t>x<\/w:t><\/w:r><\/w:sdtContent>/
		)

		// A paragraph comes in as its text: symbols as the characters their font draws, but for private use ones.
		const { session: other } = await open({ body: inParagraph(plain) })
		const symbols = (
			[
				[0x20ac, "Arial"],
				[0x61, "Symbol"],
				[0xf061, "Symbol"],
				[0xfc, "Wingdings"],
				[0x61, null],
				[0xf0fc, "Arial"],
				[0xd800, "Arial"],
				[0xffff, "Arial"],
				[-1, "Arial"]
			] as const
		).map(([char, font]) => nodes.symbol.create({ char, font }))
		const at = find(other, "Value") + 1

		select(other, at)
		expect(
			other.dispatch(other.state.tr.replaceSelection(new Slice(Fragment.from(nodes.paragraph.create(null, words(symbols))), 0, 0)))
		).toBe(true)
		expect(text(other)).toBe("Before Vwell\u2011known\u00adx\u20ac\u03b1\u03b1\u2713aalue after")

		const { session: typed } = await open({ body: inParagraph(plain) })

		select(typed, find(typed, "Value") + 2)
		expect(run({ type: "insert.symbol", text: "a\u2011b" }, typed)).toBe(true)
		expect(typed.state.doc.child(0).child(2).type).toBe(nodes.hyphen)
	})

	it("leaves a copy pasted into a rich text control bound to its node no control of its own", async () => {
		const opened = await open(withItem(inParagraph(bound(NAME, "Old", "7", "")) + p("End")))
		const session = opened.session
		const paragraph = session.state.doc.child(0)

		select(session, find(session, "Old") + 1)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(1, paragraph.nodeSize - 1)))).toBe(true)

		const keys = new Set<string>()

		session.state.doc.descendants(node => {
			for (const mark of node.marks) if (mark.type.name === "content_control") keys.add(`${String(mark.attrs["src"])}`)
		})
		expect(keys.size).toBe(1)
		expect(text(session)).toBe("Before OBefore Old afterld afterEnd")
		expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>OBefore Old afterld</name>")
	})

	it("turns Enter into a line break in a multi-line plain text control and ignores it in a one-line one", async () => {
		const line = (multi: boolean): string =>
			`<w:sdt><w:sdtPr><w:id w:val="9"/><w:text${multi ? ' w:multiLine="1"' : ""}/></w:sdtPr><w:sdtContent><w:r><w:t>Ada Lovelace</w:t></w:r></w:sdtContent></w:sdt>`

		for (const multi of [true, false]) {
			const { session } = await open({ body: inParagraph(line(multi)) })

			expect(session.dispatch(session.state.tr.split(find(session, "Lovelace")))).toBe(multi)
			expect(session.state.doc.childCount).toBe(1)

			if (multi) expect(session.state.doc.child(0).child(2).type).toBe(nodes.break)
		}
	})

	it("stores the latest edit's value in a node whose changed controls cannot agree, never a stale one", async () => {
		const checkbox =
			`<w:sdt><w:sdtPr><w:id w:val="5"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${NAME}" w:storeItemID="${STORE}"/>` +
			'<w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent><w:r><w:t>☒</w:t></w:r></w:sdtContent></w:sdt>'
		const opened = await open(
			withItem(inParagraph(bound(NAME, "true", "6")) + inParagraph(checkbox) + p("Free"), ITEM.replace("Old", "true"))
		)
		const session = opened.session
		const at = find(session, "true")

		select(session, at, at + 4)
		expect(session.dispatch(session.state.tr.insertText("Banana"))).toBe(true)
		expect(session.dispatch(session.state.tr.insertText("!", find(session, "Free")))).toBe(true)

		const bytes = await save(opened)

		expect(part(bytes, "customXml/item1.xml")).toContain("<name>Banana</name>")
		expect(part(bytes, "word/document.xml")).toContain("!Free")
	})

	it("syncs controls bound to one node after a review resolution in their story", async () => {
		const opened = await open(
			withItem(inParagraph(bound(NAME, "Old", "7")) + p("mid") + inParagraph(bound("/ns0:root/ns0:name", "Old", "8"))),
			"Ann Lee"
		)
		const session = opened.session

		opened.context.review.tracking = true

		const at = find(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)

		const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, false)

		expect(outcome.tr === null ? false : session.dispatch(outcome.tr as Transaction)).toBe(true)
		expect(text(session)).toBe("Before Old aftermidBefore Old after")
		expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>Old</name>")
	})

	it("keeps hyphens, symbols and field results in a bound value, its other controls and the stored node", async () => {
		const content =
			'<w:r><w:t>COVID</w:t><w:noBreakHyphen/><w:t>19 co</w:t><w:softHyphen/><w:t xml:space="preserve">op </w:t><w:sym w:font="Arial" w:char="20AC"/>' +
			'<w:sym w:font="Symbol" w:char="F061"/><w:sym w:font="Arial" w:char="F0FC"/><w:sym w:font="Arial" w:char="D800"/><w:sym w:font="Arial" w:char="FFFF"/></w:r>' +
			'<w:fldSimple w:instr=" AUTHOR "><w:r><w:t>Ann</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> plan</w:t></w:r>'
		const holding = (id: string): string => bound(NAME, "Old", id).replace("<w:r><w:t>Old</w:t></w:r>", content)
		const value = "COVID\u201119 co\u00adop \u20ac\u03b1Ann plan"
		const item = ITEM.replace("Old", value)

		// Alone, beside another control of the node, and with neither edited.
		for (const [body, edited] of [
			[inParagraph(holding("7")), true],
			[inParagraph(holding("7")) + inParagraph(holding("8")), true],
			[inParagraph(holding("7")) + inParagraph(holding("8")), false]
		] as const) {
			const opened = await open(withItem(body + p("End"), item))
			const session = opened.session
			const values = (): string[] => [...boundControls(session.story.part, session.state.doc).values()].map(entry => entry.value)

			expect(new Set(values())).toEqual(new Set([value]))

			const at = edited ? find(session, " plan") + 5 : find(session, "End") + 3

			select(session, at)
			expect(session.dispatch(session.state.tr.insertText("s", at))).toBe(true)
			expect(new Set(values())).toEqual(new Set([edited ? `${value}s` : value]))

			const again = session.state.doc

			// Settled: an edit elsewhere writes no control again.
			expect(session.dispatch(session.state.tr.insertText("x", find(session, "End")))).toBe(true)
			for (let k = 0; k < again.childCount - 1; k++) expect(session.state.doc.child(k)).toBe(again.child(k))
			expect(part(await save(opened), "customXml/item1.xml")).toBe(edited ? item.replace(value, `${value}s`) : item)
		}
	})

	it("passes on what a combo box stores once its entries change, in its story and others", async () => {
		const combo = (id: string, shown: string, value: string, block: boolean): string => {
			const kind =
				`<w:comboBox${value === "" ? "" : ` w:lastValue="${value}"`}><w:listItem w:displayText="Apple" w:value="A"/>` +
				'<w:listItem w:displayText="Pear" w:value="P"/></w:comboBox>'
			const control = bound(NAME, shown, id, kind)

			return block ? control.replace(/<w:r>.*<\/w:r>/, run => `<w:p>${run}</w:p>`) : `<w:p>${control}</w:p>`
		}

		for (const block of [true, false])
			for (const [shown, value, entries, texts, stored] of [
				// The entry shown removed: free text.
				["Pear", "P", [{ text: "Apple", value: "A" }], ["Pear", "Pear", "Pear", "Pear"], "Pear"],
				// Free text made an entry.
				["Quince", "", [{ text: "Quince", value: "Q" }], ["Quince", "Q", "Q", "Q"], "Q"]
			] as const) {
				const node = value === "" ? shown : value
				const opened = await open({
					...withItem(
						combo("7", shown, value, block) +
							combo("8", shown, value, block) +
							`<w:p>${bound(NAME, node, "9")}</w:p>` +
							'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
						ITEM.replace("Old", node)
					),
					headers: { rIdH: `<w:p>${bound(NAME, node, "10")}</w:p>` }
				})
				const story = opened.context.model.stories.find(entry => entry.kind === "header")

				if (story === undefined) throw new Error("no header")

				const body = opened.session
				const header = new DocxEditorSession(opened.context, { transformer, story })
				const values = (session: DocxEditorSession): string[] =>
					[...boundControls(session.story.part, session.state.doc).values()].map(entry => entry.value)
				const paragraphs = (): string[] => {
					const out: string[] = []

					for (const session of [body, header])
						session.state.doc.descendants(child => {
							if (child.isTextblock && child.content.size > 0) out.push(child.textContent)
						})

					return out
				}
				const before = paragraphs()

				select(body, find(body, shown) + 1)
				expect(run({ type: "control.items", items: entries }, body)).toBe(true)
				expect(paragraphs()).toEqual(texts)
				expect([...values(body), ...values(header)]).toEqual([stored, stored, stored, stored])

				const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array

				expect(part(bytes, "customXml/item1.xml")).toContain(`<name>${stored}</name>`)

				expect(body.execute({ type: "history.undo" })).toBe(true)
				expect(paragraphs()).toEqual(before)
				expect([...values(body), ...values(header)]).toEqual([node, node, node, node])
			}
	})

	it("passes a value holding a non-breaking hyphen to another story's control", async () => {
		const hyphened = (id: string): string =>
			bound(NAME, "Old", id).replace("<w:t>Old</w:t>", "<w:t>COVID</w:t><w:noBreakHyphen/><w:t>19 plan</w:t>")
		const opened = await open({
			...withItem(
				inParagraph(hyphened("7")) + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
				ITEM.replace("Old", "COVID\u201119 plan")
			),
			headers: { rIdH: inParagraph(hyphened("8")) }
		})
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = opened.session
		const header = new DocxEditorSession(opened.context, { transformer, story })
		const at = find(body, "19 plan") + 7

		select(body, at)
		expect(body.dispatch(body.state.tr.insertText("s", at))).toBe(true)
		expect(text(header)).toBe("Before COVID\u201119 plans after")

		const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array

		expect(part(bytes, "customXml/item1.xml")).toContain("<name>COVID\u201119 plans</name>")
	})

	it("mirrors a value as live text into a control whose content is a tracked deletion and insertion", async () => {
		for (const accept of [true, false]) {
			const opened = await open(withItem(inParagraph(bound(NAME, "Ada", "7")) + inParagraph(bound(NAME, "Ada", "8"))), "Ann Lee")
			const session = opened.session

			opened.context.review.tracking = true

			const first = find(session, "Ada")

			select(session, first, first + 3)
			expect(session.dispatch(session.state.tr.insertText("Bob"))).toBe(true)

			const second = findLast(session, "Bob")

			select(session, second, second + 3)
			expect(session.dispatch(session.state.tr.insertText("Cy"))).toBe(true)
			expect(session.state.doc.child(0).textContent).toBe("Before Cy after")
			expect(revisionMarks(session.state.doc.child(0))).toEqual([])
			expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>Cy</name>")

			const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

			expect(outcome.tr === null ? false : session.dispatch(outcome.tr as Transaction)).toBe(true)
			expect(text(session)).toBe(accept ? "Before Cy afterBefore Cy after" : "Before Bob afterBefore Bob after")
		}
	})

	it("keeps a mirrored control with a bookmark in it one control in its new state", async () => {
		const checkbox = (id: string, inside = ""): string =>
			`<w:sdt><w:sdtPr><w:id w:val="${id}"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${NAME}" w:storeItemID="${STORE}"/>` +
			`<w14:checkbox><w14:checked w14:val="0"/></w14:checkbox></w:sdtPr><w:sdtContent><w:r><w:t>☐</w:t></w:r>${inside}</w:sdtContent></w:sdt>`

		for (const holder of [0, 1]) {
			const opened = await open(
				withItem(
					inParagraph(checkbox("5", holder === 0 ? BOOKMARK : "")) + inParagraph(checkbox("6", holder === 1 ? BOOKMARK : "")),
					ITEM.replace("Old", "false")
				)
			)
			const session = opened.session

			select(session, find(session, "☐"))
			expect(run({ type: "control.check" }, session)).toBe(true)
			expect(text(session)).toBe("Before ☒ afterBefore ☒ after")

			const bytes = await save(opened)
			const xml = part(bytes, "word/document.xml")

			expect(xml.match(/<w:sdt>/g)).toHaveLength(2)
			expect(xml.match(/<w14:checked w14:val="1"\/>/g)).toHaveLength(2)
			expect(xml).toContain('w:name="_GoBack"')
			expect(part(bytes, "customXml/item1.xml")).toContain("<name>true</name>")
		}
	})

	it("keeps the tracked change a whole control came in or goes out with when its node's value changes", async () => {
		const revised = (tag: "ins" | "del", id: string): string => {
			const text = tag === "ins" ? "t" : "delText"
			const wrap = (run: string): string => `<w:${tag} w:id="${id}0" w:author="Bob" w:date="2020-01-01T00:00:00Z">${run}</w:${tag}>`

			return (
				`<w:p><w:pPr><w:rPr><w:${tag} w:id="${id}1" w:author="Bob" w:date="2020-01-01T00:00:00Z"/></w:rPr></w:pPr>` +
				wrap(`<w:r><w:${text} xml:space="preserve">Title: </w:${text}></w:r>`) +
				bound(NAME, "Old", id).replace("<w:r><w:t>Old</w:t></w:r>", wrap(`<w:r><w:${text}>Old</w:${text}></w:r>`)) +
				"</w:p>"
			)
		}

		for (const tag of ["ins", "del"] as const)
			for (const first of [true, false])
				for (const tracking of [true, false])
					for (const accept of [true, false]) {
						const label = JSON.stringify({ tag, first, tracking, accept })
						const own = inParagraph(bound(NAME, "Old", "7"))
						const opened = await open(
							withItem((first ? revised(tag, "8") + own : own + revised(tag, "8")) + p("End")),
							"Ann Lee"
						)
						const session = opened.session

						opened.context.review.tracking = tracking

						const at = find(session, "Before ") + 10

						select(session, at)
						expect(session.dispatch(session.state.tr.insertText("er", at)), label).toBe(true)
						expect(session.state.doc.child(first ? 0 : 1).textContent, label).toBe("Title: Older")

						const bytes = await save(opened)

						expect(part(bytes, "word/document.xml"), label).toMatch(
							new RegExp(
								`<w:sdtContent><w:${tag} [^>]*w:author="Bob"[^>]*><w:r>(<w:rPr/>)?<w:${tag === "ins" ? "t" : "delText"}>Older<`
							)
						)
						expect(part(bytes, "customXml/item1.xml"), label).toContain("<name>Older</name>")

						const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

						expect(outcome.tr === null ? false : session.dispatch(outcome.tr as Transaction), label).toBe(true)

						const kept = (tag === "ins") === accept
						const value = tracking && !accept ? "Old" : "Older"
						const paragraphs: string[] = []

						session.state.doc.forEach(child => paragraphs.push(child.textContent))
						expect(paragraphs, label).toEqual(
							kept
								? first
									? [`Title: ${value}`, `Before ${value} after`, "End"]
									: [`Before ${value} after`, `Title: ${value}`, "End"]
								: [`Before ${value} after`, "End"]
						)
					}
	})

	it("keeps a tracked paste of a bound control tracked when it takes its node's value", async () => {
		const opened = await open(withItem(inParagraph(bound(NAME, "Old", "7")) + p("End")), "Ann Lee")
		const session = opened.session
		const copied = session.state.doc.slice(0, session.state.doc.child(0).nodeSize)
		const at = find(session, "Old") + 3

		select(session, at)
		expect(session.dispatch(session.state.tr.insertText("er", at))).toBe(true)

		opened.context.review.tracking = true
		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(copied))).toBe(true)
		expect(text(session)).toBe("Before Older afterEndBefore Older after")

		const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, false)

		expect(outcome.tr === null ? false : session.dispatch(outcome.tr as Transaction)).toBe(true)
		expect(text(session)).toBe("Before Older afterEnd")

		// Part of a placeholder, which comes in whole.
		const empty = await open({ body: inParagraph(TEXT_PLACEHOLDER()) + p("End"), ...STYLED }, "Ann Lee")
		const other = empty.session
		const shown = find(other, "Click")
		const before = text(other)
		const some = other.state.doc.slice(shown, shown + 5)

		empty.context.review.tracking = true
		select(other, find(other, "End") + 3)
		expect(other.dispatch(other.state.tr.replaceSelection(some))).toBe(true)
		expect(text(other)).toBe(`${before}Click or tap here to enter text.`)

		const undone = resolveChanges(other, storyReviewIndex(other), { all: true }, false)

		expect(undone.tr === null ? false : other.dispatch(undone.tr as Transaction)).toBe(true)
		expect(text(other)).toBe(before)
	})

	it("passes on a change made in a pasted copy of a bound control", async () => {
		const box = (id: string): string => bound(NAME, "☐", id, '<w14:checkbox><w14:checked w14:val="0"/></w14:checkbox>')
		const combo = (id: string): string =>
			bound(
				NAME,
				"Pear",
				id,
				'<w:comboBox w:lastValue="P"><w:listItem w:displayText="Apple" w:value="A"/><w:listItem w:displayText="Pear" w:value="P"/></w:comboBox>'
			)
		const asBlock = (control: string): string => control.replace(/<w:r>.*<\/w:r>/, run => `<w:p>${run}</w:p>`)

		for (const block of [true, false])
			for (const tracking of [false, true])
				for (const [control, shown, value, command, after, stored] of [
					[box("7"), "☐", "false", { type: "control.check" }, "☒", "true"],
					[combo("7"), "Pear", "P", { type: "control.items", items: [{ text: "Apple", value: "A" }] }, "Pear", "Pear"],
					[combo("7"), "Pear", "P", { type: "control.choose", value: "A" }, "Apple", "A"]
				] as const) {
					const label = JSON.stringify({ block, tracking, command })
					const opened = await open(
						withItem((block ? asBlock(control) : inParagraph(control)) + p("End"), ITEM.replace("Old", value)),
						"Ann Lee"
					)
					const session = opened.session
					const values = (): string[] =>
						[...boundControls(session.story.part, session.state.doc).values()].map(entry => entry.value)
					const copied = session.state.doc.slice(0, session.state.doc.child(0).nodeSize)

					select(session, session.state.doc.content.size - 1)
					expect(session.dispatch(session.state.tr.insert(session.state.doc.content.size, copied.content)), label).toBe(true)
					expect(values(), label).toEqual([value, value])

					opened.context.review.tracking = tracking
					select(session, findLast(session, shown))
					expect(run(command, session), label).toBe(true)
					expect(values(), label).toEqual([stored, stored])
					expect(text(session).split(after).length, label).toBeGreaterThan(2)
					expect(part(await save(opened), "customXml/item1.xml"), label).toContain(`<name>${stored}</name>`)

					expect(session.execute({ type: "history.undo" }), label).toBe(true)
					expect(values(), label).toEqual([value, value])
				}

		// All of a copy's text typed over.
		const opened = await open(withItem(inParagraph(bound(NAME, "Old", "7", "")) + p("End")))
		const session = opened.session

		expect(session.dispatch(session.state.tr.insert(session.state.doc.content.size, session.state.doc.child(0)))).toBe(true)

		const at = findLast(session, "Old")

		select(session, at, at + 3)
		expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)
		expect(text(session)).toBe("Before New afterEndBefore New after")
	})

	it("gives a copy pasted over a copy of a bound control the node's value again", async () => {
		const asBlock = (control: string): string => control.replace(/<w:r>.*<\/w:r>/, run => `<w:p>${run}</w:p>`)

		for (const block of [false, true])
			for (const range of ["blocks", "text"] as const) {
				if (block && range === "text") continue

				const own = bound(NAME, "Old", "7", "")
				const opened = await open(withItem((block ? asBlock(own) : inParagraph(own)) + p("End")))
				const session = opened.session

				expect(session.dispatch(session.state.tr.insert(session.state.doc.content.size, session.state.doc.child(0)))).toBe(true)

				const start = session.state.doc.child(0).nodeSize + session.state.doc.child(1).nodeSize
				const [from, to] =
					range === "blocks" ? [start, session.state.doc.content.size] : [start + 1, session.state.doc.content.size - 1]
				// The copy's own markup, from before the edit.
				const copied = session.state.doc.slice(from, to)
				const at = find(session, "Old")

				select(session, at, at + 3)
				expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)

				const edited = text(session)

				expect(edited).not.toContain("Old")
				expect(session.dispatch(session.state.tr.replace(from, to, copied))).toBe(true)
				expect(text(session)).toBe(edited)

				const bytes = await save(opened)

				expect(part(bytes, "word/document.xml")).not.toContain("Old")
				expect(part(bytes, "customXml/item1.xml")).toContain("<name>New</name>")
			}
	})

	it("keeps a node's value while a tracked deletion takes out one of its controls", async () => {
		for (const last of [false, true]) {
			const opened = await open(
				withItem(inParagraph(bound(NAME, "Old", "7", "")) + inParagraph(bound(NAME, "Old", "8", "")) + p("End")),
				"Ann Lee"
			)
			const session = opened.session
			const start = last ? session.state.doc.child(0).nodeSize : 0

			opened.context.review.tracking = true
			expect(session.dispatch(session.state.tr.delete(start, start + session.state.doc.child(last ? 1 : 0).nodeSize))).toBe(true)
			expect(text(session)).toBe("Before Old afterBefore Old afterEnd")
			expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>Old</name>")

			// Its value follows the other one's, by undo and redo too, wherever the caret is.
			const at = last ? find(session, "Old") : findLast(session, "Old")

			select(session, find(session, "End"))
			expect(session.dispatch(session.state.tr.insertText("er", at + 3))).toBe(true)

			const edited = text(session)

			expect(edited.match(/Older/g)).toHaveLength(2)
			expect(session.execute({ type: "history.undo" })).toBe(true)
			expect(text(session)).toBe("Before Old afterBefore Old afterEnd")
			expect(session.execute({ type: "history.redo" })).toBe(true)
			expect(text(session)).toBe(edited)
			expect(part(await save(opened), "customXml/item1.xml")).toContain("<name>Older</name>")
		}

		// The only one: the node keeps its value until the deletion is accepted.
		const alone = await open(withItem(inParagraph(bound(NAME, "Old", "7", "")) + p("End")), "Ann Lee")

		alone.context.review.tracking = true
		expect(alone.session.dispatch(alone.session.state.tr.delete(0, alone.session.state.doc.child(0).nodeSize))).toBe(true)
		expect(part(await save(alone), "customXml/item1.xml")).toContain("<name>Old</name>")
	})

	it("passes on a new result of a field in a bound control, in its story and others", async () => {
		const field =
			'<w:r><w:t xml:space="preserve">By </w:t></w:r><w:fldSimple w:instr=" AUTHOR "><w:r><w:t>Ann</w:t></w:r></w:fldSimple>'

		for (const many of [true, false]) {
			const opened = await open({
				...withItem(
					inParagraph(bound(NAME, "Old", "7").replace("<w:r><w:t>Old</w:t></w:r>", field)) +
						inParagraph(bound(NAME, "By Ann", "8")) +
						'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
					ITEM.replace("Old", "By Ann")
				),
				headers: { rIdH: inParagraph(bound(NAME, "By Ann", "9")) }
			})
			const story = opened.context.model.stories.find(entry => entry.kind === "header")

			if (story === undefined) throw new Error("no header")

			const body = opened.session
			const header = new DocxEditorSession(opened.context, { transformer, story })
			let at = -1

			body.state.doc.descendants((node, pos) => {
				if (node.type === nodes.field) at = pos
			})

			const tr = body.state.tr

			if (many) tr.step(new SetAttrsStep([{ pos: at, attrs: { result: "Zed" } }]))
			else tr.setNodeAttribute(at, "result", "Zed")

			expect(body.dispatch(markCommand(tr))).toBe(true)
			expect(body.state.doc.child(1).textContent).toBe("Before By Zed after")
			expect(text(header)).toBe("Before By Zed after")

			const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array

			expect(part(bytes, "customXml/item1.xml")).toContain("<name>By Zed</name>")

			expect(body.execute({ type: "history.undo" })).toBe(true)
			expect(body.state.doc.child(1).textContent).toBe("Before By Ann after")
			expect(text(header)).toBe("Before By Ann after")
		}
	})

	it("stores text typed into a combo box as text unless it is an entry's, and a typed date as Word reads it", async () => {
		const combo =
			`<w:sdt><w:sdtPr><w:id w:val="30"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${NAME}" w:storeItemID="${STORE}"/>` +
			'<w:comboBox w:lastValue="A"><w:listItem w:displayText="Apple" w:value="A"/><w:listItem w:displayText="Pear" w:value="P"/></w:comboBox>' +
			"</w:sdtPr><w:sdtContent><w:r><w:t>Apple</w:t></w:r></w:sdtContent></w:sdt>"

		for (const [typed, stored] of [
			["Banana", "Banana"],
			["Pear", "P"]
		]) {
			const opened = await open(withItem(inParagraph(combo), ITEM.replace("Old", "A")))
			const at = find(opened.session, "Apple")

			select(opened.session, at, at + 5)
			expect(opened.session.dispatch(opened.session.state.tr.insertText(typed ?? ""))).toBe(true)
			expect(part(await save(opened), "customXml/item1.xml")).toContain(`<name>${stored ?? ""}</name>`)
		}

		const date =
			`<w:sdt><w:sdtPr><w:id w:val="12"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="${NAME}" w:storeItemID="${STORE}"/>` +
			'<w:date w:fullDate="2026-01-02T00:00:00Z"><w:dateFormat w:val="d MMMM yyyy"/><w:lid w:val="en-GB"/><w:storeMappedDataAs w:val="dateTime"/>' +
			'<w:calendar w:val="gregorian"/></w:date></w:sdtPr><w:sdtContent><w:r><w:t>2 January 2026</w:t></w:r></w:sdtContent></w:sdt>'

		for (const [typed, stored, fullDate] of [
			["tomorrow", "tomorrow", "2026-01-02T00:00:00Z"],
			["5 March 2026", "2026-03-05T00:00:00", "2026-03-05T00:00:00Z"]
		]) {
			const opened = await open(withItem(inParagraph(date), ITEM.replace("Old", "2026-01-02T00:00:00")))
			const at = find(opened.session, "2 January")

			select(opened.session, at, at + 14)
			expect(opened.session.dispatch(opened.session.state.tr.insertText(typed ?? ""))).toBe(true)

			const bytes = await save(opened)

			expect(part(bytes, "customXml/item1.xml")).toContain(`<name>${stored ?? ""}</name>`)
			expect(/<w:date(?: w:fullDate="([^"]*)")?>/.exec(part(bytes, "word/document.xml"))?.[1] ?? null).toBe(fullDate)
		}
	})

	it("keeps a custom XML node with child elements whole (Word maps only leaf nodes)", async () => {
		const opened = await open(withItem(inParagraph(bound("/ns0:root[1]", "OldKeep", "7"))))
		const at = find(opened.session, "OldKeep")

		select(opened.session, at, at + 7)
		expect(opened.session.dispatch(opened.session.state.tr.insertText("New"))).toBe(true)

		const bytes = await save(opened)

		expect(part(bytes, "customXml/item1.xml")).toBe(ITEM)
		expect(part(bytes, "word/document.xml")).toContain("<w:t>New</w:t>")
	})

	it("keeps controls bound to a node with child elements or to none apart from the first edit, as Word maps neither", async () => {
		for (const xpath of ["/ns0:root[1]", "/ns0:root[1]/ns0:missing[1]"]) {
			const opened = await open(withItem(inParagraph(bound(xpath, "One", "7")) + inParagraph(bound(xpath, "Two", "8"))))
			const session = opened.session
			// Edited right after open: what maps is known by then.
			const at = find(session, "One")

			select(session, at, at + 3)
			expect(session.dispatch(session.state.tr.insertText("New"))).toBe(true)
			expect(text(session)).toBe("Before New afterBefore Two after")
		}
	})

	it("wraps only text typed over a selected control into it, not a change elsewhere", async () => {
		const plain =
			'<w:sdt><w:sdtPr><w:id w:val="45"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Value</w:t></w:r></w:sdtContent></w:sdt>'
		const opened = await open({ body: inParagraph(plain) + p("Other with teh typo") })
		const session = opened.session
		const at = find(session, "Value")

		select(session, at, at + 5)

		const replaced = replaceAll(session.state, "teh", "the")

		expect(replaced !== null && "tr" in replaced && session.dispatch(replaced.tr)).toBe(true)
		expect(part(await save(opened), "word/document.xml")).toContain("<w:t>Other with the typo</w:t>")
	})

	it("appends text typed at the end of an inline control to it", async () => {
		const plain =
			'<w:sdt><w:sdtPr><w:id w:val="45"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Value</w:t></w:r></w:sdtContent></w:sdt>'
		const opened = await open({ body: inParagraph(plain) })
		const session = opened.session

		select(session, find(session, "Value") + 5)
		expect(session.dispatch(session.state.tr.insertText("X"))).toBe(true)
		expect(part(await save(opened), "word/document.xml")).toContain("<w:sdtContent><w:r><w:t>ValueX</w:t></w:r></w:sdtContent>")
	})

	it("replaces all outside locked controls and refuses changing a locked control by putting it back", async () => {
		const locked = (value: string): string =>
			`<w:sdt><w:sdtPr><w:id w:val="61"/><w:lock w:val="contentLocked"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>${value}</w:t></w:r></w:sdtContent></w:sdt>`
		const { session } = await open({
			body:
				'<w:p><w:r><w:t xml:space="preserve">foo </w:t></w:r>' +
				locked("foo") +
				'<w:r><w:t xml:space="preserve"> foo</w:t></w:r></w:p>' +
				inParagraph(CHECKBOX(false))
		})
		const replaced = replaceAll(session.state, "foo", "bar")

		expect(replaced !== null && "tr" in replaced && session.dispatch(replaced.tr)).toBe(true)
		expect(text(session)).toBe("bar foo barBefore ☐ after")
		expect(replaceAll(session.state, "☐", "☒")).toEqual({ refused: "unreplaceable" })

		const from = find(session, "bar")
		const to = findLast(session, "bar") + 3
		let changed = Fragment.empty

		session.state.doc.slice(from, to).content.forEach(node => {
			changed = changed.addToEnd(node.isText ? docxSchema.text((node.text ?? "").replace("foo", "XXX"), node.marks) : node)
		})
		expect(session.dispatch(session.state.tr.replaceWith(from, to, changed))).toBe(false)
	})

	it("formats everything around a control whose content is locked", async () => {
		const locked =
			'<w:sdt><w:sdtPr><w:id w:val="10"/><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent><w:r><w:t>Locked</w:t></w:r></w:sdtContent></w:sdt>'
		const opened = await open({ body: inParagraph(locked) + p("x") })
		const session = opened.session

		select(session, 1, session.state.doc.content.size - 1)
		expect(run({ type: "format.bold" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain("<w:sdtContent><w:r><w:t>Locked</w:t></w:r></w:sdtContent>")
		expect(xml).toContain('<w:r><w:rPr><w:b/><w:bCs/></w:rPr><w:t xml:space="preserve">Before </w:t></w:r>')
	})

	it("pastes a partial copy of a control showing its placeholder with the whole placeholder", async () => {
		const opened = await open({ body: inParagraph(TEXT_PLACEHOLDER("", "<w:text/>")) + p("End") })
		const session = opened.session
		const at = find(session, "Click")

		select(session, find(session, "End") + 3)
		expect(session.dispatch(session.state.tr.replaceSelection(session.state.doc.slice(at + 2, at + 9)))).toBe(true)
		expect(session.state.doc.child(1).textContent).toBe("EndClick or tap here to enter text.")
	})

	it("keeps the positions of bound controls through edits as a fresh walk finds them", async () => {
		const opened = await open(
			withItem(inParagraph(bound(NAME, "Old", "7")) + p("mid") + inParagraph(bound("/ns0:root/ns0:name", "Old", "8")))
		)
		const session = opened.session
		const part = session.story.part

		boundIndex(part, session.state.doc)
		select(session, find(session, "mid") + 1)
		expect(session.dispatch(session.state.tr.split(find(session, "mid") + 1))).toBe(true)
		expect(session.dispatch(session.state.tr.insertText("Z", find(session, "Old") + 1))).toBe(true)
		expect(session.dispatch(session.state.tr.delete(1, 3))).toBe(true)

		const followed = boundIndex(part, session.state.doc)
		const fresh = boundIndex(part, session.state.doc.copy(session.state.doc.content))

		expect([...followed]).toEqual([...fresh])
		expect(text(session)).toBe("fore OZld aftermidBefore OZld after")
	})
})

describe("content controls: dates and legacy text fields", () => {
	it("names months as a date has them, eras and Buddhist years, and reads typed dates with the picture", () => {
		expect(formatControlDate("2026-10-13", "d MMMM yyyy", "ru-RU")).toBe("13 октября 2026")
		expect(formatControlDate("2026-10-13", "MMMM yyyy", "ru-RU")).toBe("октябрь 2026")
		expect(formatControlDate("2026-10-13", "ggge年M月d日", "ja-JP", "japan")).toBe("令和8年10月13日")
		expect(formatControlDate("2026-10-13", "d MMMM BBBB", "th-TH", "thai")).toBe("13 ตุลาคม 2569")
		expect(parseControlDate("Donnerstag, 5 März 2026", "dddd, d MMMM yyyy", "de-DE")).toBe("2026-03-05")
		expect(parseControlDate("13 октября 2026", "d MMMM yyyy", "ru-RU")).toBe("2026-10-13")
		expect(parseControlDate("31/2/2026", "d/M/yyyy", "en-GB")).toBeNull()
		expect(parseControlDate("tomorrow", "M/d/yyyy", "en-US")).toBeNull()
	})

	it("names months as date fields do, English as Word writes it, and shows AM/PM upper case", () => {
		expect(formatControlDate("2026-09-13", "d MMM yyyy", "en-GB")).toBe("13 Sep 2026")
		expect(formatControlDate("2026-10-13", "h:mm am/pm", "en-US")).toBe("12:00 AM")
		expect(datePicture(new Date(2026, 9, 13, 12), "d MMMM yyyy", "ru-RU")).toBe("13 октября 2026")
		expect(datePicture(new Date(2026, 9, 13, 12), "MMMM yyyy", "ru-RU")).toBe(formatControlDate("2026-10-13", "MMMM yyyy", "ru-RU"))
	})

	it("keeps a legacy form field's formatting when it is filled in, tracked or not", async () => {
		const field =
			'<w:p><w:r><w:t xml:space="preserve">Name </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Text1"/><w:enabled/>' +
			'<w:calcOnExit w:val="0"/><w:textInput/></w:ffData></w:fldChar></w:r><w:r><w:instrText xml:space="preserve"> FORMTEXT </w:instrText></w:r>' +
			'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>old</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'

		for (const tracked of [false, true]) {
			const opened = await open({ body: p("x") + field }, "Ann Lee")
			const session = opened.session
			let pos = -1

			opened.context.review.tracking = tracked
			session.state.doc.descendants((node, at) => {
				if (node.type === nodes.field) pos = at
			})
			select(session, pos, pos + 1)
			expect(run({ type: "format.bold" }, session)).toBe(true)
			select(session, pos)
			expect(run({ type: "control.text", text: "filled" }, session)).toBe(true)

			const xml = part(await save(opened), "word/document.xml")

			expect(xml).toContain("filled")
			expect(xml.match(/<w:b\/>/g)?.length).toBe(5)
		}
	})

	it("fills in legacy text fields as their type and format say", async () => {
		const field = (input: string): string =>
			'<w:p><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Text1"/><w:enabled/><w:calcOnExit w:val="0"/>' +
			`<w:textInput>${input}</w:textInput></w:ffData></w:fldChar></w:r><w:r><w:instrText xml:space="preserve"> FORMTEXT </w:instrText></w:r>` +
			'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>12</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		const cases: [string, string, string | null][] = [
			['<w:type w:val="number"/><w:format w:val="#,##0.00"/>', "1234.5", "1,234.50"],
			['<w:type w:val="number"/>', "abc", null],
			['<w:type w:val="calculated"/>', "7", null],
			['<w:type w:val="currentDate"/>', "7", null],
			['<w:maxLength w:val="3"/><w:format w:val="UPPERCASE"/>', "a😀bc", "A😀B"],
			['<w:type w:val="date"/><w:format w:val="dd/MM/yyyy"/>', "5/3/2026", "05/03/2026"]
		]

		for (const [input, typed, result] of cases) {
			const { session } = await open({ body: p("x") + field(input) })
			let pos = -1

			session.state.doc.descendants((node, at) => {
				if (node.type === nodes.field) pos = at
			})
			select(session, pos)
			expect(run({ type: "control.text", text: typed }, session)).toBe(result !== null)

			let shown = ""

			session.state.doc.descendants(node => {
				if (node.type === nodes.field) shown = String(node.attrs["result"])
			})
			expect(shown).toBe(result ?? "12")
		}
	})
})

describe("content controls: Gate 2 ids", () => {
	it("refuses a control id a part holds twice unless the source already did", async () => {
		const sdt = (id: string): string =>
			`<w:p><w:sdt><w:sdtPr><w:id w:val="${id}"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>v</w:t></w:r></w:sdtContent></w:sdt></w:p>`
		const check = formChecks[0]
		const root = (body: string): string =>
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`

		for (const [source, written, ok] of [
			[sdt("7") + sdt("8"), sdt("7") + sdt("7") + sdt("8"), false],
			[sdt("7") + sdt("7"), sdt("7") + sdt("7"), true],
			[sdt("7"), sdt("7") + sdt("9"), true]
		] as const) {
			const { session, context } = await open({ body: source })
			const checked = {
				name: "word/document.xml",
				part: session.story.part,
				document: parseXml(new TextEncoder().encode(root(written))),
				skeleton: false
			}
			const run = (): unknown => check?.part?.({ context } as never, checked)

			if (ok) expect(run).not.toThrow()
			else expect(run).toThrow(/content control id 7 appears 2 times/)
		}
	})
})

describe("content controls: made controls under tracking", () => {
	it("writes a made control split around a tracked change with its w:id once", async () => {
		const opened = await open({ body: p("Hello world") }, "Ann Lee")
		const session = opened.session

		select(session, 3)
		expect(run({ type: "control.insert", kind: "dropDownList", items: [{ text: "Apple", value: "A" }] }, session)).toBe(true)
		opened.context.review.tracking = true
		select(session, find(session, "Choose") + 2)
		expect(run({ type: "control.choose", value: "A" }, session)).toBe(true)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml.match(/<w:sdt>/g)?.length).toBe(2)
		expect(xml.match(/<w:id w:val=/g)?.length).toBe(1)
	})
})

describe("content controls: saves after saves", () => {
	it("writes a made control split over two paragraphs with its w:id once in every save", async () => {
		const opened = await open({ body: p("line") })
		const session = opened.session

		// Paragraphs without a source, as pasted ones: a block written before is written again as it was only while
		// no source item stands twice.
		const pasted = ["Hello world", "other"].map(line => nodes.paragraph.create(null, docxSchema.text(line)))

		expect(session.dispatch(session.state.tr.insert(session.state.doc.content.size, pasted))).toBe(true)

		const at = find(session, "Hello world")

		select(session, at, at + 11)
		expect(run({ type: "control.insert", kind: "richText" }, session)).toBe(true)
		expect(session.dispatch(session.state.tr.split(find(session, "Hello world") + 5))).toBe(true)

		for (const typed of ["", "XX", "YY"]) {
			if (typed !== "") expect(session.dispatch(session.state.tr.insertText(typed, find(session, "wor") + 3))).toBe(true)

			const xml = part(await save(opened), "word/document.xml")

			expect(xml.match(/<w:sdt>/g)?.length).toBe(2)
			expect(xml.match(/<w:id w:val=/g)?.length).toBe(1)
		}
	})
})

describe("legacy form fields: tracked deletions", () => {
	const field = (code: string, ffData: string, result: string, removed: boolean): string => {
		const name = removed ? "delInstrText" : "instrText"
		const runs =
			`<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="F"/><w:enabled/><w:calcOnExit w:val="0"/>${ffData}</w:ffData></w:fldChar></w:r>` +
			`<w:r><w:${name} xml:space="preserve"> ${code} </w:${name}></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`

		return removed ? `<w:del w:id="5" w:author="Bob" w:date="2026-01-01T00:00:00Z">${runs}</w:del>` : runs
	}
	const CHECK = '<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>'
	const DROP_DOWN = '<w:ddList><w:listEntry w:val="Red"/><w:listEntry w:val="Blue"/></w:ddList>'
	const TEXT = "<w:textInput/>"
	const fieldAt = (session: DocxEditorSession): number => {
		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) at = pos
		})

		return at
	}
	const fill = (session: DocxEditorSession, command: object): void => {
		session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, fieldAt(session))))
		expect(run(command, session)).toBe(true)
	}

	it.each([
		["check box", "FORMCHECKBOX", CHECK, "<w:r><w:delText>x</w:delText></w:r>", { type: "control.check" }, ["x"]],
		["drop-down", "FORMDROPDOWN", DROP_DOWN, "", { type: "control.choose", value: "Blue" }, []],
		["text field", "FORMTEXT", TEXT, "<w:r><w:delText>old</w:delText></w:r>", { type: "control.text", text: "new" }, ["new"]],
		[
			"emptied text field",
			"FORMTEXT",
			TEXT,
			"<w:r><w:delText>old</w:delText></w:r>",
			{ type: "control.text", text: "" },
			["\u2002\u2002\u2002\u2002\u2002"]
		],
		[
			"text field with a link in its result",
			"FORMTEXT",
			TEXT,
			'<w:r><w:delText>old</w:delText></w:r><w:hyperlink w:anchor="a"><w:r><w:delText/></w:r></w:hyperlink>',
			{ type: "control.text", text: "new" },
			["new", ""]
		]
	] as const)("saves a %s filled in after its deletion was rejected", async (_name, code, ffData, result, command, texts) => {
		for (const bold of [false, true]) {
			const opened = await open({ body: `<w:p>${field(code, ffData, result, true)}</w:p>${p("tail")}` }, "Ann Lee")
			const session = opened.session

			const rejected = resolveChanges(session, storyReviewIndex(session), { all: true }, false).tr

			expect(rejected !== null && session.dispatch(rejected)).toBe(true)

			if (bold) {
				select(session, fieldAt(session), fieldAt(session) + 1)
				expect(run({ type: "format.bold" }, session)).toBe(true)
			}

			fill(session, command)

			const xml = part(await save(opened), "word/document.xml")

			expect(xml).not.toMatch(/<w:del|<w:delText|<w:delInstrText/)
			expect(xml).toContain(`<w:instrText xml:space="preserve"> ${code} </w:instrText>`)
			expect([...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)</g)].map(match => match[1])).toEqual([...texts, "tail"])
		}
	})

	it("writes a filled-in text field deleted while tracking as deleted text", async () => {
		for (const text of ["Ada\nLovelace", ""]) {
			const opened = await open(
				{ body: `<w:p>${field("FORMTEXT", TEXT, "<w:r><w:t>old</w:t></w:r>", false)}</w:p>${p("tail")}` },
				"Ann Lee"
			)
			const session = opened.session

			fill(session, { type: "control.text", text })
			opened.context.review.tracking = true
			expect(session.dispatch(session.state.tr.delete(fieldAt(session), fieldAt(session) + 1))).toBe(true)

			const xml = part(await save(opened), "word/document.xml")

			expect(xml).toContain('<w:delInstrText xml:space="preserve"> FORMTEXT </w:delInstrText>')
			expect(xml).not.toContain("<w:instrText")
			expect([...xml.matchAll(/<w:delText(?: [^>]*)?>([^<]*)</g)].map(match => match[1])).toEqual(
				text === "" ? ["\u2002\u2002\u2002\u2002\u2002"] : ["Ada", "Lovelace"]
			)
			expect(xml.match(/<w:t[ >]/g)?.length).toBe(1)
		}
	})

	it("keeps text a tracked change inside a filled-in field deletes as deleted text", async () => {
		const result =
			'<w:r><w:t>old</w:t></w:r><w:del w:id="7" w:author="Bob" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del>'

		const opened = await open({ body: `<w:p>${field("FORMCHECKBOX", CHECK, result, false)}</w:p>${p("tail")}` }, "Ann Lee")

		fill(opened.session, { type: "control.check" })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain('<w:checked w:val="1"/>')
		expect(xml).toContain(result)
	})
})

describe("content controls: copies in another part", () => {
	it("keeps a checkbox copied into the header a checkbox there", async () => {
		const opened = await open({
			body: inParagraph(CHECKBOX(false)) + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: p("Head") }
		})
		const story = opened.context.model.stories.find(candidate => candidate.kind === "header")
		const header = new DocxEditorSession(opened.context, { transformer, ...(story === undefined ? {} : { story }) })

		select(header, find(header, "Head") + 4)
		expect(
			header.dispatch(header.state.tr.replaceSelection(opened.session.state.doc.slice(0, opened.session.state.doc.child(0).nodeSize)))
		).toBe(true)
		select(header, find(header, "☐"))
		expect(control(header)?.type).toBe("checkbox")
		expect(run({ type: "control.check" }, header)).toBe(true)

		const xml = part(
			(await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [opened.session, header] })).bytes as Uint8Array,
			"word/header1.xml"
		)

		expect(xml).toContain('w14:checked w14:val="1"')
		expect(xml).toContain("☒")
	})

	it("keeps a bound control copied into the header bound, both stories showing one value", async () => {
		const item = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><root xmlns="urn:x"><name>Old</name></root>'
		const store = "{11111111-2222-3333-4444-555555555555}"
		const opened = await open({
			body:
				inParagraph(
					`<w:sdt><w:sdtPr><w:id w:val="7"/><w:dataBinding w:prefixMappings="xmlns:ns0='urn:x'" w:xpath="/ns0:root[1]/ns0:name[1]" w:storeItemID="${store}"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Old</w:t></w:r></w:sdtContent></w:sdt>`
				) + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: p("Head") },
			relationships: [{ id: "rIdX", type: "customXml", target: "../customXml/item1.xml" }],
			parts: [
				{ name: "customXml/item1.xml", data: item },
				{
					name: "customXml/itemProps1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml",
					data: `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ds:datastoreItem ds:itemID="${store}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs/></ds:datastoreItem>`
				},
				{
					name: "customXml/_rels/item1.xml.rels",
					data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps1.xml"/></Relationships>'
				}
			]
		})
		const body = opened.session
		const story = opened.context.model.stories.find(candidate => candidate.kind === "header")
		const header = new DocxEditorSession(opened.context, { transformer, ...(story === undefined ? {} : { story }) })

		select(header, find(header, "Head") + 4)
		expect(header.dispatch(header.state.tr.replaceSelection(body.state.doc.slice(0, body.state.doc.child(0).nodeSize)))).toBe(true)

		const at = find(header, "Old")

		select(header, at, at + 3)
		expect(header.dispatch(header.state.tr.insertText("New"))).toBe(true)
		expect(body.state.doc.textContent).toBe("Before New after")

		const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array

		expect(part(bytes, "customXml/item1.xml")).toContain("<name>New</name>")
		expect(part(bytes, "word/header1.xml")).toContain('w:xpath="/ns0:root[1]/ns0:name[1]"')
	})
})

describe("content controls: cost of undo", () => {
	it("does not walk content an undo puts back for copies of another part's controls", async () => {
		let body = ""

		for (let k = 0; k < 200; k++) body += p(`Paragraph ${String(k)} lorem ipsum`)

		const opened = await open({ body }, "Ann Lee")
		const session = opened.session

		opened.context.review.tracking = true
		select(session, 1, session.state.doc.content.size - 1)
		expect(session.dispatch(session.state.tr.deleteSelection())).toBe(true)

		// Who walks a fragment's content during the undo.
		const walks: string[] = []
		const original = Fragment.prototype.descendants

		Fragment.prototype.descendants = function (this: Fragment, f: Parameters<Fragment["descendants"]>[0]) {
			walks.push(new Error().stack ?? "")
			original.call(this, f)
		}

		try {
			expect(run({ type: "history.undo" }, session)).toBe(true)
		} finally {
			Fragment.prototype.descendants = original
		}

		expect(walks.filter(stack => stack.includes("noteForeignCopies"))).toEqual([])
	})
})

describe("content controls: list entries and new controls' defaults", () => {
	it("changes a source drop-down's entries, keeping the choice while its entry stays", async () => {
		const opened = await open({ body: inParagraph(LIST("dropDownList", "Apple")), ...STYLED })
		const session = opened.session

		select(session, find(session, "Apple") + 2)
		// The file names no last value: the entry shown is found by its text.
		expect(control(session)).toMatchObject({ value: null, placeholder: false })
		expect(
			run(
				{
					type: "control.items",
					items: [
						{ text: "Apple", value: "A" },
						{ text: "Plum", value: "Plum" }
					]
				},
				session
			)
		).toBe(true)
		expect(control(session)?.items).toEqual([
			{ text: "Apple", value: "A" },
			{ text: "Plum", value: "Plum" }
		])
		expect(control(session)).toMatchObject({ value: "A", placeholder: false })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain(
			'<w:dropDownList w:lastValue="A"><w:listItem w:displayText="Apple" w:value="A"/><w:listItem w:displayText="Plum" w:value="Plum"/></w:dropDownList>'
		)
		expect(xml).not.toContain("Pear")

		const reopened = await open(await save(opened))

		select(reopened.session, find(reopened.session, "Apple") + 2)
		expect(control(reopened.session)?.items.map(item => item.text)).toEqual(["Apple", "Plum"])
	})

	it("shows the placeholder again when the chosen entry is removed, and undoes", async () => {
		const opened = await open({ body: inParagraph(LIST("dropDownList", "Apple")), ...STYLED })
		const session = opened.session

		select(session, find(session, "Apple") + 2)
		expect(
			run(
				{
					type: "control.items",
					items: [
						{ text: "Choose an item.", value: "Choose an item." },
						{ text: "Pear", value: "P" }
					]
				},
				session
			)
		).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: true, value: null })
		expect(session.state.doc.textContent).toContain("Choose an item.")

		const xml = part(await save(opened), "word/document.xml")

		// The value-only entry stays value-only, as Word wrote it.
		expect(xml).toContain(
			'<w:dropDownList><w:listItem w:value="Choose an item."/><w:listItem w:displayText="Pear" w:value="P"/></w:dropDownList>'
		)
		expect(xml).toContain("showingPlcHdr")

		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(control(session)).toMatchObject({ value: null, placeholder: false })
		expect(control(session)?.items.length).toBe(3)
	})

	it("keeps what a combo box shows when its entries change, as an entry's or free text", async () => {
		const items = (...texts: string[]): object => ({
			type: "control.items",
			items: texts.map(text => ({ text, value: text.slice(0, 1) }))
		})
		const rich = '<w:r><w:t xml:space="preserve">Green </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>apple</w:t></w:r>'
		const inline = (content: string, last = ""): string =>
			inParagraph(
				LIST("comboBox", "Apple").replace("<w:r><w:t>Apple</w:t></w:r>", content).replace("<w:comboBox>", `<w:comboBox${last}>`)
			)
		const plain = (text: string): string => `<w:r><w:t>${text}</w:t></w:r>`
		const block =
			'<w:sdt><w:sdtPr><w:id w:val="102"/><w:comboBox><w:listItem w:displayText="Apple" w:value="A"/></w:comboBox></w:sdtPr>' +
			`<w:sdtContent>${p("One")}${p("Two")}</w:sdtContent></w:sdt>`

		for (const [body, at, command, value] of [
			// Free text, entries added and removed.
			[inline(rich), "Green", items("Apple", "Pear", "Quince"), null],
			[inline(rich), "Green", items("Pear"), null],
			[block, "One", items("Apple", "Quince"), null],
			// The entry shown removed, or a last value naming another one than the text shown.
			[inline(plain("Apple"), ' w:lastValue="A"'), "Apple", items("Pear"), null],
			[inline(plain("My fruit"), ' w:lastValue="A"'), "My fruit", items("Apple", "Quince"), null],
			// The entry shown stays, or is added.
			[inline(plain("Apple"), ' w:lastValue="A"'), "Apple", items("Apple", "Quince"), "A"],
			[inline(rich), "Green", items("Green apple"), "G"]
		] as const) {
			const opened = await open({ body, ...STYLED })
			const session = opened.session
			const before = session.state.doc.textContent
			const runs = /<w:sdtContent>.*<\/w:sdtContent>/.exec(part(buildDocx({ body }), "word/document.xml"))?.[0] ?? "none"

			select(session, find(session, at) + 2)
			expect(run(command, session)).toBe(true)
			expect(session.state.doc.textContent).toBe(before)
			expect(control(session)).toMatchObject({ value, placeholder: false })

			const xml = part(await save(opened), "word/document.xml")

			expect(xml).toContain(runs)
			expect(xml).not.toContain("showingPlcHdr")
			expect(/w:lastValue="([^"]*)"/.exec(xml)?.[1] ?? null).toBe(value)

			expect(session.execute({ type: "history.undo" })).toBe(true)
			expect(session.state.doc.textContent).toBe(before)
		}

		// One showing its placeholder goes on showing it.
		const { session } = await open({ body: inParagraph(LIST("comboBox", "Choose an item.", true)), ...STYLED })

		select(session, find(session, "Choose") + 2)
		expect(run(items("Quince"), session)).toBe(true)
		expect(control(session)).toMatchObject({ value: null, placeholder: true })
	})

	it("changes a new drop-down's entries in its definition, refusing duplicates and other controls", async () => {
		const opened = await open({ body: p("Pick ") })
		const session = opened.session

		select(session, find(session, "Pick") + 5)
		expect(run({ type: "control.insert", kind: "dropDownList", items: [{ text: "One", value: "1" }] }, session)).toBe(true)
		expect(control(session)?.items.map(item => item.text)).toEqual(["Choose an item.", "One"])
		expect(
			run(
				{
					type: "control.items",
					items: [
						{ text: "One", value: "1" },
						{ text: "Two", value: "2" }
					]
				},
				session
			)
		).toBe(true)
		expect(control(session)?.items.map(item => item.text)).toEqual(["One", "Two"])
		expect(part(await save(opened), "word/document.xml")).toContain(
			'<w:dropDownList><w:listItem w:displayText="One" w:value="1"/><w:listItem w:displayText="Two" w:value="2"/></w:dropDownList>'
		)
		expect(
			parseDocxEditorCommand({
				type: "control.items",
				items: [
					{ text: "Same", value: "a" },
					{ text: "Same", value: "b" }
				]
			})
		).toBeUndefined()

		// A command no parser saw is refused as well: two entries with one value, or one text.
		expect(
			session.execute({
				type: "control.items",
				items: [
					{ text: "One", value: "1" },
					{ text: "Uno", value: "1" }
				]
			})
		).toBe(false)
		expect(
			session.execute({
				type: "control.items",
				items: [
					{ text: "One", value: "1" },
					{ text: "One", value: "2" }
				]
			})
		).toBe(false)
		expect(control(session)?.items.map(item => item.text)).toEqual(["One", "Two"])

		const plain = await open({ body: p("x ") })

		select(plain.session, 1)
		expect(plain.session.snapshot().enabled["control.items"]).toBe(false)
	})

	it("gives a new date control the caret language's short date and that language", async () => {
		const german = await open({
			body: '<w:p><w:r><w:rPr><w:lang w:val="de-DE"/></w:rPr><w:t xml:space="preserve">Datum </w:t></w:r></w:p>'
		})

		select(german.session, find(german.session, "Datum") + 3)
		expect(run({ type: "control.insert", kind: "date" }, german.session)).toBe(true)

		const xml = part(await save(german), "word/document.xml")

		expect(xml).toContain('<w:dateFormat w:val="dd.MM.yyyy"/><w:lid w:val="de-DE"/>')
		expect(shortDatePicture("en-GB")).toBe("dd/MM/yyyy")
		expect(shortDatePicture("ja-JP")).toBe("yyyy/MM/dd")
		expect(shortDatePicture("en-US")).toBe("M/d/yyyy")
		// Latin digits and picture letters only, whatever the language writes (no bidi marks).
		for (const language of ["fa-IR", "ar-EG", "th-TH", "bn-BD"]) {
			expect(shortDatePicture(language), language).toMatch(/^[dMy./\- ]+$/)
		}
	})
})

describe("content controls: the host's language", () => {
	const FRENCH: DocxEditStrings = {
		...DEFAULT_EDIT_STRINGS,
		placeholders: {
			text: "Cliquez ou appuyez ici pour entrer du texte.",
			date: "Cliquez ou appuyez pour entrer une date.",
			list: "Choisissez un élément."
		},
		noTocEntries: "Aucune entrée de table des matières n'a été trouvée."
	}

	it("starts a new list with the list placeholder as its first entry", async () => {
		const opened = await open({ body: p("Pick ") })
		const session = opened.session

		select(session, find(session, "Pick") + 5)
		expect(run({ type: "control.insert", kind: "dropDownList", items: [{ text: "One", value: "1" }] }, session)).toBe(true)
		expect(control(session)?.items[0]?.text).toBe(DEFAULT_PLACEHOLDERS.list)
		expect(session.state.doc.textContent).toBe(`Pick ${DEFAULT_PLACEHOLDERS.list}`)
	})

	it("writes the host's placeholders into new controls, and choosing the first entry shows the placeholder again", async () => {
		const opened = await open({ body: p("Pick ") }, undefined, FRENCH)
		const session = opened.session
		const end = find(session, "Pick") + 5

		select(session, end)
		expect(run({ type: "control.insert", kind: "plainText" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe(`Pick ${FRENCH.placeholders.text}`)

		select(session, end)
		expect(run({ type: "control.insert", kind: "date" }, session)).toBe(true)
		expect(session.state.doc.textContent).toContain(FRENCH.placeholders.date)

		select(session, end)
		expect(run({ type: "control.insert", kind: "dropDownList", items: [{ text: "Un", value: "1" }] }, session)).toBe(true)
		expect(control(session)?.items.map(item => item.text)).toEqual([FRENCH.placeholders.list, "Un"])
		expect(session.state.doc.textContent).toContain(FRENCH.placeholders.list)
		expect(run({ type: "control.choose", value: "1" }, session)).toBe(true)
		expect(control(session)).toMatchObject({ value: "1", placeholder: false })
		expect(run({ type: "control.choose", value: FRENCH.placeholders.list }, session)).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: true, value: null })
		expect(session.state.doc.textContent).toContain(FRENCH.placeholders.list)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain(`<w:listItem w:value="${FRENCH.placeholders.list}"/>`)
		expect(xml).not.toContain(DEFAULT_PLACEHOLDERS.text)
		expect(xml).not.toContain(DEFAULT_PLACEHOLDERS.list)
	})

	it("still shows the placeholder again for Word's en-US entry under another language", async () => {
		const opened = await open({ body: inParagraph(LIST("dropDownList", "Pear")), ...STYLED }, undefined, FRENCH)
		const session = opened.session

		select(session, find(session, "Pear") + 1)
		expect(control(session)).toMatchObject({ placeholder: false })
		expect(run({ type: "control.choose", value: "Choose an item." }, session)).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: true, value: null })
		// The file has no placeholder text of its own: the host's default shows.
		expect(session.state.doc.textContent).toContain(FRENCH.placeholders.list)
	})
	it("shows the host's placeholder again in a list made in its language, saved with a choice and reopened", async () => {
		const first = await open({ body: p("Pick ") }, undefined, FRENCH)

		select(first.session, find(first.session, "Pick") + 5)
		expect(run({ type: "control.insert", kind: "dropDownList", items: [{ text: "Un", value: "1" }] }, first.session)).toBe(true)
		expect(run({ type: "control.choose", value: "1" }, first.session)).toBe(true)

		const reopened = await open(await save(first), undefined, FRENCH)
		const session = reopened.session

		select(session, find(session, "Un") + 1)
		expect(control(session)).toMatchObject({ value: "1", placeholder: false })
		expect(run({ type: "control.choose", value: FRENCH.placeholders.list }, session)).toBe(true)
		expect(control(session)).toMatchObject({ placeholder: true, value: null })
		expect(session.state.doc.textContent).toBe(`Pick ${FRENCH.placeholders.list}`)
	})

	it("writes the host's placeholder when a filled control read from the file is cleared", async () => {
		const filled =
			'<w:sdt><w:sdtPr><w:id w:val="105"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Filled</w:t></w:r></w:sdtContent></w:sdt>'
		const opened = await open({ body: inParagraph(filled), ...STYLED }, undefined, FRENCH)
		const session = opened.session

		select(session, find(session, "Filled") + 2)
		expect(control(session)).toMatchObject({ placeholder: false })
		expect(run({ type: "control.clear" }, session)).toBe(true)
		expect(session.state.doc.textContent).toBe(`Before ${FRENCH.placeholders.text} after`)
		expect(control(session)).toMatchObject({ placeholder: true })

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).toContain(FRENCH.placeholders.text)
		expect(xml).not.toContain(DEFAULT_PLACEHOLDERS.text)
	})

	it("writes the host's placeholder when a filled control read from the file is emptied by deleting", async () => {
		const inline =
			'<w:sdt><w:sdtPr><w:id w:val="105"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>Filled</w:t></w:r></w:sdtContent></w:sdt>'
		const block =
			'<w:sdt><w:sdtPr><w:id w:val="106"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Whole</w:t></w:r></w:p></w:sdtContent></w:sdt>'
		const opened = await open({ body: inParagraph(inline) + block, ...STYLED }, undefined, FRENCH)
		const session = opened.session
		const filled = find(session, "Filled")

		expect(session.dispatch(session.state.tr.delete(filled, filled + "Filled".length))).toBe(true)
		expect(session.state.doc.textContent).toBe(`Before ${FRENCH.placeholders.text} afterWhole`)
		expect(control((select(session, find(session, FRENCH.placeholders.text) + 1), session))).toMatchObject({ placeholder: true })

		const whole = find(session, "Whole")

		select(session, whole + 2)
		expect(session.dispatch(session.state.tr.delete(whole, whole + "Whole".length))).toBe(true)
		expect(session.state.doc.textContent).toBe(`Before ${FRENCH.placeholders.text} after${FRENCH.placeholders.text}`)

		const xml = part(await save(opened), "word/document.xml")

		expect(xml).not.toContain(DEFAULT_PLACEHOLDERS.text)
	})

	it("writes the host's text into a table of contents without entries", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("No headings") }))

		Object.assign(opened.context, { strings: FRENCH })
		expect(await opened.editor.execute({ type: "toc.insert", levels: 3, hyperlinks: true })).toBe(true)
		expect(opened.editor.session.state.doc.textContent).toContain(FRENCH.noTocEntries)
	})

	it("keeps a \\p reference's stored result in another language, recomputing an English one", async () => {
		const field = (lang: string, result: string): string => {
			const rPr = lang === "" ? "" : `<w:rPr><w:lang w:val="${lang}"/></w:rPr>`

			return (
				`<w:r>${rPr}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rPr}<w:instrText xml:space="preserve"> PAGEREF Target \\p </w:instrText></w:r>` +
				`<w:r>${rPr}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${rPr}<w:t>${result}</w:t></w:r><w:r>${rPr}<w:fldChar w:fldCharType="end"/></w:r>`
			)
		}
		const opened = await pagedEditor(
			buildDocx({
				body:
					'<w:p><w:bookmarkStart w:id="1" w:name="Target"/><w:r><w:t>Heading</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>' +
					`<w:p>${field("de-DE", "oben")}</w:p><w:p>${field("", "stale")}</w:p><w:p>${field("en-GB", "stale")}</w:p>`
			})
		)

		await settleAll(opened.editor)
		expect(await opened.editor.execute({ type: "field.updateAll" })).toBe(true)

		const results: string[] = []

		opened.editor.session.state.doc.descendants(node => {
			if (node.type === nodes.field) results.push(node.attrs["result"] as string)
		})
		expect(results).toEqual(["oben", "above", "above"])
	})
})

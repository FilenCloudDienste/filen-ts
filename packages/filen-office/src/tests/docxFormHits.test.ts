import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { ObjectHit } from "../core/docx/paged/objects"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A press on a content control or a legacy form field on the pages: the control the press is on, also where
// controls touch, are nested or hold their paragraph, and the form commands acting on that one.

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const paragraph = (inner: string): string => `<w:p>${inner}</w:p>`
const sdt = (id: number, properties: string, content: string): string =>
	`<w:sdt><w:sdtPr><w:id w:val="${String(id)}"/>${properties}</w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`

const CHECKBOX =
	'<w14:checkbox><w14:checked w14:val="0"/><w14:checkedState w14:val="2612" w14:font="MS Gothic"/>' +
	'<w14:uncheckedState w14:val="2610" w14:font="MS Gothic"/></w14:checkbox>'
const LIST =
	'<w:dropDownList><w:listItem w:displayText="Apple" w:value="A"/><w:listItem w:displayText="Pear" w:value="P"/></w:dropDownList>'
const DATE =
	'<w:date w:fullDate="2026-03-05T00:00:00Z"><w:dateFormat w:val="d MMMM yyyy"/><w:lid w:val="en-GB"/>' +
	'<w:storeMappedDataAs w:val="dateTime"/><w:calendar w:val="gregorian"/></w:date>'

const box = (id: number): string => sdt(id, CHECKBOX, run("☐"))

const legacyBox = (name: string): string =>
	`<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="${name}"/><w:enabled/><w:calcOnExit w:val="0"/>` +
	'<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox></w:ffData></w:fldChar></w:r>' +
	'<w:r><w:instrText xml:space="preserve"> FORMCHECKBOX </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
	'<w:r><w:fldChar w:fldCharType="end"/></w:r>'

const COMMANDS = { checkbox: "control.check", list: "control.choose", date: "control.date" } as const

async function open(body: string): Promise<PagedEditor> {
	const { editor } = await pagedEditor(buildDocx({ body }))

	await settleAll(editor)

	return editor
}

// Presses character `at` of the document's text (a position), `share` of its width in, or `past` px after it.
function pressAt(editor: PagedEditor, at: number, share: number, past = 0): { hit: ObjectHit | undefined; x: number; y: number } {
	const rect = editor.rangeRects(at, at + 1, 0)[0]

	if (rect === undefined) throw new Error("nothing drawn there")

	const x = past > 0 ? rect.x + rect.width + past : rect.x + rect.width * share
	const y = rect.y + rect.height / 2

	return { hit: editor.hitObject(0, x, y), x, y }
}

// The selection an app makes for a hit: the range or the object the hit gives, else the caret at the press.
function take(editor: PagedEditor, press: ReturnType<typeof pressAt>): ObjectHit {
	const hit = press.hit

	if (hit === undefined) throw new Error("no hit")

	const at = { pos: hit.pos, affinity: 1 as const, page: 0, line: 0, atom: hit.atom === true }

	if (hit.atom === true) editor.select(at)
	else if (hit.end !== undefined) editor.selectRange(hit.pos, { ...at, pos: hit.end })
	else editor.select(editor.hitTest(0, press.x, press.y) ?? at)

	return hit
}

function positions(editor: PagedEditor, type: string): number[] {
	const out: number[] = []

	editor.session.state.doc.descendants((node, pos) => {
		if (node.type.name === type) out.push(pos)
	})

	return out
}

const text = (editor: PagedEditor): string => {
	const doc = editor.session.state.doc

	return doc.textBetween(0, doc.content.size, "|")
}

describe("presses on touching controls", () => {
	it("hits the checkbox pressed, on either half, and ticks that one", async () => {
		const body = paragraph(box(1) + box(2) + box(3))

		for (const [index, ticked] of ["☒☐☐", "☐☒☐", "☐☐☒"].entries())
			for (const share of [0.1, 0.25, 0.75, 0.9]) {
				const editor = await open(body)
				const hit = take(editor, pressAt(editor, 1 + index, share))

				expect(hit, `${String(index)} ${String(share)}`).toMatchObject({ kind: "control", part: "checkbox", pos: 1 + index })
				expect(editor.execute({ type: "control.check" })).toBe(true)
				expect(text(editor), `${String(index)} ${String(share)}`).toBe(ticked)
			}
	})

	it("hits a list and a checkbox at the letters next to each other", async () => {
		const editor = await open(paragraph(sdt(1, LIST, run("Apple")) + box(2)))
		const letter = pressAt(editor, 5, 0.75)

		expect(take(editor, letter)).toMatchObject({ part: "list", pos: 1 })
		expect(editor.snapshot().context.control).toMatchObject({ type: "dropDownList" })
		expect(editor.execute({ type: "control.choose", value: "P" })).toBe(true)
		expect(text(editor)).toBe("Pear☐")

		expect(take(editor, pressAt(editor, 5, 0.25))).toMatchObject({ part: "checkbox", pos: 5 })
		expect(editor.snapshot().context.control).toMatchObject({ type: "checkbox" })
	})

	// An app puts the caret back once the command ran, where the selection it made still is.
	it("leaves what was selected for a list or date control selected from its start after the command", async () => {
		for (const [properties, shown, command] of [
			[LIST, "Apple", { type: COMMANDS.list, value: "P" }],
			[LIST, "Apple", { type: "control.clear" }],
			[DATE, "5 March 2026", { type: COMMANDS.date, iso: "2026-10-12" }]
		] as const) {
			const editor = await open(paragraph(box(1) + sdt(2, properties, run(shown))))
			const hit = take(editor, pressAt(editor, 2, 0.25))

			expect(hit).toMatchObject({ pos: 2, end: 2 + shown.length })
			expect(editor.execute(command)).toBe(true)
			expect(editor.selection(), command.type).toMatchObject({ from: 2, empty: false })
			editor.select({ pos: hit.pos, affinity: 1, page: 0, line: 0, atom: false })
			expect(editor.selection()).toMatchObject({ from: 2, to: 2, empty: true, node: false })
		}
	})

	// A command replacing the content leaves a caret in it at its end, where it is in the control after it.
	it("keeps a list pressed anywhere in it while its entries are edited, a control following it", async () => {
		const ITEMS = [
			{ text: "Apple", value: "A" },
			{ text: "Pear", value: "P" },
			{ text: "Plum", value: "U" }
		]

		for (const [at, share] of [
			[1, 0.25],
			[3, 0.5],
			[5, 0.75]
		] as const) {
			const editor = await open(paragraph(sdt(1, LIST, run("Apple")) + box(2)))

			expect(take(editor, pressAt(editor, at, share))).toMatchObject({ part: "list", pos: 1 })
			expect(editor.execute({ type: "control.items", items: ITEMS })).toBe(true)
			expect(editor.snapshot().context.control, String(at)).toMatchObject({ type: "dropDownList" })
			// The entry shown removed: the placeholder shows.
			expect(editor.execute({ type: "control.items", items: ITEMS.slice(1) })).toBe(true)
			expect(editor.snapshot().context.control, String(at)).toMatchObject({ type: "dropDownList", placeholder: true })
			expect(editor.execute({ type: "control.choose", value: "U" })).toBe(true)
			expect(text(editor), String(at)).toBe("Plum☐")
		}
	})

	it("asks for a range only where a caret would be in another control", async () => {
		const editor = await open(paragraph(run("a ") + box(1) + run(" b ") + sdt(2, LIST, run("Apple")) + run(" c")))

		for (const share of [0.25, 0.75]) expect(pressAt(editor, 3, share).hit).toMatchObject({ part: "checkbox", pos: 3 })

		expect(pressAt(editor, 3, 0.25).hit?.end).toBeUndefined()
		expect(pressAt(editor, 7, 0.25).hit).toMatchObject({ part: "list", pos: 7 })
		expect(pressAt(editor, 7, 0.25).hit?.end).toBeUndefined()
		// The text around them is none's.
		expect(pressAt(editor, 1, 0.5).hit).toBeUndefined()
		expect(pressAt(editor, 6, 0.75).hit).toBeUndefined()
	})

	it("keeps the innermost of nested controls: a checkbox in a rich text control", async () => {
		const editor = await open(paragraph(sdt(1, "", run("Yes ") + box(2) + box(3) + run(" No"))))

		for (const share of [0.25, 0.75]) {
			expect(pressAt(editor, 5, share).hit).toMatchObject({ part: "checkbox", pos: 5 })
			expect(pressAt(editor, 6, share).hit).toMatchObject({ part: "checkbox", pos: 6 })
		}

		expect(pressAt(editor, 4, 0.75).hit).toBeUndefined()
		expect(pressAt(editor, 7, 0.25).hit).toBeUndefined()
	})

	it("selects the legacy checkbox pressed where a caret would be at the next one", async () => {
		for (const [index, state] of [
			[0, [true, false]],
			[1, [false, true]]
		] as const)
			for (const share of [0.25, 0.75]) {
				const editor = await open(paragraph(legacyBox("One") + legacyBox("Two")))
				const at = positions(editor, "field")[index] ?? -1
				const hit = take(editor, pressAt(editor, at, share))

				expect(hit).toMatchObject({ part: "checkbox", pos: at })
				expect(hit.end).toBeUndefined()
				expect(editor.execute({ type: "control.check" })).toBe(true)
				expect(
					positions(editor, "field").map(
						pos => (editor.session.state.doc.nodeAt(pos)?.attrs["state"] as { checked?: boolean } | null)?.checked === true
					),
					`${String(index)} ${String(share)}`
				).toEqual(state)
			}
	})

	it("hits a legacy checkbox and a checkbox control next to it", async () => {
		const editor = await open(paragraph(legacyBox("One") + box(1)))
		const field = positions(editor, "field")[0] ?? -1
		const glyph = editor.session.state.doc.resolve(field).start() + editor.session.state.doc.child(0).content.size - 1

		expect(take(editor, pressAt(editor, field, 0.75))).toMatchObject({ part: "checkbox", pos: field, atom: true })
		expect(editor.snapshot().context.control).toMatchObject({ kind: "field" })
		expect(take(editor, pressAt(editor, glyph, 0.25))).toMatchObject({ part: "checkbox", pos: glyph })
		expect(editor.snapshot().context.control).toMatchObject({ kind: "control" })
	})
})

describe("presses on controls around paragraphs", () => {
	const CONTROLS = [
		["checkbox", CHECKBOX, "☐", { type: COMMANDS.checkbox }, "☒"],
		["list", LIST, "Apple", { type: COMMANDS.list, value: "P" }, "Pear"],
		["date", DATE, "5 March 2026", { type: COMMANDS.date, iso: "2026-10-12" }, "12 October 2026"]
	] as const

	it("hits a checkbox, a list and a date control around a paragraph, in the body and in a table cell", async () => {
		for (const [part, properties, shown, command, after] of CONTROLS)
			for (const inCell of [false, true])
				for (const share of [0.25, 0.75]) {
					const control = sdt(1, properties, paragraph(run(shown)))
					const editor = await open(
						inCell
							? `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${control}<w:p/></w:tc></w:tr></w:tbl><w:p/>`
							: paragraph(run("Before")) + control + paragraph(run("After"))
					)
					const at = (positions(editor, "sdt")[0] ?? -1) + 2
					const hit = take(editor, pressAt(editor, at, share))

					expect(hit, part).toMatchObject({ kind: "control", part, pos: at })
					expect(editor.session.state.doc.resolve(hit.pos).parent.inlineContent).toBe(true)
					expect(editor.execute(command)).toBe(true)
					expect(text(editor), part).toContain(after)
				}
	})

	it("leaves a press beside the control's text to the caret", async () => {
		const editor = await open(sdt(1, CHECKBOX, paragraph(run("☐"))) + paragraph(run("After")))

		for (const past of [2, 40, 200]) expect(pressAt(editor, 2, 1, past).hit).toBeUndefined()
	})

	it("acts on the control inside another, none for one in it that takes no press", async () => {
		const inner = await open(sdt(1, "", paragraph(run("Pick ") + box(2) + run(" now"))))

		expect(pressAt(inner, 7, 0.75).hit).toMatchObject({ part: "checkbox", pos: 7 })
		expect(pressAt(inner, 4, 0.5).hit).toBeUndefined()

		const outer = await open(sdt(1, DATE, paragraph(run("5 March ") + sdt(2, "<w:text/>", run("2026")))))

		expect(pressAt(outer, 3, 0.5).hit).toMatchObject({ part: "date", pos: 2 })
		// The commands act on the inner one, a text control.
		expect(pressAt(outer, 11, 0.5).hit).toBeUndefined()
	})

	it("hits a legacy form field in a rich text control around its paragraph", async () => {
		const editor = await open(sdt(1, "", paragraph(legacyBox("One") + run(" Agree"))))
		const field = positions(editor, "field")[0] ?? -1

		expect(pressAt(editor, field, 0.5).hit).toMatchObject({ part: "checkbox", pos: field })
	})
})

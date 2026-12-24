import { describe, expect, it } from "vitest"
import { ObjectKind, RevisionView, type DocxPackage } from "@filen/office/core/docx"
import type { DocxEditContext } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { LAYOUT_DATE, layOut } from "./layoutFixtures"
import { pageDigest, pagedEditor, settleAll } from "./pagedFixtures"

// Equations follow the style their text takes its font from: a style modified, and undone, lays the pages out as the
// saved file does.

const ADA = 'w:author="Ada" w:date="2026-01-01T00:00:00Z"'
const run = (text: string): string => `<m:r><m:t>${text}</m:t></m:r>`
const FRACTION = `<m:oMath><m:f><m:num>${run("a+b")}</m:num><m:den>${run("c")}</m:den></m:f></m:oMath>`
const TRACKED = `<m:oMath>${run("x")}<w:ins w:id="1" ${ADA}>${run("+y")}</w:ins></m:oMath>`
const BODY = `<w:p><w:r><w:t xml:space="preserve">Area </w:t></w:r>${FRACTION}</w:p><w:p>${TRACKED}</w:p>${p("After")}`
const DOCUMENT = buildDocx({
	body: BODY,
	parts: [
		{
			name: "word/styles.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
			data:
				`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NAMESPACES}><w:style w:type="paragraph" w:default="1" w:styleId="Normal">` +
				'<w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:style></w:styles>'
		}
	],
	relationships: [{ id: "rIdStyles", type: "styles", target: "styles.xml" }]
})

interface Editing {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(view: RevisionView): Promise<Editing> {
	const editing = await pagedEditor(DOCUMENT)

	editing.editor.setView(view)
	await settleAll(editing.editor)

	return editing
}

async function modify(editing: Editing, definition: Record<string, unknown>): Promise<void> {
	expect(await editing.editor.execute({ type: "style.modify", styleId: "Normal", definition })).toBe(true)
	await settleAll(editing.editor)
}

// A fresh layout of the file as it saves now.
async function reopened({ editor, pkg, context }: Editing, view: RevisionView): Promise<string[]> {
	const { bytes } = await saveDocx({ pkg, context, sessions: editor.sessions })

	if (bytes === undefined) throw new Error("no bytes")

	return pageDigest(await layOut(bytes, { date: LAYOUT_DATE, view }))
}

function equations(editor: PagedEditor): number {
	return editor.layout.objects.kinds.filter(kind => kind === ObjectKind.MATH).length
}

describe.each([
	["Markup", RevisionView.Markup],
	["Final", RevisionView.Final]
])("equations in the %s view", (_name, view) => {
	it.each([
		["size", { size: 48 }],
		["font family", { font: "Courier New" }],
		["weight", { bold: true }]
	])("take a style's new %s, and its old one when undone", async (_what, definition) => {
		const editing = await open(view)
		const { editor } = editing
		const before = pageDigest(editor.layout)

		await modify(editing, definition)

		const after = pageDigest(editor.layout)

		expect(after).not.toEqual(before)
		expect(after).toEqual(await reopened(editing, view))

		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(before)
		editor.dispose()
	})

	it("are new objects only when their font changed, sizes of the old ones kept", async () => {
		const editing = await open(view)
		const { editor } = editing
		const objects = editor.layout.objects
		const count = equations(editor)
		const sizes = [...objects.heights]

		await modify(editing, { color: "C00000" })
		expect(equations(editor)).toBe(count)

		await modify(editing, { size: 48 })
		expect(equations(editor)).toBe(count + 2)
		expect(objects.heights.slice(0, sizes.length)).toEqual(sizes)
		editor.dispose()
	})
})

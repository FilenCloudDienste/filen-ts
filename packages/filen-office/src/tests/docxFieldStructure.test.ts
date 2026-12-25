import type { Node as ProseMirrorNode } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxPackage } from "@filen/office/core/docx"
import { docxSchema, type DocxEditContext } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { prepareDocxSave, saveDocx } from "@filen/office/core/docx/write"
import { tocRegions } from "../core/docx/fields/toc"
import { RESOLVE_BULK } from "../core/docx/review/accept"
import { MARK_BULK } from "../core/docx/review/track"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const { nodes, marks } = docxSchema

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(source: string | Uint8Array): Promise<Opened> {
	const opened = await pagedEditor(typeof source === "string" ? buildDocx({ body: source }) : source)

	await settleAll(opened.editor)

	return opened
}

function track(opened: Opened, author: string): void {
	opened.context.identity.author = author
	opened.context.review.tracking = true
}

async function save(opened: Opened): Promise<Uint8Array> {
	return (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array
}

// Why a save is refused ("saved" when it is not).
async function outcome(opened: Opened): Promise<string> {
	try {
		await prepareDocxSave({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

		return "saved"
	} catch (error) {
		return (error as Error).message
	}
}

function docOf(opened: Opened): ProseMirrorNode {
	return opened.editor.session.state.doc
}

function select(opened: Opened, from: number, to = from): void {
	const session = opened.editor.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function deleteRange(opened: Opened, from: number, to: number): void {
	const session = opened.editor.session

	select(opened, from, to)
	expect(session.dispatch(session.state.tr.deleteSelection())).toBe(true)
}

function find(doc: ProseMirrorNode, text: string): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found < 0 && node.isText && (node.text ?? "").includes(text)) found = pos + (node.text ?? "").indexOf(text)

		return found < 0
	})

	return found
}

function charAt(doc: ProseMirrorNode, kind: string): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found < 0 && node.type === nodes.field_char && node.attrs["kind"] === kind) found = pos

		return found < 0
	})

	return found
}

// The field characters: their top-level block and kind, "-" deleted and "+" inserted.
function chars(doc: ProseMirrorNode): string {
	const out: string[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.field_char)
			out.push(
				`${String(doc.resolve(pos).index(0))}:${node.attrs["kind"] as string}` +
					(marks.deletion.isInSet(node.marks) === undefined ? "" : "-") +
					(marks.insertion.isInSet(node.marks) === undefined ? "" : "+")
			)

		return true
	})

	return out.join(" ")
}

// The paragraphs' text, field atoms as [type: result].
function texts(doc: ProseMirrorNode): string[] {
	const out: string[] = []

	doc.descendants(node => {
		if (node.type !== nodes.paragraph) return true

		let line = ""

		node.forEach(child => {
			if (child.isText) line += child.text ?? ""
			else if (child.type === nodes.tab) line += "\t"
			else if (child.type === nodes.field) line += `[${child.attrs["type"] as string}: ${child.attrs["result"] as string}]`
		})
		out.push(line)

		return false
	})

	return out
}

// The code a table's begin holds.
function codeOf(doc: ProseMirrorNode): unknown {
	return doc.nodeAt(charAt(doc, "begin"))?.attrs["instruction"]
}

async function run(
	opened: Opened,
	type: "review.acceptAll" | "review.rejectAll" | "review.accept" | "review.reject" | "history.undo" | "history.redo"
) {
	expect(await opened.editor.execute({ type })).toBe(true)
}

const BEGIN = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
const SEPARATE = '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
const END = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
const BY_BOB = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'

function r(text: string): string {
	return `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
}

function instruction(text: string): string {
	return `<w:r><w:instrText xml:space="preserve">${text}</w:instrText></w:r>`
}

function insertedCode(text: string): string {
	return `<w:ins w:id="91" ${BY_BOB}>${instruction(text)}</w:ins>`
}

function deletedCode(text: string): string {
	return `<w:del w:id="90" ${BY_BOB}><w:r><w:delInstrText xml:space="preserve">${text}</w:delInstrText></w:r></w:del>`
}

// Paragraphs with a tracked change each.
function changes(count: number): string {
	return Array.from(
		{ length: count },
		(_, k) => `<w:p>${r(`Line ${String(k)}`)}<w:ins w:id="${String(200 + k)}" ${BY_BOB}>${r(" new")}</w:ins></w:p>`
	).join("")
}

// A table of contents as Word writes one, its end in a paragraph of its own.
function toc(code = instruction(' TOC \\o "1-3" '), entries: readonly string[] = ["Entry one", "Entry two", "Entry three"]): string {
	return (
		`<w:p>${BEGIN}${code}${SEPARATE}${r(entries[0] ?? "")}</w:p>` +
		entries
			.slice(1)
			.map(entry => `<w:p>${r(entry)}</w:p>`)
			.join("") +
		`<w:p>${END}</w:p>`
	)
}

// A table of contents built as paragraphs stays over paragraphs: a field read back from one paragraph is one
// field atom, so an edit that would put its begin and end in one paragraph is refused, not left to fail the save.

describe("a field spanning paragraphs", () => {
	it("refuses an edit that would put an empty table of contents' begin and end in one paragraph, and saves", async () => {
		const { editor, pkg, context } = await pagedEditor(buildDocx({ body: p("one two") + p("three four") + p("five six") }))
		const session = editor.body.session

		await settleAll(editor)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 10)))
		expect(await editor.execute({ type: "toc.insert", levels: 3, hyperlinks: true })).toBe(true)

		const doc = session.state.doc
		const index = [...Array(doc.childCount).keys()].find(k => doc.child(k).textContent.includes("No table")) ?? -1
		let pos = 0

		for (let k = 0; k < index; k++) pos += doc.child(k).nodeSize

		const end = pos + doc.child(index).nodeSize

		// Its paragraph joined with the one holding its end, or a deletion from inside it into that paragraph.
		expect(session.dispatch(session.state.tr.join(end))).toBe(false)
		expect(session.dispatch(session.state.tr.delete(pos + 5, end + 1))).toBe(false)
		expect(session.state.doc).toBe(doc)

		// The paragraph after the end joined to it: the field stays over its paragraphs.
		const after = end + doc.child(index + 1).nodeSize

		expect(session.dispatch(session.state.tr.join(after))).toBe(true)
		await settleAll(editor)

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(saved.bytes).toBeDefined()
		editor.dispose()
	})
})

describe("a tracked deletion across a table's paragraphs, resolved", () => {
	const heading = (text: string): string => p(text, '<w:outlineLvl w:val="0"/>')

	// A table this editor inserted, its end in its last entry.
	async function inserted(): Promise<Opened> {
		const opened = await open(heading("Intro") + p("text") + heading("Method") + p("text") + heading("Results") + p("text"))

		select(opened, 1)
		expect(await opened.editor.execute({ type: "toc.insert", levels: 3, hyperlinks: true })).toBe(true)
		await settleAll(opened.editor)

		return opened
	}

	it("leaves one field holding the text left, saved, reopened and undone", async () => {
		for (const source of ["inserted", "file"])
			for (const how of ["all", "selection", "caret"]) {
				const opened = source === "inserted" ? await inserted() : await open(p("Before") + toc() + p("After"))
				const separate = charAt(docOf(opened), "separate")
				const end = charAt(docOf(opened), "end")

				track(opened, "Ann Lee")
				deleteRange(opened, separate + 5, end)

				const pending = docOf(opened)

				expect(await outcome(opened)).toBe("saved")

				if (how === "selection") select(opened, separate + 5, end)
				if (how === "caret") select(opened, separate + 6)

				await run(opened, how === "all" ? "review.acceptAll" : "review.accept")
				expect(chars(docOf(opened))).toBe("")
				expect(texts(docOf(opened)).filter(line => line.startsWith("[TOC"))).toEqual([
					source === "inserted" ? "[TOC: Intr]" : "[TOC: Entr]"
				])

				const resolved = docOf(opened)
				const reopened = await open(await save(opened))

				expect(texts(docOf(reopened))).toEqual(texts(resolved))
				expect(tocRegions(reopened.editor.session)).toHaveLength(1)
				await run(opened, "history.undo")
				expect(docOf(opened).eq(pending)).toBe(true)
				await run(opened, "history.redo")
				expect(docOf(opened).eq(resolved)).toBe(true)
			}
	})

	it("takes the field's characters with the last entry", async () => {
		for (const reopen of [false, true]) {
			let opened = await open(p("Before") + toc() + p("After"))

			track(opened, "Ann Lee")
			deleteRange(opened, charAt(docOf(opened), "separate") + 1, charAt(docOf(opened), "end"))

			if (reopen) opened = await open(await save(opened))

			await run(opened, "review.acceptAll")
			expect(chars(docOf(opened))).toBe("")
			expect(texts(docOf(opened))).toEqual(["Before", "", "After"])
			expect(await outcome(opened)).toBe("saved")
		}
	})

	it("leaves one field where a table of many entries is accepted deleted", async () => {
		const entries = Array.from({ length: RESOLVE_BULK + 10 }, (_, k) => `Entry ${String(k)} end`)
		const opened = await open(p("Before") + toc(undefined, entries) + p("After"))

		track(opened, "Ann Lee")
		deleteRange(opened, find(docOf(opened), "0 end"), find(docOf(opened), `${String(entries.length - 1)} end`))
		await run(opened, "review.acceptAll")
		expect(chars(docOf(opened))).toBe("1:begin 1:instruction 1:separate 2:end")
		expect(await outcome(opened)).toBe("saved")
		await run(opened, "history.undo")
		await run(opened, "history.undo")
		deleteRange(opened, find(docOf(opened), "0 end"), charAt(docOf(opened), "end"))
		await run(opened, "review.acceptAll")
		expect(texts(docOf(opened))).toEqual(["Before", "[TOC: Entry ]", "After"])
		expect(await outcome(opened)).toBe("saved")
	})

	it("is one field once the last of several deletions is accepted", async () => {
		const opened = await open(p("Before") + toc(undefined, ["Entry one", "Entry two"]) + p("After"))

		track(opened, "Ann Lee")
		deleteRange(opened, find(docOf(opened), "one"), find(docOf(opened), "two"))
		track(opened, "Carl")
		deleteRange(opened, find(docOf(opened), "two"), charAt(docOf(opened), "end"))
		select(opened, find(docOf(opened), "one") + 1)
		await run(opened, "review.accept")
		expect(chars(docOf(opened))).toBe("1:begin 1:instruction 1:separate 2:end")
		expect(await outcome(opened)).toBe("saved")
		await run(opened, "review.acceptAll")
		expect(texts(docOf(opened))).toEqual(["Before", "[TOC: Entry ]", "After"])
		expect(await outcome(opened)).toBe("saved")
	})

	it("is one field when an inserted paragraph mark inside it is rejected", async () => {
		const mark = `<w:pPr><w:rPr><w:ins w:id="9" ${BY_BOB}/></w:rPr></w:pPr>`
		const opened = await open(
			`<w:p>${mark}${BEGIN}${instruction(' TOC \\o "1-3" ')}${SEPARATE}${r("Entry one")}</w:p><w:p>${r(" and two")}${END}</w:p>` +
				p("After")
		)

		await run(opened, "review.rejectAll")
		expect(texts(docOf(opened))).toEqual(["[TOC: Entry one and two]", "After"])
		expect(await outcome(opened)).toBe("saved")
	})

	it("keeps pending changes and bookmarks in the text left, without the field's characters", async () => {
		const held = [
			`<w:ins w:id="77" ${BY_BOB}>${r("new")}</w:ins>`,
			`<w:bookmarkStart w:id="5" w:name="Kept"/>${r("new")}<w:bookmarkEnd w:id="5"/>`
		]

		for (const [index, content] of held.entries()) {
			const opened = await open(
				p("Before") +
					`<w:p>${BEGIN}${instruction(' TOC \\o "1-3" ')}${SEPARATE}${r("Entry one ")}${content}</w:p><w:p>${r(" two")}${END}</w:p>` +
					p("After")
			)

			track(opened, "Ann Lee")
			deleteRange(opened, find(docOf(opened), "new") + 3, find(docOf(opened), "two"))
			select(opened, find(docOf(opened), "two") - 1)
			await run(opened, "review.accept")
			expect(chars(docOf(opened))).toBe("")
			expect(texts(docOf(opened))).toEqual(["Before", "Entry one newtwo", "After"])

			let found = 0

			docOf(opened).descendants(node => {
				if (index === 0 ? marks.insertion.isInSet(node.marks) !== undefined : node.type === nodes.marker) found++

				return true
			})
			expect(found).toBe(index === 0 ? 1 : 2)
			expect(await outcome(opened)).toBe("saved")
		}
	})

	it("keeps one field inserted while tracking when the deletion of a paragraph mark inside it is accepted", async () => {
		const inserted = (id: number, runs: string): string => `<w:ins w:id="${String(id)}" ${BY_BOB}>${runs}</w:ins>`
		const mark = '<w:pPr><w:rPr><w:del w:id="9" w:author="Ann Lee" w:date="2026-01-02T00:00:00Z"/></w:rPr></w:pPr>'
		const opened = await open(
			`<w:p>${mark}${inserted(1, BEGIN + instruction(' TOC \\o "1-3" ') + SEPARATE + r("Entry one"))}</w:p>` +
				`<w:p>${inserted(2, r(" and two") + END)}</w:p>` +
				p("After")
		)

		const end = docOf(opened).child(0).nodeSize

		select(opened, end - 1, end + 1)
		await run(opened, "review.accept")
		expect(texts(docOf(opened))).toEqual(["[TOC: Entry one and two]", "After"])
		expect(await outcome(opened)).toBe("saved")
		await run(opened, "review.rejectAll")
		expect(texts(docOf(opened))).toEqual(["", "After"])
		expect(await outcome(opened)).toBe("saved")
	})
})

describe("tracked changes in a table's code", () => {
	const body = (code: string): string => p("Before") + toc(code) + p("After")
	// The code: its tracked changes, the code after accepting and after rejecting them.
	const cases = [
		[deletedCode(' TOC \\o "1-3" ') + insertedCode(' TOC \\o "1-2" '), ' TOC \\o "1-2" ', ' TOC \\o "1-3" '],
		[
			instruction(' TOC \\o "1-') + deletedCode("3") + insertedCode("2") + instruction('" \\h '),
			' TOC \\o "1-2" \\h ',
			' TOC \\o "1-3" \\h '
		],
		[instruction(' TOC \\o "1-3" ') + insertedCode("\\h "), ' TOC \\o "1-3" \\h ', ' TOC \\o "1-3" '],
		[instruction(' TOC \\o "1-3" ') + deletedCode("\\h "), ' TOC \\o "1-3" ', ' TOC \\o "1-3" \\h ']
	] as const

	it("keep the table, its begin holding the code left, accepted or rejected", async () => {
		for (const [code, accepted, rejected] of cases)
			for (const accept of [true, false]) {
				const opened = await open(body(code))
				const original = docOf(opened)

				await run(opened, accept ? "review.acceptAll" : "review.rejectAll")
				expect(texts(docOf(opened))).toEqual(texts(original))
				expect(codeOf(docOf(opened))).toBe(accept ? accepted : rejected)
				expect(await outcome(opened)).toBe("saved")
				expect(codeOf(docOf(await open(await save(opened))))).toBe(accept ? accepted : rejected)
				await run(opened, "history.undo")
				expect(docOf(opened).eq(original)).toBe(true)
			}
	})

	it("keep the table when one of them is resolved", async () => {
		for (const kind of ["deletedInstruction", "instruction"])
			for (const accept of [true, false]) {
				const opened = await open(body(cases[0][0]))
				const at = charAt(docOf(opened), kind)

				select(opened, at, at + 1)
				await run(opened, accept ? "review.accept" : "review.reject")
				expect(texts(docOf(opened))).toEqual(["Before", "Entry one", "Entry two", "Entry three", "", "After"])
				expect(await outcome(opened)).toBe("saved")
			}
	})

	it("keep a table in a content control among many other changes", async () => {
		for (const accept of [true, false]) {
			const opened = await open(`<w:sdt><w:sdtContent>${toc(cases[1][0])}</w:sdtContent></w:sdt>` + changes(RESOLVE_BULK + 2))

			await run(opened, accept ? "review.acceptAll" : "review.rejectAll")
			expect(texts(docOf(opened)).slice(0, 4)).toEqual(["Entry one", "Entry two", "Entry three", ""])
			expect(codeOf(docOf(opened))).toBe(cases[1][accept ? 1 : 2])
			expect(await outcome(opened)).toBe("saved")
		}
	})

	it("take the table with a code inserted whole when it is rejected, or deleted whole when it is accepted", async () => {
		for (const accept of [true, false])
			for (const count of [0, RESOLVE_BULK + 2]) {
				const code = accept ? deletedCode(' TOC \\o "1-3" ') : insertedCode(' TOC \\o "1-3" ')
				const opened = await open(body(code) + changes(count))
				const original = docOf(opened)

				await run(opened, accept ? "review.acceptAll" : "review.rejectAll")
				expect(texts(docOf(opened)).slice(0, 3)).toEqual(["Before", "", "After"])
				expect(chars(docOf(opened))).toBe("")
				expect(await outcome(opened)).toBe("saved")
				await run(opened, "history.undo")
				expect(docOf(opened).eq(original)).toBe(true)
			}
	})

	it("take the table with a code inserted whole when paragraph marks inserted with it are rejected too", async () => {
		const mark = `<w:pPr><w:rPr><w:ins w:id="9" ${BY_BOB}/></w:rPr></w:pPr>`
		const first = BEGIN + insertedCode(' TOC \\o "1-3" ') + SEPARATE + r("One")

		// The mark before the table, its first one, and all but its last.
		for (const [source, left] of [
			[`<w:p>${mark}${r("Before")}</w:p><w:p>${first}</w:p><w:p>${r("Two")}${END}</w:p>`, ["Before", "After"]],
			[`<w:p>${mark}${first}</w:p><w:p>${r("Two")}</w:p><w:p>${r("Three")}${END}</w:p>`, ["", "After"]],
			[`<w:p>${mark}${first}</w:p><w:p>${mark}${r("Two")}</w:p><w:p>${r("Three")}${END}</w:p>`, ["", "After"]]
		] as const) {
			const opened = await open(source + p("After"))

			await run(opened, "review.rejectAll")
			expect(texts(docOf(opened))).toEqual(left)
			expect(await outcome(opened)).toBe("saved")
		}
	})

	it("leave the text of a table with a section break in it when its code goes", async () => {
		const section = '<w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr>'
		const opened = await open(
			`<w:p>${BEGIN}${insertedCode(' TOC \\o "1-3" ')}${SEPARATE}${r("One")}</w:p><w:p>${section}${r("Two")}</w:p><w:p>${r("Three")}${END}</w:p>` +
				changes(RESOLVE_BULK + 2)
		)

		await run(opened, "review.rejectAll")
		expect(texts(docOf(opened)).slice(0, 3)).toEqual(["One", "Two", "Three"])
		expect(chars(docOf(opened))).toBe("")
		expect(await outcome(opened)).toBe("saved")
	})

	it("keep a table deleted while tracking when a part of its code is rejected alone", async () => {
		const opened = await open(body(instruction(" TOC \\o ") + instruction('"1-3" ')))

		track(opened, "Ann Lee")
		deleteRange(opened, find(docOf(opened), "Before") + 6, find(docOf(opened), "After"))

		const at = charAt(docOf(opened), "begin") + 2

		select(opened, at, at + 1)
		await run(opened, "review.reject")
		expect(chars(docOf(opened))).toBe("1:begin- 1:instruction 1:instruction 1:separate- 4:end-")
		expect(codeOf(docOf(opened))).toBe(' TOC \\o "1-3" ')
		expect(await outcome(opened)).toBe("saved")
	})

	it("keep a table whose code runs over paragraph marks, its code in one paragraph", async () => {
		const first = instruction(' TOC \\o "1-')
		const last = `<w:p>${r("Two")}${END}</w:p>`
		// The paragraphs, how many hold the code, and the code after accepting and after rejecting.
		const sources = [
			[
				`<w:p>${BEGIN}${first}${deletedCode("3")}${insertedCode("2")}</w:p><w:p>${instruction('" \\h ')}${SEPARATE}${r("One")}</w:p>${last}`,
				2,
				' TOC \\o "1-2" \\h ',
				' TOC \\o "1-3" \\h '
			],
			[
				`<w:p>${BEGIN}${first}${instruction('3" ')}</w:p><w:p>${insertedCode("\\h ")}${deletedCode("\\u ")}${SEPARATE}${r("One")}</w:p>${last}`,
				2,
				' TOC \\o "1-3" \\h ',
				' TOC \\o "1-3" \\u '
			],
			[
				`<w:p>${BEGIN}${first}</w:p><w:p>${deletedCode("3")}${insertedCode("2")}</w:p><w:p>${instruction('" ')}${SEPARATE}${r("One")}</w:p>${last}`,
				3,
				' TOC \\o "1-2" ',
				' TOC \\o "1-3" '
			]
		] as const

		for (const [source, count, accepted, rejected] of sources)
			for (const accept of [true, false])
				for (const others of [0, RESOLVE_BULK + 2]) {
					const opened = await open(p("Before") + source + p("After") + changes(others))
					const original = docOf(opened)

					await run(opened, accept ? "review.acceptAll" : "review.rejectAll")
					expect(texts(docOf(opened)).slice(0, count + 3)).toEqual([
						"Before",
						...Array.from({ length: count - 1 }, () => ""),
						"One",
						"Two",
						"After"
					])
					expect(codeOf(docOf(opened))).toBe(accept ? accepted : rejected)
					expect(await outcome(opened)).toBe("saved")
					expect(codeOf(docOf(await open(await save(opened))))).toBe(accept ? accepted : rejected)
					await run(opened, "history.undo")
					expect(docOf(opened).eq(original)).toBe(true)
				}

		for (const [source, , , rejected] of sources) {
			const opened = await open(p("Before") + source + p("After"))

			track(opened, "Ann Lee")
			deleteRange(opened, find(docOf(opened), "Before") + 6, find(docOf(opened), "After"))
			expect(await outcome(opened)).toBe("saved")
			await run(opened, "review.rejectAll")
			expect(codeOf(docOf(opened))).toBe(rejected)
			expect(await outcome(opened)).toBe("saved")
		}
	})

	it("save with the table deleted, and come back with it", async () => {
		for (const [code, accepted, rejected] of cases) {
			const opened = await open(body(code))
			const held = chars(docOf(opened))

			track(opened, "Ann Lee")
			deleteRange(opened, find(docOf(opened), "Before") + 6, find(docOf(opened), "After"))
			expect(chars(docOf(opened)).match(/-/g)).toHaveLength(held.split(" ").length)
			expect(await outcome(opened)).toBe("saved")

			const reopened = await open(await save(opened))

			expect(codeOf(docOf(reopened))).toBe(codeOf(docOf(opened)))
			await run(opened, "review.rejectAll")
			expect(codeOf(docOf(opened))).toBe(rejected)
			expect(await outcome(opened)).toBe("saved")
			await run(opened, "history.undo")
			await run(opened, "history.undo")
			expect(codeOf(docOf(opened))).toBe(accepted)
			expect(chars(docOf(opened))).toBe(held)
		}
	})
})

describe("a tracked deletion through a table", () => {
	const lines = (count: number): string => Array.from({ length: count }, (_, k) => p(`Line ${String(k)} end`)).join("")

	it("takes its field characters all or none however large it is", async () => {
		for (const count of [5, MARK_BULK + 2])
			for (const above of [true, false]) {
				const opened = await open(lines(count) + toc() + lines(count) + p("After"))
				const doc = docOf(opened)

				track(opened, "Ann Lee")
				deleteRange(opened, above ? 3 : find(doc, "one"), above ? find(doc, "two") : find(doc, "After"))
				expect(chars(docOf(opened)).replace(/\d+:/g, "")).toBe("begin- instruction- separate- end-")
				expect(await outcome(opened)).toBe("saved")
				await run(opened, "review.rejectAll")
				expect(docOf(opened).textContent).toBe(doc.textContent)
				expect(chars(docOf(opened))).toBe(chars(doc))
				await run(opened, "history.undo")
				await run(opened, "history.undo")
				expect(docOf(opened).eq(doc)).toBe(true)
			}
	})

	it("takes them all when it ends in the table's code", async () => {
		const table = `<w:p>${r("Contents: ")}${BEGIN}${instruction(' TOC \\o "1-3" ')}${SEPARATE}${r("First")}</w:p>${p("Second")}<w:p>${END}</w:p>`

		const whole = "begin- instruction- separate- end-"

		for (const above of ["", toc()])
			for (const kind of ["begin", "instruction"]) {
				const opened = await open(p("Before") + above + p("Middle") + table + p("Last"))
				const doc = docOf(opened)
				const middle = find(doc, "Middle")
				let to = -1

				doc.descendants((node, pos) => {
					if (node.type === nodes.field_char && node.attrs["kind"] === kind) to = pos + 1

					return true
				})
				track(opened, "Ann Lee")
				deleteRange(opened, above === "" ? middle : find(doc, "Before"), to)
				expect(chars(docOf(opened)).replace(/\d+:/g, "")).toBe(above === "" ? whole : `${whole} ${whole}`)
				expect(await outcome(opened)).toBe("saved")
				await run(opened, "review.rejectAll")
				expect(chars(docOf(opened)).includes("-")).toBe(false)
				expect(await outcome(opened)).toBe("saved")
			}
	})

	it("leaves another table with a tracked change in its code as it was", async () => {
		const first = toc(deletedCode(' TOC \\o "1-3" ') + insertedCode(' TOC \\o "1-2" '))

		for (const partial of [true, false])
			for (const count of [1, MARK_BULK + 2]) {
				const opened = await open(
					first + p("Mid") + toc(instruction(' TOC \\c "Figure" '), ["Figure one", "Figure two"]) + lines(count) + p("After")
				)
				const mid = find(docOf(opened), "Mid") - 1
				const before = docOf(opened).slice(0, mid)

				track(opened, "Ann Lee")
				deleteRange(opened, find(docOf(opened), partial ? "Figure two" : "Mid") + 3, find(docOf(opened), "After"))
				expect(docOf(opened).slice(0, mid).eq(before)).toBe(true)
				expect(chars(docOf(opened)).replace(/\d+:/g, "").split(" ").slice(5).join(" ")).toBe("begin- instruction- separate- end-")
				expect(await outcome(opened)).toBe("saved")
			}
	})

	it("stamps the rest of a table with the change made, not one already in its code", async () => {
		const opened = await open(p("Before") + toc(deletedCode(' TOC \\o "1-3" ') + insertedCode(' TOC \\o "1-2" ')) + p("After"))

		track(opened, "Ann Lee")
		deleteRange(opened, find(docOf(opened), "two"), charAt(docOf(opened), "end") + 1)

		const authors = new Map<string, unknown>()

		docOf(opened).descendants(node => {
			if (node.type === nodes.field_char)
				authors.set(node.attrs["kind"] as string, marks.deletion.isInSet(node.marks)?.attrs["author"])

			return true
		})
		expect(Object.fromEntries(authors)).toEqual({
			begin: "Ann Lee",
			deletedInstruction: "Bob",
			instruction: "Ann Lee",
			separate: "Ann Lee",
			end: "Ann Lee"
		})
		expect(await outcome(opened)).toBe("saved")
	})
})

describe("a paragraph split in a table's code", () => {
	const last = `<w:p>${r("Two")}${END}</w:p>`

	async function enter(opened: Opened, where: "start" | "inside" | "end"): Promise<void> {
		const session = opened.editor.session
		const begin = charAt(docOf(opened), "begin")

		expect(session.dispatch(session.state.tr.split(begin + { start: 0, inside: 1, end: 2 }[where]))).toBe(true)
		await settleAll(opened.editor)
	}

	it("keeps a table without a separate over its paragraphs", async () => {
		const code = `<w:p>${BEGIN}${instruction(" TOC \\h ")}</w:p>`

		for (const [source, where, left] of [
			[code + last, "start", "2:begin 2:instruction 3:end"],
			[code + last, "inside", "2:begin 2:instruction 3:end"],
			[code + last, "end", "2:begin 2:instruction 3:end"],
			[code + p("Mid") + last, "start", "3:begin 3:instruction 4:end"],
			[code + p("Mid") + last, "inside", "2:begin 2:instruction 4:end"],
			[code + p("Mid") + last, "end", "2:begin 2:instruction 4:end"]
		] as const) {
			const opened = await open(p("Before") + source + p("After"))
			const original = docOf(opened)

			expect(chars(original)).toBe(source === code + last ? "1:begin 1:instruction 2:end" : "1:begin 1:instruction 3:end")
			await enter(opened, where)
			expect(chars(docOf(opened))).toBe(left)
			expect(docOf(opened).textContent).toBe(original.textContent)
			expect(await outcome(opened)).toBe("saved")
			await run(opened, "history.undo")
			expect(docOf(opened).eq(original)).toBe(true)
		}
	})

	it("keeps paragraphs pasted into a code without a separate before it", async () => {
		const opened = await open(
			p("Before") + `<w:p>${BEGIN}${instruction(" TOC \\h ")}</w:p>` + last + p("Alpha") + p("Beta") + p("Gamma")
		)
		const session = opened.editor.session
		const doc = docOf(opened)
		const at = charAt(doc, "begin") + 1

		expect(session.dispatch(session.state.tr.replace(at, at, doc.slice(find(doc, "Alpha") + 2, find(doc, "Gamma") + 2)))).toBe(true)
		expect(chars(docOf(opened))).toBe("3:begin 3:instruction 4:end")
		expect(texts(docOf(opened))[2]).toBe("Beta")
		expect(await outcome(opened)).toBe("saved")
	})

	it("keeps the entries of a table whose code runs over paragraph marks, its code in one paragraph", async () => {
		const source = `<w:p>${BEGIN}${instruction(" TOC \\o ")}</w:p><w:p>${instruction('"1-3" ')}${SEPARATE}${r("One")}</w:p>${last}`

		for (const tracking of [false, true])
			for (const where of ["start", "inside", "end"] as const) {
				const opened = await open(p("Before") + source + p("After"))
				const original = docOf(opened)

				if (tracking) track(opened, "Ann Lee")

				await enter(opened, where)
				expect(chars(docOf(opened))).toBe("3:begin 3:instruction 3:instruction 3:separate 4:end")
				expect(codeOf(docOf(opened))).toBe(' TOC \\o "1-3" ')
				expect(texts(docOf(opened))).toEqual(["Before", "", "", "One", "Two", "After"])
				expect(await outcome(opened)).toBe("saved")
				await run(opened, "history.undo")
				expect(docOf(opened).eq(original)).toBe(true)
			}
	})
})

describe("paragraphs pasted into a table's code", () => {
	const source = ["Alpha", "Beta", "Gamma", "Delta"]
	const pieces = source.map(text => p(text)).join("")
	const table =
		'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'

	it("leave the code whole in the paragraph of its separate, what was pasted before it shown", async () => {
		for (const after of ["begin", "instruction"])
			for (const last of [1, 2, 3]) {
				const opened = await open(p("Before") + toc() + pieces)
				const session = opened.editor.session
				const original = docOf(opened)
				const at = charAt(original, after) + 1
				const slice = original.slice(find(original, "Alpha") + 2, find(original, source[last] ?? "") + 3)

				expect(session.dispatch(session.state.tr.replace(at, at, slice))).toBe(true)

				const block = String(1 + last)

				expect(chars(docOf(opened))).toBe(`${block}:begin ${block}:instruction ${block}:separate ${String(4 + last)}:end`)
				expect(texts(docOf(opened)).slice(1, 1 + last)).toEqual(["", ...source.slice(1, last)])
				expect(await outcome(opened)).toBe("saved")
				await run(opened, "history.undo")
				expect(docOf(opened).eq(original)).toBe(true)
			}
	})

	it("leave no field characters without their partners when they hold a whole table", async () => {
		const wordStyle = `<w:p>${BEGIN}${instruction(' TOC \\o "1-3" ')}</w:p><w:p>${SEPARATE}${r("One")}</w:p><w:p>${r("Two")}${END}</w:p>`

		for (const [name, body] of [
			["as the app writes it", p("Before") + toc() + p("After")],
			["over a code paragraph", p("Before") + wordStyle + p("After")],
			["two of them", toc() + p("Between") + toc()]
		] as const)
			for (const after of ["begin", "instruction"])
				for (const tracking of [false, true])
					// Whole, from the text before it, and into the text after it.
					for (const [before, past] of [
						[0, 0],
						[1, 0],
						[0, 1]
					] as const) {
						const label = JSON.stringify([name, after, tracking, before, past])
						const opened = await open(body)
						const session = opened.editor.session
						const original = docOf(opened)
						const ends: number[] = []

						original.descendants((node, pos) => {
							if (node.type === nodes.field_char && node.attrs["kind"] === "end") ends.push(pos + 1)
						})

						if (tracking) track(opened, "Ann Lee")

						const from = Math.max(1, charAt(original, "begin") - 2 * before)
						const slice = original.slice(from, Math.min(original.content.size, (ends.at(-1) ?? 0) + 2 * past))

						// (Of the second table, where there are two.)
						select(opened, charAt(original, after) + 1)
						expect(session.dispatch(session.state.tr.replaceSelection(slice)), label).toBe(true)
						await settleAll(opened.editor)

						const kinds = chars(docOf(opened))
							.split(" ")
							.map(char => char.replace(/^\d+:|[-+]$/g, ""))

						expect(kinds.filter(kind => kind === "begin").length, label).toBe(kinds.filter(kind => kind === "end").length)
						expect(await outcome(opened), label).toBe("saved")
						expect(docOf(opened).textContent, label).toMatch(/one/i)
						await run(opened, "history.undo")
						expect(docOf(opened).eq(original), label).toBe(true)
					}
	})

	it("leave the table its entries when they end with its begin", async () => {
		const opened = await open(p("Quote") + toc() + p("After"))
		const session = opened.editor.session
		const original = docOf(opened)
		const begin = charAt(original, "begin")

		select(opened, charAt(original, "instruction") + 1)
		expect(session.dispatch(session.state.tr.replaceSelection(original.slice(begin - 3, begin + 1)))).toBe(true)
		expect(texts(docOf(opened)).join("|")).toContain("Entry one")
		expect(await outcome(opened)).toBe("saved")
	})

	it("leave it whole with a blank line or a table between them", async () => {
		for (const [between, blocks] of [
			["<w:p/>", 2],
			[table, 2]
		] as const) {
			const opened = await open(p("Before") + toc() + p("Alpha") + between + p("Beta") + p("After"))
			const session = opened.editor.session
			const at = charAt(docOf(opened), "begin") + 1

			expect(
				session.dispatch(
					session.state.tr.replace(at, at, docOf(opened).slice(find(docOf(opened), "Alpha") + 2, find(docOf(opened), "Beta") + 2))
				)
			).toBe(true)

			const block = String(1 + blocks)

			expect(chars(docOf(opened))).toBe(`${block}:begin ${block}:instruction ${block}:separate ${String(4 + blocks)}:end`)
			expect(await outcome(opened)).toBe("saved")
		}
	})
})

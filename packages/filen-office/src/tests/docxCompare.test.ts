import type { Node as ProseMirrorNode } from "prosemirror-model"
import { undoDepth } from "prosemirror-history"
import { describe, expect, it, vi } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { compareOutcome, compareParagraphs, compareTextParagraphs, docxSchema, parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { RevisionView, revisionHidden } from "@filen/office/core/docx"
import { alignSequences, compareTransaction } from "../core/docx/review/compare"
import { isDeleted } from "../core/docx/review/track"
import { docxConvertServer } from "../dom/docx/convert"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { rng } from "./mulberry32"
import { pagedEditor, settleAll } from "./pagedFixtures"

const nodes = docxSchema.nodes
const marks = docxSchema.marks

async function open(spec: SyntheticDocx, author = "Ann") {
	const opened = await pagedEditor(buildDocx(spec))

	await settleAll(opened.editor)
	opened.context.identity.author = author

	return opened
}

// The body's paragraphs as shown with every change accepted (deleted text and table rows left out, a paragraph
// whose mark is deleted joined to the next).
function finalText(doc: ProseMirrorNode): string[] {
	const out: string[] = []
	let text = ""

	doc.descendants(node => {
		if (node.type === nodes.table_row) return !revisionHidden(node.attrs["revision"] as number, RevisionView.Final)
		if (node.type !== nodes.paragraph) return true

		node.forEach(child => {
			if (isDeleted(child)) return
			if (child.isText) text += child.text ?? ""
			else if (child.type === nodes.tab) text += "\t"
			else if (child.type === nodes.break) text += "\n"
		})

		if (!revisionHidden(node.attrs["revision"] as number, RevisionView.Final)) {
			out.push(text)
			text = ""
		}

		return false
	})

	return out
}

// The body's blocks: paragraphs as <text> (deleted text left out), a locked block as [text], containers by name.
function structure(node: ProseMirrorNode): string {
	if (node.type === nodes.locked_block) return `[${(node.attrs["text"] as string).replaceAll("\n", "/")}]`

	const children: string[] = []

	node.forEach(child => {
		if (node.type !== nodes.paragraph) children.push(structure(child))
		else if (!isDeleted(child)) children.push(child.text ?? "")
	})

	return node.type === nodes.paragraph ? `<${children.join("")}>` : `${node.type.name}(${children.join("")})`
}

// Compared, then with every change accepted, then rejected instead: the structure after each.
async function resolved(
	spec: SyntheticDocx,
	revised: readonly string[]
): Promise<{ accepted: string; rejected: string; original: string }> {
	const { editor } = await open(spec)
	const session = editor.body.session
	const original = structure(session.state.doc)

	expect(await run(editor, revised)).toBe(true)
	expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)

	const accepted = structure(session.state.doc)

	expect(await editor.execute({ type: "history.undo" })).toBe(true)
	expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)

	return { accepted, rejected: structure(session.state.doc), original }
}

// What comparing a document with its own bytes does.
async function selfOutcome(spec: SyntheticDocx) {
	const { editor } = await open(spec)

	return compareOutcome(editor.body.session, (await compareParagraphs(buildDocx(spec))) ?? [])
}

function hasMark(doc: ProseMirrorNode, name: "insertion" | "deletion"): boolean {
	let found = false

	doc.descendants(node => {
		if (marks[name].isInSet(node.marks) !== undefined) found = true

		return !found
	})

	return found
}

async function run(editor: PagedEditor, paragraphs: readonly string[]): Promise<boolean> {
	const command = parseDocxEditorCommand({ type: "review.compare", paragraphs })

	if (command === undefined) throw new Error("refused")

	return await editor.execute(command)
}

// Every pair is equal on both sides and in order on both.
function checkPairs(a: Int32Array, b: Int32Array, pairs: readonly number[]): void {
	for (let k = 0; k < pairs.length; k += 2) {
		const i = pairs[k] ?? -1
		const j = pairs[k + 1] ?? -1

		expect(a[i]).toBe(b[j])

		if (k > 0) {
			expect(i).toBeGreaterThan(pairs[k - 2] ?? -1)
			expect(j).toBeGreaterThan(pairs[k - 1] ?? -1)
		}
	}
}

function lcsLength(a: Int32Array, b: Int32Array): number {
	const row = new Array<number>(b.length + 1).fill(0)

	for (let i = 1; i <= a.length; i++) {
		let diagonal = 0

		for (let j = 1; j <= b.length; j++) {
			const above = row[j] ?? 0

			row[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1] ?? 0)
			diagonal = above
		}
	}

	return row[b.length] ?? 0
}

describe("alignSequences", () => {
	it("finds a longest common subsequence of short sequences", () => {
		const draw = rng(7)
		const random = (n: number): number => Math.floor(draw() * n)

		for (let round = 0; round < 200; round++) {
			const a = Int32Array.from({ length: random(30) }, () => random(5))
			const b = Int32Array.from({ length: random(30) }, () => random(5))
			const pairs = alignSequences(a, b)

			checkPairs(a, b, pairs)
			expect(pairs.length / 2).toBe(lcsLength(a, b))
		}
	})

	it("anchors long sequences on what is unique to both", () => {
		const a = Int32Array.from({ length: 3000 }, (_, k) => k + 1)
		const b = Int32Array.from([...a.slice(0, 1000), 99_999, ...a.slice(1500)])
		const pairs = alignSequences(a, b)

		checkPairs(a, b, pairs)
		expect(pairs.length / 2).toBe(2500)
	})
})

describe("review.compare", () => {
	const ORIGINAL = { body: p("The quick brown fox.") + p("Second paragraph.") + p("Third.") }
	const REVISED = ["The slow brown fox jumps.", "Third.", "A new last one."]

	it("records the revised version as tracked changes of the author, in one undo step", async () => {
		const { editor, context } = await open(ORIGINAL)
		const session = editor.body.session
		const before = session.state.doc

		expect(editor.snapshot().enabled["review.compare"]).toBe(true)
		expect(await run(editor, REVISED)).toBe(true)

		const doc = session.state.doc

		expect(finalText(doc)).toEqual(REVISED)
		expect(hasMark(doc, "insertion")).toBe(true)
		expect(hasMark(doc, "deletion")).toBe(true)
		// Tracking stays as it was.
		expect(context.review.tracking).toBe(false)

		let author: unknown

		doc.descendants(node => {
			author ??= marks.insertion.isInSet(node.marks)?.attrs["author"]

			return true
		})

		expect(author).toBe("Ann")
		expect(undoDepth(session.state)).toBe(1)
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("gives the revised version on Accept All and the original on Reject All", async () => {
		const accepted = await open(ORIGINAL)

		expect(await run(accepted.editor, REVISED)).toBe(true)
		expect(await accepted.editor.execute({ type: "review.acceptAll" })).toBe(true)
		expect(finalText(accepted.editor.body.session.state.doc)).toEqual(REVISED)
		expect(hasMark(accepted.editor.body.session.state.doc, "deletion")).toBe(false)

		const rejected = await open(ORIGINAL)

		expect(await run(rejected.editor, REVISED)).toBe(true)
		expect(await rejected.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(finalText(rejected.editor.body.session.state.doc)).toEqual(["The quick brown fox.", "Second paragraph.", "Third."])
	})

	it("inserts paragraphs before the first, between and after the last, with tabs and line breaks", async () => {
		await roundTrip({ body: p("Middle") }, ["First\tcolumn", "Middle", "Line one\nline two", "Last"])
	})

	it("records runs of new paragraphs whole, their paragraph marks too", async () => {
		await roundTrip({ body: p("A") + p("B") }, ["A", "B", "N1", "N2"])
		await roundTrip({ body: p("A") }, ["N1", "N2", "N3", "A"])
		await roundTrip({ body: p("A") + p("Z") }, ["A", "N1", "N2", "Z"])
		await roundTrip({ body: p("A") + p("Z") }, ["A", "N1 x", "N2", "", "N3", "Z"])
		await roundTrip({ body: `<w:tbl><w:tr>${cell("A")}${cell("B")}</w:tr></w:tbl>${p("Z")}` }, ["A", "B", "N1", "N2", "Z"])
	})

	it("keeps a deleted paragraph mark with its paragraph when a new paragraph goes before it", async () => {
		for (const [original, revised] of [
			[
				["two", "delta"],
				["blue", "two"]
			],
			[
				["Alpha", "Beta", "Gamma"],
				["Alpha", "New", "Beta"]
			]
		] as const) {
			const opened = await roundTrip({ body: original.map(text => p(text)).join("") }, revised)

			// The state the round trip leaves is the comparison itself, undone back to.
			const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

			expect(await compareParagraphs(saved.bytes as Uint8Array)).toEqual(revised)
		}
	})

	it("keeps each paragraph's mark when a second comparison takes paragraphs the first one added", async () => {
		const deleted = (text: string): string =>
			`<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="B" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`

		for (const [body, first, second] of [
			[p("A") + p("Beta two") + p("Z"), ["A", "New para", "Beta two", "Z"], ["A", "Beta two", "Z"]],
			[p("A") + p("Beta two") + p("Z"), ["A", "N1", "N2", "Beta two", "Z"], ["A", "Beta two", "Z"]],
			[p("A") + p("Beta two") + p("Z"), ["A", "New para", "Beta two", "Z"], ["Beta two", "Z"]],
			// The paragraph after has a deleted mark of its own, someone else's.
			[p("A") + deleted("Beta ") + p("two") + p("Z"), ["A", "New para", "Beta two", "Z"], ["A", "Beta two", "Z"]]
		] as const) {
			const { editor } = await open({ body })
			const session = editor.body.session
			const original = session.state.doc

			expect(await run(editor, first)).toBe(true)

			const tr = compareTransaction(session, second)

			// Built in one step as any comparison is.
			expect(tr === null || tr === "tooLarge" ? tr : tr.steps.length).toBe(1)
			expect(await run(editor, second)).toBe(true)
			expect(finalText(session.state.doc), JSON.stringify({ body, first, second })).toEqual(second)

			if (second[0] === "A") {
				// Nothing of either comparison is left.
				expect(structure(session.state.doc)).toBe(structure(original))
				expect(finalText(session.state.doc)).toEqual(finalText(original))
			} else {
				expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
				expect(structure(session.state.doc)).toBe(structure(original))
			}

			while (undoDepth(session.state) > 0) expect(await editor.execute({ type: "history.undo" })).toBe(true)

			expect(session.state.doc.eq(original)).toBe(true)
		}
	})

	it("puts a paragraph added before a table or content control before it, not inside", async () => {
		const row = (...texts: string[]): string => `<w:tr>${texts.map(cell).join("")}</w:tr>`
		const table = `<w:tbl>${row("C1", "C2")}</w:tbl>`
		const nested = `<w:tbl><w:tr><w:tc><w:tbl>${row("C1")}</w:tbl>${p("C2")}</w:tc></w:tr></w:tbl>`
		const control = `<w:sdt><w:sdtContent>${p("S1")}${p("S2")}</w:sdtContent></w:sdt>`
		const cells = (text: string): string => `table(table_row(table_cell(${text})table_cell(<C2>)))`

		for (const [body, revised, accepted] of [
			[p("Intro") + table + p("Z"), ["Intro", "New", "C1", "C2", "Z"], `doc(<Intro><New>${cells("<C1>")}<Z>)`],
			[p("Intro") + table + p("Z"), ["Intro", "N1", "N2", "C1", "C2", "Z"], `doc(<Intro><N1><N2>${cells("<C1>")}<Z>)`],
			[p("Intro") + table + p("Z"), ["Intro more", "New", "C1", "C2", "Z"], `doc(<Intro more><New>${cells("<C1>")}<Z>)`],
			[table + p("Z"), ["New", "C1", "C2", "Z"], `doc(<New>${cells("<C1>")}<Z>)`],
			[
				p("Intro") + nested + p("Z"),
				["Intro", "New", "C1", "C2", "Z"],
				"doc(<Intro><New>table(table_row(table_cell(table(table_row(table_cell(<C1>)))<C2>)))<Z>)"
			],
			[p("Title") + control + p("Z"), ["Title", "New", "S1", "S2", "Z"], "doc(<Title><New>sdt(<S1><S2>)<Z>)"],
			// The first cell's text is changed too, or replaced.
			[p("Intro") + table + p("Z"), ["Intro", "New", "C1 more", "C2", "Z"], `doc(<Intro><New>${cells("<C1 more>")}<Z>)`],
			[p("Intro") + table + p("Z"), ["Intro", "New", "Other", "C2", "Z"], `doc(<Intro><New>${cells("<Other>")}<Z>)`],
			// Text of the first cell's own paragraph, and paragraphs between two cells, stay inside.
			[p("Intro") + table + p("Z"), ["Intro", "New C1", "C2", "Z"], `doc(<Intro>${cells("<New C1>")}<Z>)`],
			[
				p("Intro") + table + p("Z"),
				["Intro", "C1", "New", "C2", "Z"],
				"doc(<Intro>table(table_row(table_cell(<C1>)table_cell(<New><C2>)))<Z>)"
			]
		] as const) {
			const result = await resolved({ body }, revised)

			expect(result.accepted, JSON.stringify(revised)).toBe(accepted)
			expect(result.rejected, JSON.stringify(revised)).toBe(result.original)
		}
	})

	it("rejects a paragraph added between a section break or a table and a table without a trace", async () => {
		const table = (text: string): string => `<w:tbl><w:tr>${cell(text)}</w:tr></w:tbl>`
		const section = '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr><w:r><w:t>End</w:t></w:r></w:p>'
		const broken = await resolved({ body: p("A") + section + table("C1") + p("Z") }, ["A", "End", "New", "C1", "Z"])

		expect(broken.accepted).toBe("doc(<A><End><New>table(table_row(table_cell(<C1>)))<Z>)")
		expect(broken.rejected).toBe(broken.original)

		// Before a locked block the break is not copied either.
		const locked = `<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${p("C1")}</w:sdtContent></w:sdt>`
		const { editor } = await open({ body: p("A") + section + locked + p("Z") })

		expect(await run(editor, ["A", "End", "New", "C1", "Z"])).toBe(true)

		const doc = editor.body.session.state.doc

		expect(structure(doc)).toBe("doc(<A><End><New>[C1]<Z>)")
		expect(doc.child(2).attrs["sectPr"]).toBe(doc.child(0).attrs["sectPr"])
		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(structure(editor.body.session.state.doc)).toBe("doc(<A><End>[C1]<Z>)")

		for (const second of [table("C2"), `<w:sdt><w:sdtContent>${table("C2")}${p("S")}</w:sdtContent></w:sdt>`]) {
			const revised = ["A", "C1", "New", "C2", ...(second === table("C2") ? [] : ["S"]), "Z"]
			const touching = await resolved({ body: p("A") + table("C1") + second + p("Z") }, revised)

			expect(touching.accepted).toContain("<New>")
			expect(touching.rejected).toBe(touching.original)
		}
	})

	it("gives a paragraph added between a heading, a title or a list item and a table or locked block no part in it", async () => {
		const style = (id: string, name: string, content: string): string =>
			`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${content}</w:style>`
		const styles =
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
			style("Heading1", "heading 1", '<w:next w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr>') +
			style("Title", "Title", '<w:next w:val="Normal"/>') +
			style("BodyText", "Body Text", "") +
			style("Caption", "caption", '<w:next w:val="BodyText"/>') +
			style("Quote", "Quote", "")
		const table = `<w:tbl><w:tr>${cell("C1")}</w:tr></w:tbl>`
		const locked = `<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${table}</w:sdtContent></w:sdt>`
		const numbering =
			'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'

		for (const [properties, styleId] of [
			['<w:pStyle w:val="Heading1"/>', null],
			['<w:outlineLvl w:val="1"/>', null],
			['<w:pStyle w:val="Title"/>', null],
			// Followed by another style than the default one.
			['<w:pStyle w:val="Caption"/>', null],
			['<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', null],
			// Others pass on their properties.
			['<w:pStyle w:val="Quote"/>', "Quote"]
		] as const) {
			for (const block of [table, locked]) {
				const spec = {
					body: `<w:p><w:pPr>${properties}</w:pPr><w:r><w:t>Prices</w:t></w:r></w:p>${block}${p("Z")}`,
					parts: [STYLES_PART(styles), NUMBERING_PART(numbering)],
					relationships: [
						{ id: "rIdS", type: "styles", target: "styles.xml" },
						{ id: "rIdN", type: "numbering", target: "numbering.xml" }
					]
				}
				const { editor } = await roundTrip(spec, ["Prices", "New sentence.", "C1", "Z"], block === table)
				const added = editor.body.session.state.doc.child(1)

				expect(added.textContent).toBe("New sentence.")
				expect(
					["styleId", "outlineLevel", "numId"].map(name => added.attrs[name] as unknown),
					properties
				).toEqual([styleId, null, null])
			}
		}
	})

	it("puts no paragraph into a joined one deleted before a table", async () => {
		const words = (pair: string, count: number): string => `${pair} `.repeat(count).trim()
		const unended = `<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="B" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">${words("c d", 700)} </w:t></w:r></w:p>`
		const body = `${unended}${p(words("e f", 700))}<w:tbl><w:tr>${cell(words("i j", 20))}${cell("same cell")}</w:tr></w:tbl>${p("Z")}`
		const revised = [words("n m", 700), words("o q", 700), words("r s", 300), "same cell", "Z"]
		const { editor } = await open({ body })
		const session = editor.body.session

		expect(await run(editor, revised)).toBe(true)
		expect(compareOutcome(session, revised)).toBe("same")
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		expect(session.state.doc.childCount).toBe(4)
		expect(finalText(session.state.doc)).toEqual(revised)
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(finalText(session.state.doc)).toEqual([`${words("c d", 700)} `, words("e f", 700), words("i j", 20), "same cell", "Z"])
	})

	it("adds what follows a table ending the body after the table, not in its last cell", async () => {
		const { editor } = await roundTrip({ body: `<w:tbl><w:tr>${cell("A")}${cell("B")}</w:tr></w:tbl>` }, ["A", "B", "N1", "N2"])
		const doc = editor.body.session.state.doc

		expect(doc.child(0).type).toBe(nodes.table)
		expect(doc.child(0).textContent).toBe("AB")
	})

	it("deletes the table rows whose text is gone as rows", async () => {
		const table = `<w:tbl><w:tr>${cell("A")}${cell("B")}</w:tr><w:tr>${cell("C")}${cell("D")}</w:tr></w:tbl>`

		await roundTrip({ body: p("Before") + table + p("After") }, ["Before", "C", "D", "After"])
		await roundTrip({ body: p("Before") + table + p("After") }, ["Before", "After"])
		await roundTrip({ body: p("Before") + table + p("After") }, ["Before", "A x", "B", "After"])
	})

	it("keeps the paragraph mark before paragraphs deleted with the table after them", async () => {
		const table = `<w:tbl><w:tr>${cell("C1")}</w:tr></w:tbl>`

		await roundTrip({ body: p("One") + p("Two") + p("Three") + table + p("Z") }, ["One more", "Z"])
		await roundTrip({ body: p("One") + p("Two") + table + p("Z") }, ["One", "Z"])
	})

	it("deletes a row of empty cells when it is the only difference", async () => {
		const { editor } = await roundTrip({ body: p("A") + `<w:tbl><w:tr>${cell("")}${cell("")}</w:tr></w:tbl>` + p("Z") }, ["A", "Z"])

		expect(editor.body.session.state.doc.child(1).type).toBe(nodes.table)
	})

	it("deletes rows among many by their ranges", async () => {
		const rows = Array.from({ length: 40 }, (_, k) => `<w:tr>${cell(`r${k} a`)}${cell(`r${k} b`)}</w:tr>`).join("")
		const kept = Array.from({ length: 40 }, (_, k) => k)
			.filter(k => k % 3 === 0)
			.flatMap(k => [`r${k} a`, `r${k} b`])

		await roundTrip({ body: p("A") + `<w:tbl>${rows}</w:tbl>` + p("Z") }, ["A", ...kept, "Z"])
	})

	it("leaves a content control whose text all goes an empty paragraph", async () => {
		const sdt = `<w:sdt><w:sdtContent>${p("S1")}</w:sdtContent></w:sdt>`
		const { editor } = await roundTrip({ body: p("A") + sdt + p("Z") }, ["A", "Z"], false)

		expect(finalText(editor.body.session.state.doc)).toEqual(["A", "", "Z"])
	})

	it("refuses when no difference can be recorded", async () => {
		const { editor } = await open({ body: p("A") + `<w:sdt><w:sdtContent>${p("")}</w:sdtContent></w:sdt>` + p("Z") })
		const before = editor.body.session.state.doc

		expect(await run(editor, ["A", "Z"])).toBe(false)
		expect(editor.body.session.state.doc).toBe(before)
	})

	it("tells what it would do before it runs, comparing once", async () => {
		const { editor } = await open({ body: p("A") + `<w:sdt><w:sdtContent>${p("")}</w:sdtContent></w:sdt>` + p("Z") })
		const session = editor.body.session

		expect(compareOutcome(session, ["A", "", "Z"])).toBe("same")
		expect(compareOutcome(session, ["A", "Z"])).toBe("kept")
		expect(compareOutcome(session, ["A", "", "New", "Z"])).toBe("changes")

		// The check's transaction is the command's, once; a copy of the paragraphs finds it too.
		const checked = compareTransaction(session, ["A", "", "New", "Z"])

		expect(checked).not.toBeNull()
		expect(compareTransaction(session, ["A", "", "New", "Z"])).not.toBe(checked)
		expect(compareOutcome(session, ["A", "", "New", "Z"])).toBe("changes")
		expect(compareTransaction(session, ["A", "", "Other", "Z"])).not.toBe(checked)
		expect(await run(editor, ["A", "", "New", "Z"])).toBe(true)
		expect(finalText(session.state.doc)).toEqual(["A", "", "New", "Z"])
	})

	it("deletes the rows of a long table one by one", async () => {
		const row = (text: string): string => `<w:tr><w:tc>${p(text)}</w:tc></w:tr>`
		const rows = Array.from({ length: 70_000 }, (_, k) => row(`R${k}`)).join("")
		const { editor } = await open({ body: p("A") + `<w:tbl>${row("Keep")}${rows}</w:tbl>` + p("Z") })

		expect(await run(editor, ["A", "Keep", "Z"])).toBe(true)
		expect(finalText(editor.body.session.state.doc)).toEqual(["A", "Keep", "Z"])
	}, 120_000)

	it("keeps what follows a locked block ending the body", async () => {
		const { editor } = await roundTrip({ body: p("A") + '<w:altChunk r:id="rId99"/>' }, ["A", "N1", "N2"], false)
		const doc = editor.body.session.state.doc

		expect(doc.child(1).type).toBe(nodes.locked_block)
		expect(finalText(doc)).toEqual(["A", "N1", "N2"])
	})

	it("reads a locked block as the paragraphs of the file", async () => {
		const locked = (content: string): string =>
			`<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`
		const typed =
			"<w:tbl><w:tr><w:sdt><w:sdtPr><w:date/></w:sdtPr><w:sdtContent><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
		const spanning = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>Half a field</w:t></w:r></w:p>'

		for (const block of [
			locked(p("Clause one.") + p("Clause two.")),
			locked(p("word ".repeat(600))),
			locked(p("Clause one.") + `<w:tbl><w:tr>${cell("C1")}${cell("C2")}</w:tr></w:tbl>` + p("")),
			typed,
			`<w:customXml w:element="x">${p("One")}${p("Two")}</w:customXml>`,
			'<w:altChunk r:id="rId99"/>',
			spanning
		]) {
			const spec = { body: p("Fee is 10.") + block + p("End.") }
			const { editor } = await open(spec)
			const session = editor.body.session
			const paragraphs = (await compareParagraphs(buildDocx(spec))) ?? []

			expect(session.state.doc.child(1).type).toBe(nodes.locked_block)
			expect(compareOutcome(session, paragraphs), block).toBe("same")
			expect(await run(editor, ["Fee is 12.", ...paragraphs.slice(1)])).toBe(true)
			expect(session.state.doc.childCount).toBe(3)
			expect(finalText(session.state.doc)).toEqual(["Fee is 12.", "End."])
		}
	})

	it("puts what a locked block gains after it", async () => {
		const body =
			p("A") +
			`<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${p("Clause one.")}${p("Clause two.")}</w:sdtContent></w:sdt>`
		const lock = "[Clause one./Clause two.]"

		for (const [after, revised, accepted] of [
			[p("Z"), ["A", "New", "Clause one.", "Clause two.", "Z"], `doc(<A><New>${lock}<Z>)`],
			[p("Z"), ["A", "Clause one.", "New", "Clause two.", "Z"], `doc(<A>${lock}<New><Z>)`],
			[p("Z"), ["A", "Clause one.", "Clause two.", "New", "Z"], `doc(<A>${lock}<New><Z>)`],
			["", ["A", "Clause one.", "Clause two.", "New"], `doc(<A>${lock}<New>)`]
		] as const) {
			const result = await resolved({ body: body + after }, revised)

			expect(result.accepted, JSON.stringify(revised)).toBe(accepted)
			expect(result.rejected, JSON.stringify(revised)).toBe(result.original)
		}
	})

	describe("paragraph marks deleted next to a container's edge", () => {
		const change = 'w:author="B" w:date="2026-01-01T00:00:00Z"'
		// A paragraph whose mark is deleted, its text kept or deleted too.
		const unended = (text: string): string =>
			`<w:p><w:pPr><w:rPr><w:del w:id="1" ${change}/></w:rPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
		const gone = `<w:p><w:pPr><w:rPr><w:del w:id="2" ${change}/></w:rPr></w:pPr><w:del w:id="3" ${change}><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`
		const table = `<w:tbl><w:tr>${cell("C1")}${cell("C2")}</w:tr></w:tbl>`
		const deletedTable = `<w:tbl><w:tr><w:trPr><w:del w:id="4" ${change}/></w:trPr>${cell("D1")}</w:tr></w:tbl>`
		const control = (content: string): string => `<w:sdt><w:sdtContent>${content}</w:sdtContent></w:sdt>`

		it("read alike in the file and in the open document", async () => {
			for (const [body, read] of [
				[p("A") + unended("Heading") + table + p("Z"), ["A", "Heading", "C1", "C2", "Z"]],
				[p("A") + gone + table + p("Z"), ["A", "C1", "C2", "Z"]],
				[p("A") + gone + gone + table + p("Z"), ["A", "C1", "C2", "Z"]],
				[`<w:tbl><w:tr><w:tc>${p("X")}${unended("C1")}</w:tc>${cell("C2")}</w:tr></w:tbl>${p("Z")}`, ["X", "C1", "C2", "Z"]],
				[`<w:tbl><w:tr><w:tc>${p("X")}${gone}</w:tc>${cell("C2")}</w:tr></w:tbl>${p("Z")}`, ["X", "", "C2", "Z"]],
				[p("A") + control(p("S") + gone) + p("Z"), ["A", "S", "", "Z"]],
				[p("A") + gone + control(p("S")) + p("Z"), ["A", "S", "Z"]],
				[p("A") + unended("H") + '<w:altChunk r:id="rId99"/>' + p("Z"), ["A", "H", "Z"]],
				[p("A") + unended("H") + `<w:customXml w:element="x">${p("One")}</w:customXml>` + p("Z"), ["A", "H", "One", "Z"]],
				// Accepting takes the table out and joins across it.
				[p("A") + unended("Head") + deletedTable + p("Z"), ["A", "HeadZ"]],
				[p("A") + gone, ["A"]]
			] as const) {
				expect(await compareParagraphs(buildDocx({ body })), body).toEqual(read)
				expect(await selfOutcome({ body }), body).toBe("same")

				// As accepting the file's changes shows them.
				const { editor } = await open({ body })

				// False where nothing is accepted: a mark that joins nothing stays deleted.
				await editor.execute({ type: "review.acceptAll" })

				const kept: string[] = []

				editor.body.session.state.doc.descendants(node => {
					if (node.type === nodes.locked_block) kept.push(...(node.attrs["text"] === "" ? [] : [node.attrs["text"] as string]))
					if (node.type === nodes.paragraph) kept.push(node.textContent)
				})
				expect(kept, body).toEqual(read)
			}
		})

		it("read alike where a field over paragraphs locks them", async () => {
			const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
			const begin = `${char("begin")}<w:r><w:instrText> INCLUDETEXT "x" </w:instrText></w:r>${char("separate")}`
			const mark = `<w:pPr><w:rPr><w:del w:id="5" ${change}/></w:rPr></w:pPr>`
			const shown = (text: string): string => `<w:r><w:t>${text}</w:t></w:r>`
			const first = `<w:p>${begin}${shown("one")}</w:p>`
			const last = `<w:p>${shown("three")}${char("end")}</w:p>`

			for (const [body, read] of [
				[p("A") + unended("H") + first + last + p("Z"), ["A", "Hone", "three", "Z"]],
				[p("A") + gone + first + last + p("Z"), ["A", "one", "three", "Z"]],
				[p("A") + first + `<w:p>${mark}${shown("two")}</w:p>` + last + p("Z"), ["A", "one", "twothree", "Z"]],
				[p("A") + first + gone + last + p("Z"), ["A", "one", "three", "Z"]],
				[p("A") + first + `<w:p>${mark}${char("end")}</w:p>` + p("Z"), ["A", "one", "Z"]],
				[p("A") + first + `<w:p>${mark}${char("end")}</w:p>` + table + p("Z"), ["A", "one", "C1", "C2", "Z"]]
			] as const) {
				expect(await compareParagraphs(buildDocx({ body })), body).toEqual(read)
				expect(await selfOutcome({ body }), body).toBe("same")

				// Text goes before and after what is locked.
				const result = await resolved({ body }, ["A", "New", ...read.slice(1, -1), "After", "Z"])

				expect(result.accepted, body).toMatch(/^doc\(<A>.*<New>.*\[one\].*<After><Z>\)$/)
				expect(result.accepted.match(/one|three/gu), body).toEqual(result.original.match(/one|three/gu))
			}

			// A locked paragraph left empty does not lock what it joins.
			const { editor } = await open({ body: p("A") + first + `<w:p>${mark}${char("end")}</w:p>` + p("Last one") + p("Z") })

			expect(await run(editor, ["A", "one", "Last two", "Z"])).toBe(true)
			expect(structure(editor.body.session.state.doc)).toBe("doc(<A>[one][]<Last two><Z>)")
		})

		it("keeps a heading before a table out of its first cell", async () => {
			const revised = (await compareParagraphs(buildDocx({ body: p("A") + unended("Heading") + table + p("Z") }))) ?? []
			const { editor } = await open({ body: p("A") + p("Heading") + table + p("Z") })

			expect(compareOutcome(editor.body.session, revised)).toBe("same")
		})

		it("reads what a comparison recorded as the revised version", async () => {
			const { editor } = await open({ body: p("A") + p("gone") + table + p("Z") })
			const revised = ["A", "C1", "C2", "Z"]

			expect(await run(editor, revised)).toBe(true)
			expect(compareOutcome(editor.body.session, revised)).toBe("same")
			// The paragraph before the one deleted goes whole too.
			expect(await run(editor, ["C1", "C2", "Z"])).toBe(true)
			expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
			expect(structure(editor.body.session.state.doc)).toBe("doc(table(table_row(table_cell(<C1>)table_cell(<C2>)))<Z>)")
		})
	})

	it("reads spaces at the edges of a text without xml:space as the editor does", async () => {
		const bare = (text: string): string => `<w:r><w:t>${text}</w:t></w:r>`
		const field = (result: string): string =>
			`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF here </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
		const choice = `<mc:AlternateContent><mc:Choice Requires="wps">${bare("in ")}${bare("side")}</mc:Choice></mc:AlternateContent>`

		for (const [body, read] of [
			[`<w:p>${bare("foo ")}${bare("bar")}</w:p>`, ["foobar"]],
			[`<w:p xml:space="preserve">${bare("foo ")}${bare("bar")}</w:p>`, ["foo bar"]],
			// What the editor keeps as one object holds its text as written.
			[`<w:p>${bare("See ")}${field(bare("a ") + bare("b"))}${bare(" now")}</w:p>`, ["Seea bnow"]],
			[
				`<w:p>${bare("See ")}<w:fldSimple w:instr=" REF here ">${bare("a ")}${bare("b")}</w:fldSimple>${bare(" now")}</w:p>`,
				["Seea bnow"]
			],
			[`<w:p>${bare("foo ")}${choice}${bare(" bar")}</w:p>`, ["fooin sidebar"]],
			[
				`<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent><w:p>${bare("foo ")}${bare("bar")}</w:p>${p("x")}</w:sdtContent></w:sdt>${p("Z")}`,
				["foobar", "x", "Z"]
			]
		] as const) {
			expect(await compareParagraphs(buildDocx({ body })), body).toEqual(read)
			expect(await selfOutcome({ body }), body).toBe("same")
		}
	})

	it("compares table cells paragraph by paragraph", async () => {
		const { editor } = await open({ body: `<w:tbl><w:tr>${cell("Alpha")}${cell("Beta")}</w:tr></w:tbl>${p("After")}` })

		expect(await run(editor, ["Alpha", "Gamma", "After"])).toBe(true)
		expect(finalText(editor.body.session.state.doc)).toEqual(["Alpha", "Gamma", "After"])
		expect(editor.body.session.state.doc.child(0).type).toBe(nodes.table)
	})

	it("keeps what has no text: bookmarks and field results stay as they are", async () => {
		const { editor } = await open({
			body:
				'<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r><w:bookmarkStart w:id="0" w:name="here"/><w:r><w:t>page</w:t></w:r><w:bookmarkEnd w:id="0"/>' +
				'<w:r><w:t xml:space="preserve"> </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> now</w:t></w:r></w:p>'
		})

		expect(await run(editor, ["See page 1 later"])).toBe(true)

		const doc = editor.body.session.state.doc
		let bookmarks = 0
		let fields = 0

		doc.descendants(node => {
			if (node.type === nodes.marker) bookmarks++
			if (node.type === nodes.field && !isDeleted(node)) fields++

			return true
		})

		expect(bookmarks).toBe(2)
		expect(fields).toBe(1)
		expect(finalText(doc)).toEqual(["See page  later"])
	})

	describe("content kept as its bytes", () => {
		const text = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
		const ruby =
			"<w:r><w:ruby><w:rubyPr/><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r>"
		const emoji =
			'<w:r><mc:AlternateContent><mc:Choice Requires="w16se"><w16se:symEx w16se:font="Segoe UI Emoji" w16se:char="1F60A"/></mc:Choice><mc:Fallback><w:t>\u{1F60A}</w:t></mc:Fallback></mc:AlternateContent></w:r>'
		const spec = (content: string): SyntheticDocx => ({
			body: `<w:p xmlns:w16se="http://schemas.microsoft.com/office/word/2015/wordml/symex">${content}</w:p>`
		})
		// The text kept, what stays as its bytes in brackets.
		const kept = (doc: ProseMirrorNode): string => {
			let out = ""

			doc.descendants(node => {
				if (isDeleted(node)) return
				if (node.isText) out += node.text ?? ""
				else if (node.type === nodes.run_object) out += `[${node.attrs["text"] as string}]`
			})

			return out
		}

		it("compares as the text it shows", async () => {
			for (const [content, shown] of [
				[`${text("Read ")}${ruby}${text(" now")}`, "Read 漢字 now"],
				[`${text("Hi ")}${emoji}${text(" there")}`, "Hi \u{1F60A} there"],
				[
					`${text("Left")}<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/></w:r>${text("right")}`,
					"Left\tright"
				],
				[
					`${text("See ")}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> REF here </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${ruby}<w:r><w:fldChar w:fldCharType="end"/></w:r>${text(" now")}`,
					"See 漢字 now"
				],
				[
					`${text("See ")}<w:fldSimple w:instr=" REF here ">${text("a ")}${ruby}${text(" b")}</w:fldSimple>${text(" now")}`,
					"See a 漢字 b now"
				]
			] as const) {
				const { editor } = await open(spec(content))
				const before = editor.body.session.state.doc

				expect(await compareParagraphs(buildDocx(spec(content)))).toEqual([shown])
				expect(compareOutcome(editor.body.session, [shown])).toBe("same")
				expect(await run(editor, [shown])).toBe(true)
				expect(editor.body.session.state.doc).toBe(before)
			}
		})

		it("compares a MACROBUTTON without a result as its display text", async () => {
			const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
			const code = (value: string): string => `<w:r><w:instrText xml:space="preserve">${value}</w:instrText></w:r>`
			const nested = `${char("begin")}${code(" REF name ")}${char("separate")}${text("your name")}${char("end")}`

			for (const [field, shown] of [
				[`${char("begin")}${code(" MACROBUTTON NoMacro [Click here] ")}${char("end")}`, "[Click here]"],
				[`${char("begin")}${code(" MACROBUTTON NoMacro [Click here] ")}${char("separate")}${char("end")}`, "[Click here]"],
				['<w:fldSimple w:instr=" MACROBUTTON NoMacro [Click here] "/>', "[Click here]"],
				[`${char("begin")}${code(" MACROBUTTON NoMacro ")}${nested}${char("end")}`, "your name"]
			] as const) {
				const body = spec(`${text("Dear ")}${field}${text(", hello")}`)
				const read = `Dear ${shown}, hello`
				const { editor } = await open(body)
				const session = editor.body.session

				expect(await compareParagraphs(buildDocx(body)), field).toEqual([read])
				expect(compareOutcome(session, [read]), field).toBe("same")
				expect(await run(editor, [`Dear ${shown}, goodbye`])).toBe(true)
				expect(finalText(session.state.doc), field).toEqual(["Dear , goodbye"])
				expect(session.state.doc.child(0).children.find(node => node.type === nodes.field)?.attrs["result"]).toBe("")
			}
		})

		it("is one place, kept whole while the text around it changes", async () => {
			const { editor } = await open(spec(`${text("Read ")}${ruby}${text(" now and then")}`))

			expect(await run(editor, ["Read 漢字 later and then"])).toBe(true)
			expect(kept(editor.body.session.state.doc)).toBe("Read [漢字] later and then")

			const gone = await open(spec(`${text("One ")}${ruby}${text(" two")}`))

			expect(await run(gone.editor, ["One two"])).toBe(true)
			// Its characters are no text a deletion takes.
			expect(kept(gone.editor.body.session.state.doc)).toBe("One [漢字]two")
		})

		it("does not hold the text it is written together with", async () => {
			const { editor } = await open(spec(`${text("これは")}${ruby}${text("です。はい。")}`))

			expect(await run(editor, ["それは漢字だ。はい。"])).toBe(true)
			expect(kept(editor.body.session.state.doc)).toBe("[漢字]それは漢字だ。はい。")
			expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
			expect(kept(editor.body.session.state.doc)).toBe("これは[漢字]です。はい。")
		})

		it("keeps the bytes of an emoji on a save of an edit beside it", async () => {
			const opened = await open(spec(`${text("Hi ")}${emoji}${text(" there")}`))
			const session = opened.editor.body.session

			opened.editor.dispatch(session.state.tr.insertText("Oh ", 1))

			const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })
			const pkg = await OpcPackage.open(bytesSource(saved.bytes as Uint8Array))
			const xml = new TextDecoder().decode(await pkg.read("word/document.xml"))

			expect(xml).toContain("Oh Hi ")
			expect(xml).toContain(emoji)
		})
	})

	it("leaves an identical document unchanged", async () => {
		const { editor } = await open(ORIGINAL)
		const before = editor.body.session.state.doc

		expect(await run(editor, ["The quick brown fox.", "Second paragraph.", "Third."])).toBe(true)
		expect(editor.body.session.state.doc).toBe(before)
	})

	it("tells what it would do before the author's name is given, and builds it with the name", async () => {
		const { editor, context } = await open(ORIGINAL, "")
		const session = editor.body.session

		expect(compareOutcome(session, REVISED)).toBe("changes")
		context.identity.author = "Ann"

		const tr = compareTransaction(session, REVISED)

		if (tr === null || tr === "tooLarge") throw new Error("nothing built")

		expect(tr.steps.length).toBe(1)
		expect(await run(editor, REVISED)).toBe(true)
		expect(finalText(session.state.doc)).toEqual(REVISED)
	})

	it("needs the author's name", async () => {
		const { editor } = await open(ORIGINAL, "")
		const before = editor.body.session.state.doc

		expect(await run(editor, REVISED)).toBe(false)
		expect(editor.body.session.state.doc).toBe(before)
	})

	it("saves the changes as w:ins and w:del", async () => {
		const opened = await open(ORIGINAL)

		expect(await run(opened.editor, REVISED)).toBe(true)

		const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })
		const pkg = await OpcPackage.open(bytesSource(saved.bytes as Uint8Array))
		const xml = new TextDecoder().decode(await pkg.read("word/document.xml"))

		expect(xml).toMatch(/<w:ins [^>]*w:author="Ann"/)
		expect(xml).toMatch(/<w:del [^>]*w:author="Ann"/)
		expect(xml).toContain("<w:delText")
	})

	it("builds many differences in one step, recorded as the tracker records each", async () => {
		const count = 600
		const original = Array.from({ length: count }, (_, k) => `Paragraph ${String(k)} has a quick brown fox in it.`)
		const revised = original.map((text, k) => (k % 3 === 2 ? text : text.replace("quick", "slow").replace("fox", "dog")))
		const opened = await open({ body: original.map(text => p(text)).join("") + `<w:tbl><w:tr>${cell("In a cell")}</w:tr></w:tbl>` })
		const session = opened.editor.body.session
		const tr = compareTransaction(session, [...revised, "In a cell, changed", "After"])

		if (tr === null || tr === "tooLarge") throw new Error("nothing built")

		expect(tr.steps.length).toBe(1)
		expect(await run(opened.editor, [...revised, "In a cell, changed", "After"])).toBe(true)
		expect(finalText(session.state.doc)).toEqual([...revised, "In a cell, changed", "After"])
		expect(undoDepth(session.state)).toBe(1)
		expect(await opened.editor.execute({ type: "review.rejectAll" })).toBe(true)
		// A table ends the body: rejecting keeps one paragraph after it, empty.
		expect(finalText(session.state.doc)).toEqual([...original, "In a cell", ""])
	})

	it("deletes the author's own insertions for real, another author's marked", async () => {
		const insertion = (author: string, text: string): string =>
			`<w:ins w:id="${author === "Ann" ? "1" : "2"}" w:author="${author}" w:date="2026-01-01T00:00:00Z"><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:ins>`
		const opened = await open({
			body:
				`<w:p><w:r><w:t xml:space="preserve">Keep </w:t></w:r>${insertion("Ann", "mine ")}<w:r><w:t>end.</w:t></w:r></w:p>` +
				`<w:p><w:r><w:t xml:space="preserve">Keep </w:t></w:r>${insertion("Bob", "theirs ")}<w:r><w:t>end.</w:t></w:r></w:p>`
		})
		const session = opened.editor.body.session

		expect(await run(opened.editor, ["Keep end.", "Keep end."])).toBe(true)
		expect(session.state.doc.child(0).textContent).toBe("Keep end.")
		expect(session.state.doc.child(1).textContent).toBe("Keep theirs end.")
		expect(finalText(session.state.doc)).toEqual(["Keep end.", "Keep end."])
	})

	it("refuses what a paragraph cannot hold", () => {
		expect(parseDocxEditorCommand({ type: "review.compare", paragraphs: ["a\u0001"] })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "review.compare", paragraphs: ["\ud800"] })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "review.compare", paragraphs: [1] })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "review.compare", paragraphs: ["a\tb\nc\fd"] })).toEqual({
			type: "review.compare",
			paragraphs: ["a\tb\nc\fd"]
		})
	})
})

// Accept All gives the revised version and Reject All the original, the comparison itself reading as the revised
// version.
async function roundTrip(spec: SyntheticDocx, revised: readonly string[], exact = true) {
	const opened = await open(spec)
	const { editor } = opened
	const session = editor.body.session
	const original = finalText(session.state.doc)

	const before = session.state.doc

	expect(await run(editor, revised)).toBe(true)

	const compared = finalText(session.state.doc)
	// Rejecting what was added after a table ending the body keeps one paragraph after it, empty.
	const kept = before.lastChild?.type === nodes.table && session.state.doc.lastChild?.type !== nodes.table ? [""] : []

	if (session.state.doc === before) {
		expect(compared).toEqual(revised)

		return opened
	}

	if (exact) expect(compared, JSON.stringify({ original, revised, body: spec.body })).toEqual(revised)
	expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
	expect(finalText(session.state.doc), JSON.stringify({ original, revised, body: spec.body })).toEqual(compared)
	expect(hasMark(session.state.doc, "insertion")).toBe(false)
	expect(await editor.execute({ type: "history.undo" })).toBe(true)
	expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
	expect(finalText(session.state.doc), JSON.stringify({ original, revised, body: spec.body })).toEqual([...original, ...kept])
	expect(hasMark(session.state.doc, "insertion")).toBe(false)
	expect(hasMark(session.state.doc, "deletion")).toBe(false)
	expect(await editor.execute({ type: "history.undo" })).toBe(true)

	return opened
}

function cell(text: string): string {
	return `<w:tc>${p(text)}</w:tc>`
}

describe("review.compare round trips", () => {
	const WORDS = ["alpha", "beta", "gamma", "delta", "one", "two", "red", "blue"]

	function generator(seed: number) {
		const draw = rng(seed)

		return (n: number): number => Math.floor(draw() * n)
	}

	function sentence(random: (n: number) => number): string {
		return Array.from({ length: 1 + random(4) }, () => WORDS[random(WORDS.length)] ?? "").join(" ")
	}

	// Runs of new paragraphs inserted, paragraphs deleted and words changed.
	function revise(original: readonly string[], random: (n: number) => number): string[] {
		const out: string[] = []

		for (let k = 0; k <= original.length; k++) {
			if (random(3) === 0) for (let n = 1 + random(3); n > 0; n--) out.push(sentence(random))

			const text = original[k]

			if (text === undefined) break

			const roll = random(5)

			if (roll === 0) continue
			if (roll === 1) out.push(`${text} ${WORDS[random(WORDS.length)] ?? ""}`)
			else out.push(text)
		}

		return out
	}

	it("round-trips random paragraphs", async () => {
		const random = generator(11)

		for (let round = 0; round < 40; round++) {
			const original = Array.from({ length: 1 + random(5) }, () => sentence(random))

			const revised = revise(original, random)

			// A body has a paragraph.
			await roundTrip({ body: original.map(text => p(text)).join("") }, revised.length === 0 ? [""] : revised)
		}
	})

	it("rejects two comparisons in turn back to the original", async () => {
		const random = generator(23)

		for (let round = 0; round < 40; round++) {
			const original = Array.from({ length: 1 + random(5) }, () => sentence(random))
			const { editor } = await open({ body: original.map(text => p(text)).join("") })
			const session = editor.body.session
			const versions = [revise(original, random), revise(original, random)]

			for (const revised of versions) await run(editor, revised.length === 0 ? [""] : revised)

			// Refused when the second version is the original: nothing is left to reject.
			await editor.execute({ type: "review.rejectAll" })
			expect(finalText(session.state.doc), JSON.stringify({ original, versions })).toEqual(original)
		}
	})

	// Paragraphs equal to each other inside and outside a table pair either way: these differ. A table keeps its
	// cells unless whole rows go, so where paragraphs move into or out of one, cells may be left empty: never is
	// any text lost or added. (A paragraph whose words match on both sides of a cell's edge may still be split there.)
	it("round-trips random paragraphs around a table", async () => {
		const random = generator(5)
		let count = 0
		const numbered = (): string => `${sentence(random)} ${String(++count)}`
		let exact = 0

		for (let round = 0; round < 40; round++) {
			const before = random(2) === 0 ? [numbered()] : []
			const rows = Array.from({ length: 1 + random(2) }, () => [numbered(), numbered()])
			const after = random(2) === 0 ? [numbered()] : []
			const body =
				before.map(text => p(text)).join("") +
				`<w:tbl>${rows.map(row => `<w:tr>${row.map(cell).join("")}</w:tr>`).join("")}</w:tbl>` +
				after.map(text => p(text)).join("")
			// Rows go or stay whole; text around and inside them changes.
			const changed = [
				...revise(before, random),
				...rows.flatMap(row => (random(4) === 0 ? [] : row.map(text => (random(3) === 0 ? `${text} new` : text)))),
				...revise(after, random)
			]
			const revised = changed.length === 0 ? [""] : changed

			const { editor } = await roundTrip({ body }, revised, false)
			const compared = finalText(editor.body.session.state.doc)

			expect(
				compared.filter(text => text !== ""),
				JSON.stringify({ revised, body })
			).toEqual(revised.filter(text => text !== ""))
			exact += compared.length === revised.length ? 1 : 0
		}

		expect(exact).toBeGreaterThan(30)
	})
})

describe("compareParagraphs", () => {
	it("reads a file's paragraphs with its changes accepted, table cells in order", async () => {
		const bytes = buildDocx({
			body:
				p("One") +
				'<w:p><w:r><w:t xml:space="preserve">Two </w:t></w:r><w:del w:id="1" w:author="B" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del><w:ins w:id="2" w:author="B" w:date="2026-01-01T00:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins><w:r><w:tab/><w:t>tab</w:t></w:r></w:p>' +
				`<w:tbl><w:tr><w:tc>${p("Cell")}</w:tc></w:tr></w:tbl>` +
				p("End")
		})

		expect(await compareParagraphs(bytes)).toEqual(["One", "Two added\ttab", "Cell", "End"])
	})

	it("reads plain text as one paragraph per line", () => {
		expect(compareTextParagraphs("\ufeffOne\r\nTwo\u0001\rThree\n")).toEqual(["One", "Two", "Three"])
		expect(compareTextParagraphs("")).toEqual([""])
	})

	it("refuses what is not a document", async () => {
		expect(await compareParagraphs(new TextEncoder().encode("plain text"))).toBeUndefined()
	})

	it("reads in the worker in slices, giving the thread back, and ends at the next slice once closed", async () => {
		const bytes = buildDocx({ body: Array.from({ length: 200 }, (_, index) => p(`Paragraph ${String(index)}`)).join("") })
		let clock = 0
		const pause = vi.fn(() => Promise.resolve())
		// Every reading of the clock is a millisecond on: each slice is used up at once.
		const server = docxConvertServer({ pause, sliceMs: 1, now: () => clock++ })
		const read = await server.paragraphs(1, bytes, "docx")

		expect(read.kind).toBe("paragraphs")
		expect(read.kind === "paragraphs" ? read.paragraphs.slice(0, 2) : []).toEqual(["Paragraph 0", "Paragraph 1"])
		expect(pause).toHaveBeenCalled()

		const closing = server.paragraphs(2, bytes, "docx")

		expect(server.close(2)).toBe(true)
		expect(await closing).toEqual({ kind: "aborted" })
		expect(await server.paragraphs(3, new TextEncoder().encode("plain text"), "docx")).toEqual({ kind: "unreadable" })
		// Another format is converted to .docx there first.
		expect(await server.paragraphs(4, new TextEncoder().encode("{\\rtf1\\ansi Hello\\par World\\par}"), "rtf")).toEqual({
			kind: "paragraphs",
			paragraphs: ["Hello", "World"]
		})
	})

	it("compares one document with another end to end", async () => {
		const revised = await compareParagraphs(buildDocx({ body: p("The slow brown fox.") + p("Third.") }))
		const { editor } = await open(ORIGINAL_SPEC)

		expect(revised).toBeDefined()
		expect(await run(editor, revised ?? [])).toBe(true)

		const doc = editor.body.session.state.doc

		expect(finalText(doc)).toEqual(["The slow brown fox.", "Third."])
		// The edited paragraph keeps its own mark: the one deleted whole is the second.
		expect(revisionHidden(doc.child(0).attrs["revision"] as number, RevisionView.Final)).toBe(false)
		expect(revisionHidden(doc.child(1).attrs["revision"] as number, RevisionView.Final)).toBe(true)
	})
})

const ORIGINAL_SPEC = { body: p("The quick brown fox.") + p("Second paragraph.") + p("Third.") }

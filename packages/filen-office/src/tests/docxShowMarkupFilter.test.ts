import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { ObjectKind, RevisionFlag, RevisionView, TrackedLook } from "@filen/office/core/docx"
import { docxSchema, equationTree } from "@filen/office/core/docx/edit"
import { equationView } from "../core/docx/layout/objects"
import { ALL_REVISION_MARKS, revisionAuthors, type RevisionMarks } from "../core/docx/layout/styles"
import { EditAnnotations } from "../core/docx/paged/annotations"
import { splitParagraph } from "../core/docx/paged/keys"
import { storyReviewIndex } from "../core/docx/review/accept"
import { ReviewIndex, ReviewKind } from "../core/docx/review/index"
import { pdfCommentsOf } from "../dom/docx/annotate"
import { DOCX_MARKUP_FILTER_ALL, parseDocxMarkupFilter, type DocxAnnotations } from "../dom/docx/annotations"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { layOut } from "./layoutFixtures"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Show Markup's filter by kind and reviewer: what the Markup view marks (text, nested changes, equations), the
// reviewers listed (one for changes without an author), moving between and resolving the changes shown, and
// what a PDF's markup keeps.

const ADA = 'w:author="Ada" w:date="2026-01-01T00:00:00Z"'
const BOB = 'w:author="Bob" w:date="2026-01-02T00:00:00Z"'
const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const deleted = (text: string): string => `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`
const HIDE_BOB: RevisionMarks = { insertionsDeletions: true, hiddenAuthors: new Set(["Bob"]) }

function looks(layout: { readonly styleInfo: readonly { readonly revision: number }[] }): Set<number> {
	return new Set(layout.styleInfo.map(info => info.revision).filter(look => look !== TrackedLook.NONE))
}

describe("nested changes", () => {
	// Ada inserted text Bob deleted since.
	const body = `<w:p>${run("Kept ")}<w:ins w:id="1" ${ADA}><w:del w:id="2" ${BOB}>${deleted("added then removed")}</w:del></w:ins></w:p>`

	it("marks the change around a hidden reviewer's", async () => {
		const shown = await layOut(buildDocx({ body }), { view: RevisionView.Markup })
		const hidden = await layOut(buildDocx({ body }), { view: RevisionView.Markup, marks: HIDE_BOB })
		const none = await layOut(buildDocx({ body }), {
			view: RevisionView.Markup,
			marks: { insertionsDeletions: false, hiddenAuthors: new Set() }
		})

		expect(looks(shown)).toEqual(new Set([TrackedLook.DELETED]))
		expect(looks(hidden)).toEqual(new Set([TrackedLook.INSERTED]))
		expect(looks(none).size).toBe(0)
	})
})

describe("reviewers without a name", () => {
	it("are told apart from the named ones, blank people.xml entries left out", async () => {
		const anonymous = revisionAuthors(
			(
				await openBytes(
					buildDocx({ body: `<w:p><w:ins w:id="1">${run("x")}</w:ins><w:ins w:id="2" ${ADA}>${run("y")}</w:ins></w:p>` })
				)
			).model
		)
		const named = revisionAuthors((await openBytes(buildDocx({ body: `<w:p><w:ins w:id="1" ${ADA}>${run("y")}</w:ins></w:p>` }))).model)

		expect(anonymous.names).toEqual(["Ada"])
		expect(anonymous.unnamed).toBe(true)
		expect(named.unnamed).toBe(false)
	})
})

describe("equations", () => {
	const FONT = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr>'
	const math = (text: string): string => `<m:r>${FONT}<m:t>${text}</m:t></m:r>`
	const bytes = buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>` +
			`<w:p><m:oMath>${math("x")}<w:ins w:id="1" ${ADA}>${math("a")}</w:ins><w:del w:id="2" ${BOB}>${math("b")}</w:del></m:oMath></w:p>` +
			"</w:body></w:document>"
	})
	const marked = (tree: unknown): number => {
		let count = 0
		const visit = (node: unknown): void => {
			if (typeof node !== "object" || node === null) return

			const element = node as { attributes?: { revision?: number }; children?: unknown[] }

			if ((element.attributes?.revision ?? 0) !== 0) count++

			for (const child of element.children ?? []) visit(child)
		}

		visit(tree)

		return count
	}

	it("mark only the changes Show Markup shows, a hidden deletion's content kept", async () => {
		const { editor } = await pagedEditor(bytes)
		let node: Node | undefined

		editor.session.state.doc.descendants(found => {
			if (found.type === docxSchema.nodes.math) node ??= found
		})

		if (node === undefined) throw new Error("No equation")

		const part = editor.session.story.part
		const all = equationTree(node, part, equationView(RevisionView.Markup, ALL_REVISION_MARKS))
		const noBob = equationTree(node, part, equationView(RevisionView.Markup, HIDE_BOB))
		const off = equationTree(node, part, equationView(RevisionView.Markup, { insertionsDeletions: false, hiddenAuthors: new Set() }))

		expect(marked(all)).toBe(2)
		expect(marked(noBob)).toBe(1)
		expect(marked(off)).toBe(0)
		expect(JSON.stringify(noBob)).toContain('"b"')
		editor.dispose()
	})

	it("are objects of the marks they show on the pages", async () => {
		const { editor } = await pagedEditor(bytes)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const objects = editor.layout.objects
		const markupIds = (): number[] =>
			Array.from({ length: objects.count }, (_, id) => id).filter(
				id => objects.kinds[id] === ObjectKind.MATH && objects.indices[id] === RevisionView.Markup
			)
		const before = markupIds()

		expect(before.length).toBeGreaterThan(0)
		expect(editor.setRevisionMarks(HIDE_BOB)).toBe(true)
		await settleAll(editor)

		const after = markupIds().filter(id => !before.includes(id))

		expect(after.length).toBeGreaterThan(0)
		expect([...objects.equationMarks(after[0] ?? -1).hiddenAuthors]).toEqual(["Bob"])

		// Marks shown before: their objects again, none added.
		const count = objects.count

		expect(editor.setRevisionMarks(ALL_REVISION_MARKS)).toBe(true)
		await settleAll(editor)
		expect(editor.setRevisionMarks({ ...HIDE_BOB, hiddenAuthors: new Set(["Bob"]) })).toBe(true)
		await settleAll(editor)
		expect(objects.count).toBe(count)
		editor.dispose()
	})
})

describe("section property changes recorded while tracking", () => {
	const MARGINS = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
	const SECTION = `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>${MARGINS}</w:sectPr>`
	const body =
		`<w:p><w:pPr>${SECTION}</w:pPr>${run("First")}</w:p>` + `<w:p><w:ins w:id="1" ${BOB}>${run("Bob one")}</w:ins></w:p>` + SECTION

	it("are their recorder's, as Show Markup filters them", async () => {
		const { editor, context } = await pagedEditor(buildDocx({ body }))
		const caret = (text: string): void => {
			let at = -1

			editor.state.doc.descendants((node, pos) => {
				if (at < 0 && node.isText && node.text?.includes(text) === true) at = pos + 1
			})
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)))
		}

		context.identity.author = "Ada"
		context.review.tracking = true
		// A section ending at a paragraph mark, and the body's own.
		caret("First")
		expect(await editor.execute({ type: "page.setup", orientation: "landscape" })).toBe(true)
		caret("Bob one")
		expect(await editor.execute({ type: "page.setup", orientation: "landscape" })).toBe(true)
		context.review.tracking = false
		await settleAll(editor)
		expect(editor.snapshot().review.revisionCount).toBe(3)
		expect(new EditAnnotations(editor).read([0]).authors).toContain("Ada")

		// Ada's hidden: Next stops on Bob's change only, Accept All leaves hers.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Ada"]) })
		caret("First")

		for (let k = 0; k < 3; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			expect(editor.snapshot().review.current).toBe("1")
		}

		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		await settleAll(editor)
		expect(editor.snapshot().review.revisionCount).toBe(2)

		// Changes without an author hidden: hers are still shown and resolved.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set([""]) })
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		await settleAll(editor)
		expect(editor.snapshot().review.revisionCount).toBe(0)
		editor.dispose()
	})

	it("keep a paragraph's own change from the file its author's, and the body's own one gets a balloon", async () => {
		const changed = `<w:p><w:pPr><w:jc w:val="center"/>${SECTION}<w:pPrChange w:id="5" ${BOB}><w:pPr/></w:pPrChange></w:pPr>${run("First")}</w:p>`
		const { editor, context } = await pagedEditor(buildDocx({ body: changed + `<w:p>${run("Last")}</w:p>` + SECTION }))
		const caret = (text: string): void => {
			let at = -1

			editor.state.doc.descendants((node, pos) => {
				if (at < 0 && node.isText && node.text?.includes(text) === true) at = pos + 1
			})
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)))
		}
		const balloons = (): { readonly target: string; readonly author: string | undefined }[] => {
			const data = new EditAnnotations(editor).read([0, 1])

			return data.revisions
				.map(revision => ({ target: revision.target, author: data.authors[revision.author] }))
				.sort((a, b) => `${a.target}:${a.author ?? ""}`.localeCompare(`${b.target}:${b.author ?? ""}`))
		}

		context.identity.author = "Ada"
		context.review.tracking = true
		caret("First")
		expect(await editor.execute({ type: "page.setup", orientation: "landscape" })).toBe(true)
		caret("Last")
		expect(await editor.execute({ type: "page.setup", orientation: "landscape" })).toBe(true)
		context.review.tracking = false
		await settleAll(editor)
		expect(editor.snapshot().review.revisionCount).toBe(3)
		expect(balloons()).toEqual([
			{ target: "paragraph", author: "Ada" },
			{ target: "paragraph", author: "Bob" },
			{ target: "section", author: "Ada" }
		])

		// Ada's hidden: Bob's change is still shown, stepped to and accepted.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Ada"]) })
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		await settleAll(editor)
		expect(editor.snapshot().review.revisionCount).toBe(2)
		expect(balloons().map(balloon => balloon.author)).toEqual(["Ada", "Ada"])
		editor.dispose()
	})
})

describe("comments shown", () => {
	const comment = (id: number, author: string, text: string): string =>
		`<w:comment w:id="${String(id)}" w:author="${author}" w:date="2026-01-01T00:00:00Z"><w:p>${run(text)}</w:p></w:comment>`
	const anchored = (id: number, text: string): string =>
		`<w:p><w:commentRangeStart w:id="${String(id)}"/>${run(text)}<w:commentRangeEnd w:id="${String(id)}"/>` +
		`<w:r><w:commentReference w:id="${String(id)}"/></w:r></w:p>`

	it("are the only ones Next and Previous comment select", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: p("Start") + anchored(0, "Ada said") + anchored(1, "Bob said") + anchored(2, "Ada again"),
				comments: comment(0, "Ada", "a") + comment(1, "Bob", "b") + comment(2, "Ada", "c")
			})
		)

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
		editor.setRevisionMarks(HIDE_BOB)
		await settleAll(editor)

		const seen: (string | undefined)[] = []

		for (let k = 0; k < 4; k++) {
			expect(await editor.execute({ type: "comment.next" })).toBe(true)
			seen.push(editor.snapshot().context.comment?.thread)
		}

		expect(seen).toEqual(["0", "2", "0", "2"])
		expect(await editor.execute({ type: "comment.prev" })).toBe(true)
		expect(editor.snapshot().context.comment?.thread).toBe("0")

		expect(editor.snapshot().enabled["comment.next"]).toBe(true)

		// Every thread's reviewer hidden: none to step to, and the commands say so.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Ada", "Bob"]) })
		expect(editor.snapshot().enabled["comment.next"]).toBe(false)
		expect(editor.snapshot().enabled["comment.prev"]).toBe(false)
		expect(await editor.execute({ type: "comment.next" })).toBe(false)

		// Comments unchecked: none to step to.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, comments: false })
		expect(editor.snapshot().enabled["comment.next"]).toBe(false)
		expect(editor.snapshot().enabled["comment.prev"]).toBe(false)
		expect(await editor.execute({ type: "comment.next" })).toBe(false)

		editor.setRevisionMarks(ALL_REVISION_MARKS)
		expect(editor.snapshot().enabled["comment.next"]).toBe(true)
		editor.dispose()
	})
})

describe("changes shown", () => {
	const body =
		p("Start") +
		`<w:p><w:ins w:id="1" ${ADA}>${run("Ada one")}</w:ins>${run(" mid ")}<w:ins w:id="2" ${BOB}>${run("Bob one")}</w:ins></w:p>`

	const authorsOf = (editor: Awaited<ReturnType<typeof pagedEditor>>["editor"]): string[] => {
		const data = new EditAnnotations(editor).read([0, 1])

		return data.revisions.map(revision => data.authors[revision.author] ?? "").sort()
	}

	it("are the only ones Next and Previous select", async () => {
		const { editor } = await pagedEditor(buildDocx({ body }))

		editor.setRevisionMarks(HIDE_BOB)
		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
		await settleAll(editor)

		const seen = new Set<string | null>()

		for (let k = 0; k < 3; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			seen.add(editor.snapshot().review.current)
		}

		expect(seen).toEqual(new Set(["1"]))
		expect(editor.execute({ type: "review.prev" })).toBe(true)
		expect(editor.snapshot().review.current).toBe("1")
		editor.dispose()
	})

	it("are the only ones Accept All and Reject All resolve, in one step", async () => {
		const { editor } = await pagedEditor(buildDocx({ body }))

		editor.setRevisionMarks(HIDE_BOB)
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		await settleAll(editor)
		expect(authorsOf(editor)).toEqual(["Bob"])
		expect(editor.state.doc.textContent).toContain("Ada one")

		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Ada"]) })
		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		await settleAll(editor)
		expect(authorsOf(editor)).toEqual([])
		expect(editor.state.doc.textContent).not.toContain("Bob one")

		// Undone in one step: Bob's insertion is back.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(editor.state.doc.textContent).toContain("Bob one")
		editor.dispose()
	})

	it("leave a story whose changes are all hidden untouched", async () => {
		const { editor } = await pagedEditor(buildDocx({ body }))

		editor.setRevisionMarks({ insertionsDeletions: false, hiddenAuthors: new Set() })
		await editor.execute({ type: "review.acceptAll" })
		await settleAll(editor)
		expect(
			storyReviewIndex(editor.body.session)
				.entries()
				.filter(entry => entry.kind > ReviewKind.COMMENT_REFERENCE)
				.map(entry => entry.id)
				.sort()
		).toEqual(["1", "2"])
		editor.dispose()
	})

	it("count formatting changes apart: hiding them lays nothing out again", async () => {
		const { editor } = await pagedEditor(buildDocx({ body }))
		const marks = { ...ALL_REVISION_MARKS, formatting: false }

		expect(editor.setRevisionMarks(marks)).toBe(true)
		expect(editor.revisionMarks).toBe(marks)
		expect(editor.setRevisionMarks({ ...marks })).toBe(false)
		editor.dispose()
	})
})

type Editor = Awaited<ReturnType<typeof pagedEditor>>["editor"]

// Each change's balloon: what it is, of whom, and when.
function balloonsOf(editor: Editor): { readonly id: string; readonly kind: string; readonly author: string; readonly date: string }[] {
	const data = new EditAnnotations(editor).read([0])

	return data.revisions.map(({ id, kind, author, date }) => ({ id, kind, author: data.authors[author] ?? "", date }))
}

function shownAs(editor: Editor): string[] {
	return balloonsOf(editor)
		.map(({ kind, author }) => `${kind} ${author}`)
		.sort()
}

// The position in the story where `text` starts.
function textAt(editor: Editor, text: string): number {
	let at = -1

	editor.state.doc.descendants((node, pos) => {
		const within = node.isText ? (node.text ?? "").indexOf(text) : -1

		if (at < 0 && within >= 0) at = pos + within
	})

	return at
}

function select(editor: Editor, from: number, to: number = from): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
}

describe("changes of several reviewers on one paragraph, row or cell of the file", () => {
	const CY = 'w:author="Cy" w:date="2026-01-03T00:00:00Z"'
	const cell = (text: string, properties = ""): string =>
		`<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${properties}</w:tcPr>${p(text)}</w:tc>`
	const table = (row: string, properties = "", grid = ""): string =>
		`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${properties}</w:tblPr><w:tblGrid><w:gridCol w:w="3000"/>${grid}</w:tblGrid>` +
		`<w:tr>${cell("first")}</w:tr>${row}</w:tbl>`
	const SECTION =
		'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
	const cases: readonly {
		readonly name: string
		readonly body: string
		readonly shown: readonly string[]
		readonly by: readonly string[]
	}[] = [
		{
			name: "a paragraph mark inserted and the paragraph's formatting",
			body: `<w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:ins w:id="1" ${ADA}/></w:rPr><w:pPrChange w:id="2" ${BOB}><w:pPr/></w:pPrChange></w:pPr>${run("One")}</w:p>`,
			shown: ["formatting Bob", "insertion Ada"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a paragraph mark's formatting and the paragraph's",
			body:
				`<w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:b/><w:rPrChange w:id="1" ${CY}><w:rPr/></w:rPrChange></w:rPr>` +
				`<w:pPrChange w:id="2" ${BOB}><w:pPr/></w:pPrChange></w:pPr>${run("One")}</w:p>`,
			shown: ["formatting Bob"],
			by: ["Bob"]
		},
		{
			name: "a section's properties and its last paragraph's",
			body:
				`<w:p><w:pPr><w:jc w:val="center"/>${SECTION}<w:sectPrChange w:id="1" ${ADA}>${SECTION}</w:sectPr></w:sectPrChange></w:sectPr>` +
				`<w:pPrChange w:id="2" ${BOB}><w:pPr/></w:pPrChange></w:pPr>${run("One")}</w:p>`,
			shown: ["formatting Bob"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a paragraph mark inserted, then deleted",
			body: `<w:p><w:pPr><w:rPr><w:ins w:id="1" ${ADA}/><w:del w:id="2" ${BOB}/></w:rPr></w:pPr>${run("One")}</w:p>`,
			shown: ["deletion Bob"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a row inserted and its formatting",
			body: table(
				`<w:tr><w:trPr><w:cantSplit/><w:ins w:id="1" ${ADA}/><w:trPrChange w:id="2" ${BOB}><w:trPr/></w:trPrChange></w:trPr>${cell("row")}</w:tr>`
			),
			shown: ["formatting Bob", "insertion Ada"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a row inserted, then deleted",
			body: table(`<w:tr><w:trPr><w:ins w:id="1" ${ADA}/><w:del w:id="2" ${BOB}/></w:trPr>${cell("row")}</w:tr>`),
			shown: ["deletion Bob"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a cell inserted and its formatting",
			body: table(
				`<w:tr>${cell("row", `<w:shd w:val="clear" w:color="auto" w:fill="FF0000"/><w:cellIns w:id="1" ${ADA}/><w:tcPrChange w:id="2" ${BOB}><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr></w:tcPrChange>`)}</w:tr>`
			),
			shown: ["formatting Bob", "insertion Ada"],
			by: ["Ada", "Bob"]
		},
		{
			name: "a table's grid and its formatting",
			body: table(
				"",
				`<w:jc w:val="center"/><w:tblPrChange w:id="2" ${BOB}><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr></w:tblPrChange>`,
				`<w:tblGridChange w:id="1" ${ADA}><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid></w:tblGridChange>`
			),
			shown: ["formatting Bob"],
			by: ["Ada", "Bob"]
		}
	]

	it.each(cases)("$name: each is its reviewer's, and left alone while one of them is hidden", async ({ body, shown, by }) => {
		for (const type of ["review.acceptAll", "review.rejectAll"] as const) {
			const { editor } = await pagedEditor(buildDocx({ body: p("Zero") + body + p("Two") }))

			editor.setView(RevisionView.Markup)
			await settleAll(editor)
			expect(shownAs(editor)).toEqual(shown)

			const before = editor.state.doc

			for (const author of by) {
				editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set([author]) })
				await editor.execute({ type })
				await settleAll(editor)
				expect(editor.state.doc.eq(before), `${type} without ${author}`).toBe(true)
			}

			// One who changed none of it hidden: resolved.
			editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Dee"]) })
			expect(await editor.execute({ type })).toBe(true)
			editor.dispose()
		}
	})

	it.each(cases.filter(({ by }) => by.length > 1))("$name: is stepped to as the reviewer its balloon names", async ({ body, shown }) => {
		const { editor } = await pagedEditor(
			buildDocx({ body: p("Zero") + body + p("Two") + `<w:p><w:ins w:id="9" ${CY}>${run("Later")}</w:ins></w:p>` })
		)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		for (const hidden of ["Ada", "Bob"]) {
			editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set([hidden]) })
			await settleAll(editor)

			// The later change can be on the next page.
			const visible = new Set([
				...balloonsOf(editor)
					.filter(({ author }) => author !== hidden)
					.map(({ id }) => id),
				"9"
			])
			const stops = new Set<string | null>()

			select(editor, 1)

			for (let k = 0; k < shown.length + 1; k++) {
				expect(editor.execute({ type: "review.next" })).toBe(true)
				stops.add(editor.snapshot().review.current)
			}

			expect(stops, `without ${hidden}`).toEqual(visible)
		}

		editor.dispose()
	})
})

describe("fields updated while tracking", () => {
	const field = (result: string): string =>
		'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r>' +
		`<w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
	const BOBS = `<w:p>${run("x ")}<w:ins w:id="9" ${BOB}>${run("Bob one")}</w:ins></w:p>`
	const resultOf = (editor: Editor): unknown => {
		let result: unknown

		editor.state.doc.descendants(node => {
			if (node.type === docxSchema.nodes.field) result = node.attrs["result"]
		})

		return result
	}
	const updated = async (source: "file" | "session"): Promise<Editor> => {
		const { editor, context } = await pagedEditor(
			buildDocx({
				body:
					(source === "session"
						? field(run("77"))
						: field(`<w:del w:id="5" ${ADA}>${deleted("77")}</w:del><w:ins w:id="6" ${ADA}>${run("1")}</w:ins>`)) + BOBS
			})
		)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		if (source === "session") {
			context.identity.author = "Ada"
			context.identity.now = () => Date.UTC(2026, 0, 1)
			context.review.tracking = true
			expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
			context.review.tracking = false
			await settleAll(editor)
		}

		return editor
	}

	it.each(["file", "session"] as const)("are their author's, resolved and stepped to only while shown (from the %s)", async source => {
		const editor = await updated(source)
		const annotations = new EditAnnotations(editor)

		expect(shownAs(editor)).toEqual(["insertion Ada", "insertion Bob"])
		expect(balloonsOf(editor).every(balloon => balloon.date.startsWith("202"))).toBe(true)
		annotations.read([0])
		expect(annotations.authors.unnamed).toBe(false)
		expect(resultOf(editor)).toBe("1")
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set(["Ada"]) })

		for (let k = 0; k < 2; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			expect(editor.snapshot().review.current).toBe("9")
		}

		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		await settleAll(editor)
		expect(shownAs(editor)).toEqual(["insertion Ada"])
		expect(resultOf(editor)).toBe("1")

		// Changes without an author hidden: hers is still shown, and resolved.
		editor.setRevisionMarks({ ...ALL_REVISION_MARKS, hiddenAuthors: new Set([""]) })
		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		await settleAll(editor)
		expect(shownAs(editor)).toEqual([])
		expect(resultOf(editor)).toBe("77")
		editor.dispose()
	})

	it("number their author where no page is laid out", async () => {
		const { editor, context } = await pagedEditor(buildDocx({ body: field(run("77")) }))

		await settleAll(editor)

		const annotations = new EditAnnotations(editor)

		context.identity.author = "Ada"
		context.review.tracking = true
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
		editor.suspend()
		annotations.readAuthors()
		expect(annotations.authors.names).toEqual(["Ada"])
		annotations.dispose()
		editor.dispose()
	})
})

describe("an insertion and a deletion recorded on one paragraph mark or row", () => {
	const fresh = (editor: Editor): void => {
		const index = storyReviewIndex(editor.body.session)
		const other = new ReviewIndex(editor.state.doc)

		expect(index.entries()).toEqual(other.entries())
		expect(index.revisionCount).toBe(other.revisionCount)
	}
	const texts = (editor: Editor): string[] => {
		const out: string[] = []

		editor.state.doc.descendants(node => {
			if (node.isTextblock) out.push(node.textContent)
		})

		return out
	}
	// Ada's paragraph (its mark an insertion of the file), split by Bob where `split`, then deleted by him from its
	// middle into the next one.
	const deletedAcross = async (split: boolean): Promise<Editor> => {
		const { editor, context } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:pPr><w:rPr><w:ins w:id="1" ${ADA}/></w:rPr></w:pPr>${run("First para")}</w:p>` + p("Second para") + p("Third")
			})
		)

		editor.setView(RevisionView.Markup)
		context.identity.author = "Bob"
		context.review.tracking = true

		if (split) {
			select(editor, textAt(editor, "para"))

			const tr = splitParagraph(editor.state, editor.body.session.formats)

			if (tr === null) throw new Error("Not split")

			editor.dispatch(tr)
		}

		select(editor, textAt(editor, "para") + 2, textAt(editor, "Second") + 3)
		editor.dispatch(editor.state.tr.deleteSelection())
		context.review.tracking = false
		await settleAll(editor)

		return editor
	}
	const markOf = (editor: Editor, kind: string, author: string): string =>
		balloonsOf(editor).find(balloon => {
			const entry = storyReviewIndex(editor.body.session)
				.entries()
				.find(candidate => candidate.kind === ReviewKind.PARAGRAPH && candidate.id === balloon.id)

			return entry !== undefined && balloon.kind === kind && balloon.author === author
		})?.id ?? ""

	// A row Ada inserted and Bob then deleted.
	const insertedRow = async (): Promise<Editor> => {
		const { editor, context } = await pagedEditor(
			buildDocx({
				body:
					p("Start") +
					`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${p("first")}</w:tc></w:tr></w:tbl>` +
					p("End")
			})
		)

		editor.setView(RevisionView.Markup)
		context.review.tracking = true
		context.identity.author = "Ada"
		select(editor, textAt(editor, "first"))
		expect(await editor.execute({ type: "table.row.insertBelow" })).toBe(true)
		editor.dispatch(editor.state.tr.insertText("new"))
		context.identity.author = "Bob"
		expect(await editor.execute({ type: "table.row.delete" })).toBe(true)
		context.review.tracking = false
		await settleAll(editor)

		return editor
	}
	// The row's changes: the deletion, then the insertion.
	const rowIds = (editor: Editor): string[] =>
		storyReviewIndex(editor.body.session)
			.entries()
			.filter(entry => entry.kind === ReviewKind.ROW)
			.map(entry => entry.id)
	// The rows' tracked insertions and deletions.
	const revisions = (editor: Editor): unknown[] => {
		const out: unknown[] = []

		editor.state.doc.descendants(node => {
			if (node.type === docxSchema.nodes.table_row) out.push(node.attrs["revision"])
		})

		return out
	}

	it.each([true, false])("are two changes, each its reviewer's (split: %s)", async split => {
		const editor = await deletedAcross(split)
		const marks = storyReviewIndex(editor.body.session)
			.entries()
			.filter(entry => entry.kind === ReviewKind.PARAGRAPH)

		// Bob's own split has a mark of its own.
		expect(marks).toHaveLength(split ? 3 : 2)
		expect(marks.at(-1)?.from).toBe(marks.at(-2)?.from)
		expect(shownAs(editor)).toEqual(["deletion Bob", "deletion Bob", "insertion Ada", ...(split ? ["insertion Bob"] : [])])
		fresh(editor)
		editor.dispose()
	})

	it.each([true, false])("are resolved apart (split: %s)", async split => {
		const joined = split ? ["First ", "paond para", "Third"] : ["First paond para", "Third"]
		const kept = split ? ["First ", "para", "Second para", "Third"] : ["First para", "Second para", "Third"]
		const left = ["insertion Ada", ...(split ? ["insertion Bob"] : [])]

		for (const [type, paragraphs] of [
			["review.accept", joined],
			["review.reject", kept]
		] as const) {
			const editor = await deletedAcross(split)
			const deletion = markOf(editor, "deletion", "Bob")

			expect(deletion).not.toBe("")
			expect(await editor.execute({ type, id: deletion })).toBe(true)
			await settleAll(editor)
			expect(texts(editor)).toEqual(paragraphs)
			// The mark joined away takes Ada's insertion with it.
			expect(shownAs(editor)).toEqual(type === "review.accept" ? left.slice(1) : left)
			fresh(editor)
			editor.dispose()
		}

		const editor = await deletedAcross(split)

		expect(await editor.execute({ type: "review.accept", id: markOf(editor, "insertion", "Ada") })).toBe(true)
		await settleAll(editor)
		expect(texts(editor)).toEqual(kept)
		expect(shownAs(editor)).toEqual(["deletion Bob", "deletion Bob", ...(split ? ["insertion Bob"] : [])])
		fresh(editor)
		editor.dispose()
	})

	it("are both stepped to, the deletion first at the caret", async () => {
		const editor = await deletedAcross(false)
		const insertion = markOf(editor, "insertion", "Ada")
		const deletion = markOf(editor, "deletion", "Bob")
		const seen: (string | null)[] = []

		select(editor, 1)

		for (let k = 0; k < 4; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			seen.push(editor.snapshot().review.current)
		}

		expect(new Set(seen.slice(0, 2))).toEqual(new Set([insertion, deletion]))
		expect(seen.slice(2)).toEqual(seen.slice(0, 2))
		expect(editor.execute({ type: "review.prev" })).toBe(true)
		expect(editor.snapshot().review.current).toBe(seen[0])

		// A caret at the mark takes the change made last.
		const mark = storyReviewIndex(editor.body.session)
			.entries()
			.find(entry => entry.kind === ReviewKind.PARAGRAPH)

		expect(storyReviewIndex(editor.body.session).changeAt(mark?.from ?? -1)?.id).toBe(deletion)
		editor.dispose()
	})

	it("leave the shown one to Accept All while the other's reviewer is hidden", async () => {
		const editor = await deletedAcross(false)

		editor.setRevisionMarks(HIDE_BOB)
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		await settleAll(editor)
		expect(texts(editor)).toEqual(["First para", "Second para", "Third"])
		expect(new Set(shownAs(editor))).toEqual(new Set(["deletion Bob"]))
		editor.dispose()
	})

	it("are two changes of a row too", async () => {
		for (const [type, which, left] of [
			["review.reject", 0, [0, RevisionFlag.Inserted]],
			["review.accept", 0, [0]],
			["review.accept", 1, [0, RevisionFlag.Deleted]],
			["review.reject", 1, [0]]
		] as const) {
			const editor = await insertedRow()
			const ids = rowIds(editor)

			expect(ids).toHaveLength(2)
			expect(
				ids
					.map(id => balloonsOf(editor).find(balloon => balloon.id === id && /ion$/.test(balloon.kind)))
					.map(balloon => balloon?.author)
			).toEqual(["Bob", "Ada"])
			fresh(editor)
			expect(await editor.execute({ type, id: ids[which] ?? "" })).toBe(true)
			await settleAll(editor)
			expect(revisions(editor), `${type} ${String(which)}`).toEqual(left)
			fresh(editor)
			editor.dispose()
		}
	})

	const stepTo = (editor: Editor, id: string): void => {
		select(editor, 1)

		for (let k = 0; k < 4; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			if (editor.snapshot().review.current === id) return
		}

		throw new Error("Not stepped to")
	}

	it.each([
		["review.accept", "insertion", "Ada", ["First para", "Second para", "Third"], ["deletion Bob", "deletion Bob"]],
		["review.reject", "insertion", "Ada", ["First paraSecond para", "Third"], ["deletion Bob"]],
		["review.accept", "deletion", "Bob", ["First paond para", "Third"], []],
		["review.reject", "deletion", "Bob", ["First para", "Second para", "Third"], ["insertion Ada"]]
	] as const)("%s without an id resolves the %s of %s stepped to on a paragraph mark", async (type, kind, author, paragraphs, left) => {
		const editor = await deletedAcross(false)

		stepTo(editor, markOf(editor, kind, author))
		expect(await editor.execute({ type })).toBe(true)
		await settleAll(editor)
		expect(texts(editor)).toEqual(paragraphs)
		expect(shownAs(editor)).toEqual(left)
		editor.dispose()
	})

	it.each([
		["review.accept", "insertion", 1, [0, RevisionFlag.Deleted]],
		["review.reject", "insertion", 1, [0]],
		["review.accept", "deletion", 0, [0]],
		["review.reject", "deletion", 0, [0, RevisionFlag.Inserted]]
	] as const)("%s without an id resolves the row's %s stepped to", async (type, _name, which, left) => {
		const editor = await insertedRow()

		stepTo(editor, rowIds(editor)[which] ?? "")
		expect(await editor.execute({ type })).toBe(true)
		await settleAll(editor)
		expect(revisions(editor)).toEqual(left)
		editor.dispose()
	})

	it("go on to the one left when the other is resolved with a step to the next", async () => {
		const mark = await deletedAcross(false)

		stepTo(mark, markOf(mark, "deletion", "Bob"))
		expect(await mark.execute({ type: "review.reject", next: true })).toBe(true)
		await settleAll(mark)
		expect(mark.snapshot().review.current).toBe(markOf(mark, "insertion", "Ada"))
		mark.dispose()

		const row = await insertedRow()
		const [deletion, insertion] = rowIds(row)

		stepTo(row, insertion ?? "")
		expect(await row.execute({ type: "review.accept", next: true })).toBe(true)
		expect(row.snapshot().review.current).toBe(deletion)
		expect(await row.execute({ type: "review.reject" })).toBe(true)
		expect(revisions(row)).toEqual([0, 0])
		row.dispose()
	})

	it("of the file, under one id: rejecting the deletion stepped to keeps the insertion", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: `<w:p><w:pPr><w:rPr><w:ins w:id="1" ${ADA}/><w:del w:id="2" ${BOB}/></w:rPr></w:pPr>${run("One")}</w:p>` + p("Two")
			})
		)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)
		stepTo(editor, markOf(editor, "deletion", "Bob"))
		expect(await editor.execute({ type: "review.reject" })).toBe(true)
		await settleAll(editor)
		expect(texts(editor)).toEqual(["One", "Two"])
		expect(shownAs(editor)).toEqual(["insertion Ada"])
		editor.dispose()
	})

	it("of the file, under one id: rejecting the deletion with a step to the next stops at the insertion left", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:pPr><w:rPr><w:ins w:id="1" ${ADA}/><w:del w:id="2" ${BOB}/></w:rPr></w:pPr>${run("One")}</w:p>` +
					`<w:p><w:ins w:id="9" ${ADA}>${run("Two")}</w:ins></w:p>`
			})
		)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const id = markOf(editor, "deletion", "Bob")

		stepTo(editor, id)
		expect(await editor.execute({ type: "review.reject", next: true })).toBe(true)
		await settleAll(editor)
		expect(shownAs(editor)).toEqual(["insertion Ada", "insertion Ada"])
		expect(editor.snapshot().review.current).toBe(id)
		expect(await editor.execute({ type: "review.accept", next: true })).toBe(true)
		expect(editor.snapshot().review.current).toBe("9")
		editor.dispose()
	})
})

describe("a moved paragraph's mark stepped to", () => {
	const START = (side: "From" | "To", id: number): string => `<w:move${side}RangeStart w:id="${String(id)}" w:name="move1" ${ADA}/>`
	const END = (side: "From" | "To", id: number): string => `<w:move${side}RangeEnd w:id="${String(id)}"/>`
	const moved = (side: "From" | "To", id: number, before: string, after: string): string =>
		`<w:p><w:pPr><w:rPr><w:move${side} w:id="${String(id)}" ${ADA}/></w:rPr></w:pPr>${before}` +
		`<w:move${side} w:id="${String(id + 1)}" ${ADA}>${run("Moved.")}</w:move${side}>${after}</w:p>`
	const between =
		START("From", 10) +
		moved("From", 11, "", "") +
		END("From", 10) +
		p("Middle.") +
		START("To", 20) +
		moved("To", 21, "", "") +
		END("To", 20)
	const inside = moved("From", 11, START("From", 10), END("From", 10)) + p("Middle.") + moved("To", 21, START("To", 20), END("To", 20))

	const texts = (editor: Editor): string[] => {
		const out: string[] = []

		editor.state.doc.forEach(node => out.push(node.textContent))

		return out
	}

	it.each([
		["between the paragraphs", between],
		["inside them", inside]
	])("resolves the whole move, its range markers %s", async (_name, body) => {
		for (let stop = 1; stop <= 4; stop++)
			for (const [type, paragraphs] of [
				["review.accept", ["Middle.", "Moved.", "End"]],
				["review.reject", ["Moved.", "Middle.", "End"]]
			] as const) {
				const { editor } = await pagedEditor(buildDocx({ body: body + p("End") }))

				editor.setView(RevisionView.Markup)
				await settleAll(editor)

				for (let k = 0; k < stop; k++) expect(editor.execute({ type: "review.next" })).toBe(true)

				expect(await editor.execute({ type })).toBe(true)
				await settleAll(editor)
				expect(texts(editor), `${type} at stop ${String(stop)}`).toEqual(paragraphs)
				expect(storyReviewIndex(editor.body.session).revisionCount).toBe(0)
				editor.dispose()
			}
	})
})

describe("PDF markup", () => {
	const data: Pick<DocxAnnotations, "authors" | "comments" | "rectPages" | "rectFloats"> = {
		authors: ["Ada", "Bob"],
		comments: [
			{ id: "1", author: 0, initials: "", date: "", paragraphs: [], parent: -1, done: false, firstRect: 0, rectCount: 1 },
			{ id: "2", author: 1, initials: "", date: "", paragraphs: [], parent: 0, done: false, firstRect: 1, rectCount: 1 },
			{ id: "3", author: -1, initials: "", date: "", paragraphs: [], parent: -1, done: false, firstRect: 2, rectCount: 1 }
		],
		rectPages: Int32Array.from([0, 0, 0]),
		rectFloats: new Float32Array(12)
	}

	it("keeps the threads Show Markup shows, replies with their thread", () => {
		expect(pdfCommentsOf(data)).toHaveLength(3)
		expect(pdfCommentsOf(data, { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Bob"]) }).map(comment => comment.author)).toEqual([
			"Ada",
			"Bob",
			""
		])
		expect(pdfCommentsOf(data, { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Ada", ""]) })).toHaveLength(0)
		expect(pdfCommentsOf(data, { ...DOCX_MARKUP_FILTER_ALL, comments: false })).toHaveLength(0)
	})
})

describe("a filter from a message", () => {
	it("is read defensively", () => {
		expect(parseDocxMarkupFilter(undefined)).toBeUndefined()
		expect(parseDocxMarkupFilter({ comments: "no", hiddenAuthors: "Ada" })).toBeUndefined()

		const read = parseDocxMarkupFilter({ insertionsDeletions: false, hiddenAuthors: [" Ada ", 3, null] })

		expect(read?.insertionsDeletions).toBe(false)
		expect(read?.comments).toBe(true)
		expect([...(read?.hiddenAuthors ?? [])]).toEqual(["Ada"])
		expect([...(parseDocxMarkupFilter({ hiddenAuthors: new Set(["Bob"]) })?.hiddenAuthors ?? [])]).toEqual(["Bob"])
	})
})

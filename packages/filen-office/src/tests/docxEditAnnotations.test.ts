import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { RevisionView, type DocxPackage } from "@filen/office/core/docx"
import type { DocxEditContext } from "@filen/office/core/docx/edit"
import {
	EditAnnotations,
	RESIDENT_MARGIN,
	commentDateOf,
	docxComments,
	type EditAnnotationData,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { RECT_FLOATS, type DocxAnnotations } from "@filen/office/dom/docx"
import { collectAnnotations } from "../dom/docx/annotate"
import { CORPUS_DIR } from "./corpusDir"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { STYLES_PART } from "./docxEditFixtures"
import { layOut } from "./layoutFixtures"
import { pagedEditor, settleAll } from "./pagedFixtures"
import { FRAGMENT_INTS, FragmentInt } from "@filen/office/core/text"
import { budget, cpuMs, percentile } from "./timing"

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

beforeEach(() => {
	vi.stubEnv("TZ", "UTC")
})

async function open(bytes: Uint8Array, author: string | undefined = "Ann Lee"): Promise<Opened> {
	const opened = await pagedEditor(bytes)

	opened.context.identity.author = author
	opened.context.identity.initials = author === undefined ? undefined : "AL"
	opened.context.identity.now = () => Date.UTC(2026, 9, 12, 10, 30, 15)

	return opened
}

function allPages(editor: PagedEditor): number[] {
	return Array.from({ length: editor.pageCount }, (_, page) => page)
}

function select(editor: PagedEditor, from: number, to: number = from): void {
	const session = editor.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

// A comment's or change's boxes as (page, top, height) lines, and the x where its first box starts.
function lines(data: Pick<DocxAnnotations, "rectPages" | "rectFloats">, first: number, count: number): { lines: string[]; x: number } {
	const out = new Set<string>()

	for (let rect = first; rect < first + count; rect++) {
		const f = rect * RECT_FLOATS

		out.add(`${String(data.rectPages[rect])}:${(data.rectFloats[f + 1] ?? 0).toFixed(1)}:${(data.rectFloats[f + 3] ?? 0).toFixed(1)}`)
	}

	return { lines: [...out].sort(), x: count > 0 ? (data.rectFloats[first * RECT_FLOATS] ?? 0) : -1 }
}

// The changed lines of a page set (what change bars mark), from every change's boxes.
function changedLines(data: DocxAnnotations): string[] {
	const out = new Set<string>()

	for (const revision of data.revisions) for (const line of lines(data, revision.firstRect, revision.rectCount).lines) out.add(line)

	return [...out].sort()
}

async function viewerAnnotations(bytes: Uint8Array, view: RevisionView): Promise<DocxAnnotations> {
	const layout = await layOut(bytes, { view })

	return collectAnnotations(layout.loaded.model, layout.pages, view, layout.styles)
}

async function save(opened: Opened): Promise<Uint8Array> {
	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	return result.bytes as Uint8Array
}

// Every comment's lines and anchor, live and from a fresh layout of the saved file, by comment id.
function expectSameComments(live: EditAnnotationData, viewer: DocxAnnotations): void {
	const byId = new Map(viewer.comments.map(comment => [comment.id, comment]))

	expect(live.comments.map(comment => comment.id).sort()).toEqual(viewer.comments.map(comment => comment.id).sort())

	for (const comment of live.comments) {
		const other = byId.get(comment.id)

		if (other === undefined) continue

		const mine = lines(live, comment.firstRect, comment.rectCount)
		const theirs = lines(viewer, other.firstRect, other.rectCount)

		expect(mine.lines, `comment ${comment.id}`).toEqual(theirs.lines)
		expect(Math.abs(mine.x - theirs.x), `comment ${comment.id} anchor`).toBeLessThan(1.5)
		expect(live.authors[comment.author] ?? "", `comment ${comment.id} author`).toBe(viewer.authors[other.author] ?? "")
		expect(comment.done).toBe(other.done)
	}
}

const ANNOTATED = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:commentRangeStart w:id="1"/><w:r><w:t>world</w:t></w:r>' +
		'<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r><w:r><w:t xml:space="preserve"> again</w:t></w:r></w:p>' +
		'<w:p><w:ins w:id="10" w:author="Bob" w:date="2024-01-02T03:04:05Z"><w:r><w:t>Inserted</w:t></w:r></w:ins>' +
		'<w:r><w:t xml:space="preserve"> kept </w:t></w:r>' +
		'<w:del w:id="11" w:author="Cy" w:date="2024-01-03T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>' +
		p("Third paragraph"),
	comments:
		'<w:comment w:id="1" w:author="Bo" w:date="2020-01-01T00:00:00Z" w:initials="B"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>'
})

describe("collectAnnotations", () => {
	it("shows a comment's phonetic guide as its base text", async () => {
		const ruby =
			"<w:r><w:ruby><w:rubyPr/><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r>"
		const data = await viewerAnnotations(
			buildDocx({
				body: '<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>text</w:t></w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>',
				comments: `<w:comment w:id="1" w:author="Bo"><w:p><w:r><w:t xml:space="preserve">Nice </w:t></w:r>${ruby}</w:p></w:comment>`
			}),
			RevisionView.Markup
		)

		expect(data.comments[0]?.paragraphs.map(paragraph => paragraph.map(run => run.text).join(""))).toEqual(["Nice 漢字"])
	})
})

describe("live annotations (EditAnnotations)", () => {
	it("reads comments and changes with their boxes on the pages asked for", async () => {
		const { editor } = await open(ANNOTATED)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		const data = annotations.read([0])

		expect(data.comments.map(comment => comment.id)).toEqual(["1"])
		expect(data.comments[0]?.rectCount).toBeGreaterThan(0)
		expect(data.comments[0]?.paragraphs).toEqual([[{ text: "First", bold: false, italic: false, underline: false, strike: false }]])
		expect(data.authors[data.comments[0]?.author ?? -1]).toBe("Bo")
		expect(
			data.revisions.map(revision => [revision.kind, revision.target, data.authors[revision.author], revision.text]).sort()
		).toEqual(
			[
				["deletion", "text", "Cy", "gone"],
				["insertion", "text", "Bob", "Inserted"]
			].sort()
		)
		expect(data.revisions.every(revision => revision.rectCount > 0 && revision.id.length > 0)).toBe(true)

		// Nothing is boxed on pages not asked for; the comments are listed all the same.
		const none = annotations.read([])

		expect(none.comments[0]?.rectCount).toBe(0)
		expect(none.revisions).toEqual([])

		const session = editor.body.session
		const change = data.revisions.find(revision => revision.kind === "insertion")
		const inserted = session.state.doc.textContent.indexOf("Inserted")

		expect(change).toBeDefined()
		expect(inserted).toBeGreaterThan(0)

		let found: string | undefined

		session.state.doc.descendants((node, pos) => {
			if (found === undefined && node.isText && node.text?.startsWith("Inserted") === true)
				found = annotations.changeAt(session.story.story.index, pos + 2)?.id

			return found === undefined
		})

		expect(found).toBe(change?.id)
		annotations.dispose()
	})

	it("tells once per burst of edits, with a new version for the pages laid out again", async () => {
		const { editor } = await open(ANNOTATED)

		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		const heard = vi.fn()
		const before = annotations.pageVersion(0)

		annotations.subscribe(heard)
		select(editor, 3)

		const session = editor.session

		session.dispatch(session.state.tr.insertText("x"))
		session.dispatch(session.state.tr.insertText("y"))
		await Promise.resolve()

		expect(heard).toHaveBeenCalledTimes(1)
		expect(annotations.pageVersion(0)).not.toBe(before)

		await settleAll(editor)

		const heardBefore = heard.mock.calls.length

		annotations.dispose()
		session.dispatch(session.state.tr.insertText("z"))
		await settleAll(editor)
		await Promise.resolve()
		expect(heard).toHaveBeenCalledTimes(heardBefore)
	})

	it("follows a comment added, resolved and deleted", async () => {
		const { editor } = await open(ANNOTATED)

		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		const doc = editor.session.state.doc
		const at = doc.textContent.indexOf("Third")
		let third = -1

		doc.descendants((node, pos) => {
			if (third < 0 && node.isText && node.text?.includes("Third") === true) third = pos

			return third < 0
		})

		expect(at).toBeGreaterThan(0)
		select(editor, third, third + 5)
		expect(await editor.execute({ type: "comment.add", text: "New one\nSecond line" })).toBe(true)
		await settleAll(editor)

		const added = annotations.read(allPages(editor))
		const comment = added.comments.find(candidate => candidate.id !== "1")

		expect(added.comments).toHaveLength(2)
		expect(comment?.paragraphs.map(runs => runs.map(run => run.text).join(""))).toEqual(["New one", "Second line"])
		expect(added.authors[comment?.author ?? -1]).toBe("Ann Lee")
		expect(comment?.rectCount).toBe(1)
		expect(await editor.execute({ type: "comment.resolve", id: comment?.id ?? "" })).toBe(true)
		expect(annotations.read([0]).comments.find(candidate => candidate.id === comment?.id)?.done).toBe(true)
		expect(await editor.execute({ type: "comment.delete", id: comment?.id ?? "" })).toBe(true)
		expect(annotations.read([0]).comments.map(candidate => candidate.id)).toEqual(["1"])
		annotations.dispose()
	})

	it("numbers who joins the session where no page is laid out, by a tracked change alone or a comment", async () => {
		const { editor, context } = await open(ANNOTATED)

		await settleAll(editor)
		editor.suspend()

		const annotations = new EditAnnotations(editor)
		const names = [...annotations.authors.names]

		expect([...names].sort()).toEqual(["Bo", "Bob", "Cy"])
		annotations.readAuthors()
		expect(annotations.authors).toEqual(expect.objectContaining({ names, unnamed: false }))

		await editor.execute({ type: "review.track", on: true })
		select(editor, 3)
		editor.session.dispatch(editor.session.state.tr.insertText("x"))
		annotations.readAuthors()
		expect(annotations.authors.names).toEqual([...names, "Ann Lee"])

		context.identity.author = "Dee"
		await editor.execute({ type: "comment.reply", id: "1", text: "Yes" })
		annotations.readAuthors()
		expect(annotations.authors.names).toEqual([...names, "Ann Lee", "Dee"])
		expect(annotations.authors.unnamed).toBe(false)

		// Read again only once a change's entry changed.
		const walked = vi.spyOn(editor.session.state.doc, "descendants")

		annotations.readAuthors()
		expect(walked).not.toHaveBeenCalled()
		select(editor, 3)
		editor.session.dispatch(editor.session.state.tr.insertText("y"))

		const again = vi.spyOn(editor.session.state.doc, "descendants")

		annotations.readAuthors()
		expect(again).toHaveBeenCalledTimes(1)
		annotations.dispose()
	})

	it("numbers who joins by a tracked row, paragraph format, paragraph mark or section change alone", async () => {
		const { editor, context } = await open(
			buildDocx({
				body:
					`${p("First")}<w:tbl><w:tr><w:tc>${p("Cell")}</w:tc></w:tr></w:tbl>${p("Last")}` +
					'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>'
			})
		)

		await settleAll(editor)
		editor.suspend()

		const annotations = new EditAnnotations(editor)
		const joins = async (author: string, text: string, record: () => unknown): Promise<void> => {
			let at = -1

			editor.session.state.doc.descendants((node, pos) => {
				if (node.text === text) at = pos
			})
			context.identity.author = author
			select(editor, at)
			await record()
			annotations.readAuthors()
			expect(annotations.authors.names[annotations.authors.names.length - 1]).toBe(author)
		}

		await editor.execute({ type: "review.track", on: true })
		await joins("Row", "Cell", () => editor.execute({ type: "table.row.insertBelow" }))
		await joins("Format", "First", () => editor.execute({ type: "paragraph.spacing", before: 240 }))
		await joins("Mark", "Last", () => editor.session.dispatch(editor.session.state.tr.split(editor.session.state.selection.from + 2)))
		await joins("Section", "First", () => editor.execute({ type: "page.setup", orientation: "landscape" }))
		expect(annotations.authors.names).toEqual(["Row", "Format", "Mark", "Section"])
		annotations.dispose()
	})

	it("reads the authors of many tracked changes in one pass over the document", async () => {
		const { editor } = await open(
			buildDocx({
				body: Array.from(
					{ length: 5000 },
					(_, k) =>
						`<w:p><w:ins w:id="${String(k * 2 + 10)}" w:author="Bob" w:date="2024-01-02T03:04:05Z"><w:r><w:t>in</w:t></w:r></w:ins>` +
						`<w:del w:id="${String(k * 2 + 11)}" w:author="Cy" w:date="2024-01-02T03:04:05Z"><w:r><w:delText>out</w:delText></w:r></w:del></w:p>`
				).join("")
			})
		)

		editor.suspend()

		const annotations = new EditAnnotations(editor)
		const reads: number[] = []

		await editor.execute({ type: "review.track", on: true })
		select(editor, 2)

		for (let k = 0; k < 6; k++) {
			editor.session.dispatch(editor.session.state.tr.insertText("a"))

			const start = cpuMs()

			annotations.readAuthors()
			reads.push(cpuMs() - start)
		}

		process.stderr.write(`authors read (CPU): ${reads.map(value => value.toFixed(3)).join(", ")} ms\n`)
		expect(annotations.authors.names).toContain("Ann Lee")
		expect(Math.min(...reads)).toBeLessThan(budget(15))
		annotations.dispose()
	})

	it("has a page read again for a reply only once it is laid out again, and for a comment's text at once", async () => {
		const opened = await pagedEditor(ANNOTATED, -1e9)
		const { editor, context } = opened

		context.identity.author = "Ann Lee"
		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		let version = annotations.pageVersion(0)
		const told: string[] = []

		// As a view does: the page is read when its version changed.
		annotations.subscribe(() => {
			const now = annotations.pageVersion(0)

			told.push(
				now === version
					? "same"
					: annotations
							.read([0])
							.comments.map(comment => (comment.rectCount > 0 ? "boxed" : "unboxed"))
							.join()
			)
			version = now
		})

		expect(await editor.execute({ type: "comment.reply", id: "1", text: "Yes" })).toBe(true)
		expect(editor.settled).toBe(false)
		await settleAll(editor)
		await Promise.resolve()
		expect(told[0]).toBe("same")
		expect(told.filter(entry => entry !== "same")).not.toHaveLength(0)
		expect(told.filter(entry => entry !== "same").every(entry => entry === "boxed,boxed")).toBe(true)

		told.length = 0
		expect(await editor.execute({ type: "comment.edit", id: "1", text: "Changed" })).toBe(true)
		await Promise.resolve()
		await Promise.resolve()
		expect(told).toEqual(["boxed,boxed"])
		annotations.dispose()
	})
})

describe("revision marks in the editor (Show Markup)", () => {
	// Tracked looks of the styles the first page's text is drawn with.
	const pageLooks = (editor: PagedEditor): number[] => {
		const info = editor.layout.styleInfo
		const looks = new Set<number>()
		const text = editor.page(0)?.text

		for (let k = 0; k < (text?.fragmentCount ?? 0); k++)
			looks.add(info[text?.fragmentInts[k * FRAGMENT_INTS + FragmentInt.STYLE] ?? -1]?.revision ?? 0)

		return [...looks].filter(look => look !== 0).sort()
	}

	it("lays the pages out again without a hidden reviewer's marks, and with them once shown", async () => {
		const { editor } = await open(ANNOTATED)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const marked = pageLooks(editor)

		expect(marked).toHaveLength(2)
		expect(editor.setRevisionMarks({ insertionsDeletions: true, hiddenAuthors: new Set(["Cy"]) })).toBe(true)
		await settleAll(editor)
		expect(pageLooks(editor)).toEqual([marked.find(look => (look & 7) === 1)])
		// The same marks again change nothing.
		expect(editor.setRevisionMarks({ insertionsDeletions: true, hiddenAuthors: new Set(["Cy"]) })).toBe(false)
		expect(editor.setRevisionMarks({ insertionsDeletions: true, hiddenAuthors: new Set() })).toBe(true)
		await settleAll(editor)
		expect(pageLooks(editor)).toEqual(marked)
	})
})

const MARGINS = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
const NOTE_SEPARATORS =
	'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
	'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
// A comment in the header and a tracked insertion in a footnote: stories never entered.
const IN_STORIES = buildDocx({
	body:
		'<w:p><w:r><w:t>Body text</w:t></w:r><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r></w:p>' +
		`<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/>${MARGINS}</w:sectPr>`,
	headers: {
		rIdH:
			'<w:p><w:r><w:t xml:space="preserve">Header </w:t></w:r><w:commentRangeStart w:id="5"/><w:r><w:t>noted</w:t></w:r>' +
			'<w:commentRangeEnd w:id="5"/><w:r><w:commentReference w:id="5"/></w:r></w:p>'
	},
	footnotes:
		NOTE_SEPARATORS +
		'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> note </w:t></w:r>' +
		'<w:ins w:id="20" w:author="Dee" w:date="2024-01-02T00:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins></w:p></w:footnote>',
	comments: '<w:comment w:id="5" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p><w:r><w:t>In the header</w:t></w:r></w:p></w:comment>'
})

describe("live annotations in headers, footers and notes", () => {
	it("boxes comments and changes of stories not being edited, on the pages read", async () => {
		const { editor } = await open(IN_STORIES)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const sessions = editor.sessions.length
		const annotations = new EditAnnotations(editor)
		const data = annotations.read([0])
		const comment = data.comments.find(candidate => candidate.id === "5")
		const change = data.revisions.find(revision => revision.text === "added")

		expect(editor.session).toBe(editor.body.session)
		expect(comment?.rectCount).toBeGreaterThan(0)
		expect(data.rectPages[comment?.firstRect ?? -1]).toBe(0)
		expect(change?.rectCount).toBeGreaterThan(0)
		expect(data.authors[change?.author ?? -1]).toBe("Dee")
		// The header's and the note's sessions were made for it; stories without comments or changes get none.
		expect(editor.sessions.length).toBe(sessions + 2)
		// The note's change is found where its text is.
		const note = editor.storySession(change?.story ?? -1)
		let added = -1

		note?.state.doc.descendants((node, pos) => {
			if (added < 0 && node.isText && node.text === "added") added = pos + 1

			return added < 0
		})
		expect(annotations.changeAt(change?.story ?? -1, added)?.id).toBe(change?.id)

		// Nothing more is made on the next read.
		annotations.read([0])
		expect(editor.sessions.length).toBe(sessions + 2)
		annotations.dispose()
	})
})

// Tracked formatting from the file: a run made bold and red (w:rPrChange), a paragraph indented and centred
// (w:pPrChange).
const FORMATTED = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:b/><w:color w:val="FF0000"/>' +
		'<w:rPrChange w:id="30" w:author="Eve" w:date="2024-01-01T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr><w:t>changed</w:t></w:r></w:p>' +
		'<w:p><w:pPr><w:jc w:val="center"/><w:ind w:left="567"/><w:pPrChange w:id="31" w:author="Eve" w:date="2024-01-01T00:00:00Z"><w:pPr/></w:pPrChange></w:pPr>' +
		"<w:r><w:t>Indented</w:t></w:r></w:p>" +
		p("Third")
})

describe("what a formatting change changed", () => {
	it("lists a change read from the file, as Word does", async () => {
		const { editor } = await open(FORMATTED)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const data = new EditAnnotations(editor).read([0])
		const text = data.revisions.find(revision => revision.kind === "formatting" && revision.target === "text")
		const paragraph = data.revisions.find(revision => revision.kind === "formatting" && revision.target === "paragraph")

		expect(text?.format).toEqual([
			{ kind: "toggle", property: "bold", on: true },
			{ kind: "color", color: { kind: "rgb", rgb: "FF0000" } }
		])
		expect(paragraph?.format).toEqual([
			{ kind: "align", value: "center" },
			{ kind: "indent", side: "left", twips: 567 }
		])
	})

	it("lists a change the editor recorded while tracking", async () => {
		const { editor, context } = await open(ANNOTATED)

		context.review.tracking = true
		await settleAll(editor)

		let third = -1

		editor.session.state.doc.descendants((node, pos) => {
			if (third < 0 && node.isText && node.text?.includes("Third") === true) third = pos

			return third < 0
		})
		select(editor, third, third + 5)
		expect(await editor.execute({ type: "format.italic" })).toBe(true)
		expect(await editor.execute({ type: "font.size", halfPoints: 28 })).toBe(true)
		expect(await editor.execute({ type: "color.text", color: { kind: "theme", theme: "accent1" } })).toBe(true)
		expect(await editor.execute({ type: "paragraph.indent", start: 720, firstLine: 360 })).toBe(true)
		expect(await editor.execute({ type: "align.end" })).toBe(true)
		await settleAll(editor)

		const data = new EditAnnotations(editor).read([0])
		const text = data.revisions.find(revision => revision.kind === "formatting" && revision.target === "text")
		const paragraph = data.revisions.find(revision => revision.kind === "formatting" && revision.target === "paragraph")

		expect(text?.format).toEqual([
			{ kind: "size", script: "default", points: 14 },
			{ kind: "toggle", property: "italic", on: true },
			{ kind: "color", color: { kind: "theme", theme: "accent1" } }
		])
		expect(data.authors[text?.author ?? -1]).toBe("Ann Lee")
		expect(paragraph?.format).toEqual([
			{ kind: "align", value: "right" },
			{ kind: "indent", side: "left", twips: 720 },
			{ kind: "indent", side: "firstLine", twips: 360 }
		])
	})
})

const EVE = 'w:id="30" w:author="Eve" w:date="2024-01-01T00:00:00Z"'

// What the formatting change of a one-paragraph document lists.
async function formatOf(body: string, act?: (editor: PagedEditor) => Promise<void>, styles?: string): Promise<unknown> {
	const { editor } = await open(
		buildDocx({
			body: body + p("end"),
			...(styles === undefined
				? {}
				: { parts: [STYLES_PART(styles)], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] })
		})
	)

	if (act !== undefined) await act(editor)

	editor.setView(RevisionView.Markup)
	await settleAll(editor)

	return new EditAnnotations(editor).read([0]).revisions.find(revision => revision.kind === "formatting")?.format
}

describe("what a formatting change changed, value by value", () => {
	it("compares what the text shows: its own formatting over its style's", async () => {
		const run = (now: string, before: string): string =>
			`<w:p><w:r><w:rPr>${now}<w:rPrChange ${EVE}><w:rPr>${before}</w:rPr></w:rPrChange></w:rPr><w:t>x</w:t></w:r></w:p>`
		const paragraph = (now: string, before: string): string =>
			`<w:p><w:pPr>${now}<w:pPrChange ${EVE}><w:pPr>${before}</w:pPr></w:pPrChange></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`

		expect(await formatOf(run('<w:rFonts w:ascii="Arial" w:eastAsia="MS Mincho"/>', '<w:rFonts w:ascii="Arial"/>'))).toEqual([
			{ kind: "font", script: "asian", name: "MS Mincho", theme: null }
		])
		expect(await formatOf(run('<w:szCs w:val="40"/>', ""))).toEqual([{ kind: "size", script: "complex", points: 20 }])
		expect(await formatOf(run("<w:vanish/>", ""))).toEqual([{ kind: "toggle", property: "hidden", on: true }])
		expect(await formatOf(run('<w:u w:val="single" w:color="FF0000"/>', '<w:u w:val="single"/>'))).toEqual([
			{ kind: "underlineColor", color: { kind: "rgb", rgb: "FF0000" } }
		])
		expect(await formatOf(run('<w:color w:val="ff0000"/><w:b/>', '<w:color w:val="FF0000"/>'))).toEqual([
			{ kind: "toggle", property: "bold", on: true }
		])
		expect(
			await formatOf(
				run('<w:outline/><w:emboss/><w:w w:val="150"/><w:kern w:val="28"/><w:position w:val="-6"/>', '<w:w w:val="100"/>')
			)
		).toEqual([
			{ kind: "toggle", property: "outline", on: true },
			{ kind: "toggle", property: "emboss", on: true },
			{ kind: "scale", percent: 150 },
			{ kind: "kerning", points: 14 },
			{ kind: "raise", points: -3 }
		])
		// Scaled or kerned out of range: compared as they show.
		expect(await formatOf(run('<w:w w:val="0"/><w:kern w:val="-2"/><w:position w:val="4"/>', ""))).toEqual([
			{ kind: "raise", points: 2 }
		])
		// Single line spacing set and then not: the same spacing.
		expect(await formatOf(paragraph('<w:jc w:val="center"/>', '<w:spacing w:line="240" w:lineRule="auto"/>'))).toEqual([
			{ kind: "align", value: "center" }
		])
		// Line spacing is listed before the space around the paragraph.
		expect(await formatOf(paragraph('<w:spacing w:before="240" w:line="360" w:lineRule="auto"/>', ""))).toEqual([
			{ kind: "lineSpacing", rule: "auto", value: 360 },
			{ kind: "space", side: "before", points: 12 }
		])
	})

	it("compares the space around a paragraph as its lines give it", async () => {
		const styles =
			'<w:style w:type="paragraph" w:styleId="Lined"><w:name w:val="Lined"/><w:pPr><w:spacing w:before="156" w:beforeLines="50" w:after="156" w:afterLines="50"/></w:pPr></w:style>'
		const paragraph = (now: string, before: string): string =>
			`<w:p><w:pPr><w:pStyle w:val="Lined"/>${now}<w:pPrChange ${EVE}><w:pPr><w:pStyle w:val="Lined"/>${before}</w:pPr></w:pPrChange></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`

		// From half a line of 12 points to the amount the style writes beside it.
		expect(
			await formatOf(paragraph('<w:spacing w:before="156" w:beforeLines="0" w:after="156" w:afterLines="0"/>', ""), undefined, styles)
		).toEqual([
			{ kind: "space", side: "before", points: 7.8 },
			{ kind: "space", side: "after", points: 7.8 }
		])
		// An amount the style's lines beat changes nothing.
		expect(await formatOf(paragraph('<w:jc w:val="center"/><w:spacing w:before="480"/>', ""), undefined, styles)).toEqual([
			{ kind: "align", value: "center" }
		])
		expect(await formatOf(paragraph('<w:spacing w:afterLines="100"/>', ""), undefined, styles)).toEqual([
			{ kind: "space", side: "after", points: 12 }
		])
	})

	it("describes a change made and undone by the formatting the paragraph has", async () => {
		const format = await formatOf(p("Hello"), async editor => {
			editor.session.context.review.tracking = true
			select(editor, 1, 2)
			await editor.execute({ type: "align.center" })
			await editor.execute({ type: "align.start" })
		})

		expect(format).toEqual([{ kind: "style", paragraph: true, name: null }])
	})
})

describe("what a formatting change changed, with character styles", () => {
	const STYLES =
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/></w:rPr></w:style>' +
		'<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style>'
	const run = (now: string, before: string, paragraph = ""): string =>
		`<w:p>${paragraph}<w:r><w:rPr>${now}<w:rPrChange ${EVE}><w:rPr>${before}</w:rPr></w:rPrChange></w:rPr><w:t>x</w:t></w:r></w:p>`

	it("counts what a character style gives, its toggles flipping the paragraph style's", async () => {
		// Strong instead of direct bold: the same bold text, a new style.
		expect(await formatOf(run('<w:rStyle w:val="Strong"/>', "<w:b/>"), undefined, STYLES)).toEqual([
			{ kind: "style", paragraph: false, name: "Strong" }
		])
		// Strong in a bold heading flips bold off.
		expect(
			await formatOf(run('<w:rStyle w:val="Strong"/>', "", '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>'), undefined, STYLES)
		).toEqual([
			{ kind: "style", paragraph: false, name: "Strong" },
			{ kind: "toggle", property: "bold", on: false }
		])
	})

	it("describes a change that left nothing different by the font and size the text shows", async () => {
		expect(await formatOf(run("", '<w:b w:val="0"/>'), undefined, STYLES)).toEqual([
			{ kind: "font", script: "default", name: "Times New Roman", theme: null },
			{ kind: "size", script: "default", points: 10 }
		])
	})

	it("lists the Asian font before the default one", async () => {
		expect(await formatOf(run('<w:rFonts w:ascii="Arial" w:eastAsia="SimSun"/>', ""))).toEqual([
			{ kind: "font", script: "asian", name: "SimSun", theme: null },
			{ kind: "font", script: "default", name: "Arial", theme: null }
		])
	})
})

describe("what a formatting change changed, after its styles changed", () => {
	const STYLES =
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
		'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Lead"><w:name w:val="Lead"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="28"/></w:rPr></w:style>' +
		'<w:style w:type="character" w:customStyle="1" w:styleId="Term"><w:name w:val="Term"/><w:rPr><w:color w:val="FF0000"/></w:rPr></w:style>' +
		'<w:style w:type="character" w:customStyle="1" w:styleId="KeyTerm"><w:name w:val="Key Term"/><w:basedOn w:val="Term"/></w:style>'
	const styled = async (
		body: string,
		header?: string
	): Promise<{ readonly editor: PagedEditor; readonly annotations: EditAnnotations }> => {
		const { editor, context } = await open(
			buildDocx({
				body: header === undefined ? body : `${body}<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>`,
				...(header === undefined ? {} : { headers: { rIdH: header } }),
				parts: [STYLES_PART(STYLES)],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)

		context.review.tracking = true
		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		return { editor, annotations: new EditAnnotations(editor) }
	}
	const paragraph = (text: string, run = "", style = "Lead"): string =>
		`<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:rPr>${run}</w:rPr><w:t>${text}</w:t></w:r></w:p>`
	const formats = (annotations: EditAnnotations): unknown[] =>
		annotations
			.read([0])
			.revisions.filter(revision => revision.kind === "formatting")
			.map(revision => revision.format)
	const cleared = `<w:rPrChange ${EVE}><w:rPr><w:sz w:val="40"/></w:rPr></w:rPrChange>`

	it("follows a style modified, and undone, with the annotations read before", async () => {
		const { editor, annotations } = await styled(paragraph("One", cleared) + paragraph("Two", '<w:sz w:val="28"/>'))
		const versions = (): number => annotations.pageVersion(0)

		expect(formats(annotations)).toEqual([[{ kind: "size", script: "default", points: 14 }]])

		const before = versions()

		expect(await editor.execute({ type: "style.modify", styleId: "Lead", definition: { size: 60 } })).toBe(true)
		await settleAll(editor)
		expect(versions()).toBeGreaterThan(before)
		expect(formats(annotations)).toEqual([[{ kind: "size", script: "default", points: 30 }]])

		// A later change is told against the style as it is now.
		select(editor, 6, 9)
		expect(await editor.execute({ type: "font.size", halfPoints: 60 })).toBe(true)
		await settleAll(editor)
		expect(formats(annotations)[1]).toEqual([{ kind: "size", script: "default", points: 30 }])
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(formats(annotations)).toEqual([[{ kind: "size", script: "default", points: 14 }]])
		annotations.dispose()
	})

	it("follows the style a character style is based on", async () => {
		const { editor, annotations } = await styled(
			paragraph("One", `<w:rStyle w:val="KeyTerm"/><w:rPrChange ${EVE}><w:rPr/></w:rPrChange>`, "Normal")
		)
		const colour = (rgb: string): unknown[] => [
			[
				{ kind: "style", paragraph: false, name: "Key Term" },
				{ kind: "color", color: { kind: "rgb", rgb } }
			]
		]

		expect(formats(annotations)).toEqual(colour("FF0000"))
		expect(await editor.execute({ type: "style.modify", styleId: "Term", definition: { color: "00FF00" } })).toBe(true)
		await settleAll(editor)
		expect(formats(annotations)).toEqual(colour("00FF00"))
		annotations.dispose()
	})

	it("follows a style in a header that is not being edited", async () => {
		const { editor, annotations } = await styled(p("Body"), paragraph("Head", cleared))

		expect(formats(annotations)).toEqual([[{ kind: "size", script: "default", points: 14 }]])
		expect(await editor.execute({ type: "style.modify", styleId: "Lead", definition: { size: 60 } })).toBe(true)
		await settleAll(editor)
		expect(formats(annotations)).toEqual([[{ kind: "size", script: "default", points: 30 }]])
		annotations.dispose()
	})

	it("names a style created in the session, and one renamed since it was read", async () => {
		const { editor, annotations } = await styled(paragraph("One", "", "Normal") + paragraph("Two", "", "Normal"))
		const names = (): unknown[] =>
			(formats(annotations) as { readonly kind: string; readonly name?: string }[][]).map(
				items => items.find(item => item.kind === "style")?.name
			)

		select(editor, 2)
		expect(await editor.execute({ type: "style.create", kind: "paragraph", name: "Contract Clause (2nd)", definition: {} })).toBe(true)
		select(editor, 7)
		expect(await editor.execute({ type: "style.apply", styleId: "Lead" })).toBe(true)
		await settleAll(editor)
		expect(names()).toEqual(["Contract Clause (2nd)", "Lead"])

		const before = annotations.pageVersion(0)
		let told = 0
		const stop = annotations.subscribe(() => told++)

		// Lays nothing out again.
		expect(await editor.execute({ type: "style.modify", styleId: "Lead", definition: { name: "Lead Two" } })).toBe(true)
		await settleAll(editor)
		expect(annotations.pageVersion(0)).toBeGreaterThan(before)
		expect(told).toBeGreaterThan(0)
		expect(names()).toEqual(["Contract Clause (2nd)", "Lead Two"])
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(names()).toEqual(["Contract Clause (2nd)", "Lead"])
		stop()
		annotations.dispose()
	})
})

describe("comments in many notes", () => {
	it(
		"makes no note's session to open, and reads comments and changes of the pages in view under a millisecond",
		{ timeout: 300_000 },
		async () => {
			let body = ""
			let notes = NOTE_SEPARATORS
			let comments = ""

			for (let k = 1; k <= 200; k++) {
				body += `<w:p><w:r><w:t xml:space="preserve">Paragraph ${String(k)} ${"lorem ipsum dolor sit amet ".repeat(8)}</w:t></w:r><w:r><w:footnoteReference w:id="${String(k)}"/></w:r></w:p>`
				notes +=
					`<w:footnote w:id="${String(k)}"><w:p><w:r><w:footnoteRef/></w:r><w:commentRangeStart w:id="${String(k)}"/>` +
					`<w:r><w:t xml:space="preserve"> note ${String(k)}</w:t></w:r><w:commentRangeEnd w:id="${String(k)}"/><w:r><w:commentReference w:id="${String(k)}"/></w:r>` +
					`<w:ins w:id="${String(1000 + k)}" w:author="Bob" w:date="2026-01-01T00:00:00Z"><w:r><w:t>X</w:t></w:r></w:ins></w:p></w:footnote>`
				comments += `<w:comment w:id="${String(k)}" w:author="Ada" w:date="2026-01-01T00:00:00Z"><w:p><w:r><w:t>c${String(k)}</w:t></w:r></w:p></w:comment>`
			}

			const { editor } = await open(buildDocx({ body, footnotes: notes, comments }))

			await settleAll(editor)

			const annotations = new EditAnnotations(editor)
			const middle = Math.floor(editor.pageCount / 2)
			const mounted = [middle - 1, middle, middle + 1]

			expect(editor.sessions).toHaveLength(1)

			const data = annotations.read(mounted)
			const boxed = data.comments.filter(comment => comment.rectCount > 0)

			expect(data.comments).toHaveLength(200)
			expect(boxed.length).toBeGreaterThan(0)
			// Each note shown has its tracked insertion boxed, with its author.
			expect(data.revisions).toHaveLength(boxed.length)
			expect(data.revisions.every(revision => revision.rectCount > 0 && data.authors[revision.author] === "Bob")).toBe(true)
			// Only the notes on the pages read got theirs.
			expect(editor.sessions.length).toBe(1 + boxed.length)

			const range = editor.body.geometry.pageRange(middle)
			let target = range?.from ?? 1

			for (let $pos = editor.session.state.doc.resolve(target); !$pos.parent.inlineContent;)
				$pos = editor.session.state.doc.resolve(++target)

			select(editor, target)
			editor.setVisible(mounted[0] ?? 0, mounted[2] ?? 0)

			const batches: number[] = []

			// In this thread's CPU time (other work on the machine does not count), the p95 of each batch of
			// keystrokes after a warm-up one, and the least of them: a batch a collection, a recompile or a busy machine lands
			// in does not decide it.
			for (let batch = 0; batch < 6; batch++) {
				const reads: number[] = []

				for (let k = 0; k < 40; k++) {
					editor.session.dispatch(editor.session.state.tr.insertText("a"))
					await Promise.resolve()

					const start = cpuMs()

					annotations.read(mounted)
					reads.push(cpuMs() - start)
				}

				if (batch > 0)
					batches.push(
						percentile(
							reads.sort((a, b) => a - b),
							0.95
						)
					)
			}

			const sorted = batches.sort((a, b) => a - b)

			process.stderr.write(`notes read p95 per batch (CPU): ${sorted.map(value => value.toFixed(3)).join(", ")} ms\n`)
			// Still only the notes of the pages read have a session (typing moves some onto them).
			expect(editor.sessions).toHaveLength(1 + annotations.read(mounted).comments.filter(comment => comment.rectCount > 0).length)
			expect(sorted[0]).toBeLessThan(budget(1))
			annotations.dispose()
		}
	)
})

const MATH_FONT = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr>'
const mathRun = (text: string): string => `<m:r>${MATH_FONT}<m:t>${text}</m:t></m:r>`
// x squared changed to x cubed inside an equation (Bob), and a separate equation's run Ada inserted.
const EQUATIONS = buildDocx({
	document:
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>` +
		`<w:p><w:r><w:t xml:space="preserve">Edited </w:t></w:r><m:oMath><m:sSup><m:sSupPr><m:ctrlPr>${MATH_FONT}</m:ctrlPr></m:sSupPr>` +
		`<m:e>${mathRun("x")}</m:e><m:sup><w:del w:id="21" w:author="Bob" w:date="2026-02-02T11:00:00Z">${mathRun("2")}</w:del>` +
		`<w:ins w:id="22" w:author="Bob" w:date="2026-02-02T11:00:00Z">${mathRun("3")}</w:ins></m:sup></m:sSup></m:oMath></w:p>` +
		`<w:p><m:oMath>${mathRun("a")}<w:ins w:id="31" w:author="Ada" w:date="2026-01-01T10:00:00Z">${mathRun("+b")}</w:ins></m:oMath></w:p>` +
		"</w:body></w:document>"
})

describe("changes inside equations", () => {
	it("are told with their own kind, author and date, each change apart", async () => {
		const { editor } = await open(EQUATIONS)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const data = new EditAnnotations(editor).read([0])
		const changes = data.revisions
			.map(revision => [revision.kind, data.authors[revision.author] ?? "?", revision.date, revision.text])
			.sort((a, b) => String(a).localeCompare(String(b)))

		expect(changes).toEqual([
			["deletion", "Bob", "2026-02-02T11:00:00", ""],
			["insertion", "Ada", "2026-01-01T10:00:00", ""],
			["insertion", "Bob", "2026-02-02T11:00:00", ""]
		])
		expect(data.revisions.every(revision => revision.rectCount > 0)).toBe(true)
	})
})

const CORPUS_FILES = [
	"docx/oxsdk__Comment025.docx",
	"docx/oxsdk__Comment028.docx",
	"docx/oxsdk__Comment033.docx",
	"docx/lo__redline-range-comment.docx"
]

describe.skipIf(!existsSync(join(CORPUS_DIR, CORPUS_FILES[0] ?? "")))("live annotations against a fresh layout of the saved file", () => {
	for (const file of CORPUS_FILES) {
		it(`boxes ${file} as the viewer does after an edit, a save and a reopen`, { timeout: 60_000 }, async () => {
			const opened = await open(new Uint8Array(readFileSync(join(CORPUS_DIR, file))))
			const editor = opened.editor

			for (const view of [RevisionView.Final, RevisionView.Markup]) {
				editor.setView(view)
				await settleAll(editor)

				// An edit away from the annotations: the last paragraph gets a character.
				const session = editor.body.session
				const end = session.state.doc.content.size - 1
				const $end = session.state.doc.resolve(end)

				if ($end.parent.isTextblock) {
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, end)))
					session.dispatch(session.state.tr.insertText("."))
					await settleAll(editor)
				}

				const annotations = new EditAnnotations(editor)
				const live = annotations.read(allPages(editor))
				const viewer = await viewerAnnotations(await save(opened), view)

				expectSameComments(live, viewer)

				if (view === RevisionView.Markup) expect(changedLines(live)).toEqual(changedLines(viewer))

				annotations.dispose()
			}
		})
	}
})

const LARGE = join(import.meta.dirname, "fixtures", "08-large-300p.docx")

describe("comment boxes kept per page", () => {
	it("boxes the comments again only on pages laid out again, as a fresh read boxes them", async () => {
		let body = ""
		let comments = ""

		// A comment in every other paragraph.
		for (let k = 1; k <= 120; k++) {
			body +=
				k % 2 === 0
					? `<w:p><w:r><w:t xml:space="preserve">Plain ${String(k)} ${"lorem ipsum dolor sit amet ".repeat(10)}</w:t></w:r></w:p>`
					: `<w:p><w:commentRangeStart w:id="${String(k)}"/><w:r><w:t xml:space="preserve">Paragraph ${String(k)} </w:t></w:r><w:commentRangeEnd w:id="${String(k)}"/>` +
						`<w:r><w:commentReference w:id="${String(k)}"/></w:r><w:r><w:t xml:space="preserve">${"lorem ipsum dolor sit amet ".repeat(10)}</w:t></w:r></w:p>`

			if (k % 2 === 0) continue

			comments += `<w:comment w:id="${String(k)}" w:author="Ada" w:date="2026-01-01T00:00:00Z"><w:p><w:r><w:t>c${String(k)}</w:t></w:r></w:p></w:comment>`
		}

		const { editor } = await open(buildDocx({ body, comments }))

		await settleAll(editor)
		expect(editor.pageCount).toBeGreaterThan(5)

		const mounted = [2, 3, 4]
		const annotations = new EditAnnotations(editor)
		const boxed = vi.spyOn(editor.body.geometry, "rangesBoxes")
		const rects = (data: EditAnnotationData): unknown[] =>
			data.comments.map(comment => [
				comment.id,
				[...data.rectPages.subarray(comment.firstRect, comment.firstRect + comment.rectCount)],
				[...data.rectFloats.subarray(comment.firstRect * RECT_FLOATS, (comment.firstRect + comment.rectCount) * RECT_FLOATS)]
			])

		annotations.read(mounted)
		boxed.mockClear()
		// Nothing changed: no page is boxed again.
		annotations.read(mounted)
		expect(boxed).not.toHaveBeenCalled()

		// Typing at the start of the first paragraph without a comment that starts on page 4.
		editor.setVisible(2, 4)

		const from = editor.body.geometry.pageRange(4)?.from ?? 1
		let target = -1

		editor.session.state.doc.descendants((node, pos) => {
			if (target < 0 && node.isTextblock && pos >= from && node.textContent.startsWith("Plain")) target = pos + 1

			return target < 0
		})

		for (let k = 0; k < 3; k++) editor.session.dispatch(editor.session.state.tr.insertText("typed ", target))

		boxed.mockClear()

		const kept = annotations.read(mounted)

		// Pages 2 and 3 show what they showed: page 4 alone is boxed again.
		expect(boxed).toHaveBeenCalledTimes(1)
		expect(rects(kept)).toEqual(rects(new EditAnnotations(editor).read(mounted)))
		annotations.dispose()
	})
})

describe("change boxes kept per page", () => {
	it("boxes each change again only when its page or places change, as a fresh read boxes them", async () => {
		let body = ""

		// Tracked insertions by two authors on the first page.
		for (let k = 1; k <= 12; k++)
			body +=
				`<w:p><w:r><w:t xml:space="preserve">Plain ${String(k)} </w:t></w:r>` +
				`<w:ins w:id="${String(k)}" w:author="${k % 2 === 0 ? "Ann" : "Bob"}" w:date="2026-01-01T00:00:00Z"><w:r><w:t>added ${String(k)}</w:t></w:r></w:ins></w:p>`

		const { editor } = await open(buildDocx({ body }))

		await settleAll(editor)

		const mounted = allPages(editor)
		const annotations = new EditAnnotations(editor)
		const boxed = vi.spyOn(editor.body.geometry, "rangesBoxes")
		const rects = (data: EditAnnotationData): unknown[] =>
			data.revisions.map(revision => [
				revision.id,
				[...data.rectPages.subarray(revision.firstRect, revision.firstRect + revision.rectCount)],
				[...data.rectFloats.subarray(revision.firstRect * RECT_FLOATS, (revision.firstRect + revision.rectCount) * RECT_FLOATS)]
			])

		expect(annotations.read(mounted).revisions.length).toBeGreaterThanOrEqual(12)
		boxed.mockClear()
		// Nothing changed: no change is boxed again.
		annotations.read(mounted)
		expect(boxed).not.toHaveBeenCalled()

		select(editor, 2)
		editor.session.dispatch(editor.session.state.tr.insertText("typed "))
		await settleAll(editor)
		expect(rects(annotations.read(mounted))).toEqual(rects(new EditAnnotations(editor).read(mounted)))
		annotations.dispose()
	})
})

describe("change boxes kept per page", () => {
	it("keeps a page's change boxes right when typing on an earlier page moves its places", async () => {
		let body = '<w:p><w:r><w:t xml:space="preserve">Start</w:t></w:r></w:p>'

		for (let k = 1; k <= 60; k++)
			body += `<w:p><w:r><w:t xml:space="preserve">Plain ${String(k)} ${"lorem ipsum dolor sit amet ".repeat(10)}</w:t></w:r></w:p>`

		// Two adjacent insertions of four characters by two authors on the last page.
		body +=
			'<w:p><w:r><w:t xml:space="preserve">Last </w:t></w:r>' +
			'<w:ins w:id="1" w:author="Ann" w:date="2026-01-01T00:00:00Z"><w:r><w:t>abcd</w:t></w:r></w:ins>' +
			'<w:ins w:id="2" w:author="Bob" w:date="2026-01-01T00:00:00Z"><w:r><w:t>efgh</w:t></w:r></w:ins>' +
			'<w:r><w:t xml:space="preserve"> tail</w:t></w:r></w:p>'

		const { editor } = await open(buildDocx({ body }), undefined)

		await settleAll(editor)
		expect(editor.pageCount).toBeGreaterThan(2)

		const last = editor.pageCount - 1
		const mounted = [last]
		const annotations = new EditAnnotations(editor)
		const boxed = vi.spyOn(editor.body.geometry, "rangesBoxes")
		const rects = (data: EditAnnotationData): unknown[] =>
			data.revisions.map(revision => [
				revision.id,
				[...data.rectPages.subarray(revision.firstRect, revision.firstRect + revision.rectCount)],
				[...data.rectFloats.subarray(revision.firstRect * RECT_FLOATS, (revision.firstRect + revision.rectCount) * RECT_FLOATS)]
			])

		expect(annotations.read(mounted).revisions.length).toBe(2)

		const list = editor.page(last)

		// Text as long as the first insertion, typed into the first paragraph: the last page is not laid out
		// again, and the first change now sits where the second one was.
		editor.session.dispatch(editor.session.state.tr.insertText("wxyz", 2))
		await settleAll(editor)
		expect(editor.page(last)).toBe(list)
		boxed.mockClear()

		const kept = annotations.read(mounted)

		// The page shows what it showed: its boxes are kept.
		expect(boxed).not.toHaveBeenCalled()
		expect(rects(kept)).toEqual(rects(new EditAnnotations(editor).read(mounted)))
		annotations.dispose()
	})
})

describe("tracked changes and comments on evicted pages", () => {
	const LINE = "the parties agree that the supplier shall deliver the goods in accordance with the schedule "
	const BOB = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'

	// How many pages are laid out again from here on: every one, and those of them kept.
	function layouts(editor: PagedEditor): { all: number; kept: number } {
		const layout = editor.layout
		const counts = { all: 0, kept: 0 }
		const restore = layout.restore.bind(layout)
		const peekRange = layout.peekRange.bind(layout)

		vi.spyOn(layout, "restore").mockImplementation((first, last) => {
			const pages = restore(first, last)

			counts.kept += pages.length

			return pages
		})
		vi.spyOn(layout, "peekRange").mockImplementation((first, last) => {
			const pages = peekRange(first, last)

			counts.all += pages.size

			return pages
		})

		return counts
	}

	const boxesOf = (data: EditAnnotationData): unknown[] =>
		data.revisions.map(revision => [
			revision.id,
			revision.kind,
			revision.target,
			[...data.rectPages.subarray(revision.firstRect, revision.firstRect + revision.rectCount)],
			[...data.rectFloats.subarray(revision.firstRect * RECT_FLOATS, (revision.firstRect + revision.rectCount) * RECT_FLOATS)]
		])

	it("boxes every change laying each page out a few times, not once per change", { timeout: 60_000 }, async () => {
		const kinds = [
			(id: number) => `<w:ins w:id="${String(id)}" ${BOB}><w:r><w:t xml:space="preserve"> added ${String(id)}</w:t></w:r></w:ins>`,
			(id: number) =>
				`<w:del w:id="${String(id)}" ${BOB}><w:r><w:delText xml:space="preserve"> removed ${String(id)}</w:delText></w:r></w:del>`
		]
		let body = ""

		for (let k = 0; k < 560; k++) {
			const mark = k % 14 === 7 ? `<w:pPr><w:rPr><w:ins w:id="${String(5000 + k)}" ${BOB}/></w:rPr></w:pPr>` : ""
			const change = k % 7 === 0 ? (kinds[(k / 7) % 2]?.(k + 1) ?? "") : ""

			body += `<w:p>${mark}<w:r><w:t xml:space="preserve">${String(k)} ${LINE.repeat(4)}</w:t></w:r>${change}</w:p>`
		}

		const { editor } = await open(buildDocx({ body }))

		for (const view of [RevisionView.Final, RevisionView.Markup]) {
			editor.setView(view)
			// Every page laid out: boxed change by change.
			await settleAll(editor)

			const pages = allPages(editor)
			const resident = new EditAnnotations(editor).read(pages, { comments: false })

			expect(pages.length).toBeGreaterThan(4 * RESIDENT_MARGIN)
			expect(resident.revisions.length).toBe(120)
			editor.setVisible(0, 0)
			await Promise.resolve()
			expect(editor.pageInfo(pages.length - 1)?.resident).toBe(false)

			const counts = layouts(editor)
			const read = new EditAnnotations(editor).read(pages, { comments: false })

			expect(counts.kept).toBe(0)
			expect(counts.all).toBeLessThanOrEqual(3 * pages.length)
			expect(boxesOf(read)).toEqual(boxesOf(resident))
			vi.restoreAllMocks()
		}
	})

	it("lays no far page out again to box a page that shows none of a few comments", { timeout: 60_000 }, async () => {
		let body = ""
		let comments = ""

		for (let k = 0; k < 560; k++) {
			if (k > 2) {
				body += p(`${String(k)} ${LINE.repeat(4)}`)

				continue
			}

			const id = `w:id="${String(k)}"`
			// Text hidden in Final, one that starts at a position between blocks, and one without a range.
			const text = k === 0 ? `<w:del w:id="900" ${BOB}><w:r><w:delText>gone</w:delText></w:r></w:del>` : "<w:r><w:t>text</w:t></w:r>"
			const reference = `<w:r><w:commentReference ${id}/></w:r>`

			body +=
				k === 2
					? `<w:p><w:r><w:t>point</w:t></w:r>${reference}</w:p>`
					: k === 1
						? `<w:commentRangeStart ${id}/><w:p>${text}<w:commentRangeEnd ${id}/>${reference}</w:p>`
						: `<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:commentRangeStart ${id}/>${text}<w:commentRangeEnd ${id}/>${reference}</w:p>`
			comments += `<w:comment ${id} w:author="Ada" w:date="2026-01-01T00:00:00Z">${p("note")}</w:comment>`
		}

		const { editor } = await open(buildDocx({ body, comments }))

		editor.setView(RevisionView.Final)
		await settleAll(editor)
		expect(editor.pageCount).toBeGreaterThan(4 * RESIDENT_MARGIN)
		editor.setVisible(0, 0)
		await Promise.resolve()

		const annotations = new EditAnnotations(editor)

		expect(annotations.read([0]).comments.map(comment => comment.rectCount)).toEqual([1, 1, 1])

		const counts = layouts(editor)
		let laidOut = 0

		for (let page = 20; page < 30; page++) {
			editor.setVisible(page, page)
			await Promise.resolve()

			const before = counts.all

			expect(annotations.read([page - 1, page, page + 1]).comments.map(comment => comment.rectCount)).toEqual([0, 0, 0])
			laidOut += counts.all - before
		}

		expect(laidOut).toBe(0)
		annotations.dispose()
	})

	// A table longer than what one read keeps, its first row repeated on every page: each twelfth row has a change, and
	// each 600th and the header row a comment at a point too. The changes are inserted text, text a view hides and
	// paragraph marks, one of them the header row's.
	async function repeatedHeader(): Promise<PagedEditor> {
		const cell = (content: string): string => `<w:tc><w:tcPr/>${content}</w:tc>`
		let rows = ""
		let comments = ""

		for (let k = 0; k < 2400; k++) {
			const id = String(k)
			const by = `w:id="${String(5000 + k)}" ${BOB}`
			const kind = k === 0 ? 2 : k % 12 === 0 ? (k / 12) % 3 : -1
			const mark = kind === 2 ? `<w:pPr><w:rPr><w:ins ${by}/></w:rPr></w:pPr>` : ""
			const change =
				kind === 0
					? `<w:ins ${by}><w:r><w:t>added</w:t></w:r></w:ins>`
					: kind === 1
						? `<w:del ${by}><w:r><w:delText>removed</w:delText></w:r></w:del>`
						: ""
			const reference = k % 600 === 0 ? `<w:r><w:commentReference w:id="${id}"/></w:r>` : ""

			if (reference !== "")
				comments += `<w:comment w:id="${id}" w:author="Ada" w:date="2026-01-01T00:00:00Z">${p("note")}</w:comment>`

			rows +=
				`<w:tr>${k === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}` +
				`${cell(`<w:p>${mark}<w:r><w:t>Row ${id}</w:t></w:r>${change}${reference}</w:p>`)}${cell(p("b"))}</w:tr>`
		}

		const { editor } = await open(
			buildDocx({
				body:
					'<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2500"/><w:gridCol w:w="2500"/></w:tblGrid>' +
					`${rows}</w:tbl>${p("end")}`,
				comments
			})
		)

		editor.setView(RevisionView.Final)
		await settleAll(editor)
		expect(editor.pageCount).toBeGreaterThan(32)

		return editor
	}

	it("boxes the changes of a table that repeats its header row laying each page out a few times", { timeout: 60_000 }, async () => {
		const editor = await repeatedHeader()
		const pages = allPages(editor)
		const resident = new EditAnnotations(editor).read(pages)

		expect(resident.revisions.length).toBe(200)
		editor.setVisible(0, 0)
		await Promise.resolve()

		const counts = layouts(editor)
		const read = new EditAnnotations(editor).read(pages, { comments: false })

		expect(counts.kept).toBe(0)
		expect(counts.all).toBeLessThanOrEqual(3 * pages.length)
		expect(boxesOf(read)).toEqual(boxesOf(resident))
		vi.restoreAllMocks()
	})

	it("lays no far page out again for the rows between a page and the header row it repeats", { timeout: 60_000 }, async () => {
		const editor = await repeatedHeader()
		const pages = allPages(editor)
		const reader = new EditAnnotations(editor)
		// What each page shows, read with every page laid out.
		const shown = (data: EditAnnotationData, page: number): unknown[] => [
			data.comments.filter(comment =>
				data.rectPages.subarray(comment.firstRect, comment.firstRect + comment.rectCount).includes(page)
			).length,
			data.revisions
				.filter(revision => data.rectPages.subarray(revision.firstRect, revision.firstRect + revision.rectCount).includes(page))
				.map(revision => revision.id)
		]
		const all = reader.read(pages)
		const counts = layouts(editor)
		const annotations = new EditAnnotations(editor)
		let laidOut = 0

		expect(all.comments.map(comment => comment.rectCount)).toEqual([1, 1, 1, 1])

		for (let page = 20; page < 26; page++) {
			editor.setVisible(page, page)
			await Promise.resolve()

			const before = counts.all + counts.kept
			const data = annotations.read([page - 1, page, page + 1])

			laidOut += counts.all + counts.kept - before
			expect(shown(data, page)).toEqual(shown(all, page))
		}

		expect(laidOut).toBe(0)
		vi.restoreAllMocks()
	})

	it("passes over the comments of earlier pages without looking each one up", async () => {
		const COUNT = 100
		let body = ""
		let comments = ""

		for (let k = 0; k <= COUNT; k++) {
			const id = `w:id="${String(k)}"`

			// Each at a point; the last one between blocks, drawn at the start of the page after it.
			body +=
				k === COUNT
					? `<w:commentRangeStart ${id}/><w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>last</w:t></w:r></w:p>`
					: `<w:p><w:r><w:t>text</w:t></w:r><w:r><w:commentReference ${id}/></w:r></w:p>`
			comments += `<w:comment ${id} w:author="Ada" w:date="2026-01-01T00:00:00Z">${p("note")}</w:comment>`
		}

		const { editor } = await open(buildDocx({ body, comments }))

		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		const page = editor.pageCount - 1

		// What does not depend on the page.
		annotations.read([0])

		const resolve = vi.spyOn(Object.getPrototypeOf(editor.session.state.doc) as Node, "resolve")
		const drawn = annotations.read([page]).comments.filter(comment => comment.rectCount > 0)

		expect(resolve.mock.calls.length).toBeLessThan(COUNT / 4)
		expect(drawn.map(comment => comment.id)).toEqual([String(COUNT)])
		vi.restoreAllMocks()
		annotations.dispose()
	})
})

describe("changes of the table rows a page ends with", () => {
	const BY = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
	const cell = (content: string, properties = ""): string => `<w:tc><w:tcPr>${properties}</w:tcPr>${content}</w:tc>`
	const table = (rows: string, properties = ""): string =>
		`<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="dxa"/>${properties}</w:tblPr>` +
		`<w:tblGrid><w:gridCol w:w="2500"/><w:gridCol w:w="2500"/></w:tblGrid>${rows}</w:tbl>`
	const insertedRow = (id: number): string => `<w:trPr><w:ins w:id="${String(id)}" ${BY}/></w:trPr>`
	const NEXT = "<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>next</w:t></w:r></w:p>"
	const TABLE_CHANGE = `<w:tblPrChange w:id="5" ${BY}><w:tblPr/></w:tblPrChange>`

	// The changes of table blocks an editor lists, each with the pages its boxes are on.
	async function tableChanges(body: string, view: RevisionView = RevisionView.Markup): Promise<{ kind: string; pages: number[] }[]> {
		const bytes = buildDocx({ body })
		const { editor } = await open(bytes)

		editor.setView(view)
		await settleAll(editor)

		const data = new EditAnnotations(editor).read(allPages(editor))
		const viewer = await viewerAnnotations(bytes, view)

		// The viewer gives the changes of a hidden row a place too.
		const compared = ({ kind }: { readonly kind: string }): boolean => view === RevisionView.Markup || kind === "formatting"

		expect(data.revisions.filter(compared).length).toBe(viewer.revisions.filter(compared).length)

		return data.revisions
			.filter(revision => revision.target === "table")
			.map(revision => ({
				kind: revision.kind,
				pages: [...new Set(data.rectPages.subarray(revision.firstRect, revision.firstRect + revision.rectCount))]
			}))
	}

	it("lists a tracked row at the end of every page", async () => {
		const rows = Array.from(
			{ length: 120 },
			(_, k) => `<w:tr>${insertedRow(k + 1)}${cell(p(`row ${String(k)}`))}${cell(p("b"))}</w:tr>`
		)
		const changes = await tableChanges(p("before") + table(rows.join("")) + p("after"))

		expect(changes).toHaveLength(120)
		expect(new Set(changes.flatMap(change => change.pages)).size).toBeGreaterThan(1)
	})

	it("lists the change of a table that ends its page, nested tables too", async () => {
		const row = `<w:tr>${cell(p("a"))}${cell(p("b"))}</w:tr>`

		expect(await tableChanges(p("before") + table(row, TABLE_CHANGE) + NEXT)).toEqual([{ kind: "formatting", pages: [0] }])
		expect(
			await tableChanges(
				p("before") + table(`<w:tr>${insertedRow(9)}${cell(p("a"))}${cell(table(row) + p("end"))}</w:tr>`, TABLE_CHANGE) + NEXT
			)
		).toEqual([
			{ kind: "insertion", pages: [0] },
			{ kind: "formatting", pages: [0] }
		])
	})

	it("lists a tracked last row whose last cell continues a merged one", async () => {
		const merged = (value: string): string => `<w:vMerge${value}/>`
		const rows =
			`<w:tr>${cell(p("top"))}${cell(p("merged"), merged(' w:val="restart"'))}</w:tr>` +
			`<w:tr>${insertedRow(9)}${cell(p("low"))}${cell("<w:p/>", merged(""))}</w:tr>`

		expect(await tableChanges(p("before") + table(rows, TABLE_CHANGE) + NEXT)).toEqual([
			{ kind: "insertion", pages: [0] },
			{ kind: "formatting", pages: [0] }
		])
	})

	it("lists the change of a table whose last rows the view hides", async () => {
		const row = `<w:tr>${cell(p("a"))}${cell(p("b"))}</w:tr>`
		const gone = (id: number): string => {
			const text = `<w:p><w:del w:id="${String(id + 1)}" ${BY}><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`

			return `<w:tr><w:trPr><w:del w:id="${String(id)}" ${BY}/></w:trPr>${cell(text)}${cell(text)}</w:tr>`
		}
		const formatting = [{ kind: "formatting", pages: [0] }]
		const inner = table(row + gone(20), TABLE_CHANGE.replace('w:id="5"', 'w:id="6"'))

		expect(await tableChanges(p("before") + table(row + gone(10) + gone(12), TABLE_CHANGE) + NEXT, RevisionView.Final)).toEqual(
			formatting
		)
		// At every level: the page ends with the last row of a nested table that is drawn.
		expect(
			await tableChanges(
				p("before") + table(`<w:tr>${cell(p("a"))}${cell(inner + p("end"))}</w:tr>${gone(30)}`, TABLE_CHANGE) + NEXT,
				RevisionView.Final
			)
		).toEqual([...formatting, ...formatting])
		// A hidden row (w:hidden) is not drawn either.
		expect(
			await tableChanges(
				p("before") + table(`${row}<w:tr><w:trPr><w:hidden/></w:trPr>${cell(p("a"))}${cell(p("b"))}</w:tr>`, TABLE_CHANGE) + NEXT
			)
		).toEqual(formatting)
	})
})

describe("dates shown", () => {
	const DATED = buildDocx({
		body:
			'<w:p><w:commentRangeStart w:id="1"/><w:ins w:id="10" w:author="Bob" w:date="2026-03-04T16:00:00Z"><w:r><w:t>Inserted</w:t></w:r></w:ins>' +
			'<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>' +
			'<w:p><w:ins w:id="11" w:author="Cy" w:date="2026-03-04"><w:r><w:t>By day</w:t></w:r></w:ins></w:p>',
		comments: `<w:comment w:id="1" w:author="Bo" w:date="2026-03-04T01:30:00Z">${p("First")}</w:comment>`
	})
	// The day a reader of the string shows.
	const day = (date: string): string => {
		const shown = new Date(date)

		return `${String(shown.getFullYear())}-${String(shown.getMonth() + 1)}-${String(shown.getDate())}`
	}

	it.each(["Asia/Tokyo", "America/New_York", "UTC"])("are those the document names, whatever the zone (%s)", async zone => {
		vi.stubEnv("TZ", zone)

		const { editor } = await open(DATED)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const data = new EditAnnotations(editor).read(allPages(editor))
		const viewer = await viewerAnnotations(DATED, RevisionView.Markup)

		for (const annotations of [data, viewer]) {
			expect(annotations.revisions.map(revision => day(revision.date))).toEqual(["2026-3-4", "2026-3-4"])
			expect(annotations.comments.map(comment => day(comment.date))).toEqual(["2026-3-4"])
		}

		// The store keeps what the file says: a save writes it back.
		expect(docxComments(editor).threads()[0]?.comment.date).toBe("2026-03-04T01:30:00Z")
	})

	it("keep the instant of a comment whose UTC time is known", () => {
		expect(commentDateOf({ date: "2026-03-04T16:00:00Z", dateUtc: "2026-03-04T07:00:00Z" })).toBe("2026-03-04T07:00:00Z")
		expect(commentDateOf({ date: "2026-03-04T16:00:00Z", dateUtc: undefined })).toBe("2026-03-04T16:00:00")
		expect(commentDateOf({ date: "2026-03-04", dateUtc: undefined })).toBe("2026-03-04T00:00:00")
		expect(commentDateOf({ date: "someday", dateUtc: undefined })).toBe("")
		expect(commentDateOf({ date: undefined, dateUtc: undefined })).toBe("")
	})
})

describe("live annotations performance", () => {
	it("adds less than a millisecond per keystroke on 300 pages with 200 comments", { timeout: 300_000 }, async () => {
		const { editor } = await open(new Uint8Array(readFileSync(LARGE)))

		await settleAll(editor)
		expect(editor.pageCount).toBeGreaterThanOrEqual(150)

		// 200 comments spread over the document, each on a word.
		for (let k = 0; k < 200; k++) {
			const doc = editor.session.state.doc
			const blocks: number[] = []

			doc.descendants((node, pos) => {
				if (node.isTextblock && node.textContent.length > 12) blocks.push(pos + 1)

				return !node.isTextblock
			})

			const start = blocks[Math.floor((k * blocks.length) / 200)] ?? 1

			select(editor, start, start + 5)
			expect(await editor.execute({ type: "comment.add", text: `Comment ${String(k)}` })).toBe(true)
		}

		await settleAll(editor)

		const annotations = new EditAnnotations(editor)
		const middle = Math.floor(editor.pageCount / 2)
		const mounted = [middle - 1, middle, middle + 1]

		expect(annotations.read(allPages(editor)).comments).toHaveLength(200)

		// Keystrokes on the middle page, laid out as the view lays them out (the pages in view), each followed
		// by what the view reads once per burst.
		const range = editor.body.geometry.pageRange(middle)

		expect(range).toBeDefined()
		editor.setVisible(mounted[0] ?? 0, mounted[2] ?? 0)

		let target = range?.from ?? 1

		for (let $pos = editor.session.state.doc.resolve(target); !$pos.parent.inlineContent;)
			$pos = editor.session.state.doc.resolve(++target)

		select(editor, target)

		const reads: number[] = []

		for (let k = 0; k < 120; k++) {
			const session = editor.session

			session.dispatch(session.state.tr.insertText("a"))
			await Promise.resolve()
			await Promise.resolve()

			const start = cpuMs()
			const data = annotations.read(mounted)

			reads.push(cpuMs() - start)
			expect(data.comments).toHaveLength(200)
		}

		const sorted = reads.slice(20).sort((a, b) => a - b)
		const p95 = percentile(sorted, 0.95)

		process.stderr.write(`annotations read per keystroke: median ${percentile(sorted, 0.5).toFixed(3)} ms, p95 ${p95.toFixed(3)} ms\n`)
		expect(p95).toBeLessThan(budget(1))
		annotations.dispose()
	})
})

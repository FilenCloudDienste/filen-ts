import { TextSelection } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import { docxSchema } from "../core/docx/edit/index"
import type { PagedEditor } from "../core/docx/paged/index"
import type { DocxPdfDocument } from "../core/docx/pdf/types"
import { layoutDocument, type DocumentLayout } from "../core/docx/index"
import { bytesSource } from "../core/opc/index"
import type { DocxMarkupMode } from "../dom/docx/annotations"
import { inThreadEditingHost, type DocxEditingHost } from "../dom/docx/editing"
import type { DocxHost } from "../dom/docx/host"
import { docxPdfSnapshot, type DocxPdfLive } from "../dom/docx/pdfSnapshot"
import { buildDocx, NAMESPACES, p, type SyntheticDocx } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"
import { HmtxMeasurer, LAYOUT_DATE, loadDocx } from "./layoutFixtures"
import { pagedEditor, settleAll } from "./pagedFixtures"
import { encodePng } from "./pdfWriteFixtures"

// What an editor hands to the PDF export: every page as the document stands, whatever the pages on screen show, and
// nothing of the editor's own layout disturbed.

const macrotask = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface Opened {
	// What each look at the host's clock adds (ms; a slice is 8).
	readonly clock: { step: number }
	readonly editing: DocxEditingHost
	readonly session: ReturnType<DocxHost>
	readonly editor: PagedEditor
}

async function open(spec: SyntheticDocx, view: "final" | "markup" | "original" = "final", settled = true): Promise<Opened> {
	const clock = { step: 0.1 }
	let time = 0
	const editing = inThreadEditingHost(() => engineServices({ yield: macrotask, sliceMs: 8, now: () => (time += clock.step) }))
	const session = editing.host(bytesSource(buildDocx(spec)), () => undefined, { view })
	const editor = await editing.editor

	if (settled) {
		await editor.layout.done
		await editor.whenSettled()
		editor.setVisible(0, 0)
	}

	return { clock, editing, session, editor }
}

async function snapshot(opened: Opened, markup?: DocxMarkupMode): Promise<DocxPdfDocument> {
	const live = await opened.editing.pdfSource(undefined, markup)

	if (live === undefined) throw new Error("No PDF source")

	return docxPdfSnapshot(live, { title: "Report" })
}

function texts(document: DocxPdfDocument): string[] {
	return document.pages.map(page => page.sourceTexts.join("|"))
}

function type(editor: PagedEditor, text: string, at = 3): void {
	editor.body.session.dispatch(editor.body.session.state.tr.insertText(text, at))
}

function bold(editor: PagedEditor): void {
	const session = editor.body.session

	session.dispatch(session.state.tr.addMark(0, session.state.doc.content.size, docxSchema.marks.bold.create({ value: true })))
}

function weights(layout: DocxPdfLive["layout"]): { bold: number; plain: number } {
	const out = { bold: 0, plain: 0 }

	for (const page of layout.shownPages()) {
		for (let k = 0; k < page.text.fragmentCount; k++) {
			const style = layout.styles.get(page.text.fragmentInts[k * 5 + 2] ?? -1)

			if (style.font.weight >= 700) out.bold++
			else out.plain++
		}
	}

	return out
}

const field = (code: string): string => `<w:fldSimple w:instr=" ${code} "><w:r><w:t>1</w:t></w:r></w:fldSimple>`
const SECTION =
	'<w:sectPr><w:footerReference w:type="default" r:id="rId21"/><w:pgSz w:w="12240" w:h="15840"/>' +
	'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'

// 14 pages, each showing its number and the count.
const NUMBERED: SyntheticDocx = {
	body: Array.from({ length: 14 }, (_, k) => p(`text ${String(k)}`)).join(BREAK) + SECTION,
	footers: {
		rId21:
			`<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r>${field("PAGE")}` +
			`<w:r><w:t xml:space="preserve"> of </w:t></w:r>${field("NUMPAGES")}</w:p>`
	}
}

function numbered(document: DocxPdfDocument): boolean[] {
	return document.pages.map((page, k) => page.sourceTexts.includes(`Page ${String(k + 1)} of ${String(document.pages.length)}`))
}

function footerStory(editor: PagedEditor): number {
	return editor.edits.model.stories.findIndex(story => story?.kind === "footer")
}

const LONG = Array.from({ length: 600 }, (_, k) => p(`Paragraph ${String(k)} ${"lorem ipsum ".repeat(3)}`)).join("")
const INSERTED = '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins></w:p>'

const NORMAL: SyntheticDocx = {
	relationships: [{ id: "rId50", type: "styles", target: "styles.xml" }],
	parts: [
		{
			name: "word/styles.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
			data:
				`<w:styles ${NAMESPACES}><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
				"</w:styles>"
		}
	]
}

describe("the PDF source of an editor's own pages", () => {
	it.each([undefined, "simple"] as const)(
		"brings the pages out of view up to date after an edit changed the count (%s)",
		async markup => {
			const opened = await open(NUMBERED)
			const { editor, session } = opened

			// A page added at the start: the others keep their old numbers and count until they are shown.
			const state = editor.body.session.state

			editor.body.session.dispatch(state.tr.insert(0, state.doc.child(1)))
			await editor.whenSettled()
			expect(editor.layout.stale.size).toBeGreaterThan(0)

			const document = await snapshot(opened, markup)

			expect(document.pages).toHaveLength(15)
			expect(numbered(document)).toEqual(Array.from({ length: 15 }, () => true))
			// The editor shows them as they were read.
			expect(editor.pageInfo(5)).toBe(editor.layout.pages[5])
			session.close()
		}
	)

	it("shows an edited footer on every page, also when its height moves the body", async () => {
		const opened = await open(NUMBERED)
		const { editor, session } = opened
		const footer = editor.storySession(footerStory(editor))

		if (footer === undefined) throw new Error("No footer")

		footer.dispatch(footer.state.tr.insertText("New ", 1))
		await editor.whenSettled()
		expect(texts(await snapshot(opened)).filter(text => !text.includes("New Page"))).toEqual([])

		for (let k = 0; k < 12; k++) footer.dispatch(footer.state.tr.split(1))

		await editor.whenSettled()

		const live = await opened.editing.pdfSource()

		expect(live?.layout.stale.size).toBe(0)
		expect(texts(await snapshot(opened)).filter(text => !text.includes("New Page"))).toEqual([])
		session.close()
	})

	it("lays pages out again whose text shows their number", async () => {
		const opened = await open({
			body:
				Array.from(
					{ length: 14 },
					(_, k) => `<w:p><w:r><w:t xml:space="preserve">text ${String(k)} on </w:t></w:r>${field("PAGE")}</w:p>`
				).join(BREAK) + SECTION,
			footers: NUMBERED.footers ?? {}
		})
		const { editor, session } = opened
		const state = editor.body.session.state

		editor.body.session.dispatch(state.tr.insert(0, state.doc.child(1)))
		await editor.whenSettled()

		const document = await snapshot(opened)

		expect(numbered(document)).toEqual(Array.from({ length: 15 }, () => true))
		expect(
			texts(document)
				.slice(1)
				.filter((text, k) => !text.includes(`text ${String(k)} on ${String(k + 2)}`))
		).toEqual([])
		session.close()
	})

	it("is brought up to date again when an edit comes while it is read", async () => {
		const { editing, editor, session } = await open(NUMBERED)
		const live = await editing.pdfSource()
		let pauses = 0

		if (live === undefined) throw new Error("No PDF source")

		const document = await docxPdfSnapshot(live, {
			title: "Report",
			slicing: {
				sliceMs: 0,
				now: () => 0,
				pause: async () => {
					await macrotask()

					const state = editor.body.session.state

					if (pauses++ === 3) editor.body.session.dispatch(state.tr.insert(0, state.doc.child(1)))
				}
			}
		})

		expect(document.pages).toHaveLength(15)
		expect(numbered(document)).toEqual(Array.from({ length: 15 }, () => true))
		session.close()
	})

	it.each(["markup", "original"] as const)("never gives the pages of another view shown while they are read (%s)", async view => {
		const removed = '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>'
		const { editing, session } = await open({ body: removed + LONG })
		const live = await editing.pdfSource()
		let pauses = 0

		if (live === undefined) throw new Error("No PDF source")

		await expect(
			docxPdfSnapshot(live, {
				title: "Report",
				slicing: {
					sliceMs: 0,
					now: () => 0,
					pause: async () => {
						await macrotask()

						if (pauses++ === 3) editing.setView(view)
					}
				}
			}).then(texts)
		).rejects.toThrow("another view")

		// Asked for again, it is laid out apart.
		const again = await editing.pdfSource()

		expect(again?.layout.pages.some(page => page.sourceTexts.includes("removed"))).toBe(false)
		session.close()
	})

	it("is taken in the same turn, nothing laid out again, when the pages are up to date", async () => {
		const opened = await open(NUMBERED)
		const pages = [...opened.editor.layout.pages]
		let turned = false

		setTimeout(() => {
			turned = true
		}, 0)

		const live = await opened.editing.pdfSource()

		expect(turned).toBe(false)
		expect(live?.layout).toBe(opened.editor.layout)
		expect(opened.editor.layout.pages).toEqual(pages)
		opened.session.close()
	})
})

describe("the PDF source of a document still opening", () => {
	const REMOVED = '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>'
	const COMMENT =
		'<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="1"/>' +
		'<w:r><w:commentReference w:id="1"/></w:r></w:p>'
	const comments = '<w:comment w:id="1" w:author="Alice"><w:p><w:r><w:t>Of the file</w:t></w:r></w:p></w:comment>'
	// Opened with the markup shown until its pages came: `proved` ends the proof the editor waits for.
	const opening = async (): Promise<{
		readonly editing: DocxEditingHost
		readonly session: ReturnType<DocxHost>
		readonly proved: (error?: Error) => void
	}> => {
		const none = { check: () => undefined }
		let proved: (error?: Error) => void = () => undefined
		const later = new Promise<{ extra: typeof none; full: typeof none }>((resolve, reject) => {
			proved = error => (error === undefined ? resolve({ extra: none, full: none }) : reject(error))
		})
		const editing = inThreadEditingHost(() => engineServices({ yield: macrotask, sliceMs: 8 }), {
			proof: () => ({ first: none, later })
		})
		let shown: () => void = () => undefined
		const pages = new Promise<void>(resolve => {
			shown = resolve
		})
		const session = editing.host(
			bytesSource(buildDocx({ body: REMOVED + COMMENT + LONG, comments })),
			event => {
				if (event.type === "pages") shown()
			},
			{ view: "markup" }
		)

		await pages

		return { editing, session, proved: error => proved(error) }
	}

	it("has no removed text in the Final view, and the notes with the markup", async () => {
		const { editing, session, proved } = await opening()
		const sources = [editing.pdfSource(), editing.pdfSource(undefined, "all")]

		proved()

		const documents: DocxPdfDocument[] = []

		for (const source of sources) {
			const live = await source

			if (live === undefined) throw new Error("No PDF source")

			documents.push(await docxPdfSnapshot(live, { title: "Report" }))
		}

		expect(documents.map(document => texts(document)[0]?.includes("removed"))).toEqual([false, true])
		expect(documents.map(document => document.comments?.map(comment => comment.text))).toEqual([undefined, ["Of the file"]])
		session.close()
	})

	it("has none either when the editor could not open", async () => {
		const { editing, session, proved } = await opening()
		const exporting = editing.pdfSource()

		proved(new Error("Not proved"))
		await expect(editing.editor).rejects.toThrow("Not proved")

		for (const live of [await exporting, await editing.pdfSource()]) {
			if (live === undefined) throw new Error("No PDF source")

			const document = await docxPdfSnapshot(live, { title: "Report" })

			expect(document.pages.length).toBeGreaterThan(10)
			expect(texts(document)[0]).not.toContain("removed")
		}

		session.close()
	})

	it("ends with an abort when cancelled, and is undefined once closed", async () => {
		const { editing, session } = await opening()
		const signal = { aborted: false }
		const cancelled = editing.pdfSource(signal)
		const closed = editing.pdfSource()

		signal.aborted = true
		await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
		session.close()
		expect(await closed).toBeUndefined()
	})
})

describe("the PDF source laid out apart from an editor's pages", () => {
	it("draws its equations at the size it laid them out in, and leaves the pages theirs", async () => {
		const equation =
			'<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath></w:p>'
		const opened = await open({ ...NORMAL, body: INSERTED + equation + LONG + equation }, "markup")
		const { editor, session } = opened
		// Each equation's font size, and the width of its box as a share of it.
		const equations = (document: DocxPdfDocument): (readonly [size: number, share: string])[] =>
			document.pages.flatMap(page =>
				Array.from({ length: page.objectCount }, (_, k) => {
					const object = document.objects.get(page.objectInts[(k * page.objectInts.length) / page.objectCount] ?? -1)
					const size = object?.kind === "math" ? object.fontSize : 0

					return [
						size,
						((page.objectFloats[(k * page.objectFloats.length) / page.objectCount + 2] ?? 0) / size).toFixed(3)
					] as const
				})
			)
		const [first] = equations(await snapshot(opened, "all"))

		if (first === undefined) throw new Error("No equation")

		expect(await editor.execute({ type: "style.modify", styleId: "Normal", definition: { size: 40 } })).toBe(true)
		await editor.whenSettled()

		const apart = equations(await snapshot(opened))
		const shown = equations(await snapshot(opened, "all"))

		expect(apart[0]?.[0]).toBeGreaterThan(first[0])
		expect([...apart, ...shown].map(([, share]) => share)).toEqual([first[1], first[1], first[1], first[1]])
		session.close()
	})

	it("holds formatting of the whole document applied just before", async () => {
		const opened = await open({ body: INSERTED + LONG }, "markup")

		bold(opened.editor)
		expect(opened.editor.edits.pending()).toBe(true)

		const live = await opened.editing.pdfSource()

		if (live === undefined) throw new Error("No PDF source")

		expect(live.layout).not.toBe(opened.editor.layout)
		expect(weights(live.layout).plain).toBe(0)
		opened.session.close()
	})

	it("keeps the styles it began with when one changes meanwhile", async () => {
		const { editing, editor, session } = await open({ ...NORMAL, body: INSERTED + LONG }, "markup")
		const exporting = editing.pdfSource()

		for (let turn = 0; turn < 4; turn++) await macrotask()

		expect(await editor.execute({ type: "style.modify", styleId: "Normal", definition: { bold: true } })).toBe(true)

		const live = await exporting

		if (live === undefined) throw new Error("No PDF source")

		expect(live.layout).not.toBe(editor.layout)
		expect(weights(live.layout).bold).toBe(0)
		expect(live.resolver.run(live.resolver.paragraph({}), {}).bold).toBe(false)
		await editor.whenSettled()
		expect(weights(editor.layout).plain).toBe(0)
		session.close()
	})

	it("leaves to the editor's layout the blocks an edit left for it, merges and parts to release", async () => {
		const bytes = buildDocx({ body: LONG })
		const { editor, context } = await pagedEditor(bytes, 0)
		const { fonts } = await loadDocx(bytes)
		const edits = editor.edits
		const apart = async (): Promise<DocumentLayout> => {
			const frozen = edits.frozen()
			const layout = layoutDocument(frozen.model, context.resolver, fonts, new HmtxMeasurer(), {
				store: context.store,
				sliceMs: Infinity,
				date: LAYOUT_DATE,
				edits: frozen.edits
			})

			await layout.done

			return layout
		}

		await settleAll(editor)
		edits.compaction = { parts: 1, minimum: 1, quietMs: 0, cap: 1 }
		bold(editor)
		// The editor's slices wait.
		editor.suspend()

		const taken = [vi.spyOn(edits, "compact"), vi.spyOn(edits, "compacted")]

		expect(edits.pending()).toBe(true)
		expect(weights(await apart()).plain).toBeGreaterThan(0)
		expect(edits.pending()).toBe(true)

		for (const spy of taken) expect(spy).not.toHaveBeenCalled()

		editor.resume()
		await settleAll(editor)
		expect(weights(editor.layout).plain).toBe(0)
		expect(weights(await apart()).plain).toBe(0)
		editor.dispose()
	})
})

describe("the PDF source of an editor whose pages rest", () => {
	it.each([
		["settled, then suspended", true],
		["suspended as it opens", false]
	] as const)("has the text typed meanwhile (%s)", async (_, settled) => {
		for (const markup of [undefined, "simple", "all"] as const) {
			const opened = await open({ body: LONG }, markup === "all" ? "markup" : "final", settled)
			const { editor, session } = opened

			editor.suspend()
			type(editor, "Typed on a phone ")

			const document = await snapshot(opened, markup)

			expect(texts(document)[0]).toContain("Typed on a phone")
			expect(document.pages.length).toBeGreaterThan(10)
			// The export neither resumes the pages nor keeps the resume from laying the edit out.
			expect(editor.suspended).toBe(true)
			editor.resume()
			await editor.whenSettled()
			expect(editor.layout.pages[0]?.sourceTexts.join("|")).toContain("Typed on a phone")
			session.close()
		}
	})

	it("shows the revision view asked for, with the tracked changes Show Markup marks", async () => {
		const body =
			'<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:del w:id="1" w:author="A"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>' +
			p("Second")
		const opened = await open({ body }, "markup")

		opened.editor.suspend()
		type(opened.editor, "x")

		expect(texts(await snapshot(opened, "all"))[0]).toContain("removed")
		expect(texts(await snapshot(opened))[0]).not.toContain("removed")
		opened.session.close()
	})

	it("holds formatting of the whole document, which the resume then lays out too", async () => {
		const opened = await open({ body: LONG })
		const { editor, editing, session } = opened

		editor.suspend()
		bold(editor)

		const live = await editing.pdfSource()

		if (live === undefined) throw new Error("No PDF source")

		expect(weights(live.layout).plain).toBe(0)
		expect(live.layout).not.toBe(editor.layout)
		editor.resume()
		await editor.whenSettled()
		expect(weights(editor.layout).plain).toBe(0)
		session.close()
	})

	it("holds formatting the pages were being laid out for when they came to rest", async () => {
		const { clock, editor, editing, session } = await open({ body: LONG })

		const fresh = texts(await snapshot({ clock, editor, editing, session }))

		// Merges are due at every step.
		editor.edits.compaction = { parts: 2, minimum: 2, quietMs: 0, cap: 2 }
		clock.step = 8
		bold(editor)

		// Some of the blocks are written.
		for (let turn = 0; turn < 40; turn++) await macrotask()

		clock.step = 0.1
		editor.suspend()
		expect(editor.edits.pending()).toBe(true)

		const live = await editing.pdfSource()

		if (live === undefined) throw new Error("No PDF source")

		expect(weights(live.layout).plain).toBe(0)
		editor.resume()
		await editor.whenSettled()
		expect(weights(editor.layout).plain).toBe(0)
		expect(texts(await snapshot({ clock, editor, editing, session }))).toEqual(fresh)
		session.close()
	})

	it("places notes and change bars where its own pages have them, those added meanwhile included", async () => {
		const opened = await open({
			body:
				p("First") +
				'<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="1"/>' +
				'<w:r><w:commentReference w:id="1"/></w:r></w:p>' +
				INSERTED,
			comments: '<w:comment w:id="1" w:author="Alice"><w:p><w:r><w:t>Of the file</w:t></w:r></w:p></w:comment>'
		})
		const { editor, session } = opened
		const body = editor.body.session

		body.context.identity.author = "Bob"
		editor.suspend()
		body.dispatch(body.state.tr.setSelection(TextSelection.create(body.state.doc, 1, 4)))
		expect(await editor.execute({ type: "comment.add", text: "Of the session" })).toBe(true)

		// A page's worth of lines before everything commented and changed.
		type(editor, "lorem ipsum dolor sit amet ".repeat(400), 1)

		const document = await snapshot(opened, "simple")

		expect(document.pages.length).toBeGreaterThan(2)

		const last = document.pages.length - 1
		const notes = new Map(document.comments?.map(comment => [comment.text, comment.page]))

		expect([...notes.keys()].sort()).toEqual(["Of the file", "Of the session"])
		expect(notes.get("Of the file")).toBe(last)
		expect(notes.get("Of the session")).toBe(last)
		expect(document.pages[last]?.changeBars?.length).toBeGreaterThan(0)
		expect(document.pages[0]?.changeBars).toBeUndefined()
		// As they are once the pages lay the edits out themselves.
		editor.resume()
		await editor.whenSettled()

		const shown = await snapshot(opened, "simple")

		expect(document.comments).toEqual(shown.comments)
		expect(document.pages.map(page => page.changeBars)).toEqual(shown.pages.map(page => page.changeBars))

		// Typed and deleted while the pages are read.
		editor.suspend()
		type(editor, "x")

		for (const edit of [
			() => type(editor, "more text"),
			() => body.dispatch(body.state.tr.delete(1, body.state.doc.child(0).nodeSize - 1))
		]) {
			const live = await opened.editing.pdfSource(undefined, "simple")

			if (live === undefined) throw new Error("No PDF source")

			edit()
			expect((await docxPdfSnapshot(live, { title: "Report" })).comments?.map(comment => comment.text)).toContain("Of the file")
		}

		session.close()
	})

	it.each([
		["while the pages are laid out", true],
		["while they are read", false]
	] as const)("keeps its notes and bars when another view is shown or the pages resume (%s)", async (_, early) => {
		const commented = Array.from(
			{ length: 20 },
			(_, k) =>
				`<w:p><w:commentRangeStart w:id="${String(k)}"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="${String(k)}"/>` +
				`<w:r><w:commentReference w:id="${String(k)}"/></w:r></w:p>`
		).join("")
		const comments = Array.from(
			{ length: 20 },
			(_, k) => `<w:comment w:id="${String(k)}" w:author="A"><w:p><w:r><w:t>note</w:t></w:r></w:p></w:comment>`
		).join("")
		const spec = { body: commented + INSERTED + LONG, comments }

		for (const change of [
			(opened: Opened) => void opened.editing.setView("original"),
			(opened: Opened) => {
				opened.editing.setView("markup")
				opened.editing.setView("final")
			},
			(opened: Opened) => {
				opened.editor.resume()
				type(opened.editor, "y")
			}
		]) {
			const opened = await open(spec)
			const { editor, editing, session } = opened
			const body = editor.body.session

			editor.suspend()

			// Each commented paragraph is laid out from an overlay part.
			for (let k = 0; k < 20; k++) {
				let at = 1

				for (let i = 0; i < k; i++) at += body.state.doc.child(i).nodeSize

				type(editor, "E", at)
			}

			const exporting = editing.pdfSource(undefined, "simple")

			if (early) {
				for (let turn = 0; turn < 2; turn++) await macrotask()

				change(opened)
			}

			const live = await exporting
			let pauses = 0

			if (live === undefined) throw new Error("No PDF source")

			const document = await docxPdfSnapshot(live, {
				title: "Report",
				slicing: {
					sliceMs: 0,
					now: () => 0,
					pause: async () => {
						await macrotask()

						if (!early && pauses++ === 3) change(opened)
					}
				}
			})

			expect(document.comments).toHaveLength(20)
			expect(document.pages[0]?.changeBars?.length).toBeGreaterThan(0)
			session.close()
		}
	})

	it("has each note where its text is, edited while the pages are laid out apart", async () => {
		const commented = Array.from(
			{ length: 20 },
			(_, k) =>
				p(`Before ${String(k)} ${"lorem ipsum ".repeat(30)}`) +
				`<w:p><w:commentRangeStart w:id="${String(k)}"/><w:r><w:t>Commented ${String(k)}.</w:t></w:r><w:commentRangeEnd w:id="${String(k)}"/>` +
				`<w:r><w:commentReference w:id="${String(k)}"/></w:r></w:p>`
		).join("")
		const comments = Array.from(
			{ length: 20 },
			(_, k) => `<w:comment w:id="${String(k)}" w:author="A"><w:p><w:r><w:t>note ${String(k)}</w:t></w:r></w:p></w:comment>`
		).join("")
		const spec = { body: commented + INSERTED + LONG, comments }
		const commentedAt = (editor: PagedEditor, k: number): number => {
			const doc = editor.body.session.state.doc
			let at = 1

			for (let i = 0; i < 2 * k + 1; i++) at += doc.child(i).nodeSize

			return at
		}

		for (const during of [
			// A page's worth of lines before them all.
			({ editor }: Opened, turn: number) => {
				if (turn === 2) type(editor, "dolor sit amet ".repeat(400), 1)
			},
			// In each of them, then another export: the layout views take the edits.
			({ editor, editing }: Opened, turn: number) => {
				if (turn !== 2) return

				for (let k = 0; k < 20; k++) type(editor, "E", commentedAt(editor, k))

				const signal = { aborted: false }

				void editing.pdfSource(signal, "simple").catch(() => undefined)
				signal.aborted = true
			},
			// Without a pause.
			({ editor }: Opened) => type(editor, "typed ", 1)
		]) {
			const opened = await open(spec)

			opened.editor.suspend()
			type(opened.editor, "x")

			let live: DocxPdfLive | undefined
			const exporting = opened.editing.pdfSource(undefined, "simple").then(source => (live = source))

			for (let turn = 0; live === undefined && turn < 5_000; turn++) {
				await macrotask()

				if (live === undefined) during(opened, turn)
			}

			await exporting

			if (live === undefined) throw new Error("No PDF source")

			const document = await docxPdfSnapshot(live, { title: "Report" })
			const pageOf = (text: string): number =>
				document.pages.findIndex(page => page.sourceTexts.some(source => source.includes(text)))

			expect(document.comments).toHaveLength(20)

			for (const comment of document.comments ?? [])
				expect(comment.page, comment.text).toBe(pageOf(`ommented ${comment.text.replace("note ", "")}.`))

			opened.session.close()
		}
	})

	it.each(["resting", "laid out"] as const)("ends with an abort when cancelled (%s)", async state => {
		const { editing, editor, session } = await open({ body: LONG }, "markup", state === "resting")
		const signal = { aborted: false }

		if (state === "resting") {
			editor.suspend()
			type(editor, "x")
		}

		const exporting = editing.pdfSource(signal)

		await macrotask()
		signal.aborted = true
		await expect(exporting).rejects.toMatchObject({ name: "AbortError" })
		session.close()
	})

	it("is undefined once the document closes under it", async () => {
		const { editing, editor, session } = await open({ body: LONG }, "markup")

		bold(editor)

		const exporting = editing.pdfSource()

		await macrotask()
		session.close()
		expect(await exporting).toBeUndefined()
	})
})

describe("the pictures of an editor's PDF source", () => {
	const PICTURE = "http://schemas.openxmlformats.org/drawingml/2006/picture"
	const NAMES = ["A", "B", "C"]
	const size = (name: string): number => 50 * (NAMES.indexOf(name) + 1)
	const picture = (name: string): string => {
		const extent = `cx="${String(size(name) * 9525)}" cy="${String(size(name) * 9525)}"`

		return (
			`<w:r><w:drawing><wp:inline><wp:extent ${extent}/><wp:docPr id="${String(size(name))}" name="${name}"/><a:graphic>` +
			`<a:graphicData uri="${PICTURE}"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
			`<pic:blipFill><a:blip r:embed="r${name}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm>` +
			`<a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic>` +
			"</wp:inline></w:drawing></w:r>"
		)
	}
	const tracked = (kind: "ins" | "del", run: string): string => `<w:${kind} w:id="9" w:author="A">${run}</w:${kind}>`
	const pictured = (runs: readonly string[]): SyntheticDocx => ({
		body: runs.map(run => `<w:p>${run}</w:p>`).join(""),
		relationships: NAMES.map(name => ({ id: `r${name}`, type: "image", target: `media/${name}.png` })),
		parts: NAMES.map((name, k) => ({
			name: `word/media/${name}.png`,
			data: encodePng({ width: 2, height: 2, colorType: 2, pixel: () => [k * 50, 0, 0] })
		}))
	})
	// Each object's box width with the picture drawn in it.
	const drawn = (document: DocxPdfDocument): (string | undefined)[] =>
		document.pages.flatMap(page =>
			Array.from({ length: page.objectCount }, (_, k) => {
				const object = document.objects.get(page.objectInts[(k * page.objectInts.length) / page.objectCount] ?? -1)
				const width = page.objectFloats[(k * page.objectFloats.length) / page.objectCount + 2] ?? 0
				const part = object?.kind === "drawing" ? object.drawing.images[0]?.partName : object?.kind

				return `${String(Math.round(width))} ${String(part)}`
			})
		)
	const expected = (names: readonly string[]): string[] => names.map(name => `${String(size(name))} word/media/${name}.png`)

	it("are the Final view's when the pages show the markup or the original", async () => {
		for (const view of ["markup", "original"] as const) {
			const deleted = await open(pictured([tracked("del", picture("A")), picture("B"), picture("C")]), view)

			expect(drawn(await snapshot(deleted))).toEqual(expected(["B", "C"]))
			deleted.session.close()

			const inserted = await open(pictured([tracked("ins", picture("A")), picture("B"), picture("C")]), view)

			expect(drawn(await snapshot(inserted))).toEqual(expected(["A", "B", "C"]))
			inserted.session.close()
		}
	})

	it("leave out one deleted in the session before the pages showed the markup", async () => {
		const opened = await open(pictured(NAMES.map(picture)))
		const body = opened.editor.body.session

		body.dispatch(body.state.tr.delete(0, body.state.doc.child(0).nodeSize))
		opened.editing.setView("markup")
		await opened.editor.whenSettled()

		expect(drawn(await snapshot(opened))).toEqual(expected(["B", "C"]))
		opened.session.close()
	})
})

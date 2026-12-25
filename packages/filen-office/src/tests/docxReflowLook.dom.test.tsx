// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxReflow } from "@filen/office/react/docx/editor"
import { RevisionView } from "../core/docx/model/kinds"
import { runResets } from "../core/docx/reflow/css"
import type { DocxEditorMark } from "../react/docx/edit/surface"
import { ReflowView } from "../react/docx/reflow/view"
import { NUMBERING_PART } from "./docxEditFixtures"
import { emptyDocxDocument } from "./docxDocumentStubs.dom"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { SHADOW } from "./docxTextEffectsFixtures"
import { pagedEditor } from "./pagedDomFixtures"

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

// The look Mobile view draws text in: runs that switch off what their paragraph's style gives, looks kept per node
// while the styles and faces they were made from stand, and the document's page colour.

const NUMBERING =
	'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>' +
	'<w:rPr><w:b w:val="0"/><w:color w:val="auto"/></w:rPr></w:lvl></w:abstractNum>' +
	'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
const NUMBERED = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'

function styled(rPr: string, body: string, stories: { readonly footnotes?: string; readonly comments?: string } = {}): Uint8Array {
	return buildDocx({
		body,
		...stories,
		parts: [
			{
				name: "word/styles.xml",
				contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
				data:
					'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">' +
					'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
					`<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:rPr>${rPr}</w:rPr></w:style></w:styles>`
			},
			NUMBERING_PART(NUMBERING)
		],
		relationships: [
			{ id: "rIdStyles", type: "styles", target: "styles.xml" },
			{ id: "rIdNumbering", type: "numbering", target: "numbering.xml" }
		]
	})
}

function run(text: string, rPr = ""): string {
	return `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`
}

function heading(content: string, pPr = ""): string {
	return `<w:p><w:pPr><w:pStyle w:val="Heading1"/>${pPr}</w:pPr>${content}</w:p>`
}

// Automatic text in a coloured paragraph: in a tracked change's colour, else in the one over the fill behind it (happy-dom
// does not resolve the variables).
const AUTOMATIC = /^(?!.*(?:^|; ?)color: ?#).*(?:^|; ?)color: ?var\(--fo-reflow-change, ?var\(--fo-reflow-over,/

const GRADIENT =
	'<w14:textFill><w14:gradFill><w14:gsLst><w14:gs w14:pos="0"><w14:srgbClr w14:val="FF0000"/></w14:gs><w14:gs w14:pos="100000"><w14:srgbClr w14:val="0000FF"/></w14:gs></w14:gsLst><w14:lin w14:ang="0" w14:scaled="0"/></w14:gradFill></w14:textFill>'

let scroller: HTMLDivElement
let views: ReflowView[]

function open(editor: PagedEditor, marks: readonly DocxEditorMark[] = []): ReflowView {
	const view = new ReflowView(editor, scroller, {
		label: "Document",
		readOnly: false,
		apple: false,
		onFind: undefined,
		marks,
		interactions: undefined,
		document: emptyDocxDocument()
	})

	views.push(view)

	return view
}

// The innermost element drawing exactly `text`.
function drawn(text: string): HTMLElement {
	const at = [...scroller.querySelectorAll<HTMLElement>("span, p")].findLast(element => element.textContent === text)

	if (at === undefined) throw new Error(`no ${text}`)

	return at
}

// The elements around `text`, from its innermost, within its paragraph.
function around(text: string): HTMLElement[] {
	const elements: HTMLElement[] = []
	const inner = [...scroller.querySelectorAll<HTMLElement>("span")].findLast(element => element.textContent.trim() === text.trim())

	if (inner === undefined) throw new Error(`no ${text}`)

	for (let at: HTMLElement | null = inner; at !== null && at.localName !== "p"; at = at.parentElement) elements.push(at)

	return elements
}

// The look a run's elements draw together.
function lookOf(text: string): string {
	return around(text)
		.map(element => element.getAttribute("style") ?? "")
		.join("; ")
}

function paragraphStyleOf(index: number): string {
	return scroller.querySelectorAll(".fo-docx-reflow-p")[index]?.getAttribute("style") ?? ""
}

function stylesheet(): HTMLStyleElement {
	const sheet = document.createElement("style")

	sheet.textContent = readFileSync(join(import.meta.dirname, "..", "css", "docx-reflow.css"), "utf8")
	document.head.append(sheet)

	return sheet
}

beforeEach(() => {
	scroller = document.createElement("div")
	scroller.className = "fo-docx-reflow"
	document.body.appendChild(scroller)
	views = []
})

afterEach(() => {
	for (const view of views) view.destroy()

	scroller.remove()
})

describe("formatting a run switches off", () => {
	it("draws none of the inherited look its paragraph's style gives", async () => {
		const { editor } = await pagedEditor(
			styled(
				'<w:b/><w:i/><w:caps/><w:color w:val="0000FF"/><w:spacing w:val="40"/><w:shadow/><w:outline/><w:em w:val="dot"/>',
				heading(
					run("on ") +
						run(
							"off",
							'<w:b w:val="0"/><w:i w:val="0"/><w:caps w:val="0"/><w:color w:val="auto"/><w:spacing w:val="0"/><w:shadow w:val="0"/><w:outline w:val="0"/><w:em w:val="none"/>'
						) +
						run(" part", '<w:i w:val="0"/>')
				)
			)
		)
		const sheet = stylesheet()

		try {
			open(editor)

			const off = getComputedStyle(drawn("off"))

			expect([off.fontWeight, off.fontStyle, off.textTransform, off.textShadow]).toEqual(["400", "normal", "none", "none"])

			const style = drawn("off").getAttribute("style") ?? ""

			expect(style).toMatch(/text-emphasis: ?none/)
			expect(style).toMatch(AUTOMATIC)

			// Declarations happy-dom does not keep.
			const { formats, state } = editor.body.session
			const paragraph = state.doc.child(0)
			const format = formats.paragraph(paragraph)
			const resets = runResets(formats.styleRun(format, []), formats.resolvedRun(format, paragraph.child(1).marks)).split("; ")

			expect(resets).toEqual(
				expect.arrayContaining([
					"letter-spacing: normal",
					"-webkit-text-fill-color: currentcolor",
					"-webkit-text-stroke: 0 currentcolor"
				])
			)

			const part = getComputedStyle(drawn(" part"))

			expect([part.fontWeight, part.fontStyle, part.textTransform, part.color]).toEqual(["700", "normal", "uppercase", "#0000FF"])
			// What all of it can undo stays the paragraph's: its plain text needs nothing of its own.
			expect(paragraphStyleOf(0)).toContain("font-weight: 700")
			expect(scroller.querySelectorAll(".fo-docx-reflow-p span[style]")).toHaveLength(2)
		} finally {
			sheet.remove()
		}
	})

	it("shows bold and underline switched off by command, the rest of the paragraph as it was", async () => {
		const { editor } = await pagedEditor(styled('<w:b/><w:u w:val="single"/>', heading(run("Plain word here"))))

		editor.suspend()
		open(editor)

		const session = editor.body.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 7, 11)))

		for (const type of ["format.bold", "format.underline"] as const) {
			await act(async () => {
				await editor.execute({ type } as DocxEditorCommand)
			})
		}

		expect(getComputedStyle(drawn("word")).fontWeight).toBe("400")
		expect(lookOf("word")).not.toContain("underline")
		expect(paragraphStyleOf(0)).not.toContain("text-decoration")

		for (const text of ["Plain ", " here"]) expect(lookOf(text)).toContain("text-decoration-line: underline")
	})

	it("leaves to the runs what a run inside could not undo", async () => {
		const { editor } = await pagedEditor(
			styled(
				'<w:b/><w:strike/><w:highlight w:val="yellow"/><w:bdr w:val="single" w:sz="4" w:color="FF0000"/><w:vertAlign w:val="superscript"/>',
				heading(
					'<w:bookmarkStart w:id="1" w:name="x"/>' +
						run("on") +
						'<w:bookmarkEnd w:id="1"/>' +
						run("off", '<w:strike w:val="0"/><w:highlight w:val="none"/><w:bdr w:val="nil"/><w:vertAlign w:val="baseline"/>')
				)
			)
		)

		open(editor)

		const own = /text-decoration|background|border|vertical-align/

		expect(paragraphStyleOf(0)).not.toMatch(own)
		expect(paragraphStyleOf(0)).toContain("font-weight: 700")
		expect(lookOf("off")).not.toMatch(own)

		for (const value of ["line-through", "background-color: #FFFF00", "border: 1px solid #FF0000", "vertical-align: super"])
			expect(lookOf("on")).toContain(value)

		// What shows no text gets no box.
		expect([...scroller.querySelectorAll(".fo-docx-reflow-empty")].map(empty => empty.getAttribute("style"))).toEqual([null, null])
	})

	it("shows text that is not hidden in a paragraph whose style hides it, and nothing of one all hidden", async () => {
		const { editor } = await pagedEditor(
			styled("<w:vanish/>", heading(run("gone") + run("shown", '<w:vanish w:val="0"/>')) + heading(run("all gone")) + heading(""))
		)
		const sheet = stylesheet()

		try {
			open(editor)

			const [mixed, hidden, empty] = [...scroller.querySelectorAll<HTMLElement>(".fo-docx-reflow-p")]

			expect(paragraphStyleOf(0)).not.toContain("display")
			expect(lookOf("gone")).toContain("display: var(--fo-reflow-hidden, none)")
			expect(lookOf("shown")).not.toContain("display")
			expect([mixed, hidden].map(element => element !== undefined && getComputedStyle(element).display)).toEqual([
				"flow-root",
				"none"
			])
			expect(empty?.hasAttribute("data-fo-hidden")).toBe(true)

			// Formatting marks show hidden text, its paragraph still a block.
			scroller.dataset["foMarks"] = ""
			expect(empty !== undefined && getComputedStyle(empty).display).toBe("flow-root")
		} finally {
			sheet.remove()
		}
	})

	it("gives every run its own look where the style's shadow is drawn by a filter", async () => {
		const { editor } = await pagedEditor(
			styled(
				`<w:u w:val="single"/>${SHADOW}<w14:textFill><w14:noFill/></w14:textFill>`,
				heading(run("on") + run("off", '<w:u w:val="none"/>'))
			)
		)

		open(editor)
		expect(paragraphStyleOf(0)).not.toMatch(/filter|text-decoration/)
		expect(lookOf("on")).toMatch(/underline.*drop-shadow/)
		expect(lookOf("off")).toContain("drop-shadow")
		expect(lookOf("off")).not.toContain("underline")
	})

	it("draws a list marker without what its level switches off", async () => {
		const { editor } = await pagedEditor(styled('<w:b/><w:i/><w:color w:val="0000FF"/>', heading(run("item"), NUMBERED)))
		const sheet = stylesheet()

		try {
			open(editor)

			const marker = scroller.querySelector(".fo-docx-reflow-marker")

			if (marker === null) throw new Error("no marker")

			const look = getComputedStyle(marker)

			expect(marker.textContent).toBe("1.")
			expect([look.fontWeight, look.fontStyle]).toEqual(["400", "italic"])
			expect(marker.getAttribute("style")).toMatch(AUTOMATIC)
		} finally {
			sheet.remove()
		}
	})

	it("draws a field's code in the look its style gives, and nothing of the field's characters while its result shows", async () => {
		const { editor } = await pagedEditor(
			styled(
				`<w:u w:val="single"/><w:bdr w:val="single" w:sz="4" w:color="FF0000"/>${GRADIENT}`,
				heading(
					'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC </w:instrText></w:r>' +
						`<w:r><w:fldChar w:fldCharType="separate"/></w:r>${run("One")}`
				) + heading(`${run("Two")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`)
			)
		)
		const sheet = stylesheet()

		try {
			open(editor)

			const characters = (): HTMLElement[] => [...scroller.querySelectorAll<HTMLElement>(".fo-docx-reflow-field-char")]

			expect(characters()).toHaveLength(4)
			expect(characters().filter(element => getComputedStyle(element).borderTopStyle === "solid")).toHaveLength(0)

			act(() => editor.setFieldCodes(true))

			const codes = characters().filter(element => element.dataset["foCode"] !== undefined)

			expect(codes.map(element => element.dataset["foCode"]).join("")).toBe("{ TOC }")

			// The paragraph's element fills its text with nothing: each code paints its own.
			for (const element of codes) {
				expect(element.getAttribute("style")).toContain("background-image: linear-gradient")
				expect(element.getAttribute("style")).toContain("text-decoration-line: underline")
				expect(getComputedStyle(element).borderTopStyle).toBe("solid")
			}
		} finally {
			sheet.remove()
		}
	})

	it("adds nothing to runs whose paragraph gives no look to switch off", async () => {
		const { editor } = await pagedEditor(styled("", heading(run("plain ") + run("bold", "<w:b/>"))))

		open(editor)
		expect(scroller.querySelectorAll(".fo-docx-reflow-p span[style]")).toHaveLength(1)
		expect(drawn("bold").getAttribute("style")).not.toMatch(/400|normal|none|inherit/)
	})
})

describe("what is marked in text that draws its style's lines and background", () => {
	const depth = (elements: readonly HTMLElement[], selector: string): number => elements.findIndex(element => element.matches(selector))
	const SHADED = '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>'

	it.each([
		["shading", SHADED, "background-color"],
		["a gradient", GRADIENT, "background-image"]
	])("shows find results, commented text and misspelt words over %s, wherever they meet", async (_name, rPr, background) => {
		// "one two three four": 1-4, 5-8, 9-14, 15-19.
		const { editor } = await pagedEditor(
			styled(
				rPr,
				heading(
					'<w:commentRangeStart w:id="7"/>' +
						run("one two ") +
						'<w:commentRangeEnd w:id="7"/>' +
						run("three four", "<w:b/>") +
						'<w:r><w:commentReference w:id="7"/></w:r>'
				),
				{ comments: '<w:comment w:id="7" w:author="Ann"><w:p><w:r><w:t>Look</w:t></w:r></w:p></w:comment>' }
			)
		)
		const text = editor.body.session.state.doc.textContent
		const at = (word: string): number => {
			let found = -1

			editor.body.session.state.doc.descendants((node, pos) => {
				if (node.isText && (node.text ?? "").includes(word)) found = pos + (node.text ?? "").indexOf(word)
			})

			return found
		}
		const mark = (word: string, kind: string): DocxEditorMark => ({ from: at(word), to: at(word) + word.length, kind })
		const own = `[style*="${background}"]`

		expect(text).toContain("one two three four")

		const view = open(editor, [mark("two", "spelling"), mark("three", "spelling"), mark("three", "find-active"), mark("four", "find")])

		for (const shown of [false, true]) {
			// The formatting marks on each space cut the text into pieces of their own.
			act(() => editor.setFormattingMarks(shown))

			for (const [word, selector] of [
				["one", ".fo-docx-reflow-comment"],
				["two", ".fo-docx-reflow-comment"],
				["three", ".fo-docx-reflow-find-active"],
				["four", ".fo-docx-reflow-find"]
			] as const) {
				const elements = around(word)

				const mark = depth(elements, selector)

				// Painted later than the run's background: a shadow on or in the element that has it.
				expect([word, mark >= 0]).toEqual([word, true])
				expect([word, depth(elements, own) >= mark]).toEqual([word, true])
			}

			for (const word of ["two", "three"]) expect(depth(around(word), ".fo-docx-reflow-spelling")).toBeGreaterThanOrEqual(0)
		}

		view.destroy()
		views = []
	})

	it("shades a commented tab over the background its own element has", async () => {
		const { editor } = await pagedEditor(
			styled(
				SHADED,
				heading(
					'<w:commentRangeStart w:id="7"/><w:r><w:tab/></w:r><w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r>'
				),
				{ comments: '<w:comment w:id="7" w:author="Ann"><w:p><w:r><w:t>Look</w:t></w:r></w:p></w:comment>' }
			)
		)
		const sheet = stylesheet()

		try {
			open(editor)

			const tab = scroller.querySelector<HTMLElement>(".fo-docx-reflow-tab.fo-docx-reflow-comment")

			if (tab === null) throw new Error("no tab")

			expect(getComputedStyle(tab).backgroundColor).toBe("#F2F2F2")
			expect(getComputedStyle(tab).boxShadow).toMatch(/^inset .*rgb\(250 204 21/)
		} finally {
			sheet.remove()
		}
	})

	it.each([
		["strike", "<w:strike/>", "line-through"],
		["underline", '<w:u w:val="single"/>', "underline"]
	])("draws a misspelt word's line beside its style's %s", async (_name, rPr, line) => {
		const { editor } = await pagedEditor(styled(rPr, heading(run("a speling here") + run("spelt", "<w:b/>"))))

		open(editor, [
			{ from: 3, to: 10, kind: "spelling" },
			{ from: 15, to: 20, kind: "repeated" }
		])

		for (const [word, kind] of [
			["speling", "spelling"],
			["spelt", "repeated"]
		] as const) {
			const elements = around(word)
			const mark = elements[depth(elements, `[data-fo-mark="${kind}"]`)]

			expect(mark?.getAttribute("style") ?? "").not.toContain("text-decoration")
			expect(elements.filter(element => element.style.textDecorationLine === line)).toHaveLength(1)
		}
	})

	it("keeps a tracked insertion's colour in a coloured, underlined and highlighted style", async () => {
		const { editor } = await pagedEditor(
			styled(
				'<w:color w:val="0000FF"/><w:u w:val="single"/><w:highlight w:val="yellow"/>',
				heading(run("kept ") + `<w:ins w:id="5" w:author="Ann">${run("new")}</w:ins>`)
			)
		)
		const sheet = stylesheet()

		try {
			editor.setView(RevisionView.Markup)
			open(editor)

			// The paragraph's colour, not automatic text's over the highlight, unless a change is nearer.
			expect(paragraphStyleOf(0)).toContain("color: #0000FF")
			expect(lookOf("kept ")).toContain("color: inherit")
			expect(getComputedStyle(drawn("new")).color).toBe("#b91c1c")
			expect(lookOf("new")).toContain("text-decoration-line: underline")
			expect(lookOf("new")).toContain("background-color: #FFFF00")
		} finally {
			sheet.remove()
		}
	})

	it("leaves a text box the colour its automatic text has over its fill", async () => {
		const box =
			'<w:r><w:rPr><w:noProof/><w:color w:val="auto"/></w:rPr><w:drawing><wp:inline><wp:extent cx="1905000" cy="952500"/><wp:docPr id="3" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp>' +
			'<wps:spPr><a:solidFill><a:srgbClr val="000000"/></a:solidFill></wps:spPr>' +
			"<wps:txbx><w:txbxContent><w:p><w:r><w:t>boxed</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
		const { editor } = await pagedEditor(styled('<w:color w:val="0000FF"/>', heading(box)))

		open(editor)

		const style = scroller.querySelector(".fo-docx-reflow-textbox")?.getAttribute("style") ?? ""

		expect(style).toContain("background-color: #000000")
		expect(style).toMatch(/--fo-reflow-over: ?#fff/)
		expect(style).not.toContain("inherit")
	})
})

describe("text composed where no run draws its paragraph's look", () => {
	const SHADED = '<w:color w:val="FFFFFF"/><w:shd w:val="clear" w:color="auto" w:fill="1E1E1E"/>'

	it.each([
		["shading, in an empty paragraph", SHADED, "", "background-color"],
		["shading, before its text", SHADED, run("Title"), "background-color"],
		["a gradient, in an empty paragraph", GRADIENT, "", "background-image"],
		["a gradient, before its text", GRADIENT, run("Title"), "background-image"]
	])("shows %s, while it is composed and after", async (_name, rPr, content, background) => {
		const { editor } = await pagedEditor(styled(rPr, heading(content) + p("a")))

		editor.suspend()

		const { main } = open(editor)
		const { view } = main
		const { session } = editor.body
		const style = paragraphStyleOf(0)
		const look = (): HTMLElement | null | undefined =>
			document
				.createTreeWalker(view.dom.querySelector("p") ?? view.dom, NodeFilter.SHOW_TEXT)
				.nextNode()
				?.parentElement?.closest<HTMLElement>(`[style*="${background}"]`)

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))
		main.sync()
		view.dom.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }))
		view.dispatch(view.state.tr.insertText("N", 1))
		view.dispatch(view.state.tr.insertText("ew", 2))
		expect(view.composing).toBe(true)
		expect(look()?.localName).toBe("p")
		// The style's colour is the paragraph's own: nothing takes the one around it.
		expect(paragraphStyleOf(0)).not.toContain("inherit")

		view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "New", bubbles: true }))
		await vi.waitFor(() => expect(paragraphStyleOf(0)).toBe(style))
		expect(look()?.localName).toBe("span")
	})
})

describe("looks kept per node", () => {
	const modify = async (editor: PagedEditor, command: DocxEditorCommand): Promise<void> => {
		await act(async () => {
			await editor.execute(command)
		})
	}
	const NOTES =
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
		`<w:footnote w:id="1">${heading(run("note ") + run("noted", "<w:i/>"))}</w:footnote>`

	it("follow a style modified, undone and modified with the view closed (runs, table cells, notes shown)", async () => {
		const { editor } = await pagedEditor(
			styled(
				'<w:color w:val="0000FF"/><w:sz w:val="32"/>',
				heading(run("plain ") + run("italic", "<w:i/>") + '<w:r><w:footnoteReference w:id="1"/></w:r>') +
					`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc>${heading(run("cell ") + run("celled", "<w:i/>"))}</w:tc></w:tr></w:tbl>` +
					p("last"),
				{ footnotes: NOTES }
			)
		)

		// The pages rest, as while the app shows Mobile view: no layout learns faces meanwhile.
		editor.suspend()

		const view = open(editor)
		const looks = (size: string, color: string): void => {
			for (const text of ["italic", "celled", "noted"]) {
				const style = drawn(text).getAttribute("style") ?? ""

				expect(style).toContain(`font-size: ${size}`)
				expect(style).toContain(`color: ${color}`)
			}
		}
		const version = view.facesVersion

		looks("16pt", "#0000FF")
		await modify(editor, { type: "style.modify", styleId: "Heading1", definition: { color: "FF0000", size: 40 } })
		looks("20pt", "#FF0000")
		await modify(editor, { type: "history.undo" })
		looks("16pt", "#0000FF")
		expect(view.facesVersion).toBe(version)

		view.destroy()
		views = []
		await modify(editor, { type: "style.modify", styleId: "Heading1", definition: { color: "00FF00", size: 60 } })
		open(editor)
		looks("30pt", "#00FF00")
	})

	it("take the faces layout learned between two views", async () => {
		const { editor, layout } = await pagedEditor(
			styled("", heading(run("plain ") + run("other", '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>')))
		)
		const known = layout.styleInfo
		const other = known.find(info => info.run?.fonts.ascii === "Calibri")

		if (other === undefined) throw new Error("no style")

		const first = open(editor)

		expect(drawn("other").getAttribute("style")).toContain("Calibri")
		first.destroy()
		views = []

		const learned = vi
			.spyOn(layout, "styleInfo", "get")
			.mockReturnValue([
				...known,
				{ ...other, css: '16px "fo-carlito", sans-serif' },
				{ ...other, css: '16px "fo-carlito", sans-serif' }
			])

		open(editor)
		expect(drawn("other").getAttribute("style")).toContain("fo-carlito")
		learned.mockRestore()
	})
})

describe("the document's page colour", () => {
	const show = async (
		color: string | undefined,
		body: string
	): Promise<{ editor: PagedEditor; root: HTMLElement; close: () => void }> => {
		// The pages rest from before the first is laid out: the renderer's document knows no page colour.
		const background = color === undefined ? "" : `<w:background w:color="${color}"/>`
		const { editor } = await pagedEditor(
			buildDocx({
				document: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}>${background}<w:body>${body}</w:body></w:document>`,
				...(color === undefined ? {} : { settings: "<w:displayBackgroundShape/>" })
			}),
			true
		)
		const container = document.createElement("div")
		const reactRoot = createRoot(container)
		const sheet = stylesheet()

		document.body.append(container)
		act(() =>
			reactRoot.render(
				<DocxReflow
					editor={editor}
					document={emptyDocxDocument()}
					label="Document"
				/>
			)
		)

		const root = container.querySelector<HTMLElement>(".fo-docx-reflow")

		if (root === null) throw new Error("no view")

		return {
			editor,
			root,
			close: () => {
				act(() => reactRoot.unmount())
				container.remove()
				sheet.remove()
			}
		}
	}
	const variables = (root: HTMLElement): string[] => ["--fo-reflow-bg", "--fo-page-bg"].map(name => root.style.getPropertyValue(name))

	it("paints a dark page with its automatic text white, but over light fills and in text boxes", async () => {
		const shade = (fill: string): string => `<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/></w:pPr>`
		// A fill that is not one colour: the stylesheet's paper under the text.
		const box =
			'<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1905000" cy="952500"/><wp:docPr id="3" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp>' +
			'<wps:spPr><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"/></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill></wps:spPr>' +
			"<wps:txbx><w:txbxContent><w:p><w:r><w:t>boxed</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"
		const { root, close } = await show(
			"000000",
			p("auto") + `<w:p>${shade("FFFFFF")}${run("light")}</w:p>` + `<w:p>${run("white", '<w:color w:val="FFFFFF"/>')}</w:p>` + box
		)

		try {
			const colorOf = (text: string): string => {
				const at = [...root.querySelectorAll<HTMLElement>("span, p")].findLast(element => element.textContent === text)

				return at === undefined ? "none" : getComputedStyle(at).color
			}
			const textbox = root.querySelector(".fo-docx-reflow-textbox")

			expect(variables(root)).toEqual(["#000000", "#000000"])
			expect(root.dataset["foPage"]).toBe("dark")
			expect(getComputedStyle(root).color).toBe("#fff")
			// happy-dom gives a custom property set to `initial` as that word, not as unset: the view's own colour, black.
			expect([colorOf("auto"), colorOf("light"), colorOf("white"), colorOf("boxed")]).toEqual([
				"#fff",
				"initial",
				"#FFFFFF",
				"initial"
			])
			expect(textbox !== null && getComputedStyle(textbox).backgroundColor).toBe("#fff")

			// Automatic borders are in the view's text colour (borderCss): white on the page alone.
			const light = [...root.querySelectorAll<HTMLElement>("p")].find(element => element.textContent === "light")

			expect([root, light, textbox].map(at => at && getComputedStyle(at).getPropertyValue("--fo-reflow-text"))).toEqual([
				"#fff",
				"initial",
				"initial"
			])

			// Commented or found, it is tinted over its paper.
			textbox?.classList.add("fo-docx-reflow-comment")
			expect(textbox !== null && getComputedStyle(textbox).boxShadow).toMatch(/^inset .*rgb\(250 204 21/)
		} finally {
			close()
		}
	})

	it("keeps the text of a text box without a fill white on a dark page, and dark in a light cell", async () => {
		const box = (text: string, fill: string): string =>
			'<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1905000" cy="952500"/><wp:docPr id="3" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp>' +
			`<wps:spPr>${fill}</wps:spPr><wps:txbx><w:txbxContent>${p(text)}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
		const { root, close } = await show(
			"000000",
			box("none", "<a:noFill/>") +
				box("unstated", "") +
				`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/></w:tcPr>${box("celled", "<a:noFill/>")}</w:tc></w:tr></w:tbl>` +
				p("end")
		)

		try {
			// The view's own text colour where it is, as a border of it has it (happy-dom gives `initial` and `inherit` as words).
			const textIn = (text: string): string => {
				const at = [...root.querySelectorAll<HTMLElement>(".fo-docx-reflow-textbox")].find(element => element.textContent === text)

				if (at === undefined) return "none"

				at.style.outlineColor = "var(--fo-reflow-text, #000)"

				return getComputedStyle(at).outlineColor
			}

			expect(["none", "unstated", "celled"].map(textIn)).toEqual(["#fff", "#fff", "initial"])
		} finally {
			close()
		}
	})

	it("follows the colour set, undone and removed while the pages rest, and sets nothing without one", async () => {
		const { editor, root, close } = await show(undefined, p("auto"))
		const state = (): (string | undefined)[] => [...variables(root), root.dataset["foPage"]]
		const execute = async (command: DocxEditorCommand): Promise<void> => {
			await act(async () => {
				await editor.execute(command)
			})
		}

		try {
			expect(root.hasAttribute("style")).toBe(false)
			expect(state()).toEqual(["", "", undefined])
			await execute({ type: "page.color", color: "112233" })
			expect(state()).toEqual(["#112233", "#112233", "dark"])
			await execute({ type: "page.color", color: "FFF2CC" })
			expect(state()).toEqual(["#FFF2CC", "#FFF2CC", "light"])
			expect(getComputedStyle(root).color).toBe("#000")
			await execute({ type: "history.undo" })
			expect(state()).toEqual(["#112233", "#112233", "dark"])
			await execute({ type: "page.color", color: null })
			expect(state()).toEqual(["", "", undefined])
		} finally {
			close()
		}
	})
})

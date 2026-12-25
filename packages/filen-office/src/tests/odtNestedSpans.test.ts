import { describe, expect, it } from "vitest"
import { TextSelection } from "prosemirror-state"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { insertTab, lineBreak } from "../core/docx/paged/keys"
import { translateOdt } from "../core/odt/index"
import { documentXml, odtBytes, partText, type OdtParts } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Text in several spans, or in a link and spans, has what all of them say, the innermost winning (Part 3 §16.2); a run
// names one character style. What is shown, and what a save of an edit beside it writes.

const text = (name: string, properties: string, attributes = ""): string =>
	`<style:style style:name="${name}" style:family="text"${attributes}><style:text-properties ${properties}/></style:style>`
const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>' +
	text("Strong_20_Emphasis", 'fo:font-weight="bold" style:font-weight-asian="bold" style:font-weight-complex="bold"') +
	text("Emphasis", 'fo:font-style="italic" style:font-style-asian="italic" style:font-style-complex="italic"') +
	text("Source_20_Text", 'style:font-name="Mono" fo:font-family="Mono" fo:font-size="10pt"')
const LINK = text(
	"Internet_20_link",
	'fo:color="#0000ee" style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"'
)
const span = (style: string, inner: string): string => `<text:span text:style-name="${style}">${inner}</text:span>`
const link = (inner: string, attributes = ""): string =>
	`<text:a xlink:type="simple" xlink:href="https://example.com/"${attributes}>${inner}</text:a>`
const STYLED = ' text:style-name="Internet_20_link"'

const THERE = link("Entry").replace("https://example.com/", "#there")
const TOC = `<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="1"/><text:index-body><text:index-title text:name="T_Head"><text:p>x ${link("title")}</text:p></text:index-title><text:p>one ${THERE}</text:p><text:p>two ${THERE}</text:p></text:index-body></text:table-of-content><text:p>after</text:p>`

// The run properties of the run holding `shown`.
function runOf(xml: string, shown: string): string {
	const match = [...xml.matchAll(/<w:r(?: [^>]*)?>(?:<w:rPr>(.*?)<\/w:rPr>)?<w:t[^>]*>([^<]*)<\/w:t><\/w:r>/gu)].find(
		run => run[2] === shown
	)

	if (match === undefined) throw new Error(`no run ${shown}`)

	return match[1] ?? ""
}

async function shown(parts: OdtParts, run: string): Promise<string> {
	return runOf(await documentXml({ styles: STYLES, ...parts }), run)
}

function type(e: OdtEditing, paragraph: number, offset: number, value: string): void {
	e.session.dispatch(e.session.state.tr.insertText(value, paragraphAt(e, paragraph) + 1 + offset))
}

async function run(e: OdtEditing, paragraph: number, from: number, to: number, command: DocxEditorCommand): Promise<void> {
	const at = paragraphAt(e, paragraph) + 1

	e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at + from, at + to)))
	expect(await e.editor.execute(command)).toBe(true)
}

const bold = (e: OdtEditing, paragraph: number, from: number, to: number): Promise<void> =>
	run(e, paragraph, from, to, { type: "format.bold" })

// Typing at the caret, as the views make it.
function typeAtCaret(e: OdtEditing, paragraph: number, offset: number, value: string): void {
	const { session } = e

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(e, paragraph) + 1 + offset)))

	const marks = session.typingMarks(session.state)
	const tr = session.state.tr

	session.dispatch((marks === undefined ? tr : tr.setStoredMarks(marks)).insertText(value))
}

// The paragraphs a save of an edit writes, the automatic styles it writes, and what it shows.
async function saved(
	parts: OdtParts,
	edit: (e: OdtEditing) => Promise<void> | void
): Promise<{ readonly content: string; readonly xml: string }> {
	const e = await editOdt(odtBytes({ styles: STYLES, ...parts }))

	expect(e.locked).toBe(0)
	await edit(e)

	const { bytes } = await saveOdt(e)
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return { content: await zipPartText(bytes), xml: partText(read.translation, "word/document.xml") }
}

const bodyOf = (content: string): string => content.slice(content.indexOf("<office:body>"))

describe("ODT spans in spans: shown", () => {
	it("adds what an outer character style says to the inner one", async () => {
		const body = `<text:p>x ${span("Strong_20_Emphasis", `strong ${span("Emphasis", "both")}`)} y</text:p>`

		expect(await shown({ body }, "strong ")).toBe('<w:rStyle w:val="T_Strong_20_Emphasis"/>')
		expect(await shown({ body }, "both")).toBe('<w:rStyle w:val="T_Emphasis"/><w:b/><w:bCs/>')
	})

	it("adds up three levels, and an automatic style's character style in between", async () => {
		const body = `<text:p>${span("Source_20_Text", span("T1", span("Emphasis", "deep")))}</text:p>`
		const automatic = text("T1", 'fo:color="#ff0000"', ' style:parent-style-name="Strong_20_Emphasis"')
		const run = await shown({ body, automatic }, "deep")

		expect(run).toMatch(/^<w:rStyle w:val="T_Emphasis"\/><w:rFonts w:ascii="Mono" w:hAnsi="Mono"\/><w:b\/><w:bCs\/>/u)
		expect(run).toContain('<w:color w:val="FF0000"/>')
		expect(run).toContain('<w:sz w:val="20"/>')
	})

	it("leaves the inner style what it says, a font by family over a font by name and a line as a whole", async () => {
		const styles =
			STYLES +
			text(
				"Outer",
				'style:font-name="Mono" fo:color="#ff0000" style:text-underline-style="wave" style:text-underline-color="#00ff00"'
			) +
			text("Inner", 'fo:font-family="Serif" style:use-window-font-color="true" style:text-underline-style="none"')

		expect(await shown({ styles, body: `<text:p>${span("Outer", span("Inner", "in"))}</text:p>` }, "in")).toBe(
			'<w:rStyle w:val="T_Inner"/>'
		)
	})

	it("shows a span's and a link's colour where the text around it is of the automatic one", async () => {
		const automatic =
			'<style:style style:name="P1" style:family="paragraph"><style:text-properties style:use-window-font-color="true"/></style:style>' +
			text("T1", 'fo:color="#ff0000"') +
			text("Auto", 'style:use-window-font-color="true"')
		const colour = async (inner: string): Promise<string | undefined> =>
			/<w:color w:val="([^"]+)"/u.exec(await shown({ automatic, body: `<text:p text:style-name="P1">${inner}</text:p>` }, "in"))?.[1]

		expect(await colour(span("T1", "in"))).toBe("FF0000")
		expect(await colour(span("Auto", span("T1", "in")))).toBe("FF0000")
		expect(await colour('<text:a xlink:type="simple" xlink:href="https://example.com/">in</text:a>')).toBe("000080")
		expect(await colour(span("T1", span("Auto", "in")))).toBe("auto")
	})

	it("lets an inner character style win over an outer automatic one", async () => {
		const automatic = text("T1", 'fo:font-style="normal" fo:color="#ff0000"')

		expect(await shown({ automatic, body: `<text:p>${span("T1", span("Emphasis", "in"))}</text:p>` }, "in")).toBe(
			'<w:rStyle w:val="T_Emphasis"/><w:color w:val="FF0000"/>'
		)
	})

	it("takes a percent size of the outer style from the paragraph's", async () => {
		const styles = STYLES + text("Small", 'fo:font-size="50%"')

		expect(await shown({ styles, body: `<text:p>${span("Small", span("Emphasis", "in"))}</text:p>` }, "in")).toBe(
			'<w:rStyle w:val="T_Emphasis"/><w:sz w:val="12"/>'
		)
	})

	it("adds nothing for a style in itself", async () => {
		expect(await shown({ body: `<text:p>${span("Emphasis", span("Emphasis", "in"))}</text:p>` }, "in")).toBe(
			'<w:rStyle w:val="T_Emphasis"/>'
		)
	})

	it("keeps a link's look under a character style in it", async () => {
		expect(
			await shown({ styles: STYLES + LINK, body: `<text:p>${link(span("Strong_20_Emphasis", "in"), STYLED)}</text:p>` }, "in")
		).toBe('<w:rStyle w:val="T_Strong_20_Emphasis"/><w:color w:val="0000EE"/><w:u w:val="single"/>')
	})
})

describe("ODT links that name no style: shown", () => {
	const LOOK = '<w:color w:val="000080"/><w:u w:val="single"/>'

	it("have LibreOffice's default look, or the document's own link style's", async () => {
		const body = `<text:p>${link("in")}</text:p>`

		expect(await shown({ body }, "in")).toBe(LOOK)
		expect(await shown({ styles: STYLES + text("Internet_20_link", 'fo:color="#0000ee"'), body }, "in")).toBe(
			'<w:color w:val="0000EE"/>'
		)
		expect(await shown({ body: `<text:p>${link("in").replace("https://example.com/", "#there")}</text:p>` }, "in")).toBe(LOOK)
	})

	it("have it beneath spans, and not at all where a span names a character style, as Word writes links", async () => {
		const styles = STYLES + text("Hyperlink", 'fo:color="#0563c1"')
		const automatic = text("T1", 'fo:color="#00aa00"') + text("T2", 'fo:font-weight="bold"', ' style:parent-style-name="Hyperlink"')
		const run = (body: string): Promise<string> => shown({ styles, automatic, body: `<text:p>${body}</text:p>` }, "in")

		expect(await run(link(span("T1", "in")))).toBe('<w:color w:val="00AA00"/><w:u w:val="single"/>')
		expect(await run(span("T1", link("in")))).toBe('<w:color w:val="00AA00"/><w:u w:val="single"/>')
		expect(await run(link(span("Hyperlink", "in")))).toBe('<w:rStyle w:val="T_Hyperlink"/>')
		expect(await run(span("Hyperlink", link("in")))).toBe('<w:rStyle w:val="T_Hyperlink"/>')
		expect(await run(link(span("T2", "in")))).toBe('<w:rStyle w:val="T_Hyperlink"/><w:b/>')
	})

	it("look as the entries do in a table of contents", async () => {
		const body = `<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="1"/><text:index-body><text:p>${link("in")}</text:p></text:index-body></text:table-of-content><text:p>${link("after")}</text:p>`

		expect(await shown({ body }, "in")).toBe("")
		expect(await shown({ body }, "after")).toBe(LOOK)
	})

	it("have it in an index's title", async () => {
		expect(await shown({ body: TOC }, "title")).toBe(LOOK)
	})
})

describe("ODT spans in spans: saved", () => {
	it("keeps the spans around text an edit beside it left", async () => {
		const nested = `${span("Strong_20_Emphasis", "strong ")}${span("Strong_20_Emphasis", span("Emphasis", "both"))}`
		const { content } = await saved(
			{ body: `<text:p>x ${span("Strong_20_Emphasis", `strong ${span("Emphasis", "both")}`)} y</text:p>` },
			e => type(e, 0, 0, "X")
		)

		expect(bodyOf(content)).toContain(`<text:p>Xx ${nested} y</text:p>`)
		expect(content).not.toMatch(/<style:style [^>]*style:family="text"/u)
	})

	it("keeps an automatic style in a character style's span", async () => {
		const automatic = text("T1", 'fo:font-style="italic"')
		const body = `x ${span("Strong_20_Emphasis", span("T1", "both"))} y`
		const { content } = await saved({ automatic, body: `<text:p>${body}</text:p>` }, e => type(e, 0, 0, "X"))

		expect(bodyOf(content)).toContain(`<text:p>X${body}</text:p>`)
	})

	it("keeps the look of text formatted anew", async () => {
		const { xml } = await saved({ body: `<text:p>x ${span("Source_20_Text", span("Emphasis", "both of it"))} y</text:p>` }, e =>
			bold(e, 0, 2, 6)
		)

		for (const run of ["both", " of it"]) {
			expect(runOf(xml, run)).toContain('<w:rStyle w:val="T_Emphasis"/><w:rFonts w:ascii="Mono" w:hAnsi="Mono"/>')
			expect(runOf(xml, run)).toContain('<w:sz w:val="20"/>')
		}

		expect(runOf(xml, "both")).toContain("<w:b/>")
	})

	it("writes a span in a link without what the link's tag gives", async () => {
		const inner = link(span("Strong_20_Emphasis", "strong"), STYLED)
		const { content } = await saved({ styles: STYLES + LINK, body: `<text:p>x ${inner} ${link("plain", STYLED)}</text:p>` }, e =>
			type(e, 0, 0, "X")
		)

		expect(bodyOf(content)).toContain(`<text:p>Xx ${inner} ${link("plain", STYLED)}</text:p>`)
	})

	it.each([
		["LibreOffice's look", STYLES],
		["the document's own link style", STYLES + LINK]
	])("writes a link that names no style without spans for its look: %s", async (_name, styles) => {
		const { content } = await saved(
			{ styles, body: `<text:p>x ${link("in")} ${link(span("Strong_20_Emphasis", "strong"))}</text:p>` },
			e => type(e, 0, 0, "X")
		)

		expect(bodyOf(content)).toContain(`<text:p>Xx ${link("in")} ${link(span("Strong_20_Emphasis", "strong"))}</text:p>`)
	})

	it("saves beside a link in a bold span, another link to its address naming a style", async () => {
		const e = await editOdt(
			odtBytes({
				styles: STYLES + LINK,
				automatic: text("T3", 'fo:font-weight="bold"', ' style:parent-style-name="Strong_20_Emphasis"'),
				body: `<text:p>${link("one", STYLED)}</text:p><text:p>x ${span("T3", link("two"))} y</text:p>`
			})
		)

		expect(e.locked).toBe(0)
		type(e, 1, 0, "Z")
		await saveOdt(e)
	})

	it("writes what formatting adds to such a link's text alone", async () => {
		const { content, xml } = await saved({ body: `<text:p>x ${link("in link")} y</text:p>` }, e => bold(e, 0, 2, 4))

		expect(bodyOf(content)).toMatch(/<text:a [^>]*><text:span text:style-name="(T\d+)">in<\/text:span> link<\/text:a>/u)
		expect(content.match(/<style:style [^>]*style:family="text">.*?<\/style:style>/u)?.[0]).not.toMatch(/fo:color|underline/u)
		expect(runOf(xml, "in")).toBe('<w:b/><w:bCs/><w:color w:val="000080"/><w:u w:val="single"/>')
	})

	it("adds nothing to a table of contents' links", async () => {
		const entry = link("Entry").replace("https://example.com/", "#there")
		const { content } = await saved(
			{
				body: `<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="1"/><text:index-body><text:p>one ${entry}</text:p><text:p>two ${entry}</text:p><text:p>three ${entry}</text:p></text:index-body></text:table-of-content><text:p>after</text:p>`
			},
			e => {
				e.session.state.doc.descendants((node, at) => {
					if (node.isText && node.text === "two ") e.session.dispatch(e.session.state.tr.insertText("X", at + 1))
				})
			}
		)

		expect(bodyOf(content)).toContain(`<text:p>tXwo ${entry}</text:p>`)
	})

	it.each([
		["no link style", STYLES],
		["a link style", STYLES + LINK]
	])("saves a link inserted in a document with %s", async (_name, styles) => {
		const { xml } = await saved({ styles, body: "<text:p>some words</text:p>" }, async e => {
			const at = paragraphAt(e, 0) + 1

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at, at + 4)))
			expect(await e.editor.execute({ type: "link.set", target: "https://filen.io/" })).toBe(true)
		})

		expect(xml).toContain("<w:hyperlink ")
	})

	it("saves an edit beside a link that names no style in an index's title", async () => {
		const { content } = await saved({ body: TOC }, e => type(e, 0, 2, "X"))

		expect(bodyOf(content)).toContain(`<text:p>x X${link("title")}</text:p>`)
	})

	const LINKS: readonly [string, string, string][] = [
		["LibreOffice's look", STYLES, link("linked")],
		["the document's own link style", STYLES + LINK, link("linked")],
		["a character style in a styled link", STYLES + LINK, link(span("Strong_20_Emphasis", "linked"), STYLED)],
		["an automatic style in a link", STYLES, link(span("T1", "linked"))]
	]
	const automatic = text("T1", 'fo:font-style="italic"')

	it.each(LINKS)("takes the underline of a link off: %s", async (_name, styles, linked) => {
		const { xml } = await saved({ styles, automatic, body: `<text:p>one ${linked}</text:p>` }, e =>
			run(e, 0, 4, 10, { type: "format.underline" })
		)

		expect(xml).toContain("<w:hyperlink ")
		expect(runOf(xml, "linked")).toContain('<w:u w:val="none"/>')
		expect(runOf(xml, "linked")).toMatch(/<w:color w:val="0000(?:80|EE)"\/>/u)
	})

	it.each(LINKS.filter(([name]) => !name.includes("styled")))("clears the formatting of a link: %s", async (_name, styles, linked) => {
		const { xml } = await saved({ styles, automatic, body: `<text:p>one ${linked}</text:p>` }, e =>
			run(e, 0, 0, 10, { type: "format.clear" })
		)

		expect(xml).toContain("<w:hyperlink ")
		expect(runOf(xml, "linked")).toBe('<w:color w:val="auto"/><w:u w:val="none"/>')
	})

	// What shows without a link's look is what the paragraph's style gives.
	const heading = (properties: string): string =>
		`<style:style style:name="H" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties ${properties}/></style:style>`
	const HEADINGS = [
		["a colour", heading('fo:color="#2f5496"')],
		["an underline", heading('style:text-underline-style="wave" style:text-underline-color="#ff0000"')],
		["both", heading('fo:color="#2f5496" style:text-underline-style="solid" style:text-underline-width="auto"')],
		["bold", heading('fo:font-weight="bold" style:font-weight-asian="bold" style:font-weight-complex="bold"')]
	] as const
	const BOLD_LINK = text("Internet_20_link", 'fo:color="#0000ee" fo:font-weight="bold" style:font-weight-asian="bold"')
	const LINKED = [
		["LibreOffice's look", "", link("yyy")],
		["the document's own link style", LINK, link("yyy")],
		["a bold link style", BOLD_LINK, link("yyy")],
		["a link that names its style", LINK, link("yyy", STYLED)]
	] as const
	const cases = HEADINGS.flatMap(([look, style]) =>
		LINKED.map(([kind, own, linked]) => [look, kind, { styles: STYLES + style + own, linked }] as const)
	)

	it.each(cases)("clears a link's formatting in a paragraph whose style has %s: %s", async (_look, _kind, { styles, linked }) => {
		const inserted = linked.includes(STYLED) ? [] : ['<text:p text:style-name="H">a yyy b</text:p>']

		for (const [from, to] of [
			[2, 5],
			[0, 7]
		] as const)
			for (const type of ["format.clear", "format.underline"] as const)
				for (const body of [`<text:p text:style-name="H">a ${linked} b</text:p>`, ...inserted]) {
					const e = await editOdt(odtBytes({ styles, body }))

					expect(e.locked).toBe(0)
					if (inserted[0] === body) await run(e, 0, 2, 5, { type: "link.set", target: "https://filen.io/" })

					await run(e, 0, from, to, { type })

					const { bytes, notices } = await saveOdt(e)

					expect(notices).toEqual([])
					expect(bodyOf(await zipPartText(bytes))).toContain("<text:a ")
				}
	})

	it.each(HEADINGS)("saves a link without a look of its own in a paragraph whose style has %s", async (_look, style) => {
		const { content } = await saved({ styles: STYLES + style, body: '<text:p text:style-name="H">a yyy b</text:p>' }, e => {
			const at = paragraphAt(e, 0) + 3
			const { state } = e.session

			e.session.dispatch(state.tr.addMark(at, at + 3, state.schema.marks["link"]!.create({ target: "https://filen.io/" })))
		})

		expect(bodyOf(content)).toMatch(/a <text:a [^>]*>/u)
	})

	it("shows the paragraph style's colour where a link's look was cleared, in each of two styles", async () => {
		const styles = STYLES + heading('fo:color="#2f5496"') + heading('fo:color="#ff0000"').replace('"H"', '"I"')
		const { xml } = await saved(
			{ styles, body: `<text:p text:style-name="H">${link("one")}</text:p><text:p text:style-name="I">${link("two")}</text:p>` },
			async e => {
				await run(e, 0, 0, 3, { type: "format.clear" })
				await run(e, 1, 0, 3, { type: "format.clear" })
			}
		)

		expect(runOf(xml, "one")).toBe('<w:color w:val="2F5496"/><w:u w:val="none"/>')
		expect(runOf(xml, "two")).toBe('<w:color w:val="FF0000"/><w:u w:val="none"/>')
	})

	it("takes the look of a link just inserted off", async () => {
		for (const type of ["format.underline", "format.clear"] as const) {
			const { xml } = await saved({ body: "<text:p>some words</text:p>" }, async e => {
				await run(e, 0, 0, 4, { type: "link.set", target: "https://filen.io/" })
				await run(e, 0, 0, 4, { type })
			})

			expect(xml).toContain("<w:hyperlink ")
			expect(runOf(xml, "some")).toContain('<w:u w:val="none"/>')
		}
	})

	it.each([...LINKS, ["a link that names its style", STYLES + LINK, link("linked", STYLED)] as const])(
		"leaves nothing of a removed link's look, nor in text typed beside it: %s",
		async (_name, styles, linked) => {
			const parts = { styles, automatic, body: `<text:p>${linked}</text:p>` }
			const inner = /<text:span.*<\/text:span>/u.exec(linked)?.[0]
			const removed = await saved(parts, e => run(e, 0, 2, 2, { type: "link.remove" }))
			const typed = await saved(parts, e => {
				typeAtCaret(e, 0, 6, " more")
				typeAtCaret(e, 0, 0, "x ")
			})

			expect(bodyOf(removed.content)).toContain(`<text:p>${inner ?? "linked"}</text:p>`)
			for (const value of ["x ", " more"]) expect(runOf(typed.xml, value)).not.toMatch(/<w:u |<w:color |T_Internet/u)

			if (inner === undefined) expect(bodyOf(typed.content)).toContain(`<text:p>x ${linked} more</text:p>`)
		}
	)

	it.each([
		["a line break", lineBreak, "<text:line-break/>"],
		["a tab", insertTab, "<text:tab/>"]
	] as const)("writes %s and text after a link without its look", async (_name, insert, written) => {
		for (const [styles, linked] of [
			[STYLES, link("linked")],
			[STYLES + LINK, link("linked", STYLED)]
		] as const) {
			const { content } = await saved({ styles, body: `<text:p>${linked}</text:p>` }, e => {
				const { session } = e
				const at = paragraphAt(e, 0) + 7

				session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))
				session.dispatch(insert(session.state, session.formats)!)
				typeAtCaret(e, 0, 7, "more")
			})

			expect(bodyOf(content)).toContain(`<text:p>${linked}${written}more</text:p>`)
		}
	})

	it("leaves formatting of its own on the text around a removed link", async () => {
		const own = text("T2", 'fo:color="#000080" style:text-underline-style="solid" style:text-underline-width="auto"')
		const { content } = await saved({ automatic: own, body: `<text:p>${span("T2", "a ")}${link("b")}</text:p>` }, e =>
			run(e, 0, 0, 3, { type: "link.remove" })
		)

		expect(bodyOf(content)).toContain(`<text:p>${span("T2", "a ")}b</text:p>`)
	})
})

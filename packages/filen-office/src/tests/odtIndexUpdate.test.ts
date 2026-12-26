import { describe, expect, it, vi } from "vitest"
import { TextSelection } from "prosemirror-state"
import { tocRegions } from "../core/docx/fields/toc"
import { translateOdt } from "../core/odt/index"
import { OdfEmitter, OdtWriteRefusal } from "../core/odt/write/emit"
import { writeOdt } from "../core/odt/write/writer"
import { bytesSource } from "../core/opc"
import type { SourceText } from "../core/odt/write/sourceText"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Tables of contents, of illustrations and of tables are read as the TOC field that builds their entries: the
// editor updates them, and the save writes the entries back into the index element, its definition as it was.

const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>' +
	'<style:style style:name="Standard" style:family="paragraph"/>' +
	'<style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:default-outline-level="1"><style:text-properties fo:font-weight="bold"/></style:style>' +
	'<style:style style:name="Heading_20_2" style:display-name="Heading 2" style:family="paragraph" style:default-outline-level="2"/>' +
	'<style:style style:name="Contents_20_Heading" style:display-name="Contents Heading" style:family="paragraph"/>' +
	'<style:style style:name="Contents_20_1" style:display-name="Contents 1" style:family="paragraph"><style:paragraph-properties><style:tab-stops><style:tab-stop style:position="17cm" style:type="right" style:leader-style="dotted" style:leader-text="."/></style:tab-stops></style:paragraph-properties></style:style>' +
	'<style:style style:name="Contents_20_2" style:display-name="Contents 2" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.5cm"><style:tab-stops><style:tab-stop style:position="16.5cm" style:type="right" style:leader-style="dotted" style:leader-text="."/></style:tab-stops></style:paragraph-properties></style:style>'

function template(level: number): string {
	return (
		`<text:table-of-content-entry-template text:outline-level="${String(level)}" text:style-name="Contents_20_${String(level)}">` +
		'<text:index-entry-link-start/><text:index-entry-chapter/><text:index-entry-text/><text:index-entry-tab-stop style:type="right" style:leader-char="."/><text:index-entry-page-number/><text:index-entry-link-end/>' +
		"</text:table-of-content-entry-template>"
	)
}

function entry(level: number, mark: string, text: string, page: string): string {
	return `<text:p text:style-name="Contents_20_${String(level)}"><text:a xlink:type="simple" xlink:href="#${mark}|outline">${text}<text:tab/>${page}</text:a></text:p>`
}

function toc(entries: string, source = '<text:table-of-content-source text:outline-level="2">'): string {
	return (
		'<text:table-of-content text:name="Table of Contents1">' +
		source +
		'<text:index-title-template text:style-name="Contents_20_Heading">Contents</text:index-title-template>' +
		template(1) +
		template(2) +
		"</text:table-of-content-source><text:index-body>" +
		'<text:index-title text:name="Table of Contents1_Head"><text:p text:style-name="Contents_20_Heading">Contents</text:p></text:index-title>' +
		entries +
		"</text:index-body></text:table-of-content>"
	)
}

const HEADINGS =
	'<text:h text:style-name="Heading_20_1" text:outline-level="1">Intro</text:h><text:p text:style-name="Standard">Text.</text:p>' +
	'<text:h text:style-name="Heading_20_2" text:outline-level="2">Method</text:h><text:p text:style-name="Standard">More.</text:p>'

const BODY = toc(entry(1, "Intro", "Intro", "1") + entry(2, "Old", "Old", "1")) + HEADINGS

function documentOf(translation: Awaited<ReturnType<typeof translated>>): string {
	return partText(translation, "word/document.xml")
}

async function update(editing: OdtEditing): Promise<void> {
	const session = editing.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 1) + 1)))
	expect(editing.editor.canExecute("toc.update")).toBe(true)
	expect(await editing.editor.execute({ type: "toc.update", pagesOnly: false })).toBe(true)
}

// The index element of content.xml, from its start tag to its end tag.
function indexOf(content: string, name = "text:table-of-content"): string {
	const start = content.indexOf(`<${name} `)
	const end = content.indexOf(`</${name}>`)

	expect(start).toBeGreaterThanOrEqual(0)

	return content.slice(start, end + name.length + 3)
}

describe("ODT tables of contents", () => {
	it("reads a table of contents as a TOC field around its entries, its switches from its definition", async () => {
		const translation = await translated({ styles: STYLES, body: BODY })
		const xml = documentOf(translation)

		expect(translation.origins[0]?.lossy).toEqual([])
		// The title stays a paragraph of its own; the code starts the first entry, the end closes the last.
		expect(xml).toContain(
			'<w:pPr><w:pStyle w:val="Contents_20_Heading"/></w:pPr><w:r><w:t xml:space="preserve">Contents</w:t></w:r></w:p>'
		)
		expect(xml).toContain(
			'<w:pPr><w:pStyle w:val="Contents_20_1"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:hyperlink'
		)
		expect(xml).toMatch(
			/Old<\/w:t><\/w:r><w:r><w:tab\/><\/w:r><w:r><w:t xml:space="preserve">1<\/w:t><\/w:r><\/w:hyperlink><w:r><w:fldChar w:fldCharType="end"\/><\/w:r><\/w:p>/u
		)
	})

	it("reads levels without page numbers, source styles and caption sequences as switches", async () => {
		const noPages =
			'<text:table-of-content-entry-template text:outline-level="2" text:style-name="Contents_20_2"><text:index-entry-text/></text:table-of-content-entry-template>'
		const styled = await translated({
			styles: STYLES,
			body:
				'<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="3" text:use-index-source-styles="true">' +
				template(1) +
				noPages +
				'<text:index-source-styles text:outline-level="2"><text:index-source-style text:style-name="Contents_20_Heading"/></text:index-source-styles>' +
				"</text:table-of-content-source><text:index-body>" +
				entry(1, "Intro", "Intro", "1") +
				entry(1, "Old", "Old", "1") +
				"</text:index-body></text:table-of-content>" +
				HEADINGS
		})

		expect(documentOf(styled)).toContain(' TOC \\o "1-3" \\h \\z \\u \\t "Contents Heading,2" \\n "2-2" ')

		const figures = await translated({
			styles: STYLES,
			body:
				'<text:illustration-index text:name="F"><text:illustration-index-source text:caption-sequence-name="Figure">' +
				'<text:illustration-index-entry-template text:style-name="Standard"><text:index-entry-text/><text:index-entry-tab-stop style:type="right"/><text:index-entry-page-number/></text:illustration-index-entry-template>' +
				'</text:illustration-index-source><text:index-body><text:p text:style-name="Standard">Figure 1: A<text:tab/>1</text:p><text:p text:style-name="Standard">Figure 2: B<text:tab/>1</text:p></text:index-body></text:illustration-index>'
		})

		expect(documentOf(figures)).toContain(' TOC \\z \\c "Figure" ')
		expect(figures.origins[0]?.lossy).toEqual([])

		const unpaged = await translated({
			styles: STYLES,
			body:
				'<text:illustration-index text:name="F"><text:illustration-index-source text:caption-sequence-name="Figure">' +
				'<text:illustration-index-entry-template text:style-name="Standard"><text:index-entry-text/></text:illustration-index-entry-template>' +
				'</text:illustration-index-source><text:index-body><text:p text:style-name="Standard">Figure 1: A</text:p><text:p text:style-name="Standard">Figure 2: B</text:p></text:index-body></text:illustration-index>'
		})

		expect(documentOf(unpaged)).toContain(' TOC \\z \\c "Figure" \\n "1-1" ')
		expect(unpaged.origins[0]?.lossy).toEqual([])
	})

	it("gives numbered entries a stop the file holds with the others, whatever stops their style has", async () => {
		const RIGHT = '<style:tab-stop style:position="17cm" style:type="right" style:leader-style="dotted" style:leader-text="."/>'
		const LEFT = '<style:tab-stop style:position="0.776cm"/>'
		const numbering = (prefix: string): string =>
			`<text:outline-style style:name="Outline"><text:outline-level-style text:level="1" style:num-format="1" style:num-prefix="${prefix}"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" text:list-tab-stop-position="0.762cm" fo:text-indent="-0.762cm" fo:margin-left="0.762cm"/></style:list-level-properties></text:outline-level-style></text:outline-style>`
		const styles = (stops: string, prefix: string, indent = ""): string =>
			STYLES.replace(
				/(style:name="Contents_20_1"[^>]*>)<style:paragraph-properties>.*?<\/style:paragraph-properties>/u,
				`$1<style:paragraph-properties${indent}><style:tab-stops>${stops}</style:tab-stops></style:paragraph-properties>`
			) + numbering(prefix)
		const heading = (text: string, numbered: boolean): string =>
			`<text:h text:style-name="Heading_20_1" text:outline-level="1"${numbered ? "" : ' text:is-list-header="true"'}>${text}</text:h>`
		const own = `<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Contents_20_1"><style:paragraph-properties><style:tab-stops>${LEFT}${RIGHT}</style:tab-stops></style:paragraph-properties></style:style>`
		const old = (style: string): string =>
			`<text:p text:style-name="${style}"><text:a xlink:type="simple" xlink:href="#Old|outline">1<text:tab/>Old<text:tab/>1</text:a></text:p>`
		const stops = (editing: OdtEditing, index: number): string[] => {
			const node = editing.session.state.doc.nodeAt(paragraphAt(editing, index))

			if (node === null) throw new Error("no entry")

			return editing.session.formats.paragraph(node).props.tabs.map(stop => `${stop.alignment}:${String(stop.position)}`)
		}

		for (const prefix of ["", "Chapter "])
			for (const [styled, indent, entries] of [
				[RIGHT, "", "Contents_20_1"],
				[LEFT + RIGHT, "", "Contents_20_1"],
				[RIGHT, "", "P1"],
				[RIGHT, ' fo:margin-left="0.8cm" fo:text-indent="-0.8cm"', "Contents_20_1"]
			] as const)
				for (const numbered of [
					[true, true],
					[true, false],
					[false, false]
				]) {
					const label = JSON.stringify([prefix, styled === RIGHT, indent, entries, numbered])
					const editing = await editOdt(
						odtBytes({
							styles: styles(styled, prefix, indent),
							automatic: own,
							body:
								toc(old(entries)) +
								numbered.map((has, k) => heading(["Intro", "FAQ"][k] ?? "", has)).join("") +
								"<text:p>Text.</text:p>"
						})
					)

					await update(editing)

					const { bytes } = await writeOdt(editing.source, await odtEditsOf(editing))
					const back = await editOdt(bytes)

					for (const index of [1, 2]) {
						expect(stops(back, index), label).toEqual(stops(editing, index))
						// (The page number's, from the indent on, in whole twips as w:ind has it.)
						expect(stops(back, index), label).toContain(`end:${String(indent === "" ? 9638 : 10092)}`)
					}

					// The list of an entry's own style is all there is to another reader.
					const content = await zipPartText(bytes)

					for (const [, list] of content.matchAll(/<style:tab-stops>(.*?)<\/style:tab-stops>/gu))
						expect(list, label).toContain('style:type="right"')
				}
	})

	for (const [what, body] of [
		[
			"a chapter's table of contents",
			toc(entry(1, "Intro", "Intro", "1"), '<text:table-of-content-source text:outline-level="2" text:index-scope="chapter">')
		],
		[
			"a table of contents with index marks in the document",
			toc(entry(1, "Intro", "Intro", "1")) +
				'<text:p>Marked<text:toc-mark text:string-value="Marked" text:outline-level="1"/></text:p>'
		],
		["a table of contents without entries", toc("")],
		[
			"an alphabetical index",
			'<text:alphabetical-index text:name="A"><text:alphabetical-index-source/><text:index-body><text:p>Apple, 1</text:p></text:index-body></text:alphabetical-index>'
		]
	] as const) {
		it(`keeps ${what} as the entries it shows, locked`, async () => {
			const translation = await translated({ styles: STYLES, body })

			expect(translation.origins[0]?.lossy).toContain("index")
			expect(documentOf(translation)).not.toContain("fldChar")
		})
	}

	for (const name of ["Semi;colon", "42"]) {
		it(`keeps a table of contents gathering the style "${name}", which \\t cannot name, locked`, async () => {
			const styles = `${STYLES}<style:style style:name="S" style:display-name="${name}" style:family="paragraph"/>`
			const translation = await translated({
				styles,
				body:
					'<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="2" text:use-index-source-styles="true">' +
					template(1) +
					'<text:index-source-styles text:outline-level="2"><text:index-source-style text:style-name="S"/></text:index-source-styles>' +
					"</text:table-of-content-source><text:index-body>" +
					entry(1, "Intro", "Intro", "1") +
					"</text:index-body></text:table-of-content>" +
					HEADINGS
			})

			expect(translation.origins[0]?.lossy).toContain("index")
			expect(documentOf(translation)).not.toContain("fldChar")
		})
	}

	it("reads a source style name of whitespace before one character in linear time", async () => {
		const styles = `${STYLES}<style:style style:name="S" style:display-name="${" ".repeat(200_000)}x" style:family="paragraph"/>`
		const sources = '<text:index-source-style text:style-name="S"/>'.repeat(8)
		const started = performance.now()
		const translation = await translated({
			styles,
			body:
				'<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="2" text:use-index-source-styles="true">' +
				template(1) +
				`<text:index-source-styles text:outline-level="2">${sources}</text:index-source-styles>` +
				"</text:table-of-content-source><text:index-body>" +
				entry(1, "Intro", "Intro", "1") +
				"</text:index-body></text:table-of-content>" +
				HEADINGS
		})

		expect(performance.now() - started).toBeLessThan(5000)
		expect(documentOf(translation)).toContain("fldChar")
	})

	describe("index marks anywhere in a document translated in several batches", () => {
		// About 600 KB of paragraphs: content.xml is translated in several batches.
		const filler = Array.from(
			{ length: 4000 },
			(_, index) => `<text:p text:style-name="Standard">Filler paragraph ${String(index)} with some words to give it length.</text:p>`
		).join("")
		const marked = '<text:p>Marked<text:toc-mark text:string-value="Marked" text:outline-level="1"/></text:p>'
		const ranged = '<text:p><text:toc-mark-start text:id="m1" text:outline-level="1"/>Ranged<text:toc-mark-end text:id="m1"/></text:p>'

		for (const [what, body] of [
			["marks after the table of contents", BODY + filler + marked],
			["marks before the table of contents", ranged + filler + BODY]
		] as const) {
			it(`keeps a table of contents locked with ${what}`, async () => {
				const translation = await translated({ styles: STYLES, body })

				expect(documentOf(translation)).not.toContain("fldChar")
			})
		}

		it("reads a table of contents as its field where the document holds no marks", async () => {
			expect(documentOf(await translated({ styles: STYLES, body: BODY + filler }))).toContain("fldChar")
		})
	})

	it("refuses lists nested 60,000 deep in a table of contents as malformed", async () => {
		const depth = 60_000
		const body =
			'<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="2"/><text:index-body>' +
			"<text:list><text:list-item>".repeat(depth) +
			'<text:p text:style-name="Contents_20_1">x</text:p>' +
			"</text:list-item></text:list>".repeat(depth) +
			"</text:index-body></text:table-of-content>"
		const result = await translateOdt(bytesSource(odtBytes({ styles: STYLES, body })))

		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.reason).toBe("malformed")
	})

	it("refuses to save a table of contents inserted anew, which has no index element to go into", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: HEADINGS }), { format: "docx" })
		const session = editing.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 1) + 1)))
		expect(await editing.editor.execute({ type: "toc.insert", levels: 2, hyperlinks: true })).toBe(true)

		const refusal = await writeOdt(editing.source, await odtEditsOf(editing)).catch((error: unknown) => error)

		expect(refusal).toBeInstanceOf(OdtWriteRefusal)
	})

	it("writes a table of contents updated to fewer entries back into its index element", async () => {
		const editing = await editOdt(
			odtBytes({
				styles: STYLES,
				body:
					toc(entry(1, "Intro", "Intro", "1") + entry(2, "Old", "Old", "1") + entry(2, "Older", "Older", "2")) +
					'<text:h text:style-name="Heading_20_1" text:outline-level="1">Intro</text:h><text:p text:style-name="Standard">After.</text:p>'
			})
		)

		await update(editing)

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const content = await zipPartText(written.bytes)
		const index = indexOf(content)

		expect(index).not.toContain("Old")
		expect([...index.matchAll(/<text:p text:style-name="Contents_20_\d">/gu)]).toHaveLength(1)
		expect(index).toMatch(/>Intro<text:tab\/><text:bookmark-ref /u)
		// The body after the index as it was.
		expect(content.slice(content.indexOf("</text:table-of-content>"))).toContain('<text:p text:style-name="Standard">After.</text:p>')

		const again = await editOdt(written.bytes)

		expect(again.locked).toBe(0)
		expect(tocRegions(again.session)[0]?.updatable).toBe(true)
	})

	it("drops an index element whose table of contents was deleted whole, its definition with it", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: BODY }))
		const session = editing.session

		session.dispatch(session.state.tr.delete(paragraphAt(editing, 0), paragraphAt(editing, 3)))

		const content = await zipPartText((await writeOdt(editing.source, await odtEditsOf(editing))).bytes)

		expect(content).not.toContain("text:table-of-content")
		expect(content).not.toContain("Old")
		expect(content).toContain('<office:text><text:h text:style-name="Heading_20_1" text:outline-level="1">Intro</text:h>')
		expect(content).toContain(">Method</text:h>")
	})

	it("drops an index element within a section whose table of contents was deleted whole, the section kept", async () => {
		const editing = await editOdt(
			odtBytes({
				styles: STYLES,
				body:
					'<text:section text:name="S">' +
					toc(entry(1, "Intro", "Intro", "1") + entry(2, "Old", "Old", "1")) +
					'<text:p text:style-name="Standard">Inside.</text:p></text:section>' +
					HEADINGS
			})
		)
		const session = editing.session

		expect(editing.locked).toBe(0)
		session.dispatch(session.state.tr.delete(paragraphAt(editing, 0), paragraphAt(editing, 3)))

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const content = await zipPartText(written.bytes)

		expect(content).not.toContain("text:table-of-content")
		expect(content).not.toContain("Old")
		expect(content).toContain('<text:section text:name="S"><text:p text:style-name="Standard">Inside.</text:p></text:section>')
		expect(content).toContain(">Method</text:h>")
		expect((await editOdt(written.bytes)).locked).toBe(0)
	})

	it("writes what a deleted table of contents within a section left behind in place of its index element", async () => {
		const editing = await editOdt(
			odtBytes({
				styles: STYLES,
				body:
					'<text:section text:name="S">' +
					toc(entry(1, "Intro", "Intro", "1") + entry(2, "Old", "Old", "1")) +
					'<text:p text:style-name="Standard">Inside.</text:p></text:section>' +
					HEADINGS
			})
		)
		const session = editing.session

		session.dispatch(session.state.tr.delete(paragraphAt(editing, 0) + 1, paragraphAt(editing, 2) - 1))
		session.dispatch(session.state.tr.insertText("Kept", paragraphAt(editing, 0) + 1))

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const content = await zipPartText(written.bytes)

		expect(content).not.toContain("text:table-of-content")
		expect(content).toMatch(
			/<text:section text:name="S"><text:p text:style-name="[^"]+">Kept[^<]*<\/text:p><text:p text:style-name="Standard">Inside\.<\/text:p><\/text:section>/u
		)
		expect((await editOdt(written.bytes)).locked).toBe(0)
	})

	it("writes what a deleted table of contents left behind as body paragraphs in place of its index element", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: BODY }))
		const session = editing.session

		// A selection from the title into the last entry deleted, leaving one paragraph, typed into.
		session.dispatch(session.state.tr.delete(paragraphAt(editing, 0) + 1, paragraphAt(editing, 3) - 1))
		session.dispatch(session.state.tr.insertText("Kept", paragraphAt(editing, 0) + 1))

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const content = await zipPartText(written.bytes)

		expect(content).not.toContain("text:table-of-content")
		expect(content).toMatch(/<office:text><text:p text:style-name="[^"]+">Kept<\/text:p><text:h text:style-name="Heading_20_1"/u)
		expect((await editOdt(written.bytes)).locked).toBe(0)
	})

	it("rebuilds a table of contents from the headings and writes it back into its index element", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: BODY }))

		// Gate 1 locks nothing: the table's paragraphs can be written back.
		expect(editing.locked).toBe(0)
		expect(tocRegions(editing.session)[0]?.updatable).toBe(true)

		await update(editing)

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const content = await zipPartText(written.bytes)
		const index = indexOf(content)

		// The definition and title as the source has them; the entries rebuilt in their levels' styles, linked to
		// bookmarks the headings now hold, their page numbers page references.
		expect(index).toContain(
			'<text:table-of-content-source text:outline-level="2"><text:index-title-template text:style-name="Contents_20_Heading">Contents</text:index-title-template>'
		)
		expect(index).toContain(
			'<text:index-title text:name="Table of Contents1_Head"><text:p text:style-name="Contents_20_Heading">Contents</text:p></text:index-title>'
		)
		expect(index).not.toContain("Old")

		const links = [
			...index.matchAll(
				/<text:p text:style-name="(Contents_20_\d)"><text:a xlink:type="simple" xlink:href="#([^"]+)">([^<]+)<text:tab\/><text:bookmark-ref text:reference-format="page" text:ref-name="([^"]+)">\d+<\/text:bookmark-ref><\/text:a><\/text:p>/gu
			)
		]

		expect(links.map(match => [match[1], match[3]])).toEqual([
			["Contents_20_1", "Intro"],
			["Contents_20_2", "Method"]
		])

		for (const match of links) {
			expect(match[4]).toBe(match[2])
			expect(content).toContain(
				`<text:bookmark-start text:name="${match[2] ?? ""}"/>${match[3] ?? ""}<text:bookmark-end text:name="${match[2] ?? ""}"/></text:h>`
			)
		}

		// Opened again, it is a table of contents to update still.
		const again = await editOdt(written.bytes)

		expect(again.locked).toBe(0)
		expect(tocRegions(again.session)[0]?.updatable).toBe(true)
	})

	it("rebuilds a table of one entry, read as one field", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: toc(entry(1, "Intro", "Intro", "1")) + HEADINGS }))

		expect(editing.locked).toBe(0)

		await update(editing)

		const index = indexOf(await zipPartText((await writeOdt(editing.source, await odtEditsOf(editing))).bytes))

		expect(index).toMatch(/>Intro<text:tab\/>.*>Method<text:tab\/>/u)
	})

	it("writes an entry typed into in place", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: BODY }))

		editing.session.dispatch(editing.session.state.tr.insertText("!", paragraphAt(editing, 2) + 2))

		const index = indexOf(await zipPartText((await writeOdt(editing.source, await odtEditsOf(editing))).bytes))

		expect(index).toContain(
			'<text:p text:style-name="Contents_20_2"><text:a xlink:type="simple" xlink:href="#Old|outline">O!ld<text:tab/>1</text:a></text:p>'
		)
		expect(index).toContain('<text:a xlink:type="simple" xlink:href="#Intro|outline">Intro<text:tab/>1</text:a>')
	})

	it("adds an entry of a level the table had none of in a style of its own", async () => {
		const editing = await editOdt(
			odtBytes({ styles: STYLES, body: toc(entry(1, "Intro", "Intro", "1") + entry(1, "Old", "Old", "1")) + HEADINGS })
		)

		await update(editing)

		const index = indexOf(await zipPartText((await writeOdt(editing.source, await odtEditsOf(editing))).bytes))

		expect(index).toMatch(/>Method<text:tab\/>/u)
	})

	it("adds an entry of a level whose style the document lacks in Word's style for it", async () => {
		const styles = STYLES.replace(/<style:style style:name="Contents_20_2"[\s\S]*?<\/style:style>/u, "")
		const editing = await editOdt(
			odtBytes({ styles, body: toc(entry(1, "Intro", "Intro", "1") + entry(1, "Old", "Old", "1")) + HEADINGS })
		)

		await update(editing)

		const written = await writeOdt(editing.source, await odtEditsOf(editing))
		const index = indexOf(await zipPartText(written.bytes))

		expect(index).toMatch(/>Method<text:tab\/>/u)
		expect((await editOdt(written.bytes)).locked).toBe(0)
	})

	it("keeps an entry put in a list part of its table", async () => {
		const editing = await editOdt(odtBytes({ styles: STYLES, body: BODY }))
		const session = editing.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 2) + 1)))
		expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)

		const written = await writeOdt(editing.source, await odtEditsOf(editing))

		expect(indexOf(await zipPartText(written.bytes))).toMatch(
			/<text:index-body>.*<text:list\b.*Old.*<\/text:list><\/text:index-body>/su
		)

		const again = await editOdt(written.bytes)

		expect(again.locked).toBe(0)
		expect(tocRegions(again.session)[0]?.updatable).toBe(true)
	})
})

describe("ODT tab stops counting from the indent", () => {
	it("keeps a style's tab stops in place when its paragraph is put in a list", async () => {
		const styles =
			'<style:style style:name="Standard" style:family="paragraph"/><style:style style:name="T" style:family="paragraph"><style:paragraph-properties><style:tab-stops><style:tab-stop style:position="1cm"/><style:tab-stop style:position="15cm" style:type="right" style:leader-style="dotted" style:leader-text="."/></style:tab-stops></style:paragraph-properties></style:style>'
		const editing = await editOdt(
			odtBytes({
				styles,
				body: '<text:p text:style-name="T">A<text:tab/>B<text:tab/>1</text:p><text:p text:style-name="T">C</text:p>'
			})
		)
		const session = editing.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1)))
		expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)

		const content = await zipPartText((await writeOdt(editing.source, await odtEditsOf(editing))).bytes)
		const name = /<text:list-item><text:p text:style-name="([^"]+)">A/u.exec(content)?.[1] ?? ""

		// LibreOffice counts the stops from the list's indent (36pt): the paragraph's own stops say where they were.
		expect(name).not.toBe("T")
		expect(content).toMatch(
			new RegExp(`style:name="${name}"[^>]*>.*?<style:tab-stops><style:tab-stop style:position="-7\\.65pt"/>`, "u")
		)
		// The paragraph out of the list keeps its style's stops.
		expect(content).toContain('<text:p text:style-name="T">C</text:p>')
	})
})

describe("ODT page references written from a complex field", () => {
	const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
	const SPANS =
		'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>' +
		'<style:style style:name="T2" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>'

	// A paragraph of WordprocessingML no editor command builds, written as part of a save of an edited paragraph (with
	// the styles it has). `texts`: the source text its characters take their span styles from.
	async function emitted(runs: string, texts: () => SourceText | undefined): Promise<string> {
		const editing = await editOdt(
			odtBytes({
				styles: STYLES,
				automatic: SPANS,
				body: '<text:p text:style-name="Standard">A<text:span text:style-name="T1">1</text:span><text:span text:style-name="T2">B</text:span></text:p>'
			})
		)
		const session = editing.session
		const document = parseXml(
			encodeUtf8(
				`<w:document xmlns:w="${W}"><w:body><w:p><w:pPr><w:pStyle w:val="Standard"/></w:pPr>${runs}</w:p></w:body></w:document>`
			)
		)
		const node = document.firstChildElement(document.firstChildElement(document.documentElement()))
		const paragraph = OdfEmitter.prototype.paragraph
		let markup: string | undefined
		let written = false
		const spy = vi.spyOn(OdfEmitter.prototype, "paragraph").mockImplementation(function (this: OdfEmitter, ...args) {
			// Once (blocks writes its paragraphs with this method).
			if (!written) {
				written = true
				markup = this.blocks(document, [node], texts)
			}

			return paragraph.apply(this, args)
		})

		session.dispatch(session.state.tr.insertText("x", paragraphAt(editing, 0) + 1))

		try {
			await writeOdt(editing.source, await odtEditsOf(editing))
		} finally {
			spy.mockRestore()
		}

		if (markup === undefined) throw new Error("no paragraph written")

		return markup
	}

	const BOLD = "<w:rPr><w:b/></w:rPr>"
	const field = (code: string, result: string): string =>
		'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGEREF b \\h </w:instrText></w:r>' +
		code +
		'<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
		result +
		'<w:r><w:fldChar w:fldCharType="end"/></w:r>'

	it("counts a tab in its result and text in its code, the text after it keeping its source span", async () => {
		// T1 and T2 give the same properties: B takes T2 only where it is counted as the character T2 styles.
		const markup = await emitted(
			`<w:r><w:t>A</w:t></w:r>${field(`<w:r>${BOLD}<w:t>z</w:t></w:r>`, `<w:r>${BOLD}<w:tab/><w:t>1</w:t></w:r>`)}<w:r>${BOLD}<w:t>B</w:t></w:r>`,
			() => ({ text: "Az\t1B", styles: [undefined, "T1", "T1", "T1", "T2"] })
		)

		expect(markup).toContain('<text:bookmark-ref text:reference-format="page" text:ref-name="b">1</text:bookmark-ref>')
		expect(markup).toContain('<text:span text:style-name="T2">B</text:span>')
	})

	for (const [what, object] of [
		["a picture", "<w:drawing/>"],
		["a note reference", '<w:footnoteReference w:id="1"/>']
	] as const) {
		it(`refuses ${what} in its result, which a page reference cannot hold`, async () => {
			await expect(
				emitted(`<w:r><w:t>A</w:t></w:r>${field("", `<w:r>${object}<w:t>1</w:t></w:r>`)}`, () => undefined)
			).rejects.toThrow(/the field PAGEREF/u)
		})
	}
})

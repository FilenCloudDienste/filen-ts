// @vitest-environment happy-dom
import { expect, it } from "vitest"
import { storyText } from "@filen/office/react/docx/editor"
import { NUMBERING_PART } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

const item = (text: string): string =>
	`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`

const LIST = buildDocx({
	body: p("Before") + item("One") + item("Two") + p("After"),
	parts: [
		NUMBERING_PART(
			'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
				'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
		)
	],
	relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
})

it("reads a story whole with its list numbers, as edited while the pages rest", async () => {
	const { editor } = await pagedEditor(LIST)
	const session = editor.body.session

	expect(storyText(editor, session)).toBe("Before\n1.\tOne\n2.\tTwo\nAfter")

	editor.suspend()

	const doc = session.state.doc
	const second = doc.child(0).nodeSize + doc.child(1).nodeSize

	// "Two" again before itself, and more text before the list.
	session.dispatch(session.state.tr.insert(second, doc.child(2)).insertText("Long ", 1))

	expect(storyText(editor, session)).toBe("Long Before\n1.\tOne\n2.\tTwo\n3.\tTwo\nAfter")
})

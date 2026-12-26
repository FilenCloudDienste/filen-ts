import { describe, expect, it } from "vitest"
import { NodeSelection } from "prosemirror-state"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { RevisionView } from "../core/docx/model/index"
import { docxMacroDrawing } from "../core/docx/objects/macroDrawings"
import { basicTriggerListed, basicTriggerTarget } from "../core/macros/basic/odf"
import { translateOdt } from "../core/odt/index"
import { OdtWriteRefusal } from "../core/odt/write/writer"
import { inspectMacros } from "../dom/macros/inspect"
import { basicListeners, macroOdt, type OdfMacroLibrary } from "./macros/fixtures/odf"
import { macroCryptoDeps } from "./macros/fixtures/signature"
import { editOdt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// LibreOffice Basic triggers in an OpenDocument text: a shape's click and a push button's action are carried on the
// drawings the translation makes (a push button as a face showing its label), found under a press for the view to
// offer, and kept when the document is saved; a hover binding and an unbound control carry nothing.

const LIBRARIES: readonly OdfMacroLibrary[] = [
	{ name: "Standard", modules: [{ name: "Module1", source: "Sub Main\nEnd Sub\nSub Hover\nEnd Sub\n" }] }
]
const GRAPHIC =
	'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4" style:wrap="none"/></style:style>' +
	'<style:style style:name="gr2" style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none" style:wrap="none"/></style:style>' +
	'<style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style>' +
	'<style:style style:name="T2" style:family="text"><style:text-properties fo:color="#ffffff"/></style:style>'
const PLACE = 'text:anchor-type="paragraph" svg:width="4cm" svg:height="1cm"'
const FORMS =
	'<form:form form:name="Standard">' +
	`<form:button form:name="Run" xml:id="c1" form:id="c1" form:label="Run it">${basicListeners("form:performaction")}</form:button>` +
	'<form:button form:name="Plain" xml:id="c2" form:id="c2" form:label="Plain"/>' +
	"</form:form>"

// A shape showing neither fill nor outline, its only text `text` (a paragraph's content).
function bare(name: string, text: string): string {
	return `<text:p><draw:custom-shape draw:name="${name}" draw:style-name="gr2" ${PLACE} svg:x="1cm" svg:y="0cm">${basicListeners("dom:click")}<text:p>${text}</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></text:p>`
}

// A member of a group: a filled shape at (x, 0) cm.
function member(name: string, x: number, listeners = ""): string {
	return `<draw:custom-shape draw:name="${name}" draw:style-name="gr1" svg:width="2cm" svg:height="1cm" svg:x="${String(x)}cm" svg:y="0cm">${listeners}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
}

function document(body: string): Uint8Array {
	return macroOdt({ libraries: LIBRARIES, paragraphs: ["Hello"], automatic: GRAPHIC, forms: FORMS, body })
}

function shape(name: string, y: string, listeners: string, text = true): string {
	return `<draw:custom-shape draw:name="${name}" draw:style-name="gr1" ${PLACE} svg:x="1cm" svg:y="${y}">${listeners}${text ? `<text:p>${name}</text:p>` : ""}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
}

const CLICKED = `<text:p>One ${shape("Clicked", "0cm", basicListeners("dom:click"))} two</text:p>`
// Without text: the writer writes a moved shape of its own (a shape's text is kept only as the source has it).
const CLICKED_PLAIN = `<text:p>One ${shape("Clicked", "0cm", basicListeners("dom:click"), false)} two</text:p>`
const HOVERED = `<text:p>${shape("Hovered", "0cm", basicListeners("dom:mouseover", "Standard.Module1.Hover"))}</text:p>`
const BUTTON = `<text:p>Three <draw:control draw:name="Run button" draw:control="c1" ${PLACE} svg:x="1cm" svg:y="0cm"/> four</text:p>`
const PLAIN = `<text:p><draw:control draw:name="Plain button" draw:control="c2" ${PLACE} svg:x="1cm" svg:y="0cm"/></text:p>`

async function translated(bytes: Uint8Array) {
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return { translation: read.translation, xml: decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array) }
}

// The drawings of the body, in order.
function drawings(opened: OdtEditing): number[] {
	const out: number[] = []

	opened.session.state.doc.descendants((node, pos) => {
		if (node.type.name === "drawing") out.push(pos)

		return true
	})

	return out
}

// The macro press at the middle of the drawing at `pos`, as the view asks for one.
function press(opened: OdtEditing, pos: number) {
	const editor = opened.editor
	const located = editor.geometry.locate(pos)

	if (located === undefined) throw new Error("not laid out")

	for (let page = 0; page < 3; page++) {
		const drawn = editor.page(page)

		if (drawn === undefined) continue

		for (let y = 0; y < 1100; y += 4)
			for (let x = 0; x < 800; x += 8) {
				const hit = editor.hitObject(page, x, y, 1, kind => kind === "macroDrawing")

				if (hit?.pos === pos) return { hit, drawing: docxMacroDrawing(editor, hit, 0.1) }
			}
	}

	return undefined
}

describe("LibreOffice Basic triggers in an OpenDocument text", () => {
	it("carries a shape's click and a bound push button's action on their drawings, and nothing else", async () => {
		const { xml } = await translated(document(CLICKED + HOVERED + BUTTON + PLAIN))
		const actions = [...xml.matchAll(/<a:hlinkClick [^>]*action="([^"]*)"/gu)].map(match => match[1])

		expect(actions).toHaveLength(2)
		expect(actions.every(action => basicTriggerTarget((action ?? "").replace(/&amp;/gu, "&"))?.procedure === "Main")).toBe(true)
		// The bound button is a face showing its label; the unbound one is not drawn.
		expect(xml).toContain("Run it")
		expect(xml).not.toContain('name="Plain button"')
		expect(xml.match(/<a:ext uri="urn:oasis:names:tc:opendocument:xmlns:form:1.0"\/>/gu)).toHaveLength(1)
	})

	it("draws a bound push button in a later content batch than the forms that hold it", async () => {
		// About 600 KB of paragraphs: content.xml is translated in several batches, its forms only in the first.
		const filler = Array.from({ length: 4000 }, (_, index) => `Filler paragraph ${String(index)} with some words to give it length.`)
		const { xml } = await translated(
			macroOdt({ libraries: LIBRARIES, paragraphs: filler, automatic: GRAPHIC, forms: FORMS, body: BUTTON + PLAIN })
		)

		expect(xml).toContain("Run it")
		expect(xml).not.toContain('name="Plain button"')
	})

	it("finds a bound drawing under a press, its label included, as drawn; never an unbound one", async () => {
		const bytes = document(CLICKED + HOVERED + BUTTON)
		const inspection = await inspectMacros(bytes, { deps: macroCryptoDeps })

		if (inspection.kind !== "project" || !inspection.project.readable) throw new Error(inspection.kind)

		const opened = await editOdt(bytes, { prove: false })
		const [clicked, hovered, button] = drawings(opened)

		if (clicked === undefined || hovered === undefined || button === undefined) throw new Error("not drawn")

		const onClicked = press(opened, clicked)
		const onButton = press(opened, button)

		expect(press(opened, hovered)).toBeUndefined()
		expect(onClicked?.drawing).toMatchObject({ name: "Clicked", hidden: false, fillAlpha: 1, visibleText: true, picture: false })
		expect(onButton?.drawing).toMatchObject({ name: "Run button", hidden: false, visibleText: true })
		expect(onButton?.drawing?.fillAlpha).toBeGreaterThan(0)

		for (const found of [onClicked, onButton]) {
			const target = basicTriggerTarget(found?.drawing?.target ?? "")

			expect(target !== undefined && basicTriggerListed(inspection.project.events, target)).toBe(true)
		}
	})

	it("keeps the bindings when saved: unchanged as written, a moved shape's click written on it", async () => {
		const opened = await editOdt(document(CLICKED_PLAIN + BUTTON))

		expect(opened.locked).toBe(0)

		const untouched = await zipPartText((await saveOdt(opened)).bytes)

		expect(untouched).toContain('draw:control="c1"')
		expect(untouched).toContain('script:event-name="dom:click"')

		const [clicked] = drawings(opened)

		if (clicked === undefined) throw new Error("not drawn")

		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, clicked)))
		expect(await opened.editor.execute({ type: "drawing.position", x: 254_000, y: 127_000 })).toBe(true)

		const moved = await zipPartText((await saveOdt(opened)).bytes)
		const written = /<draw:custom-shape [^>]*svg:x="20pt"[^>]*>(.*?)<\/draw:custom-shape>/u.exec(moved)?.[1] ?? ""

		expect(written).toMatch(
			/<script:event-listener script:event-name="dom:click" script:language="ooo:script" xlink:href="vnd\.sun\.star\.script:Standard\.Module1\.Main\?language=Basic&amp;location=document"/u
		)
		expect(moved).toContain('draw:control="c1"')
		expect((await inspectMacros((await saveOdt(opened)).bytes, { deps: macroCryptoDeps })).kind).toBe("project")
	})

	it("refuses to save a moved push button, which no drawing writes back as its control", async () => {
		const opened = await editOdt(document(BUTTON))
		const [button] = drawings(opened)

		if (button === undefined) throw new Error("not drawn")

		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, button)))
		expect(await opened.editor.execute({ type: "drawing.position", x: 254_000, y: 127_000 })).toBe(true)
		await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
	})

	it("takes text the view does not draw as no text: hidden, or in the page's colour", async () => {
		for (const [text, shown] of [
			["Run", true],
			['<text:span text:style-name="T1">Run</text:span>', false],
			['<text:span text:style-name="T2">Run</text:span>', false],
			['<text:span text:style-name="T1">Run</text:span> ', false]
		] as const) {
			const opened = await editOdt(document(bare("Bare", text)), { prove: false })
			const [bound] = drawings(opened)

			if (bound === undefined) throw new Error("not drawn")

			const found = press(opened, bound)

			expect(found?.drawing).toMatchObject({ name: "Bare", fillAlpha: undefined, lineAlpha: undefined, visibleText: shown })
		}
	})

	it("writes a moved shape's binding after its description, where a shape takes it", async () => {
		const described = `<text:p>One <draw:custom-shape draw:name="Clicked" draw:style-name="gr1" ${PLACE} svg:x="1cm" svg:y="0cm"><svg:desc>About</svg:desc>${basicListeners("dom:click")}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape> two</text:p>`
		const opened = await editOdt(document(described))
		const [clicked] = drawings(opened)

		if (clicked === undefined) throw new Error("not drawn")

		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, clicked)))
		expect(await opened.editor.execute({ type: "drawing.position", x: 254_000, y: 127_000 })).toBe(true)

		const moved = await zipPartText((await saveOdt(opened)).bytes)
		const written = /<draw:custom-shape [^>]*svg:x="20pt"[^>]*>(.*?)<\/draw:custom-shape>/u.exec(moved)?.[1] ?? ""

		expect(written).toMatch(/^<svg:desc>About<\/svg:desc><office:event-listeners /u)
	})

	it("gives a group's click to its members drawn apart, never written onto them", async () => {
		const grouped = `<text:p>One <draw:g text:anchor-type="paragraph" draw:z-index="0">${basicListeners("dom:click")}${member("Left", 1)}${member("Right", 4, basicListeners("dom:click", "Standard.Module1.Hover"))}</draw:g> two</text:p>`
		const { xml } = await translated(document(grouped))
		const actions = [...xml.matchAll(/<a:hlinkClick [^>]*action="([^"]*)"[^>]*>(.*?)<\/a:hlinkClick>/gu)].map(match => [
			basicTriggerTarget((match[1] ?? "").replace(/&amp;/gu, "&"))?.procedure,
			match[2]
		])

		// The member without a binding of its own takes the group's, marked as the group's; the other keeps its own.
		expect(actions).toEqual([
			["Main", '<a:extLst><a:ext uri="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"/></a:extLst>'],
			["Hover", ""]
		])

		const opened = await editOdt(document(grouped), { prove: false })
		const [left, right] = drawings(opened)

		if (left === undefined || right === undefined) throw new Error("not drawn")

		expect(basicTriggerTarget(press(opened, left)?.drawing?.target ?? "")?.procedure).toBe("Main")
		expect(basicTriggerTarget(press(opened, right)?.drawing?.target ?? "")?.procedure).toBe("Hover")
	})

	it("presses an as-char group on the member under the press: its own binding, else the group's", async () => {
		const asChar = (listeners: string): string =>
			`<text:p>One <draw:g text:anchor-type="as-char">${listeners}${member("Left", 0)}${member("Right", 3, basicListeners("dom:click", "Standard.Module1.Hover"))}</draw:g> two</text:p>`

		for (const [listeners, left] of [
			[basicListeners("dom:click"), "Main"],
			["", undefined]
		] as const) {
			const opened = await editOdt(document(asChar(listeners)), { prove: false })
			const [group] = drawings(opened)

			if (group === undefined) throw new Error("not drawn")

			const procedures = new Set<string | undefined>()

			for (let y = 0; y < 1100; y += 4)
				for (let x = 0; x < 800; x += 4) {
					const hit = opened.editor.hitObject(0, x, y, 1, kind => kind === "macroDrawing")

					if (hit?.pos !== group) continue

					const drawing = docxMacroDrawing(opened.editor, hit, 0.1)

					expect(drawing).toMatchObject({ fillAlpha: 1, hidden: false })
					procedures.add(`${drawing?.name ?? ""}:${basicTriggerTarget(drawing?.target ?? "")?.procedure ?? ""}`)
				}

			expect([...procedures].sort()).toEqual(left === undefined ? ["Right:Hover"] : ["Left:Main", "Right:Hover"])
		}
	})

	it("takes a tracked insertion as no text in the original view, which does not draw it", async () => {
		const region =
			'<text:tracked-changes><text:changed-region text:id="ct1"><text:insertion><office:change-info xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>A</dc:creator><dc:date>2026-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes>'
		const inserted = '<text:change-start text:change-id="ct1"/>Run<text:change-end text:change-id="ct1"/>'
		const opened = await editOdt(document(region + bare("Bare", inserted)), { prove: false })
		const [bound] = drawings(opened)

		if (bound === undefined) throw new Error("not drawn")

		expect(press(opened, bound)?.drawing).toMatchObject({ fillAlpha: undefined, lineAlpha: undefined, visibleText: true })
		expect(opened.editor.setView(RevisionView.Original)).toBe(true)
		await opened.editor.whenSettled()
		expect(press(opened, bound)?.drawing).toMatchObject({ fillAlpha: undefined, lineAlpha: undefined, visibleText: false })
	})

	it("reads a shape's text as edited: its only text deleted, it shows none", async () => {
		const opened = await editOdt(document(bare("Bare", "Run")), { prove: false })
		const [bound] = drawings(opened)

		if (bound === undefined) throw new Error("not drawn")

		expect(press(opened, bound)?.drawing?.visibleText).toBe(true)

		let session: ReturnType<typeof opened.editor.storySession>

		for (let story = 0; story < 64 && session === undefined; story++) {
			const candidate = opened.editor.storySession(story)

			if (candidate !== undefined && candidate !== opened.session && candidate.state.doc.textContent === "Run") session = candidate
		}

		if (session === undefined) throw new Error("no text box story")

		let from = -1

		session.state.doc.descendants((node, pos) => {
			if (node.isText && from < 0) from = pos

			return from < 0
		})
		session.dispatch(session.state.tr.delete(from, from + 3))
		await opened.editor.whenSettled()
		expect(press(opened, bound)?.drawing?.visibleText).toBe(false)
	})

	it("presses a turned member of an as-char group where it is drawn, and no member of a group turned whole", async () => {
		// "Left" (2cm by 1cm) a quarter turn about the corner, then placed so its centre is at (1cm, 0.5cm): drawn 1cm
		// wide and 2cm tall over its unturned box's middle fifth of the group's 5cm width.
		const turned = `<draw:custom-shape draw:name="Left" draw:style-name="gr1" svg:width="2cm" svg:height="1cm" draw:transform="rotate (1.5707963267949) translate (0.5cm 1.5cm)">${basicListeners("dom:click")}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
		const grouped = `<text:p>One <draw:g text:anchor-type="as-char">${turned}${member("Right", 3, basicListeners("dom:click", "Standard.Module1.Hover"))}</draw:g> two</text:p>`
		// (An OpenDocument text turns no group: the save has no form for one turned.)
		const opened = await editOdt(document(grouped), { prove: false, format: "docx" })
		const [group] = drawings(opened)

		if (group === undefined) throw new Error("not drawn")

		// Fractions of the group's width where each member was pressed.
		const scan = (): Map<string, number[]> => {
			const found = new Map<string, number[]>()

			for (let y = 0; y < 1100; y += 2)
				for (let x = 0; x < 800; x += 2) {
					const hit = opened.editor.hitObject(0, x, y, 1, kind => kind === "macroDrawing")

					if (hit?.pos !== group || hit.box === undefined) continue

					const name = docxMacroDrawing(opened.editor, hit, 0.1)?.name ?? ""
					const list = found.get(name) ?? []

					list.push((x - hit.box.x) / hit.box.width)
					found.set(name, list)
				}

			return found
		}

		const before = scan()
		const left = before.get("Left") ?? []

		expect(left.length).toBeGreaterThan(0)
		expect(before.get("Right")?.length ?? 0).toBeGreaterThan(0)
		// Only where it is drawn: never over the ends of its unturned box.
		expect(Math.min(...left)).toBeGreaterThan(0.08)
		expect(Math.max(...left)).toBeLessThan(0.32)

		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, group)))
		expect(await opened.editor.execute({ type: "drawing.rotate", by: 90 })).toBe(true)
		await opened.editor.whenSettled()
		expect(scan().size).toBe(0)
	})
})

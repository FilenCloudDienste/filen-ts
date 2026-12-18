import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DocxDrawings } from "../core/docx/drawing"
import { DocxEditorSession, openDocxEditContext, parseDocxEditorCommand, type DocxListLevelDefinition } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { ObjectKind } from "../core/docx/layout/objects"
import { StoryCounters } from "../core/docx/reflow/counters"
import type { PictureBullet } from "../core/docx/numbering/index"
import { mediaInUse, releaseUnusedMedia } from "../core/docx/objects/edit"
import { pendingPictures, planNumbering } from "../core/docx/write/numbering"
import { NUMBERING_PART, openBytes } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Picture bullets (w:numPicBullet, ECMA-376 §17.9.20): drawn in place of the marker's text on the pages and in the
// reflowed view, defined by list.define with a picture, written as Word writes them (a VML picture related from
// numbering.xml) and read back.

function u32(value: number): number[] {
	return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}

function chunk(type: string, data: readonly number[]): number[] {
	return [...u32(data.length), ...[...type].map(c => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
}

// A PNG header of a width x height picture; the pixels are not needed to place it.
function png(width: number, height: number): Uint8Array {
	return new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
		...chunk("IEND", [])
	])
}

const decoder = new TextDecoder()

const PICTURE_NUMBERING = NUMBERING_PART(
	'<w:numPicBullet w:numPicBulletId="0"><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" ' +
		'style="width:18pt;height:9pt" o:bullet="t"><v:imagedata xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
		'r:id="rIdPic" o:title=""/></v:shape></w:pict></w:numPicBullet>' +
		'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val=""/>' +
		'<w:lvlPicBulletId w:val="0"/><w:lvlJc w:val="left"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/>' +
		'<w:lvlText w:val=""/><w:lvlPicBulletId w:val="7"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>' +
		'<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>'
)

const NUMBERING_RELS =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
	'<Relationship Id="rIdPic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/bullet.png"/></Relationships>'

const item = (text: string, ilvl = 0): string => p(text, `<w:numPr><w:ilvl w:val="${String(ilvl)}"/><w:numId w:val="1"/></w:numPr>`)

function pictureDocx(body: string): Uint8Array {
	return buildDocx({
		body,
		parts: [
			PICTURE_NUMBERING,
			{ name: "word/_rels/numbering.xml.rels", data: NUMBERING_RELS },
			{ name: "word/media/bullet.png", data: png(40, 20) }
		],
		relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
	})
}

function bullets(editor: PagedEditor): PictureBullet[] {
	const objects = editor.layout.objects

	return [...objects.bullets].filter(([id]) => objects.kinds[id] === ObjectKind.PICTURE_BULLET).map(([, bullet]) => bullet)
}

async function partText(bytes: Uint8Array, name: string): Promise<string | undefined> {
	const opened = await openBytes(bytes)

	return opened.pkg.has(name) ? decoder.decode(await opened.pkg.opc.read(name)) : undefined
}

function selectAll(editor: PagedEditor): void {
	const session = editor.body.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
}

const pictureLevel = (picture: number): DocxListLevelDefinition => ({ format: "bullet", text: "•", start: 1, jc: "left", picture })

describe("docx picture bullets of a document", () => {
	it("draws the picture in place of the marker's text, as tall as the text and in the picture's proportions", async () => {
		const { editor } = await pagedEditor(pictureDocx(item("One") + item("Two")))

		await settleAll(editor)

		const drawn = bullets(editor)

		expect(drawn).toHaveLength(1)
		expect(drawn[0]).toMatchObject({ id: 0, relationshipId: "rIdPic", aspect: 2 })

		const objects = editor.layout.objects
		const id = [...objects.bullets.keys()][0] ?? -1

		expect((objects.widths[id] ?? 0) / (objects.heights[id] ?? 1)).toBeCloseTo(2)
		// Copied, the marker reads as a bullet.
		expect(editor.geometry.markerText(1)).toBe("•\t")

		// The reflowed view is given the picture to draw, its text a bullet for copies.
		const session = editor.body.session
		const doc = session.state.doc
		const counted: [string, PictureBullet | undefined][] = []

		new StoryCounters(editor, session).count(
			session,
			doc,
			0,
			doc.childCount,
			index => editor.body.edits.starts[index] ?? doc.content.size,
			(_pos, text, _paragraph, _suffix, _value, picture) => counted.push([text, picture]),
			() => undefined
		)
		expect(counted).toEqual([
			["•", drawn[0]],
			["•", drawn[0]]
		])

		const drawing = await (await DocxDrawings.open(editor.edits.model)).pictureBullet(drawn[0] as PictureBullet)

		expect(drawing.kind).toBe("drawing")
		expect(drawing.kind === "drawing" ? drawing.list.images.map(image => image.partName) : []).toEqual(["word/media/bullet.png"])
	})

	it("shows the level's own text where it names a picture bullet the part does not hold", async () => {
		const { editor } = await pagedEditor(pictureDocx(item("Sub", 1)))

		await settleAll(editor)
		expect(bullets(editor)).toHaveLength(0)
		expect(editor.geometry.markerText(1)).toBe("\t")
	})
})

describe("docx picture bullets from list.define", () => {
	it("takes a picture handle on a bullet level only", () => {
		const bullet = { format: "bullet", text: "•", start: 1, jc: "left" }

		expect(parseDocxEditorCommand({ type: "list.define", levels: [{ ...bullet, picture: 3 }] })).toEqual({
			type: "list.define",
			levels: [{ ...bullet, picture: 3 }]
		})
		expect(parseDocxEditorCommand({ type: "list.define", levels: [{ ...bullet, picture: 0 }] })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "list.define", levels: [{ ...bullet, picture: "3" }] })).toBeUndefined()
		expect(
			parseDocxEditorCommand({ type: "list.define", levels: [{ format: "decimal", text: "%1.", start: 1, jc: "left", picture: 3 }] })
		).toBeUndefined()
	})

	it("refuses a picture the editor does not hold or cannot show", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: p("Alpha") }))
		const text = editor.addMedia(new TextEncoder().encode("not a picture")) as number

		await settleAll(editor)
		selectAll(editor)
		expect(await editor.execute({ type: "list.define", levels: [pictureLevel(999)] })).toBe(false)
		expect(await editor.execute({ type: "list.define", levels: [pictureLevel(text)] })).toBe(false)
	})

	it("refuses a picture in a document saved as RTF or ODT, whose saves write none", async () => {
		const bytes = buildDocx({ body: p("Alpha") })
		const opened = await openBytes(bytes)

		for (const format of ["rtf", "odt"] as const) {
			const context = await openDocxEditContext(opened.pkg, opened.model, { format })
			const session = new DocxEditorSession(context)
			const handle = context.media.add(png(16, 16)) as number

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))
			expect(session.execute({ type: "list.define", levels: [pictureLevel(handle)] })).toBe(false)
			expect(session.execute({ type: "list.define", levels: [{ format: "bullet", text: "•", start: 1, jc: "left" }] })).toBe(true)
		}
	})

	it("lays the new list out with its picture from the editor's media, and saves it as Word writes one", async () => {
		const { editor, pkg, context } = await pagedEditor(buildDocx({ body: p("Alpha") + p("Beta") }))
		const handle = editor.addMedia(png(32, 16)) as number

		await settleAll(editor)
		selectAll(editor)
		expect(await editor.execute({ type: "list.define", levels: [pictureLevel(handle)] })).toBe(true)
		await settleAll(editor)

		// Laid out before a save: the picture is the editor's.
		const drawn = bullets(editor)

		expect(drawn).toHaveLength(1)
		expect(drawn[0]?.relationshipId).toBe(`filenMedia${String(handle)}`)
		expect(drawn[0]?.aspect).toBeCloseTo(2)

		const drawing = await (await DocxDrawings.open(editor.edits.model)).pictureBullet(drawn[0] as PictureBullet)

		expect(drawing.kind === "drawing" ? drawing.list.images.map(image => image.partName) : []).toEqual([
			`word/media/filen-media-${String(handle)}`
		])

		// A save keeps the picture (a list holds it), and writes it related from the new numbering part.
		releaseUnusedMedia(
			context,
			editor.sessions.map(session => session.state)
		)
		expect(context.media.bytes(handle)).toBeDefined()
		expect(mediaInUse([], context).has(handle)).toBe(true)

		const result = await saveDocx({ pkg, context, sessions: editor.sessions })
		const bytes = result.bytes as Uint8Array
		const numbering = (await partText(bytes, "word/numbering.xml")) ?? ""
		const rels = (await partText(bytes, "word/_rels/numbering.xml.rels")) ?? ""

		expect(numbering).toMatch(
			/^<\?xml[^>]*\?>\r\n<w:numbering [^>]*><w:numPicBullet w:numPicBulletId="0"><w:pict><v:shape [^>]*style="width:18pt;height:9pt" o:bullet="t"><v:imagedata [^>]*r:id="rId1" o:title=""\/><\/v:shape><\/w:pict><\/w:numPicBullet><w:abstractNum /u
		)
		expect(numbering).toContain('<w:lvlText w:val="•"/><w:lvlPicBulletId w:val="0"/><w:lvlJc w:val="left"/>')
		expect(rels).toContain(
			'Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"'
		)
		expect(await partText(bytes, "word/media/image1.png")).toBeDefined()

		// Read back, it draws from the saved picture.
		const saved = await pagedEditor(bytes)

		await settleAll(saved.editor)

		const reread = bullets(saved.editor)

		expect(reread).toHaveLength(1)

		const again = await (await DocxDrawings.open(saved.editor.edits.model)).pictureBullet(reread[0] as PictureBullet)

		expect(again.kind === "drawing" ? again.list.images.map(image => image.partName) : []).toEqual(["word/media/image1.png"])
	})

	it("adds new picture bullets after a document's own, numbered after them", async () => {
		const { editor } = await pagedEditor(pictureDocx(item("One")))
		const handle = editor.addMedia(png(16, 16)) as number

		await settleAll(editor)
		selectAll(editor)
		expect(await editor.execute({ type: "list.define", levels: [pictureLevel(handle)] })).toBe(true)

		const session = editor.body.session
		const planned = planNumbering(
			session.context.numbering?.document,
			session.context.numbering,
			session.newLists,
			pendingPictures(session.context.media)
		)
		const xml = decoder.decode(planned.bytes() ?? new Uint8Array())
		const order = [...xml.matchAll(/<w:(numPicBullet|abstractNum) w:(?:numPicBulletId|abstractNumId)="(\d+)"/gu)].map(
			match => `${match[1] ?? ""}${match[2] ?? ""}`
		)

		expect(order).toEqual(["numPicBullet0", "numPicBullet1", "abstractNum1"])
		expect(xml).toContain(`r:id="filenMedia${String(handle)}"`)
		// The list's level takes the picture through its w:num's override.
		expect(xml).toMatch(/<w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0">.*<w:lvlPicBulletId w:val="1"\/>/u)
	})
})

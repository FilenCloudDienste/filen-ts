import * as mupdf from "mupdf"
import { afterEach, describe, expect, it } from "vitest"
import {
	parsePdfDate,
	parseXfdf,
	pdfDateString,
	writeXfdf,
	XFDF_MAX_BYTES,
	XfdfError,
	type XfdfAnnotation,
	type XfdfObject
} from "../../core/pdfedit/xfdf"
import { ANNOTATION_COMMANDS, XFDF_EMPTY, XFDF_INVALID } from "../../dom/pdfedit/commands/annotations"
import {
	addCallout,
	addDocumentAttachment,
	addFileAttachment,
	addImageStamp,
	addInk,
	addMeasure,
	addPolyShape,
	addReply,
	addShape,
	addStickyNote,
	addTextMarkup,
	attachmentName,
	importXfdf,
	listAnnotationAttachments,
	listAnnotations,
	listDocumentAttachments,
	readAttachment,
	readCommentThreads,
	readXfdfPage,
	removeDocumentAttachment,
	resizeAnnotation,
	setReviewState,
	withPageScope
} from "../../dom/pdfedit/annotations"
import { makePdf } from "./fixtures"
import { startEngine, stopEngines } from "./harness"
import { budget } from "../timing"

// Comments exchanged as XFDF (parsed, written, exported from and imported into MuPDF documents, as one engine command)
// and files attached to a document or a page.

afterEach(stopEngines)

const TIMEOUT = budget(30_000)
const NOW = new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
const AUTHOR = "Ann Lee"

function open(bytes: Uint8Array = makePdf({ pages: 2 })): mupdf.PDFDocument {
	const document = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	return document
}

function save(document: mupdf.PDFDocument): Uint8Array {
	return document.saveToBuffer("garbage=compact,compress").asUint8Array().slice()
}

function exportAll(document: mupdf.PDFDocument): XfdfAnnotation[] {
	return withPageScope(document, () => Array.from({ length: document.countPages() }, (_, page) => readXfdfPage(document, page)).flat())
}

// A two-page PDF whose second page is turned a quarter (/Rotate 90): its page space is not its user space.
function rotatedPdf(): Uint8Array {
	const document = open()

	document.findPage(1).put("Rotate", 90)

	return save(document)
}

function near(a: readonly number[], b: readonly number[]): void {
	expect(a).toHaveLength(b.length)
	a.forEach((value, index) => {
		expect(value).toBeCloseTo(b[index] ?? Number.NaN, 1)
	})
}

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">
<annots>
<highlight page="0" rect="70,715,160,745" color="#FFFF00" name="h1" title="Bo" subject="Highlight" date="D:20250102030405+01'00'" creationdate="D:20250101000000Z" flags="print" opacity="0.5" coords="72,745,160,745,72,715,160,715"><contents>Check this</contents></highlight>
<text page="0" rect="72,715,92,735" name="r1" title="Cy" inreplyto="h1" replyType="reply" date="D:20250103000000Z"><contents-richtext><body xmlns="http://www.w3.org/1999/xhtml"><p>First</p><p>Second &amp; more</p></body></contents-richtext></text>
<text page="0" rect="72,715,92,735" name="s1" title="Cy" inreplyto="h1" statemodel="Review" state="Accepted"/>
<ink page="1" rect="100,100,200,200" color="#0000FF" width="3" name="i1"><inklist><gesture>100,100;150,150;200,120</gesture><gesture>110,190;190,190</gesture></inklist></ink>
<line page="1" rect="0,0,300,300" start="10,20" end="200,250" head="OpenArrow" tail="None" name="l1"/>
<polygon page="1" rect="0,0,300,300" interior-color="#00FF00" name="p1"><vertices>10,10;100,10;55,90</vertices></polygon>
<freetext page="1" rect="300,600,500,650" justification="centered" name="f1"><defaultappearance>/Cour 14 Tf 1 0 0 rg</defaultappearance><contents>Boxed</contents></freetext>
<stamp page="1" rect="300,300,400,350" icon="Approved" name="st1"/>
<fileattachment page="0" rect="1,1,2,2"/>
<square page="7" rect="1,1,50,50" name="away"/>
<circle page="0" rect="broken"/>
</annots>
<f href="report.pdf"/>
</xfdf>`

describe("XFDF files", () => {
	it("reads every comment kind with its geometry, style, dates, rich text and replies", () => {
		const entries = parseXfdf(SAMPLE)

		expect(entries.map(entry => entry.subtype)).toEqual([
			"Highlight",
			"Text",
			"Text",
			"Ink",
			"Line",
			"Polygon",
			"FreeText",
			"Stamp",
			"Square"
		])

		const [highlight, reply, state, ink, line, polygon, freeText, stamp] = entries

		expect(highlight).toMatchObject({
			page: 0,
			rect: [70, 715, 160, 745],
			name: "h1",
			author: "Bo",
			subject: "Highlight",
			contents: "Check this",
			color: [1, 1, 0],
			opacity: 0.5,
			flags: 4,
			quads: [72, 745, 160, 745, 72, 715, 160, 715],
			created: Date.UTC(2025, 0, 1),
			modified: Date.UTC(2025, 0, 2, 2, 4, 5)
		})
		expect(reply).toMatchObject({ inReplyTo: "h1", replyType: "reply", contents: "First\nSecond & more" })
		expect(state).toMatchObject({ inReplyTo: "h1", stateModel: "Review", state: "Accepted" })
		expect(ink?.ink).toEqual([
			[100, 100, 150, 150, 200, 120],
			[110, 190, 190, 190]
		])
		expect(ink).toMatchObject({ width: 3, color: [0, 0, 1] })
		expect(line).toMatchObject({ line: [10, 20, 200, 250], lineEndings: ["OpenArrow", "None"] })
		expect(polygon).toMatchObject({ vertices: [10, 10, 100, 10, 55, 90], interiorColor: [0, 1, 0] })
		expect(freeText).toMatchObject({ align: "center", defaultAppearance: "/Cour 14 Tf 1 0 0 rg", contents: "Boxed" })
		expect(stamp?.icon).toBe("Approved")
	})

	it("writes a file that reads back the same", () => {
		const entries = parseXfdf(SAMPLE)
		const written = writeXfdf(entries, "report <1>.pdf")

		expect(written).toContain('<f href="report &lt;1>.pdf"/>')
		expect(parseXfdf(written)).toEqual(entries)
	})

	it("reads intents, border styles, clouds, callouts, captions and measurements", () => {
		const [callout, cloud, measured, dashed] = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<freetext page="0" rect="100,100,300,200" width="1" intent="FreeTextCallout" callout="100,100,150,150,200,150" head="ClosedArrow"/>
<polygon page="0" rect="0,0,100,100" intent="PolygonCloud" style="cloudy" intensity="2"><vertices>0,0;100,0;50,90</vertices></polygon>
<line page="0" rect="0,0,100,100" start="0,0" end="72,0" intent="LineDimension" caption="yes"><measure rateValue="1 in = 1 in"><axis u="in" c="0.0138889" d="0.01"/><distance u="in" c="1" d="100" f="D"/><bogus u="x" c="1"/></measure></line>
<square page="0" rect="0,0,10,10" style="dash" dashes="3,2" intent="bad name!"/>
</annots></xfdf>`)

		expect(callout).toMatchObject({
			width: 1,
			intent: "FreeTextCallout",
			callout: [100, 100, 150, 150, 200, 150],
			calloutEnding: "ClosedArrow",
			lineEndings: null
		})
		expect(cloud).toMatchObject({ intent: "PolygonCloud", cloudy: 2, borderStyle: null })
		expect(measured).toMatchObject({
			intent: "LineDimension",
			caption: true,
			measure: {
				rate: "1 in = 1 in",
				axis: [{ unit: "in", factor: 0.0138889, precision: 100, display: null }],
				yAxis: [],
				distance: [{ unit: "in", factor: 1, precision: 100, display: "D" }],
				area: []
			}
		})
		expect(dashed).toMatchObject({ intent: null, borderStyle: "dash", dashes: [3, 2], cloudy: null })

		const written = writeXfdf(
			[callout, cloud, measured, dashed].filter(entry => entry !== undefined),
			null
		)

		expect(parseXfdf(written)).toEqual([callout, cloud, measured, dashed])
	})

	it("carries an image stamp's appearance as XFDF's appearance element, never as a stamp name", () => {
		// An appearance in the XML object form other editors write: a form drawing one image, its data hex.
		const inner =
			"<?xml version='1.0' encoding='UTF-8' ?><DICT KEY='AP'><STREAM KEY='N'><ARRAY KEY='BBox'><FIXED VAL='0.0'/><FIXED VAL='0.0'/><INT VAL='2'/><INT VAL='1'/></ARRAY><INT KEY='Length' VAL='999'/><DICT KEY='Resources'><DICT KEY='XObject'><STREAM KEY='Im0'><INT KEY='BitsPerComponent' VAL='8'/><NAME KEY='ColorSpace' VAL='DeviceRGB'/><INT KEY='Height' VAL='1'/><NAME KEY='Subtype' VAL='Image'/><INT KEY='Width' VAL='2'/><BOOL KEY='Interpolate' VAL='true'/><STRING KEY='Note' VAL='a &amp; b'/><NULL KEY='Gone'/><DATA MODE='RAW' ENCODING='HEX'>FF0000 00ff0</DATA></STREAM></DICT></DICT><NAME KEY='Subtype' VAL='Form'/><DATA MODE='FILTERED' ENCODING='ASCII'>q 2 0 0 1 0 0 cm /Im0 Do Q</DATA></STREAM></DICT>"
		const encoded = btoa(inner)
		const [stamp, broken, other] = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<stamp page="0" rect="0,0,10,10" intent="StampImage"><appearance>${encoded.slice(0, 40)}
${encoded.slice(40)}</appearance></stamp>
<stamp page="0" rect="0,0,10,10"><appearance>${btoa('<DICT KEY="AP"><STREAM KEY="N"><INT KEY="Width" VAL="x"/></STREAM></DICT>')}</appearance></stamp>
<square page="0" rect="0,0,10,10"><appearance>${encoded}</appearance></square>
</annots></xfdf>`)
		const image = {
			type: "stream",
			entries: [
				["BitsPerComponent", { type: "int", value: 8 }],
				["ColorSpace", { type: "name", value: "DeviceRGB" }],
				["Height", { type: "int", value: 1 }],
				["Subtype", { type: "name", value: "Image" }],
				["Width", { type: "int", value: 2 }],
				["Interpolate", { type: "bool", value: true }],
				["Note", { type: "string", value: "a & b" }]
			],
			data: Uint8Array.from([255, 0, 0, 0, 255, 0]),
			raw: true
		}

		expect(stamp).toMatchObject({ intent: "StampImage", icon: null })
		expect(stamp?.appearance).toEqual({
			type: "stream",
			entries: [
				[
					"BBox",
					{
						type: "array",
						items: [
							{ type: "fixed", value: 0 },
							{ type: "fixed", value: 0 },
							{ type: "int", value: 2 },
							{ type: "int", value: 1 }
						]
					}
				],
				["Length", { type: "int", value: 999 }],
				["Resources", { type: "dict", entries: [["XObject", { type: "dict", entries: [["Im0", image]] }]] }],
				["Subtype", { type: "name", value: "Form" }]
			],
			data: new TextEncoder().encode("q 2 0 0 1 0 0 cm /Im0 Do Q"),
			raw: false
		})
		expect(broken?.appearance).toBeNull()
		expect(other?.appearance).toBeNull()

		if (stamp === undefined) throw new Error("no stamp")

		const written = writeXfdf([stamp], null)
		const element = /<appearance>([^<]*)<\/appearance>/.exec(written)?.[1] ?? ""

		expect(written).not.toContain("icon=")
		expect(atob(element)).toContain('<DATA MODE="RAW" ENCODING="BASE64">/wAAAP8A</DATA>')
		// Length is the data's own, whatever the file said.
		expect(atob(element)).toContain('<INT KEY="Length" VAL="6"/>')
		expect(parseXfdf(written)[0]?.appearance).toMatchObject({ type: "stream", raw: false })
		expect(writeXfdf(parseXfdf(written), null)).toBe(written)
	})

	it(
		"leaves out a stamp whose appearance would take the file past what an import takes, keeping the rest",
		() => {
			const [stamp, note] = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<stamp page="0" rect="0,0,10,10" intent="StampImage" name="big"/>
<text page="0" rect="0,0,10,10" name="n1"><contents>Kept</contents></text>
</annots></xfdf>`)

			if (stamp === undefined || note === undefined) throw new Error("not parsed")

			const picture = (length: number): XfdfObject => ({
				type: "stream",
				entries: [["Subtype", { type: "name", value: "Image" }]],
				data: new Uint8Array(length),
				raw: true
			})
			const small = writeXfdf([{ ...stamp, appearance: picture(3) }, note], null)
			const large = writeXfdf([{ ...stamp, appearance: picture(40 * 1024 * 1024) }, note], null)

			expect(parseXfdf(small).map(entry => entry.name)).toEqual(["big", "n1"])
			expect(large.length).toBeLessThan(XFDF_MAX_BYTES)
			expect(parseXfdf(large).map(entry => entry.name)).toEqual(["n1"])
		},
		TIMEOUT
	)

	it("reads and writes a fringe in XFDF's order: left, top, right, bottom", () => {
		const document = open()

		withPageScope(document, () => {
			addShape(document, { page: 0, author: AUTHOR, now: NOW, kind: "Square", rect: [100, 120, 220, 200] })

			const object = document.loadPage(0).getAnnotations()[0]?.getObject()
			const fringe = document.newArray()

			if (object === undefined) throw new Error("no square")

			// /RD as ISO 32000-1 orders it: left, top, right, bottom, which XFDF's fringe shares.
			for (const value of [1, 2, 3, 4]) fringe.push(value)

			object.put("RD", fringe)
		})

		expect(exportAll(document)[0]?.fringe).toEqual([1, 2, 3, 4])

		// A callout: MuPDF writes its /RD bottom before top; another editor's, in the spec's order, is the same box.
		const callouts = open()
		const rdOf = () =>
			withPageScope(callouts, () => {
				const object = callouts.loadPage(0).getAnnotations()[0]?.getObject()

				if (object === undefined) throw new Error("no callout")

				return { object, rd: Array.from({ length: 4 }, (_, index) => object.get("RD").get(index).asNumber()) }
			})

		withPageScope(callouts, () =>
			addCallout(callouts, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				rect: [200, 200, 320, 240],
				text: "Look here",
				anchor: [120, 120],
				font: "Helv",
				size: 12,
				color: [0, 0, 0],
				align: "left"
			})
		)

		const {
			object: callout,
			rd: [l = 0, b = 0, r = 0, t = 0]
		} = rdOf()

		expect(b).not.toBe(t)
		expect(exportAll(callouts)[0]?.fringe).toEqual([l, t, r, b])

		const spec = callouts.newArray()

		for (const value of [l, t, r, b]) spec.push(value)

		callout.put("RD", spec)
		expect(exportAll(callouts)[0]?.fringe).toEqual([l, t, r, b])

		// A callout's box from another editor, its fringe unequal on every side: the box is the rect less each side.
		const target = open()
		const [entry] = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<freetext page="0" rect="100,100,300,300" fringe="10,20,30,40" width="0" name="c1"><defaultappearance>/Helv 12 Tf 0 g</defaultappearance><contents>Box</contents></freetext>
</annots></xfdf>`)

		expect(entry?.fringe).toEqual([10, 20, 30, 40])
		expect(withPageScope(target, () => importXfdf(target, entry === undefined ? [] : [entry], NOW))).toEqual([0])
		near(exportAll(target)[0]?.rect ?? [], [110, 140, 270, 280])
	})

	it("escapes text XML cannot carry", () => {
		const [entry] = parseXfdf(SAMPLE)

		if (entry === undefined) throw new Error("no entry")

		const written = writeXfdf([{ ...entry, contents: "a < b & \u0001 c", author: 'x"y' }], null)

		expect(parseXfdf(written)[0]).toMatchObject({ contents: "a < b & \ufffd c", author: 'x"y' })
	})

	it("refuses what is not XFDF", () => {
		expect(() => parseXfdf("<html/>")).toThrow(XfdfError)
		expect(() => parseXfdf("not xml at all <")).toThrow(XfdfError)
		expect(() => parseXfdf('<!DOCTYPE x [<!ENTITY a "b">]><xfdf/>')).toThrow(XfdfError)
		expect(parseXfdf('<xfdf xmlns="http://ns.adobe.com/xfdf/"/>')).toEqual([])
	})

	it("reads and writes PDF dates", () => {
		expect(parsePdfDate("D:20250102030405Z")).toBe(Date.UTC(2025, 0, 2, 3, 4, 5))
		expect(parsePdfDate("D:20250102030405-05'30'")).toBe(Date.UTC(2025, 0, 2, 8, 34, 5))
		expect(parsePdfDate("D:2025")).toBe(Date.UTC(2025, 0, 1))
		expect(parsePdfDate("2025-01-02T03:04:05Z")).toBe(Date.UTC(2025, 0, 2, 3, 4, 5))
		expect(parsePdfDate("yesterday")).toBeNull()
		expect(pdfDateString(Date.UTC(2025, 0, 2, 3, 4, 5))).toBe("D:20250102030405Z")
	})
})

describe("XFDF with MuPDF documents", () => {
	it("imports comments as the file has them, replies under their thread, and never twice", () => {
		const document = open()
		const pages = withPageScope(document, () => importXfdf(document, parseXfdf(SAMPLE), NOW))

		expect(pages).toEqual([0, 1])

		const reopened = open(save(document))
		const first = withPageScope(reopened, () => listAnnotations(reopened, 0))
		const second = withPageScope(reopened, () => listAnnotations(reopened, 1))

		expect(first.map(entry => entry.type)).toEqual(["Highlight"])
		expect(first[0]).toMatchObject({ author: "Bo", text: "Check this", created: Date.UTC(2025, 0, 1) })
		expect(second.map(entry => entry.type).sort()).toEqual(["FreeText", "Ink", "Line", "Polygon", "Stamp"])

		const threads = withPageScope(reopened, () => readCommentThreads(reopened, [0]))

		expect(threads).toHaveLength(1)
		expect(threads[0]?.replies.map(reply => reply.text)).toEqual(["First\nSecond & more"])
		expect(threads[0]?.state).toBe("Accepted")

		// The highlight's user-space geometry is kept: page 0 is not turned, so page space is user space flipped.
		const highlight = exportAll(reopened).find(entry => entry.name === "h1")

		near(highlight?.quads ?? [], [72, 745, 160, 745, 72, 715, 160, 715])

		// Importing the same file again adds nothing.
		expect(withPageScope(reopened, () => importXfdf(reopened, parseXfdf(SAMPLE), NOW))).toEqual([])
		expect(exportAll(reopened)).toHaveLength(exportAll(open(save(document))).length)
	})

	it("exports a document's comments and imports them into another copy at the same place, a turned page too", () => {
		const base = rotatedPdf()
		const source = open(base)

		withPageScope(source, () => {
			const square = addShape(source, {
				page: 1,
				author: AUTHOR,
				now: NOW,
				kind: "Square",
				rect: [100, 120, 220, 200],
				color: [1, 0, 0]
			})

			addInk(source, {
				page: 1,
				author: AUTHOR,
				now: NOW,
				strokes: [
					[
						[10, 10],
						[60, 40],
						[90, 20]
					]
				]
			})
			addReply(source, square.ref, { text: "Agreed", author: "Bo", now: NOW })
			setReviewState(source, square.ref, { state: "Completed", author: "Bo", now: NOW })

			const note = addStickyNote(source, { page: 0, author: AUTHOR, now: NOW, at: [300, 300], text: "Note" })
			const text = source.loadPage(0).toStructuredText("preserve-whitespace")
			const quads = text.search("Page 1", null)[0] ?? []

			text.destroy()
			addTextMarkup(source, { page: 0, author: AUTHOR, now: NOW, kind: "Underline", quads, text: "Under" })

			return note
		})

		const xfdf = writeXfdf(exportAll(source), "file.pdf")
		const target = open(base)
		const pages = withPageScope(target, () => importXfdf(target, parseXfdf(xfdf), NOW))

		expect(pages).toEqual([0, 1])

		const before = withPageScope(source, () => [0, 1].flatMap(page => listAnnotations(source, page)))
		const after = withPageScope(target, () => [0, 1].flatMap(page => listAnnotations(target, page)))

		expect(after.map(entry => entry.type)).toEqual(before.map(entry => entry.type))

		for (const [index, entry] of after.entries()) {
			const was = before[index]

			if (was === undefined) throw new Error("missing")

			near(entry.rect, was.rect)
			// Colours travel as 8-bit hex.
			near(entry.color ?? [], was.color ?? [])
			expect(entry).toMatchObject({ author: was.author, text: was.text, created: was.created })
		}

		const threads = withPageScope(target, () => readCommentThreads(target, [1]))

		expect(threads.map(thread => [thread.root.type, thread.replies.map(reply => reply.text), thread.state])).toEqual([
			["Square", ["Agreed"], "Completed"]
		])
	})

	it("carries callouts, clouds, measurements and text box frames to another copy, on a turned page too", () => {
		const base = rotatedPdf()
		const source = open(base)

		withPageScope(source, () => {
			for (const page of [0, 1]) {
				const author = { page, author: AUTHOR, now: NOW }

				addCallout(source, {
					...author,
					rect: [200, 200, 320, 240],
					text: "Look here",
					anchor: [120, 120],
					font: "Helv",
					size: 12,
					color: [0, 0, 0],
					align: "left"
				})
				addPolyShape(source, {
					...author,
					kind: "Polygon",
					cloud: true,
					vertices: [
						[50, 300],
						[150, 300],
						[100, 380]
					]
				})
				addMeasure(source, {
					...author,
					kind: "area",
					unit: "mm",
					points: [
						[300, 400],
						[400, 400],
						[400, 480]
					]
				})
				addMeasure(source, {
					...author,
					kind: "distance",
					unit: "in",
					points: [
						[60, 600],
						[204, 600]
					]
				})
			}
		})

		const before = exportAll(source)
		const parsed = parseXfdf(writeXfdf(before, "file.pdf"))
		const structure = (entry: XfdfAnnotation) => ({
			subtype: entry.subtype,
			intent: entry.intent,
			width: entry.width,
			cloudy: entry.cloudy,
			calloutEnding: entry.calloutEnding,
			caption: entry.caption,
			measure: entry.measure
		})

		expect(parsed.map(structure)).toEqual(before.map(structure))
		expect(before.map(entry => entry.intent)).toEqual([
			"FreeTextCallout",
			"PolygonCloud",
			"PolygonDimension",
			"LineDimension",
			"FreeTextCallout",
			"PolygonCloud",
			"PolygonDimension",
			"LineDimension"
		])
		expect(before[0]).toMatchObject({ width: 1, cloudy: null, calloutEnding: "OpenArrow" })
		expect(before[1]?.cloudy).toBe(1)
		expect(before[2]?.measure).toMatchObject({ area: [{ unit: "sq mm", factor: 1, precision: 100 }] })
		expect(before[3]).toMatchObject({ caption: true, measure: { axis: [{ unit: "in", precision: 100 }] } })

		const target = open(base)

		expect(withPageScope(target, () => importXfdf(target, parsed, NOW))).toEqual([0, 1])

		const after = exportAll(target)

		expect(after.map(structure)).toEqual(before.map(structure))

		for (const [index, entry] of after.entries()) {
			const was = before[index]

			if (was === undefined) throw new Error("missing")

			near(entry.rect, was.rect)
			near(entry.callout, was.callout)
			near(entry.vertices, was.vertices)
		}

		const listed = withPageScope(target, () => [0, 1].flatMap(page => listAnnotations(target, page)))
		const original = withPageScope(source, () => [0, 1].flatMap(page => listAnnotations(source, page)))

		for (const [index, entry] of listed.entries()) {
			const was = original[index]

			near(entry.rect, was?.rect ?? [])
			near(entry.anchor ?? [], was?.anchor ?? [])
			expect(entry.width).toBe(was?.width)
		}

		// The imported measurement measures again as it is resized.
		const area = listed.find(entry => entry.type === "Polygon" && entry.text.endsWith("sq mm"))

		if (area === undefined) throw new Error("no area")

		const [x0, y0, x1, y1] = area.rect

		withPageScope(target, () => resizeAnnotation(target, { page: area.page, id: area.id }, [x0, y0, x0 + (x1 - x0) * 2, y1], NOW))

		const resized = withPageScope(target, () => listAnnotations(target, area.page)).find(entry => entry.id === area.id)

		expect(resized?.text).not.toBe(area.text)
	})

	it("carries an image stamp's picture, transparency kept, to another copy instead of a Draft stamp", () => {
		// 4 x 2: an opaque red pixel, a half-covering blue one, the rest clear.
		const source = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 2], true)

		source.clear()

		const samples = source.getPixels()

		samples.set([255, 0, 0, 255, 0, 0, 128, 128], 0)

		const png = source.asPNG().slice()

		source.destroy()

		const pixels = (document: mupdf.PDFDocument, annotation: mupdf.PDFAnnotation | undefined): number[] => {
			const reference = annotation?.getObject().get("AP").get("N").get("Resources").get("XObject").get("I")

			if (reference === undefined) throw new Error("no picture")

			const image = document.loadImage(reference)
			const base = image.toPixmap()
			const mask = image.getMask()?.toPixmap()
			const out = [...base.getPixels().slice(0, 6), ...(mask?.getPixels().slice(0, 2) ?? [])]

			base.destroy()
			mask?.destroy()
			image.destroy()

			return out
		}
		const document = open()

		withPageScope(document, () =>
			addImageStamp(mupdf, document, { page: 0, author: AUTHOR, now: NOW, rect: [50, 50, 130, 90], image: png })
		)

		const [entry] = exportAll(document)

		expect(entry).toMatchObject({ subtype: "Stamp", intent: "StampImage", icon: null })
		expect(entry?.appearance).toMatchObject({ type: "stream", raw: true })

		const xfdf = writeXfdf(exportAll(document), "file.pdf")

		expect(xfdf).not.toContain('icon="Draft"')
		expect(xfdf).toContain("<appearance>")

		const target = open()

		expect(withPageScope(target, () => importXfdf(target, parseXfdf(xfdf), NOW))).toEqual([0])

		const [placed] = target.loadPage(0).getAnnotations()
		const [original] = document.loadPage(0).getAnnotations()

		expect(placed?.getObject().get("IT").asName()).toBe("StampImage")
		expect(pixels(target, placed)).toEqual(pixels(document, original))
		expect(pixels(target, placed)).toEqual([255, 0, 0, 0, 0, 255, 255, 128])
		near(
			withPageScope(target, () => listAnnotations(target, 0))[0]?.rect ?? [],
			withPageScope(document, () => listAnnotations(document, 0))[0]?.rect ?? []
		)

		// A stamp an earlier version made (its /IT written as null) is still known by its picture.
		original?.getObject().put("IT", null)
		expect(exportAll(document)[0]).toMatchObject({ intent: "StampImage", icon: null })

		// The objects built to read the picture are not left behind.
		const images = (pdf: mupdf.PDFDocument): number =>
			new TextDecoder("latin1").decode(pdf.saveToBuffer("").asUint8Array()).split("/Subtype/Image").length - 1

		expect(images(target)).toBe(images(document))
		expect(images(target)).toBeGreaterThan(0)

		// A picture that does not decode is left out, never placed as a Draft stamp.
		const empty = open()
		const broken = (object: XfdfObject): XfdfObject =>
			object.type === "stream" || object.type === "dict"
				? {
						...object,
						entries: object.entries.map(
							([key, value]) => [key, key === "Width" ? { type: "int", value: 0 } : broken(value)] as const
						)
					}
				: object
		const bad = parseXfdf(xfdf).map(stamp => ({
			...stamp,
			name: "other",
			appearance: stamp.appearance === null ? null : broken(stamp.appearance)
		}))

		expect(withPageScope(empty, () => importXfdf(empty, bad, NOW))).toEqual([])
		expect(empty.loadPage(0).getAnnotations()).toHaveLength(0)

		// So is an image stamp whose appearance is missing or unusable: never a Draft stamp marked as an image stamp.
		const missing = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<stamp page="0" rect="0,0,10,10" intent="StampImage" name="m1"/>
<stamp page="0" rect="0,0,10,10" intent="StampImage" name="m2"><appearance>${btoa("<DICT KEY='AP'><STREAM KEY='N'><INT KEY='Width' VAL='x'/></STREAM></DICT>")}</appearance></stamp>
</annots></xfdf>`)

		expect(missing).toHaveLength(2)
		expect(withPageScope(empty, () => importXfdf(empty, missing, NOW))).toEqual([])
		expect(empty.loadPage(0).getAnnotations()).toHaveLength(0)
	})

	it("never imports twice the comments of a PDF whose annotations have no /NM, back into that PDF", () => {
		const document = open()

		withPageScope(document, () => {
			const square = addShape(document, { page: 0, author: AUTHOR, now: NOW, kind: "Square", rect: [100, 120, 220, 200] })

			addReply(document, square.ref, { text: "Agreed", author: "Bo", now: NOW })
			addStickyNote(document, { page: 1, author: AUTHOR, now: NOW, at: [300, 300], text: "Note" })

			for (const page of [0, 1])
				for (const annotation of document.loadPage(page).getAnnotations()) annotation.getObject().delete("NM")
		})

		const entries = exportAll(document)

		expect(entries.map(entry => entry.name?.startsWith("annot-"))).toEqual([true, true, true])
		expect(withPageScope(document, () => importXfdf(document, entries, NOW))).toEqual([])
		expect(exportAll(document)).toHaveLength(3)

		// Another file's annotation under the same object number is not taken for it: elsewhere, it is imported.
		const moved = entries.map(entry => (entry.subtype === "Square" ? { ...entry, rect: [10, 10, 40, 40] as const } : entry))

		expect(withPageScope(document, () => importXfdf(document, moved, NOW))).toEqual([0])

		const threads = withPageScope(document, () => readCommentThreads(document, [0]))

		expect(threads.map(thread => thread.replies.map(reply => reply.text))).toEqual([["Agreed"], ["Agreed"]])
	})

	it(
		"places a long reply chain listed deepest first, each reply under its parent",
		() => {
			const document = open()
			const depth = 2000
			const xfdf = [
				'<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>',
				...Array.from({ length: depth }, (_, index) => {
					const level = depth - index
					const parent = level === 1 ? "root" : `r${String(level - 1)}`

					return `<text page="0" rect="10,10,30,30" name="r${String(level)}" inreplyto="${parent}"><contents>${String(level)}</contents></text>`
				}),
				'<square page="0" rect="100,100,200,200" name="root"/>',
				"</annots></xfdf>"
			].join("")
			const started = performance.now()

			expect(withPageScope(document, () => importXfdf(document, parseXfdf(xfdf), NOW))).toEqual([0])
			expect(performance.now() - started).toBeLessThan(budget(20_000))

			const exported = exportAll(document)
			const byName = new Map(exported.map(entry => [entry.name, entry]))

			expect(exported).toHaveLength(depth + 1)
			expect(byName.get("r1")?.inReplyTo).toBe("root")
			expect(byName.get(`r${String(depth)}`)?.inReplyTo).toBe(`r${String(depth - 1)}`)
		},
		TIMEOUT
	)
})

describe("the import command", () => {
	it("counts the file's size against the edit budget", () => {
		const command = ANNOTATION_COMMANDS["annotations.importXfdf"]
		const parsed = command.parse({ xfdf: new Uint8Array(1234) })

		expect(parsed).not.toBeNull()
		expect(parsed === null ? 0 : command.bytes?.(parsed, mupdf)).toBe(1234)
		expect(command.parse({ xfdf: "<xfdf/>" })).toBeNull()
	})
})

describe("attaching files", () => {
	it("embeds document attachments under free names and removes them", () => {
		const document = open()
		const bytes = new TextEncoder().encode("hello")

		expect(addDocumentAttachment(document, { name: "notes.txt", mime: "text/plain", bytes }, NOW)).toBe("notes.txt")
		expect(addDocumentAttachment(document, { name: "C:\\dir\\notes.txt", mime: "bad mime", bytes }, NOW)).toBe("notes (2).txt")
		expect(() => addDocumentAttachment(document, { name: "empty", mime: "text/plain", bytes: new Uint8Array() }, NOW)).toThrow()

		const reopened = open(save(document))
		const listed = listDocumentAttachments(reopened)

		expect(listed.map(entry => entry.name).sort()).toEqual(["notes (2).txt", "notes.txt"])
		expect(readAttachment(reopened, { kind: "document", key: "notes (2).txt" })).toEqual(bytes)

		removeDocumentAttachment(reopened, "notes.txt")

		expect(listDocumentAttachments(open(save(reopened))).map(entry => entry.name)).toEqual(["notes (2).txt"])
		expect(() => {
			removeDocumentAttachment(reopened, "missing")
		}).toThrow()
	})

	it("places a file attachment annotation on a page", () => {
		const document = open()
		const bytes = new Uint8Array([1, 2, 3, 4])
		const created = withPageScope(document, () =>
			addFileAttachment(document, {
				page: 1,
				author: AUTHOR,
				now: NOW,
				at: [50, 60],
				name: "data\u202e.bin",
				mime: "application/x-thing",
				bytes
			})
		)

		expect(created.pages).toEqual([1])

		const reopened = open(save(document))
		const listed = withPageScope(reopened, () => listAnnotationAttachments(reopened, 1))

		expect(listed).toMatchObject([{ name: "data.bin", size: 4, source: { kind: "annotation", ref: { page: 1, id: created.ref.id } } }])
		expect(withPageScope(reopened, () => readAttachment(reopened, { kind: "annotation", ref: created.ref }))).toEqual(bytes)
		expect(attachmentName("  ")).toBe("attachment")
	})
})

describe("XFDF and attachments through the engine", () => {
	it(
		"imports, exports and attaches as undoable steps",
		async () => {
			const engine = startEngine(makePdf({ pages: 2 }))

			await engine.open()

			const imported = await engine.client.call("dispatch", {
				command: "annotations.importXfdf",
				args: { xfdf: new TextEncoder().encode(SAMPLE) }
			})

			expect(imported.pages).toEqual([0, 1])
			expect(imported.state).toMatchObject({ undoLabel: "annotations.importXfdf", changes: ["annotate"] })

			const exported = parseXfdf(await engine.client.call("exportXfdf", { href: "a.pdf" }))

			expect(exported.map(entry => entry.name).sort()).toEqual(["f1", "h1", "i1", "l1", "p1", "r1", "s1", "st1"])

			await engine.client.call("undo", {})
			expect(parseXfdf(await engine.client.call("exportXfdf", { href: null }))).toEqual([])

			// UTF-16 with its byte order mark reads as well.
			const utf16 = new Uint8Array(2 + SAMPLE.length * 2)

			utf16.set([0xff, 0xfe])

			for (let index = 0; index < SAMPLE.length; index++) {
				const unit = SAMPLE.charCodeAt(index)

				utf16[2 + index * 2] = unit & 0xff
				utf16[3 + index * 2] = unit >> 8
			}

			const again = await engine.client.call("dispatch", { command: "annotations.importXfdf", args: { xfdf: utf16 } })

			expect(again.pages).toEqual([0, 1])

			await engine.client.call("undo", {})

			for (const [xfdf, message] of [
				["<html/>", XFDF_INVALID],
				['<xfdf xmlns="http://ns.adobe.com/xfdf/"/>', XFDF_EMPTY]
			] as const) {
				await expect(
					engine.client.call("dispatch", { command: "annotations.importXfdf", args: { xfdf: new TextEncoder().encode(xfdf) } })
				).rejects.toMatchObject({ failure: "badRequest", message })
			}

			await expect(
				engine.client.call("dispatch", { command: "annotations.importXfdf", args: { xfdf: SAMPLE } })
			).rejects.toMatchObject({
				failure: "badRequest"
			})

			const bytes = new TextEncoder().encode("attached")
			const attached = await engine.client.call("dispatch", {
				command: "annotations.attach",
				args: { name: "a.txt", mime: "text/plain", bytes }
			})

			expect(attached.pages).toEqual([])
			expect(attached.state.changes).toContain("content")

			const placed = await engine.client.call("dispatch", {
				command: "annotations.fileAttachment",
				args: { page: 1, author: AUTHOR, at: [20, 20], name: "b.bin", mime: "application/octet-stream", bytes: new Uint8Array([9]) }
			})

			expect(placed.created).toMatchObject({ page: 1 })

			const listed = await engine.client.call("attachments", {})

			expect(listed.map(entry => [entry.name, entry.source.kind])).toEqual([
				["a.txt", "document"],
				["b.bin", "annotation"]
			])

			await engine.client.call("dispatch", { command: "annotations.detach", args: { key: "a.txt" } })
			expect((await engine.client.call("attachments", {})).map(entry => entry.name)).toEqual(["b.bin"])

			await engine.client.call("undo", {})
			expect((await engine.client.call("attachments", {})).map(entry => entry.name)).toEqual(["a.txt", "b.bin"])

			for (const bad of [
				{ command: "annotations.attach", args: { name: "x", mime: "text/plain", bytes: new Uint8Array() } },
				{ command: "annotations.detach", args: { key: "missing" } },
				{
					command: "annotations.fileAttachment",
					args: { page: 9, author: AUTHOR, at: [1, 1], name: "x", mime: "", bytes: new Uint8Array([1]) }
				}
			]) {
				await expect(engine.client.call("dispatch", bad)).rejects.toMatchObject({ failure: "badRequest" })
			}
		},
		TIMEOUT
	)
})

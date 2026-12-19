import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterEach, describe, expect, it } from "vitest"
import {
	calloutEnd,
	formatMeasure,
	measureLabel,
	measureUnitForLocale,
	measureValue,
	pathLength,
	polygonArea
} from "../../core/pdfedit/annotations"
import {
	addCallout,
	addMeasure,
	addPolyShape,
	listAnnotations,
	moveAnnotation,
	PdfAnnotationError,
	readAnnotation,
	resizeAnnotation,
	setCalloutAnchor
} from "../../dom/pdfedit/annotations"
import { makePdf } from "./fixtures"
import { startEngine, stopEngines } from "./harness"
import { budget } from "../timing"

// Polygons, polylines, clouds, callouts and measurements: made with their PDF structure (ISO 32000-2 §12.5.6.6,
// §12.5.6.9, §12.9), drawn by MuPDF's appearance synthesis, read back by MuPDF and pdf.js, and their commands checked.

afterEach(stopEngines)

const NOW = new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
const LATER = new Date(Date.UTC(2026, 0, 3, 3, 4, 5))
const AUTHOR = "Ann Lee"
const TIMEOUT = budget(30_000)

function open(bytes: Uint8Array = makePdf({ pages: 1 })): mupdf.PDFDocument {
	const document = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	document.enableJournal()

	return document
}

function run<T>(document: mupdf.PDFDocument, label: string, command: () => T): T {
	document.beginOperation(label)

	const result = command()

	document.endOperation()

	return result
}

function save(document: mupdf.PDFDocument): Uint8Array {
	return document.saveToBuffer("garbage=compact,compress").asUint8Array().slice()
}

function annotationAt(document: mupdf.PDFDocument, index: number): mupdf.PDFAnnotation {
	const annotation = document.loadPage(0).getAnnotations()[index]

	if (annotation === undefined) throw new Error("no annotation")

	return annotation
}

function appearance(annotation: mupdf.PDFAnnotation): string {
	return annotation.getObject().get("AP").get("N").readStream().asString()
}

// A callout's /CL in page space (y down), as [x, y] points: the anchor first, the end on the box last.
function calloutLine(document: mupdf.PDFDocument, index: number): [number, number][] {
	const line = annotationAt(document, index).getObject().get("CL")
	const height = document.loadPage(0).getBounds()[3]
	const out: [number, number][] = []

	for (let at = 0; at + 1 < line.length; at += 2) out.push([line.get(at).asNumber(), height - line.get(at + 1).asNumber()])

	return out
}

// Whether `point` lies on the outline of `rect` (within a rounding of the stored numbers).
function onOutline(rect: readonly [number, number, number, number], [x, y]: [number, number]): boolean {
	const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.01
	const within = x >= rect[0] - 0.01 && x <= rect[2] + 0.01 && y >= rect[1] - 0.01 && y <= rect[3] + 0.01

	return within && (near(x, rect[0]) || near(x, rect[2]) || near(y, rect[1]) || near(y, rect[3]))
}

async function pdfjsSubtypes(bytes: Uint8Array): Promise<{ subtype: string; contents: string }[]> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
	const document = await task.promise
	const annotations = (await (await document.getPage(1)).getAnnotations({ intent: "any" })) as {
		subtype: string
		contentsObj?: { str: string }
	}[]

	await task.destroy()

	return annotations.map(annotation => ({ subtype: annotation.subtype, contents: annotation.contentsObj?.str ?? "" }))
}

describe("measurement helpers", () => {
	it("measures lengths and areas at the page's real size", () => {
		const square: [number, number][] = [
			[0, 0],
			[72, 0],
			[72, 72],
			[0, 72]
		]

		expect(pathLength(square, false)).toBe(216)
		expect(pathLength(square, true)).toBe(288)
		expect(polygonArea(square)).toBe(5184)
		// Winding does not change the area.
		expect(polygonArea([...square].reverse())).toBe(5184)
		expect(measureValue("distance", square, "in")).toBe(1)
		expect(measureValue("perimeter", square, "in")).toBe(3)
		expect(measureValue("area", square, "in")).toBe(1)
		expect(measureLabel("distance", square, "mm")).toBe("25.40 mm")
		expect(measureLabel("area", square, "cm")).toBe("6.45 sq cm")
		expect(measureLabel("perimeter", square, "pt")).toBe("216.00 pt")
		expect(formatMeasure(1.234, "")).toBe("1.23")
	})

	it("picks inches where they are the custom and millimetres elsewhere", () => {
		expect(measureUnitForLocale("en-US")).toBe("in")
		expect(measureUnitForLocale("en-GB")).toBe("mm")
		expect(measureUnitForLocale("de-DE")).toBe("mm")
		expect(measureUnitForLocale("not a locale!")).toBe("mm")
	})

	it("ends a callout's leader on the middle of the side facing its anchor", () => {
		const rect = [100, 100, 300, 140] as const

		expect(calloutEnd(rect, [20, 120])).toEqual([100, 120])
		expect(calloutEnd(rect, [400, 130])).toEqual([300, 120])
		expect(calloutEnd(rect, [200, 10])).toEqual([200, 100])
		expect(calloutEnd(rect, [200, 300])).toEqual([200, 140])
	})
})

describe("polygons, polylines and clouds", () => {
	it("adds a filled polygon, a cloud and a polyline with endings, and undoes them", async () => {
		const document = open()
		const triangle: [number, number][] = [
			[100, 100],
			[200, 100],
			[150, 180]
		]

		run(document, "Polygon", () =>
			addPolyShape(document, { page: 0, author: AUTHOR, now: NOW, kind: "Polygon", vertices: triangle, fill: [1, 1, 0], width: 2 })
		)
		run(document, "Cloud", () =>
			addPolyShape(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "Polygon",
				vertices: triangle.map(([x, y]) => [x, y + 300]),
				cloud: true
			})
		)
		run(document, "Polyline", () =>
			addPolyShape(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "PolyLine",
				vertices: [
					[300, 300],
					[350, 250],
					[400, 300]
				],
				end: "ClosedArrow"
			})
		)

		expect(listAnnotations(document, 0).map(info => [info.type, info.geometry])).toEqual([
			["Polygon", "points"],
			["Polygon", "points"],
			["PolyLine", "points"]
		])
		document.undo()
		expect(listAnnotations(document, 0)).toHaveLength(2)
		document.redo()

		const saved = save(document)
		const reopened = open(saved)
		const polygon = annotationAt(reopened, 0)
		const cloud = annotationAt(reopened, 1)
		const polyline = annotationAt(reopened, 2)

		expect(polygon.getVertices()).toEqual(triangle)
		expect(polygon.getInteriorColor()).toEqual([1, 1, 0])
		expect(polygon.getBorderWidth()).toBe(2)
		expect(polygon.getAuthor()).toBe(AUTHOR)
		expect(cloud.getBorderEffect()).toBe("Cloudy")
		expect(cloud.getObject().get("IT").asName()).toBe("PolygonCloud")
		// A cloudy border is drawn as arcs (curveto), a plain one as straight segments.
		expect(appearance(cloud)).toMatch(/ c\n/)
		expect(appearance(polygon)).not.toMatch(/ c\n/)
		expect(polyline.getLineEndingStyles()).toEqual({ start: "None", end: "ClosedArrow" })
		expect((await pdfjsSubtypes(saved)).map(entry => entry.subtype)).toEqual(["Polygon", "Polygon", "PolyLine"])
	})

	it("moves and resizes a polygon by its vertices", () => {
		const document = open()
		const { ref } = run(document, "Polygon", () =>
			addPolyShape(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "Polygon",
				vertices: [
					[100, 100],
					[200, 100],
					[150, 180]
				]
			})
		)

		run(document, "Move", () => moveAnnotation(document, ref, 10, 20, LATER))
		expect(annotationAt(document, 0).getVertices()).toEqual([
			[110, 120],
			[210, 120],
			[160, 200]
		])

		// Twice as wide and as tall from its top left corner, the stroke's margin on each side kept.
		const bounds = readAnnotation(document, 0, ref.id)?.rect ?? [0, 0, 0, 0]

		run(document, "Resize", () => resizeAnnotation(document, ref, [bounds[0], bounds[1], bounds[2] + 100, bounds[3] + 80], LATER))
		expect(annotationAt(document, 0).getVertices()).toEqual([
			[110, 120],
			[310, 120],
			[210, 280]
		])
		expect(readAnnotation(document, 0, ref.id)?.rect).toEqual([bounds[0], bounds[1], bounds[2] + 100, bounds[3] + 80])
	})

	it("refuses too few vertices, and a fill or cloud on a polyline", () => {
		const document = open()
		const base = { page: 0, author: AUTHOR, now: NOW }

		expect(() =>
			addPolyShape(document, {
				...base,
				kind: "Polygon",
				vertices: [
					[1, 1],
					[2, 2]
				]
			})
		).toThrow(PdfAnnotationError)
		expect(() => addPolyShape(document, { ...base, kind: "PolyLine", vertices: [[1, 1]] })).toThrow(PdfAnnotationError)
		expect(() =>
			addPolyShape(document, {
				...base,
				kind: "PolyLine",
				vertices: [
					[1, 1],
					[20, 20]
				],
				cloud: true
			})
		).toThrow(PdfAnnotationError)
		expect(listAnnotations(document, 0)).toEqual([])
	})
})

describe("callouts", () => {
	it("adds a framed text box whose leader points at its anchor, and keeps the anchor when the box moves", async () => {
		const document = open()
		const { ref } = run(document, "Callout", () =>
			addCallout(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				rect: [300, 300, 450, 340],
				text: "Check this",
				font: "Helv",
				size: 12,
				color: [0, 0, 0],
				align: "left",
				anchor: [200, 450]
			})
		)
		const callout = annotationAt(document, 0)
		const object = callout.getObject()
		// /CL is in the PDF's own user space (y up): the anchor first, then the end on the middle of the box's left side.
		const height = document.loadPage(0).getBounds()[3]
		const line = object.get("CL")

		expect(object.get("IT").asName()).toBe("FreeTextCallout")
		expect([0, 1, 2, 3].map(index => line.get(index).asNumber())).toEqual([200, height - 450, 300, height - 320])
		expect(callout.getBorderWidth()).toBe(1)
		// The frame and the leader are drawn.
		expect(appearance(callout)).toMatch(/ re\n/)
		expect(readAnnotation(document, 0, ref.id)).toMatchObject({ type: "FreeText", text: "Check this", rect: [300, 300, 450, 340] })

		expect(readAnnotation(document, 0, ref.id)?.anchor).toEqual([200, 450])

		run(document, "Move", () => moveAnnotation(document, ref, 50, -50, LATER))

		const moved = calloutLine(document, 0)

		expect(moved[0]).toEqual([200, 450])
		expect(readAnnotation(document, 0, ref.id)?.rect).toEqual([350, 250, 500, 290])
		// The leader still ends on the moved box.
		expect(onOutline([350, 250, 500, 290], moved[moved.length - 1] ?? [0, 0])).toBe(true)

		run(document, "Resize", () => resizeAnnotation(document, ref, [350, 250, 550, 330], LATER))

		const resized = calloutLine(document, 0)

		expect(readAnnotation(document, 0, ref.id)?.rect).toEqual([350, 250, 550, 330])
		expect(resized[0]).toEqual([200, 450])
		expect(onOutline([350, 250, 550, 330], resized[resized.length - 1] ?? [0, 0])).toBe(true)

		const saved = save(document)

		expect(await pdfjsSubtypes(saved)).toEqual([{ subtype: "FreeText", contents: "Check this" }])
	})
})

describe("a callout's anchor", () => {
	it("points the leader at a new anchor in one undoable step, and refuses anything but a callout", () => {
		const document = open()
		const { ref } = run(document, "Callout", () =>
			addCallout(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				rect: [300, 300, 450, 340],
				text: "Here",
				font: "Helv",
				size: 12,
				color: [0, 0, 0],
				align: "left",
				anchor: [200, 450]
			})
		)
		const box = run(document, "Polygon", () =>
			addPolyShape(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "Polygon",
				vertices: [
					[10, 10],
					[50, 10],
					[30, 40]
				]
			})
		)

		run(document, "Anchor", () => setCalloutAnchor(document, ref, [550, 100], LATER))
		expect(calloutLine(document, 0)).toEqual([[550, 100], calloutEnd([300, 300, 450, 340], [550, 100])])
		expect(readAnnotation(document, 0, ref.id)).toMatchObject({ anchor: [550, 100], rect: [300, 300, 450, 340] })
		expect(annotationAt(document, 0).getModificationDate().getTime()).toBe(LATER.getTime())
		document.undo()
		expect(readAnnotation(document, 0, ref.id)?.anchor).toEqual([200, 450])
		expect(readAnnotation(document, 0, box.ref.id)?.anchor).toBeUndefined()
		expect(() => setCalloutAnchor(document, box.ref, [1, 1], LATER)).toThrow(PdfAnnotationError)
		expect(() => setCalloutAnchor(document, ref, [Number.NaN, 1], LATER)).toThrow(PdfAnnotationError)
	})
})

describe("measurements", () => {
	it("adds a distance with its length as the line's caption and a rectilinear /Measure", async () => {
		const document = open()

		run(document, "Measure", () =>
			addMeasure(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "distance",
				points: [
					[100, 500],
					[244, 500]
				],
				unit: "in"
			})
		)

		const line = annotationAt(document, 0)
		const object = line.getObject()
		const measure = object.get("Measure")

		expect(line.getContents()).toBe("2.00 in")
		expect(line.getLineCaption()).toBeTruthy()
		expect(object.get("IT").asName()).toBe("LineDimension")
		expect(measure.get("Type").asName()).toBe("Measure")
		expect(measure.get("Subtype").asName()).toBe("RL")
		expect(measure.get("X").get(0).get("C").asNumber()).toBeCloseTo(1 / 72, 6)
		expect(measure.get("D").get(0).get("U").asString()).toBe("in")
		expect(measure.get("A").get(0).get("U").asString()).toBe("sq in")
		// The caption is drawn as text in the line's appearance.
		expect(appearance(line)).toContain("(2.00 in) Tj")
		expect(await pdfjsSubtypes(save(document))).toEqual([{ subtype: "Line", contents: "2.00 in" }])
	})

	it("adds a perimeter and an area, and measures an area again when it is resized", () => {
		const document = open()
		const square: [number, number][] = [
			[100, 100],
			[172, 100],
			[172, 172],
			[100, 172]
		]

		run(document, "Perimeter", () =>
			addMeasure(document, { page: 0, author: AUTHOR, now: NOW, kind: "perimeter", points: square, unit: "in" })
		)

		const area = run(document, "Area", () =>
			addMeasure(document, { page: 0, author: AUTHOR, now: NOW, kind: "area", points: square, unit: "in" })
		)
		const perimeter = annotationAt(document, 0)
		const polygon = annotationAt(document, 1)

		expect(perimeter.getType()).toBe("PolyLine")
		expect(perimeter.getObject().get("IT").asName()).toBe("PolyLineDimension")
		expect(perimeter.getContents()).toBe("3.00 in")
		expect(polygon.getType()).toBe("Polygon")
		expect(polygon.getObject().get("IT").asName()).toBe("PolygonDimension")
		expect(polygon.getContents()).toBe("1.00 sq in")

		// Twice as wide and as tall (the stroke's margin kept): four times the area.
		const bounds = readAnnotation(document, 0, area.ref.id)?.rect ?? [0, 0, 0, 0]
		const margin = 100 - bounds[0]

		run(document, "Resize", () => resizeAnnotation(document, area.ref, [bounds[0], bounds[1], 244 + margin, 244 + margin], LATER))
		expect(annotationAt(document, 1).getContents()).toBe("4.00 sq in")
	})

	it("measures a distance again when it is resized", () => {
		const document = open()
		const { ref } = run(document, "Measure", () =>
			addMeasure(document, {
				page: 0,
				author: AUTHOR,
				now: NOW,
				kind: "distance",
				points: [
					[100, 500],
					[244, 500]
				],
				unit: "in"
			})
		)
		const bounds = readAnnotation(document, 0, ref.id)?.rect ?? [0, 0, 0, 0]

		run(document, "Resize", () => resizeAnnotation(document, ref, [bounds[0], bounds[1], bounds[2] + 144, bounds[3]], LATER))
		expect(annotationAt(document, 0).getLine()).toEqual([
			[100, 500],
			[388, 500]
		])
		expect(annotationAt(document, 0).getContents()).toBe("4.00 in")
	})

	it("keeps the text of a measurement whose scale or formats it can't reproduce", () => {
		const foreign: readonly ((document: mupdf.PDFDocument, measure: mupdf.PDFObject) => void)[] = [
			// Its own vertical scale.
			(_, measure) => {
				measure.put("Y", measure.get("X"))
			},
			// Feet, then inches.
			(document, measure) => {
				const inches = document.newDictionary()

				inches.put("U", document.newString("in"))
				inches.put("C", 12)
				measure.get("D").push(inches)
			},
			// Fractions.
			(document, measure) => {
				measure.get("D").get(0).put("F", document.newName("F"))
			},
			// Another precision.
			(_, measure) => {
				measure.get("D").get(0).put("D", 1000)
			},
			// A decimal comma.
			(document, measure) => {
				measure.get("D").get(0).put("RD", document.newString(","))
			}
		]

		for (const change of foreign) {
			const document = open()
			const { ref } = run(document, "Measure", () =>
				addMeasure(document, {
					page: 0,
					author: AUTHOR,
					now: NOW,
					kind: "distance",
					points: [
						[100, 500],
						[244, 500]
					],
					unit: "in"
				})
			)
			const line = annotationAt(document, 0)

			run(document, "Foreign", () => {
				change(document, line.getObject().get("Measure"))
				line.setContents("2 ft 0.000 in")
			})

			const bounds = readAnnotation(document, 0, ref.id)?.rect ?? [0, 0, 0, 0]

			run(document, "Resize", () => resizeAnnotation(document, ref, [bounds[0], bounds[1], bounds[2] + 144, bounds[3]], LATER))
			expect(annotationAt(document, 0).getLine()[1]).toEqual([388, 500])
			expect(annotationAt(document, 0).getContents()).toBe("2 ft 0.000 in")
		}
	})

	it("refuses a distance without two distinct ends, and an area of fewer than three points", () => {
		const document = open()
		const base = { page: 0, author: AUTHOR, now: NOW, unit: "mm" as const }

		expect(() =>
			addMeasure(document, {
				...base,
				kind: "distance",
				points: [
					[1, 1],
					[2, 2],
					[3, 3]
				]
			})
		).toThrow(PdfAnnotationError)
		expect(() =>
			addMeasure(document, {
				...base,
				kind: "distance",
				points: [
					[5, 5],
					[5, 5]
				]
			})
		).toThrow(PdfAnnotationError)
		expect(() =>
			addMeasure(document, {
				...base,
				kind: "area",
				points: [
					[1, 1],
					[2, 2]
				]
			})
		).toThrow(PdfAnnotationError)
	})
})

describe("text box faces", () => {
	it("draws a face outside the standard three as Helvetica, which is why the commands offer only those", () => {
		const document = open()
		const page = document.loadPage(0)

		for (const font of ["TiRo", "HeBo"]) {
			const box = page.createAnnotation("FreeText")

			box.setRect([100, 100, 300, 140])
			box.setContents("Face")
			box.setDefaultAppearance(font, 12, [0, 0, 0])
			box.update()
		}

		expect(appearance(annotationAt(document, 0))).toContain("/TiRo 12 Tf")
		// The unknown face's text is set in /Helv.
		expect(appearance(annotationAt(document, 1))).toContain("/Helv 12 Tf")
	})
})

describe("shape, callout and measure commands in the engine", () => {
	it(
		"makes each as one undoable step and refuses malformed arguments",
		async () => {
			const engine = startEngine(makePdf({ pages: 1 }))

			await engine.open()

			const call = (command: string, args: unknown) => engine.client.call("dispatch", { command, args } as never)
			const triangle = [
				[100, 100],
				[200, 100],
				[150, 180]
			]
			const poly = await call("annotations.poly", { page: 0, author: AUTHOR, kind: "Polygon", vertices: triangle, cloud: true })
			const callout = await call("annotations.callout", {
				page: 0,
				author: AUTHOR,
				rect: [300, 300, 450, 340],
				text: "Here",
				font: "Cour",
				size: 10,
				color: [0, 0, 1],
				align: "center",
				anchor: [250, 400]
			})
			const measure = await call("annotations.measure", { page: 0, author: AUTHOR, kind: "area", points: triangle, unit: "cm" })

			expect([poly.created, callout.created, measure.created].every(ref => ref !== undefined)).toBe(true)

			const read = await engine.client.call("annotations", { pages: [0] })

			expect(read[0]?.annotations.map(info => [info.type, info.text])).toEqual([
				["Polygon", ""],
				["FreeText", "Here"],
				["Polygon", measureLabel("area", triangle as [number, number][], "cm")]
			])
			const anchorRef = callout.created ?? { page: 0, id: -1 }

			await call("annotations.anchor", { ...anchorRef, anchor: [500, 600] })
			expect((await engine.client.call("annotations", { pages: [0] }))[0]?.annotations[1]?.anchor).toEqual([500, 600])
			await expect(call("annotations.anchor", { ...anchorRef, anchor: [1] })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(call("annotations.anchor", { ...(poly.created ?? anchorRef), anchor: [1, 1] })).rejects.toBeTruthy()
			await engine.client.call("undo", {})
			await engine.client.call("undo", {})
			expect((await engine.client.call("annotations", { pages: [0] }))[0]?.annotations).toHaveLength(2)

			for (const [command, args] of [
				["annotations.poly", { page: 0, author: AUTHOR, kind: "Square", vertices: triangle }],
				["annotations.poly", { page: 0, author: AUTHOR, kind: "Polygon", vertices: [[1, 2, 3]] }],
				["annotations.poly", { page: 0, author: AUTHOR, kind: "PolyLine", vertices: triangle, fill: [1, 0, 0] }],
				["annotations.poly", { page: 0, author: AUTHOR, kind: "Polygon", vertices: triangle, end: "OpenArrow" }],
				["annotations.poly", { page: 0, author: AUTHOR, kind: "Polygon", vertices: triangle, cloud: "yes" }],
				[
					"annotations.poly",
					{
						page: 0,
						author: AUTHOR,
						kind: "Polygon",
						vertices: [
							[1, 1],
							[2, 2]
						]
					}
				],
				[
					"annotations.callout",
					{
						page: 0,
						author: AUTHOR,
						rect: [300, 300, 450, 340],
						text: "Here",
						font: "Cour",
						size: 10,
						color: [0, 0, 1],
						align: "center"
					}
				],
				[
					"annotations.callout",
					{
						page: 0,
						author: AUTHOR,
						rect: [300, 300, 450, 340],
						text: "Here",
						font: "HeBo",
						size: 10,
						color: [0, 0, 1],
						align: "center",
						anchor: [1, 1]
					}
				],
				["annotations.measure", { page: 0, author: AUTHOR, kind: "volume", points: triangle, unit: "mm" }],
				["annotations.measure", { page: 0, author: AUTHOR, kind: "area", points: triangle, unit: "ft" }],
				["annotations.measure", { page: 0, author: AUTHOR, kind: "distance", points: triangle, unit: "mm" }]
			] as const) {
				await expect(call(command, args)).rejects.toMatchObject({ failure: "badRequest" })
			}
		},
		TIMEOUT
	)
})

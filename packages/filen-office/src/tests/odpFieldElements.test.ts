import { describe, expect, it } from "vitest"
import { freshOdp } from "../core/odp/write/fresh"
import { DATE_FIELD_TYPES } from "../core/presentation/edit/commands/headerFooter"
import { slideRef, type ShapeNode, type SlideNode, type SlideRef, type TextBody } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { FIXTURE_FIRST_SLIDE, fixtureDeck } from "./fixtures/presentation/deck"
import { DEFAULT_MASTER, odpBytes, openOdpFixture, page, slideOf, type OdpFixture } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { partsOf } from "./pptxWriteFixtures"

// DrawingML date and time fields (ECMA-376 §21.1.2.2.4, ST_TextField) as ODF fields: datetime10 to datetime13 are
// time formats, written as text:time (ODF 1.3 Part 3 §7.3.3); the rest, date plus time included, as text:date. Their
// format is a data style's (§16.29.11, §16.29.19).

function fieldBox(types: readonly string[]): ShapeNode {
	return {
		id: 50,
		name: "TextBox 49",
		hidden: false,
		kind: "sp",
		txBox: true,
		xfrm: { x: 914_400, y: 914_400, cx: 3_000_000, cy: 1_000_000, rot: 0, flipH: false, flipV: false },
		props: { geometry: { kind: "preset", preset: "rect", guides: [] } },
		text: {
			bodyPr: {},
			paragraphs: types.map(type => ({ pPr: {}, runs: [{ kind: "fld" as const, id: `{${type}}`, type, text: type, rPr: {} }] }))
		}
	}
}

async function content(types: readonly string[]): Promise<string> {
	const deck = fixtureDeck(1)
	const slide = deck.nodes.get(slideRef(FIXTURE_FIRST_SLIDE))

	if (slide === undefined) throw new Error("fixture slide missing")

	slide.shapes.push(fieldBox(types))

	const fresh = await freshOdp(deck, { theme: () => undefined, picture: () => Promise.resolve(undefined) })

	if ("kind" in fresh) throw new Error(`refused ${fresh.reason}`)

	const part = fresh.parts.find(entry => entry.name === "content.xml")

	return part === undefined ? "" : new TextDecoder().decode(part.bytes as Uint8Array)
}

const NUMBER = 'xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0"'
const LONG = ' number:style="long"'
const text = (value: string): string => `<number:text>${value}</number:text>`
const dataStyle = (kind: "date" | "time", name: string, parts: string, attributes = ""): string =>
	`<number:${kind}-style ${NUMBER} style:name="${name}"${attributes}>${parts}</number:${kind}-style>`
const frame = (content: string): string =>
	`<draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="9cm" svg:height="3cm"><draw:text-box>${content}</draw:text-box></draw:frame>`

function fieldTypes(shapes: readonly ShapeNode[] | undefined): (string | undefined)[] {
	return (shapes ?? []).flatMap(shape =>
		(shape.text?.paragraphs ?? []).flatMap(paragraph => paragraph.runs.map(run => (run.kind === "fld" ? run.type : undefined)))
	)
}

// LibreOffice Impress's own styles for a variable date or time, and what each reads as.
const LIBRE: readonly (readonly ["date" | "time", string, string])[] = [
	["date", "datetime1", `<number:day${LONG}/>${text(".")}<number:month${LONG}/>${text(".")}<number:year/>`],
	[
		"date",
		"datetime2",
		`<number:day-of-week${LONG}/>${text(", ")}<number:day/>${text(". ")}<number:month${LONG} number:textual="true"/>${text(" ")}<number:year${LONG}/>`
	],
	["date", "datetime3", `<number:day/>${text(". ")}<number:month${LONG} number:textual="true"/>${text(" ")}<number:year${LONG}/>`],
	["date", "datetime5", `<number:day/>${text(". ")}<number:month number:textual="true"/>${text(" ")}<number:year${LONG}/>`],
	["time", "datetime10", `<number:hours/>${text(":")}<number:minutes/>`],
	["time", "datetime11", `<number:hours/>${text(":")}<number:minutes/>${text(":")}<number:seconds/>`],
	["time", "datetime12", `<number:hours/>${text(":")}<number:minutes/><number:am-pm/>`],
	["time", "datetime13", `<number:hours/>${text(":")}<number:minutes/>${text(":")}<number:seconds/><number:am-pm/>`]
]

describe("ODP date and time fields", () => {
	it("writes the time formats as text:time and the date formats as text:date", async () => {
		const times = ["datetime10", "datetime11", "datetime12", "datetime13"]
		const dates = ["datetime", "datetime1", "datetime8", "datetime9", "datetimeFigureOut"]
		const xml = await content([...dates, ...times])

		for (const type of times) expect(xml).toMatch(new RegExp(`<text:time style:data-style-name="N\\d+">${type}</text:time>`, "u"))
		for (const type of dates) expect(xml).toMatch(new RegExp(`<text:date(?: style:data-style-name="N\\d+")?>${type}</text:date>`, "u"))
	})

	it("reads LibreOffice's date and time styles as the nearest format, any other field as the short one", async () => {
		const language = dataStyle(
			"date",
			"language",
			`<number:day/>${text(" ")}<number:month${LONG} number:textual="true"/>`,
			' number:format-source="language"'
		)
		const fields = [
			...LIBRE.map(([kind, type]) => `<text:${kind} style:data-style-name="${type}">x</text:${kind}>`),
			'<text:date style:data-style-name="language">x</text:date>',
			'<text:date style:data-style-name="missing">x</text:date>',
			"<text:date>x</text:date>",
			"<text:time>x</text:time>",
			// A date field showing the time alone, as its style says.
			'<text:date style:data-style-name="datetime12">x</text:date>'
		]
		const opened = await openOdpFixture({
			automatic: LIBRE.map(([kind, type, parts]) => dataStyle(kind, type, parts)).join("") + language,
			body: page(frame(`<text:p>${fields.join("")}</text:p>`))
		})

		expect(fieldTypes((await slideOf(opened, 0)).shapes)).toEqual([
			...LIBRE.map(([, type]) => type),
			"datetime1",
			"datetime1",
			"datetime1",
			"datetime10",
			"datetime12"
		])
	})

	it("reads a declaration's style from content.xml and a master field's from styles.xml, where one name is two styles", async () => {
		const [, , weekday] = LIBRE[1] as (typeof LIBRE)[number]
		const [, , clock] = LIBRE[6] as (typeof LIBRE)[number]
		const master = (field: string): string =>
			DEFAULT_MASTER.replace(
				"</style:master-page>",
				`<draw:frame presentation:class="date-time" svg:x="1cm" svg:y="19cm" svg:width="6cm" svg:height="1cm"><draw:text-box><text:p>${field}</text:p></draw:text-box></draw:frame></style:master-page>`
			)
		const deck = (field: string): OdpFixture => ({
			automatic: dataStyle("date", "D1", weekday),
			styles: dataStyle("time", "D1", clock),
			masters: master(field),
			body:
				'<presentation:date-time-decl presentation:name="dtd1" presentation:source="current-date" style:data-style-name="D1"/>' +
				page("", 'draw:master-page-name="M" presentation:use-date-time-name="dtd1"')
		})

		expect(fieldTypes((await slideOf(await openOdpFixture(deck("<presentation:date-time/>")), 0)).shapes)).toEqual(["datetime2"])
		expect(
			fieldTypes((await slideOf(await openOdpFixture(deck('<text:time style:data-style-name="D1">x</text:time>')), 0)).shapes)
		).toEqual(["datetime12"])
	})

	it("saves every format the editor offers as itself", async () => {
		const d = await driveSession(odpBytes({ body: page(frame("<text:p>x</text:p>")) }), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const shape = ((await odpParts(d.session.deck)?.slide(slide)) as SlideNode).shapes[0] as ShapeNode
		const body = fieldBox(DATE_FIELD_TYPES).text as TextBody

		expect((await d.command({ family: "text", kind: "setText", target: { slide, id: shape.id }, body })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const again = await driveSession(saved.bytes as Uint8Array, "odp")

		expect(fieldTypes((await odpParts(again.session.deck)?.slide(again.session.deck.slides[0] as SlideRef))?.shapes)).toEqual(
			DATE_FIELD_TYPES
		)
	})

	it("keeps a field's own style, of two that read alike too, when its paragraph is written again", async () => {
		const dashed = `<number:day${LONG}/>${text(" - ")}<number:month${LONG} number:textual="true"/>${text(" ")}<number:year${LONG}/>`
		const automatic = LIBRE.map(([kind, type, parts]) => dataStyle(kind, type, parts)).join("") + dataStyle("date", "dashed", dashed)
		const fields =
			'<text:date style:data-style-name="datetime3">v</text:date> <text:date style:data-style-name="dashed">w</text:date> <text:date style:data-style-name="datetime1">x</text:date> <text:date style:data-style-name="datetime2">y</text:date> <text:time>z</text:time>'
		const d = await driveSession(odpBytes({ automatic, body: page(frame(`<text:p>${fields}</text:p>`)) }), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const shape = ((await odpParts(d.session.deck)?.slide(slide)) as SlideNode).shapes[0] as ShapeNode
		const body = shape.text as TextBody

		expect(
			(
				await d.command({
					family: "text",
					kind: "setText",
					target: { slide, id: shape.id },
					body: {
						...body,
						paragraphs: body.paragraphs.map(each => ({ ...each, runs: [...each.runs, { kind: "r", text: "!", rPr: {} }] }))
					}
				})
			).ok
		).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = new TextDecoder().decode((await partsOf(saved.bytes as Uint8Array)).get("content.xml"))

		expect(xml).toContain(`<text:p>${fields}!</text:p>`)
		expect(xml).toContain(automatic)
	})

	it("writes a format again under the style that has it", async () => {
		const box = (name: string): string => frame(`<text:p>${name}</text:p>`).replace('draw:name="T"', `draw:name="${name}"`)
		const d = await driveSession(odpBytes({ body: page(box("A") + box("B")) }), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = ((await odpParts(d.session.deck)?.slide(slide)) as SlideNode).shapes
		const field = async (at: number): Promise<void> =>
			expect(
				await d.command({
					family: "text",
					kind: "setText",
					target: { slide, id: shapes[at]?.id ?? 0 },
					body: fieldBox(["datetime3"]).text as TextBody
				})
			).toMatchObject({ ok: true })
		const save = async (): Promise<string> => {
			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			return new TextDecoder().decode((await partsOf(saved.bytes as Uint8Array)).get("content.xml"))
		}

		await field(0)

		const once = await save()

		await d.undo()
		await save()
		await d.redo()
		expect(await save()).toBe(once)
		await field(1)
		expect((await save()).match(/<number:date-style /gu)).toHaveLength(1)
	})
})

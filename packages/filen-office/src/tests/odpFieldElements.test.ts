import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { freshOdp } from "../core/odp/write/fresh"
import { digestOf } from "../core/presentation/edit/changes"
import { DATE_FIELD_TYPES } from "../core/presentation/edit/commands/headerFooter"
import {
	slideRef,
	type Paragraph,
	type Run,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type TextBody
} from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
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

// What a field's element says beyond the model (its data style, what it displays, the variable it names) stays when its
// shape's text is written again.
describe("an ODP field's attributes", () => {
	const DATA_STYLE =
		'<number:date-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="D4"><number:day/><number:text>. </number:text><number:month number:textual="true"/></number:date-style>'
	const DATE = '<text:date style:data-style-name="D4" text:date-value="2020-05-01">1. May</text:date>'
	const user = (name: string, value = "ACME"): string => `<text:user-defined text:name="${name}">${value}</text:user-defined>`
	const page = (select: string): string => `<text:page-number text:select-page="${select}">2</text:page-number>`

	type Edit = (all: readonly Paragraph[]) => readonly Paragraph[]

	async function saved(d: Awaited<ReturnType<typeof driveSession>>): Promise<Uint8Array | undefined> {
		const { result, bytes } = await d.save()

		expect(result).toEqual(expect.objectContaining({ kind: "written" }))

		return bytes
	}

	// The paragraphs of a text box of `paragraphs` as the last save writes them, one after each of `edits`, "undo" being
	// that of the edit before.
	async function written(
		paragraphs: readonly string[],
		edits: Edit | readonly (Edit | "undo")[],
		date = "current-date"
	): Promise<{ readonly paragraphs: string[]; readonly content: string }> {
		const d = await driveSession(
			odpBytes({
				automatic:
					DATA_STYLE +
					'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
				body:
					`<presentation:date-time-decl presentation:name="dtd1" presentation:source="${date}">1. May</presentation:date-time-decl>` +
					'<draw:page draw:name="P" draw:master-page-name="M" presentation:use-date-time-name="dtd1"><draw:frame draw:name="Body" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="10cm">' +
					`<draw:text-box>${paragraphs.map(each => `<text:p>${each}</text:p>`).join("")}</draw:text-box></draw:frame></draw:page>`
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef
		let bytes: Uint8Array | undefined

		for (const edit of typeof edits === "function" ? [edits] : edits) {
			await review(d.context, slide)

			if (edit === "undo") {
				await d.undo()
				bytes = await saved(d)

				continue
			}

			const shape = d.session.deck.nodes.get(slide)?.shapes.find(each => each.name === "Body") as ShapeNode
			const body = { ...shape.text, bodyPr: shape.text?.bodyPr ?? {}, paragraphs: [...edit(shape.text?.paragraphs ?? [])] }

			expect((await d.command({ family: "text", kind: "setText", target: { slide, id: shape.id }, body })).ok).toBe(true)

			bytes = await saved(d)
		}

		const content = strFromU8(unzipSync(bytes as Uint8Array)["content.xml"] as Uint8Array)
		const box = /<draw:text-box>(.*?)<\/draw:text-box>/su.exec(content)?.[1] ?? ""

		return { content, paragraphs: [...box.matchAll(/<text:p\b[^>]*>(.*?)<\/text:p>/gsu)].map(match => match[1] ?? "") }
	}

	const run = (text: string): Run => ({ kind: "r", text, rPr: {} })
	const withRuns = (paragraph: Paragraph, runs: (own: readonly Run[]) => readonly Run[]): Paragraph => ({
		...paragraph,
		runs: [...runs(paragraph.runs)]
	})
	const first =
		(runs: (own: readonly Run[]) => readonly Run[]) =>
		(all: readonly Paragraph[]): readonly Paragraph[] =>
			all.map((paragraph, at) => (at === 0 ? withRuns(paragraph, runs) : paragraph))
	const inserted = (type: string, text: string): Run => ({
		kind: "fld",
		type,
		id: "{0F1E2D3C-4B5A-4697-8877-665544332211}",
		text,
		rPr: {}
	})

	it("stay when another paragraph is edited", async () => {
		const source = [
			`Printed ${DATE}`,
			'By <text:author-name text:fixed="false">Jane Doe</text:author-name> in <text:file-name text:display="name">deck</text:file-name>',
			`${user("Client")} and ${user("Agent")} on ${page("next")} of <text:page-count style:num-format="i">9</text:page-count>`
		]
		const out = await written([...source, "Edit me"], all =>
			all.map((paragraph, at) => (at === all.length - 1 ? withRuns(paragraph, () => [run("Edited")]) : paragraph))
		)

		expect(out.paragraphs).toEqual([...source.map(each => each.replace(">9<", ">1<")), "Edited"])
		expect(out.content).toContain('style:name="D4"')
	})

	it("stay through a second save, on a field moved to another paragraph by the first", async () => {
		const out = await written(
			[`${user("A")}${user("B")}<text:date officeooo:other="1" text:date-value="2020-05-01">1. May</text:date>`],
			[
				([paragraph]) =>
					paragraph === undefined
						? []
						: [withRuns(paragraph, runs => runs.slice(0, 1)), { pPr: paragraph.pPr, runs: paragraph.runs.slice(1) }],
				first(runs => [...runs, run("!")])
			]
		)

		expect(out.paragraphs).toEqual([`${user("A")}!`, `${user("B")}<text:date text:date-value="2020-05-01">1. May</text:date>`])
	})

	it("stay on a field in a span or a link, past fields read as text and an annotation's", async () => {
		const out = await written(
			[
				`<text:date text:fixed="true" text:date-value="1999-01-01">1. May</text:date>${user("Empty", "")}` +
					`<office:annotation><text:p>${user("Note")}</text:p></office:annotation>` +
					`<text:span text:style-name="T1">${DATE}</text:span><text:a xlink:type="simple" xlink:href="https://filen.io/">${user("Client")}</text:a>`
			],
			first(runs => [...runs, run("!")])
		)

		expect(out.paragraphs.join("")).toContain(`>${DATE}</text:span>`)
		expect(out.paragraphs.join("")).toContain(`>${user("Client")}</text:a>`)
		expect(out.paragraphs.join("")).not.toContain("1999-01-01")
		expect(out.paragraphs.join("")).not.toContain('text:name="Empty"')
	})

	it("go with the fields left when others are deleted or split off", async () => {
		const fields = `${user("A", "one")}${user("B", "two")}${page("next")}`
		const deleted = await written(
			[fields],
			first(runs => [...runs.slice(1), run("!")])
		)

		expect(deleted.paragraphs).toEqual([`${user("B", "two")}${page("next")}!`])

		const split = await written([fields], ([paragraph]) =>
			paragraph === undefined
				? []
				: [withRuns(paragraph, runs => runs.slice(0, 1)), { pPr: paragraph.pPr, runs: paragraph.runs.slice(1) }]
		)

		expect(split.paragraphs).toEqual([user("A", "one"), `${user("B", "two")}${page("next")}`])
	})

	it.each<[string, string, (own: readonly Run[]) => readonly Run[], string]>([
		["one of two alike, the first deleted", `${user("A")}${user("B")}`, own => own.slice(1), user("B")],
		["one of two the same", `${user("A")}${user("A")}`, own => own.slice(1), user("A")],
		[
			"one put in beside another",
			page("next"),
			own => [inserted("slidenum", "2"), ...own],
			`<text:page-number>2</text:page-number>${page("next")}`
		],
		[
			"one put in the place of another",
			DATE,
			() => [inserted("datetime1", "1. May")],
			'<text:date style:data-style-name="N1">1. May</text:date>'
		],
		[
			"one put in and another deleted",
			`${page("next")}${page("previous")}`,
			own => [...own.slice(1), inserted("slidenum", "2")],
			`${page("previous")}<text:page-number>2</text:page-number>`
		],
		[
			"one pasted from another file",
			page("next"),
			own => [...own, { ...inserted("slidenum", "2"), id: `{odp-field-1 ${digestOf([["text:select-page", "previous"]])}}` }],
			`${page("next")}<text:page-number>2</text:page-number>`
		]
	])("never go to another field: %s", async (_name, source, edit, want) => {
		const out = await written(
			[source],
			first(own => [...edit(own), run("!")])
		)

		expect(out.paragraphs).toEqual([`${want}!`])
	})

	// Joined as the editor does it: the paragraph after loses its source.
	const joined = (all: readonly Paragraph[]): readonly Paragraph[] =>
		all[0] === undefined ? [] : [withRuns(all[0], own => [...own, ...all.slice(1).flatMap(each => each.runs)])]

	it.each<[string, readonly string[], Edit, string]>([
		["a page number", [page("next"), page("previous")], joined, `${page("next")}${page("previous")}`],
		["a variable", [user("A"), user("B")], joined, `${user("A")}${user("B")}`],
		["a variable of the same name", [user("A"), user("A")], joined, `${user("A")}${user("A")}`],
		["a variable, the one there deleted", [user("A"), user("B")], all => first(own => own.slice(1))(joined(all)), user("B")]
	])("go with a field joined from the paragraph after: %s", async (_name, source, edit, want) => {
		expect((await written(source, edit)).paragraphs).toEqual([want])
	})

	it.each<[string, Edit]>([
		["typing", first(own => [...own, run("!")])],
		["deleting the fields", first(own => own.slice(0, 1))],
		["deleting the paragraph", all => all.slice(1)],
		["joining the paragraph after", joined]
	])("stay when %s is undone after a save", async (_name, edit) => {
		const source = [`a ${DATE}${user("A")}`, `b ${user("B")}`, "c"]
		const out = await written(source, [edit, "undo"])

		expect(out.paragraphs).toEqual(source)
		expect(out.content).toContain('style:name="D4"')
	})

	it("stay when pasted after the save that wrote their cut", async () => {
		let cut: readonly Run[] = []
		const out = await written(
			[`${DATE}${user("A")}`, "b"],
			[
				first(own => {
					cut = own

					return [run("a")]
				}),
				first(own => [...own, ...cut])
			]
		)

		expect(out.paragraphs).toEqual([`a${DATE}${user("A")}`, "b"])
		expect(out.content).toContain('style:name="D4"')
	})

	it("stay when typing is undone after two saves", async () => {
		const source = [`a ${user("A")}`, `b ${user("B")}`]

		expect(
			(await written(source, [first(own => own.slice(0, 1)), first(own => [...own, run("!")]), "undo", "undo"])).paragraphs
		).toEqual(source)
	})

	it("stay on a date beside a fixed presentation date of the same text", async () => {
		const out = await written(
			[`<presentation:date-time/> ${DATE}`, "Edit me"],
			all => all.map((paragraph, at) => (at === 1 ? withRuns(paragraph, () => [run("Edited")]) : paragraph)),
			"fixed"
		)

		expect(out.paragraphs).toEqual([`1. May ${DATE}`, "Edited"])
	})

	it("of a presentation date never go to the date it is written as", async () => {
		const out = await written(
			[`<presentation:date-time presentation:name="dtd1">1. May</presentation:date-time> ${DATE}`],
			first(runs => [...runs, run("!")])
		)

		expect(out.paragraphs).toEqual([`<text:date style:data-style-name="N1">1. May</text:date> ${DATE}!`])
	})
})

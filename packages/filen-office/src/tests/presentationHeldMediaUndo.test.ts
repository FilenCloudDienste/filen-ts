import { describe, expect, it, vi } from "vitest"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { HistoryLimits } from "../core/presentation/edit/history"
import type { DeckOp } from "../core/presentation/edit/ops"
import { refused, type ShapeNode, type SlideNode, type SlideRef, type TextBody } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { review } from "../dom/presentation/engine/review"
import type { DeckSaver, SaveDependencies } from "../dom/presentation/save"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"
import { entries } from "./presentationPartFixtures"
import { image, png } from "./presentationObjectsFixtures"

// Pictures a save lets go of, wherever a deck shows them (a picture, a group's member, a fill, a background, a table
// cell, a bullet, the notes): they leave the file with the save that no longer shows them, whatever else changed with
// them, and every undo and redo after it, with other edits and saves in between, writes the right ones back.

type Format = "pptx" | "odp"
type Drive = Awaited<ReturnType<typeof driveSession>>

// Each picture of the source by its entry's name, told apart by its width.
const WIDTHS = { background: 11, picture: 12, member: 13, fill: 14, cell: 15, bullet: 16, notes: 17, other: 18 } as const
type Source = keyof typeof WIDTHS
const SOURCES = Object.keys(WIDTHS) as Source[]
const SOUND = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])
const PICTURE_FOLDER = { pptx: "ppt/media", odp: "Pictures" } as const

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const blip = (id: number, rect = "<a:fillRect/>"): string =>
	`<a:blipFill><a:blip r:embed="rId${String(id)}"/><a:stretch>${rect}</a:stretch></a:blipFill>`
const at = (n: number): string => `${xfrm(100_000 + n * 1_000_000, 100_000, 900_000, 500_000)}${RECT}`
const pic = (id: number, name: string, rel: number, n: number): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>${blip(rel).replaceAll("a:blipFill", "p:blipFill")}<p:spPr>${at(n)}</p:spPr></p:pic>`
const cell = (text: string, fill = ""): string =>
	`<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${para(text)}</a:txBody><a:tcPr>${fill}</a:tcPr></a:tc>`

function pptx(): Uint8Array {
	const image = (name: Source): readonly [string, string, string] => [`rId${String(WIDTHS[name])}`, "image", `../media/${name}.png`]
	const shapes =
		sp(2, "Box", undefined, at(0), body(para("Box"))) +
		pic(3, "Picture", WIDTHS.picture, 1) +
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrm(2_100_000, 100_000, 1_900_000, 500_000).replace("</a:xfrm>", '<a:chOff x="2100000" y="100000"/><a:chExt cx="1900000" cy="500000"/></a:xfrm>')}</p:grpSpPr>${pic(5, "Member", WIDTHS.member, 2)}${sp(6, "Beside", undefined, at(3), body(para("b")))}</p:grpSp>` +
		sp(7, "Fill", undefined, at(4) + blip(WIDTHS.fill), body(para("Fill"))) +
		sp(
			8,
			"Bullets",
			undefined,
			at(5),
			body(
				para(
					"Bullet",
					"",
					`<a:pPr marL="342900" indent="-342900"><a:buBlip><a:blip r:embed="rId${String(WIDTHS.bullet)}"/></a:buBlip></a:pPr>`
				)
			)
		) +
		`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>${xfrm(100_000, 2_000_000, 2_000_000, 400_000).replaceAll("a:xfrm", "p:xfrm")}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000000"/><a:gridCol w="1000000"/></a:tblGrid><a:tr h="400000">${cell("1", blip(WIDTHS.cell, '<a:fillRect l="0" t="0" r="0" b="0"/>'))}${cell("2")}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`

	return buildPptx({
		slides: [
			{
				shapes: `<p:cSld><p:bg><p:bgPr>${blip(WIDTHS.background)}<a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld>`,
				rels: [
					...(["background", "picture", "member", "fill", "cell", "bullet"] as const).map(image),
					["rId30", "audio", "../media/ding.wav"]
				],
				after: '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr><p:transition><p:sndAc><p:stSnd><p:snd r:embed="rId30" name="ding.wav"/></p:stSnd></p:sndAc><p:fade/></p:transition>'
			},
			{ shapes: sp(2, "Box", undefined, at(0), body(para("Two"))) + pic(3, "Other", WIDTHS.other, 1), rels: [image("other")] }
		],
		defaults: '<Default Extension="png" ContentType="image/png"/><Default Extension="wav" ContentType="audio/wav"/>',
		parts: {
			...Object.fromEntries(
				SOURCES.filter(name => name !== "notes").map(name => [`ppt/media/${name}.png`, { data: png(WIDTHS[name], 7) }])
			),
			"ppt/media/ding.wav": { data: SOUND }
		}
	})
}

const box = (n: number, y = 1): string => `svg:x="${String(1 + n * 3)}cm" svg:y="${String(y)}cm" svg:width="2.5cm" svg:height="2cm"`
const textBox = (name: string, inner: string, n: number, extra = ""): string =>
	`<draw:frame draw:name="${name}"${extra} ${box(n)}><draw:text-box>${inner}</draw:text-box></draw:frame>`
const odpPicture = (name: string, entry: Source, n: number): string =>
	`<draw:frame draw:name="${name}" ${box(n)}><draw:image xlink:href="Pictures/${entry}.png" xlink:type="simple"/></draw:frame>`

function odp(): Uint8Array {
	const names = ["picture", "member", "bullet", "notes", "other"] as const

	return odpBytes({
		automatic:
			'<style:style style:name="dp" style:family="drawing-page"><style:drawing-page-properties presentation:background-visible="true"><presentation:sound xlink:href="Media/ding.wav" xlink:type="simple"/></style:drawing-page-properties></style:style>' +
			'<text:list-style style:name="L1"><text:list-level-style-image text:level="1" xlink:href="./Pictures/bullet.png" xlink:type="simple"><style:list-level-properties text:min-label-width="0.9cm" fo:width="0.5cm" fo:height="0.5cm"/></text:list-level-style-image></text:list-style>',
		body:
			`<draw:page draw:name="One" draw:style-name="dp" draw:master-page-name="M">${textBox("Box", "<text:p>Box</text:p>", 0)}${odpPicture("Picture", "picture", 1)}<draw:g draw:name="Group">${odpPicture("Member", "member", 2)}${textBox("Beside", "<text:p>b</text:p>", 3)}</draw:g>` +
			`${textBox("Bullets", '<text:list text:style-name="L1"><text:list-item><text:p>Bullet</text:p></text:list-item></text:list>', 5)}` +
			`<presentation:notes><draw:page-thumbnail ${box(0)} draw:page-number="1" presentation:class="page"/>${textBox("Notes", "<text:p>note</text:p>", 1, ' presentation:class="notes"')}${odpPicture("In notes", "notes", 3)}</presentation:notes></draw:page>` +
			`<draw:page draw:name="Two" draw:master-page-name="M">${textBox("Box", "<text:p>Two</text:p>", 0)}${odpPicture("Other", "other", 1)}</draw:page>`,
		extra: [
			...names.map(name => ({ name: `Pictures/${name}.png`, data: png(WIDTHS[name], 7), mediaType: "image/png" })),
			{ name: "Media/ding.wav", data: SOUND, mediaType: "audio/x-wav" }
		]
	})
}

async function open(format: Format, dependencies?: (dependencies: SaveDependencies) => SaveDependencies): Promise<Drive> {
	const d = await driveSession(format === "pptx" ? pptx() : odp(), format, [], dependencies === undefined ? undefined : { dependencies })

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

const slideOf = (d: Drive, index: number): SlideRef => d.session.deck.slides[index] as SlideRef

function shapeNamed(d: Drive, name: string, index = 0): ShapeNode {
	const find = (shapes: readonly ShapeNode[]): ShapeNode | undefined => {
		for (const shape of shapes) {
			const found = shape.name === name ? shape : find(shape.children ?? [])

			if (found !== undefined) return found
		}

		return undefined
	}
	const found = find((d.session.deck.nodes.get(slideOf(d, index)) as SlideNode).shapes)

	if (found === undefined) throw new Error(`no shape ${name}`)

	return found
}

async function run(d: Drive, ...ops: readonly ((d: Drive) => DeckOp)[]): Promise<void> {
	for (const op of ops) expect(await d.command(op(d))).toMatchObject({ ok: true })
}

const SOLID = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } as const
const typed = (text: string): TextBody => ({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] })
const target = (d: Drive, name: string, index = 0) => ({ slide: slideOf(d, index), id: shapeNamed(d, name, index).id })

const remove =
	(name: string, index = 0) =>
	(d: Drive): DeckOp => ({ family: "shape", kind: "delete", slide: slideOf(d, index), shapes: [shapeNamed(d, name, index).id] })
const removeSlide =
	(index: number) =>
	(d: Drive): DeckOp => ({ family: "slide", kind: "delete", slides: [slideOf(d, index)] })
const hide =
	(index: number) =>
	(d: Drive): DeckOp => ({
		family: "slide",
		kind: "hide",
		slides: [slideOf(d, index)],
		hidden: d.session.deck.nodes.get(slideOf(d, index))?.hidden !== true
	})
const replace =
	(name: string) =>
	(d: Drive): DeckOp => ({ family: "picture", kind: "replace", target: target(d, name), image: image(40, 9) })
const move =
	(name: string) =>
	(d: Drive): DeckOp => {
		const box = shapeNamed(d, name).xfrm as NonNullable<ShapeNode["xfrm"]>

		return { family: "shape", kind: "setXfrm", target: target(d, name), xfrm: { ...box, x: box.x + 36_000 } }
	}
const describeAs =
	(name: string) =>
	(d: Drive): DeckOp => ({ family: "shape", kind: "setAlt", target: target(d, name), alt: { descr: "Described" } })
const toFront =
	(name: string) =>
	(d: Drive): DeckOp => ({ family: "shape", kind: "zOrder", slide: slideOf(d, 0), shapes: [shapeNamed(d, name).id], to: "front" })
const paint =
	(name: string) =>
	(d: Drive): DeckOp => ({ family: "shape", kind: "setProps", target: target(d, name), props: { fill: SOLID } })
const paintCell = (d: Drive): DeckOp => ({
	family: "table",
	kind: "setCellProps",
	target: target(d, "Table"),
	range: { row: 0, col: 0, rows: 1, cols: 1 },
	props: { fill: SOLID }
})
const background = (d: Drive): DeckOp => ({
	family: "design",
	kind: "setBackground",
	slides: [slideOf(d, 0)],
	background: { kind: "fill", fill: SOLID }
})
const noTransition = (d: Drive): DeckOp => ({ family: "transition", kind: "set", slides: [slideOf(d, 0)], transition: undefined })
const type =
	(name: string) =>
	(d: Drive): DeckOp => ({ family: "text", kind: "setText", target: target(d, name), body: typed("Typed") })
const copySlide =
	(index: number) =>
	(d: Drive): DeckOp => ({ family: "slide", kind: "duplicate", slide: slideOf(d, index) })

// What the file holds of the source's pictures (each with its own bytes), once nothing in it names a part it lacks.
async function pictures(format: Format, bytes: Uint8Array | undefined): Promise<Source[]> {
	const files = await entries(bytes ?? new Uint8Array(0))
	const text = (name: string): string => new TextDecoder().decode(files.get(name) ?? new Uint8Array(0))

	if (format === "pptx") expect(await danglingReferences(bytes ?? new Uint8Array(0))).toEqual([])
	else {
		const named = [...(text("content.xml") + text("styles.xml")).matchAll(/xlink:href="(?:\.\/)?((?:Pictures|Media)\/[^"]*)"/gu)]
		const listed = [...text("META-INF/manifest.xml").matchAll(/full-path="((?:Pictures|Media)\/[^"]+)"/gu)].map(match => match[1] ?? "")

		expect(named.map(match => match[1] ?? "").filter(name => !files.has(name))).toEqual([])
		expect(listed.sort()).toEqual([...files.keys()].filter(name => /^(?:Pictures|Media)\/./u.test(name)).sort())
	}

	return SOURCES.filter(name => {
		const held = files.get(`${PICTURE_FOLDER[format]}/${name}.png`)

		if (held !== undefined) expect(held).toEqual(png(WIDTHS[name], 7))

		return held !== undefined
	})
}

// Saves; the source's pictures in the file are all but `gone`.
async function saved(d: Drive, format: Format, gone: readonly Source[] = []): Promise<void> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })

	const all = await pictures(format, format === "pptx" ? pptx() : odp())

	expect(await pictures(format, bytes)).toEqual(all.filter(name => !gone.includes(name)))
}

async function undo(d: Drive, times = 1): Promise<void> {
	for (let n = 0; n < times; n++) expect(await d.undo()).toMatchObject({ ok: true })
}

async function redo(d: Drive, times = 1): Promise<void> {
	for (let n = 0; n < times; n++) expect(await d.redo()).toMatchObject({ ok: true })
}

interface Case {
	readonly name: string
	readonly formats: readonly Format[]
	readonly ops: readonly ((d: Drive) => DeckOp)[]
	readonly gone: readonly Source[]
}

const BOTH = ["pptx", "odp"] as const
const CASES: readonly Case[] = [
	{ name: "a picture deleted", formats: BOTH, ops: [remove("Picture")], gone: ["picture"] },
	{ name: "a group's member deleted", formats: BOTH, ops: [remove("Member")], gone: ["member"] },
	{ name: "a group deleted", formats: BOTH, ops: [remove("Group")], gone: ["member"] },
	{ name: "a box with picture bullets deleted", formats: BOTH, ops: [remove("Bullets")], gone: ["bullet"] },
	{ name: "a table with a picture in a cell deleted", formats: ["pptx"], ops: [remove("Table")], gone: ["cell"] },
	{
		name: "a slide deleted",
		formats: BOTH,
		ops: [removeSlide(0)],
		gone: ["background", "picture", "member", "fill", "cell", "bullet", "notes"]
	},
	{ name: "a background replaced", formats: ["pptx"], ops: [background], gone: ["background"] },
	{ name: "a picture replaced and moved", formats: BOTH, ops: [replace("Picture"), move("Picture")], gone: ["picture"] },
	{ name: "a picture moved and replaced", formats: BOTH, ops: [move("Picture"), replace("Picture")], gone: ["picture"] },
	{ name: "a picture replaced and described", formats: BOTH, ops: [replace("Picture"), describeAs("Picture")], gone: ["picture"] },
	{
		name: "a picture replaced and brought to the front",
		formats: BOTH,
		ops: [replace("Picture"), toFront("Picture")],
		gone: ["picture"]
	},
	{ name: "a group's member replaced and moved", formats: BOTH, ops: [replace("Member"), move("Member")], gone: ["member"] },
	{ name: "a picture fill painted over, its shape moved", formats: ["pptx"], ops: [paint("Fill"), move("Fill")], gone: ["fill"] },
	{ name: "a picture in a cell painted over", formats: ["pptx"], ops: [paintCell], gone: ["cell"] },
	{ name: "a picture in a cell painted over, the table moved", formats: ["pptx"], ops: [paintCell, move("Table")], gone: ["cell"] },
	{ name: "a background replaced, its slide hidden", formats: ["pptx"], ops: [background, hide(0)], gone: ["background"] },
	{
		name: "picture bullets typed over, a picture deleted",
		formats: BOTH,
		ops: [type("Bullets"), remove("Picture")],
		gone: ["picture", "bullet"]
	},
	{ name: "a transition's sound and a picture taken off", formats: BOTH, ops: [noTransition, remove("Picture")], gone: ["picture"] }
]

describe("a source picture a save lets go of", () => {
	for (const { name, formats, ops, gone } of CASES)
		for (const format of formats) {
			it(`${format}: ${name}: out of the file, back with an undo and out again with a redo`, async () => {
				const d = await open(format)

				await run(d, ...ops)
				await saved(d, format, gone)
				await undo(d, ops.length)
				await saved(d, format)
				await redo(d, ops.length)
				await saved(d, format, gone)
				await undo(d, ops.length)
				await saved(d, format)
				expect((await d.save()).result.kind).toBe("unchanged")
			})

			it(`${format}: ${name}: back with an undo another edit follows, with saves on`, async () => {
				const d = await open(format)

				await run(d, ...ops)
				await saved(d, format, gone)
				await undo(d, ops.length)
				await run(d, hide(1))
				await saved(d, format)
				await run(d, move("Box"))
				await saved(d, format)
			})

			it(`${format}: ${name}: back with undos past an edit saved after it`, async () => {
				const d = await open(format)

				await run(d, ...ops)
				await saved(d, format, gone)
				await run(d, hide(d.session.deck.slides.length - 1))
				await saved(d, format, gone)
				await undo(d, ops.length + 1)
				await saved(d, format)
			})
		}

	for (const format of BOTH) {
		it(`${format}: a picture put back whose slide is copied stays while either copy shows it`, async () => {
			const d = await open(format)

			await run(d, remove("Picture"))
			await saved(d, format, ["picture"])
			await undo(d)
			await run(d, copySlide(0), remove("Picture"))
			await saved(d, format)
			await run(d, remove("Picture", 1))
			await saved(d, format, ["picture"])
			await undo(d)
			await saved(d, format)
		})

		// The slide put back is the source's still: its picture is no picture of the session's, which would stay in the
		// file for as long as an undo names it.
		it(`${format}: a picture of a slide put back after a save goes with the save that deletes it`, async () => {
			const d = await open(format)

			await run(d, removeSlide(1))
			await saved(d, format, ["other"])
			await undo(d)
			await saved(d, format)
			await run(d, remove("Other", 1))
			await saved(d, format, ["other"])
			await undo(d)
			await saved(d, format)
		})

		// Put back, the picture is read from markup its slide's or group's own does not have (the slide was held before, or
		// without it): the next undo holds that too.
		for (const [name, ops, gone] of [
			["a picture deleted", [remove("Picture")], ["picture"]],
			["a picture replaced", [replace("Picture")], ["picture"]],
			["a group deleted", [remove("Group")], ["member"]],
			["a box with picture bullets deleted", [remove("Bullets")], ["bullet"]]
		] as const)
			for (const between of [false, true])
				it(`${format}: ${name} and put back${between ? " and saved" : ""}, then its slide deleted and put back`, async () => {
					const d = await open(format)

					await run(d, ...ops)
					await saved(d, format, gone)
					await undo(d)
					if (between) await saved(d, format)
					await run(d, removeSlide(0))
					await saved(d, format, ["background", "picture", "member", "fill", "cell", "bullet", "notes"])
					await undo(d)
					await saved(d, format)
					await run(d, move("Box"))
					await saved(d, format)
				})

		it(`${format}: a group's member put back during the upload that replaced it, then its group deleted and put back during the next`, async () => {
			const d = await open(format)
			const during = async (gone: readonly Source[], edit: () => Promise<void>): Promise<void> => {
				const release = d.drive.hold()
				const saving = d.begin()

				await vi.waitFor(() => {
					expect(d.drive.received).toBeGreaterThan(0)
				})

				const editing = edit()
				const [begun] = await Promise.all([saving, editing.then(release)])
				const all = await pictures(format, format === "pptx" ? pptx() : odp())

				expect(begun.result).toMatchObject({ kind: "written" })
				expect(await pictures(format, begun.bytes)).toEqual(all.filter(name => !gone.includes(name)))
				await begun.commit()
			}

			await run(d, replace("Member"))
			await during(["member"], () => undo(d))
			await during([], () => run(d, remove("Group")))
			await saved(d, format, ["member"])
			await undo(d)
			await saved(d, format)
			await run(d, move("Box"))
			await saved(d, format)
		})

		it(`${format}: a picture put back is kept when a save refuses the edit after it`, async () => {
			let detail = ""
			const d = await open(format, dependencies => {
				const saver = dependencies.savers[format] as DeckSaver<unknown>
				const writer: DeckSaver<unknown>["writer"] = {
					write: saver.writer.write.bind(saver.writer),
					snapshot: async input => {
						const snapshot = await saver.writer.snapshot(input)

						if (detail === "") return snapshot

						const refusal = refused("proofFailed", detail)

						detail = ""

						return refusal
					}
				}

				return { ...dependencies, savers: { ...dependencies.savers, [format]: { ...saver, writer } } }
			})

			await run(d, remove("Picture"))
			await saved(d, format, ["picture"])
			await undo(d)
			await run(d, move("Box"))
			detail = `${(d.session.deck.nodes.get(slideOf(d, 0)) as SlideNode).part} reads back differently`
			expect((await d.save()).result).toMatchObject({ kind: "refused" })
			await saved(d, format)
		})
	}

	it("odp: the sound of an effect comes back with the undo of the edit that took the slide's effects off", async () => {
		const files = async (bytes: Uint8Array | undefined): Promise<string[]> => {
			await pictures("odp", bytes)

			return [...(await entries(bytes ?? new Uint8Array(0))).keys()].filter(name => /^(?:Pictures|Media)\/./u.test(name)).sort()
		}
		const all = ["Media/effect.wav", "Pictures/picture.png"]
		const d = await driveSession(
			odpBytes({
				body: `<draw:page draw:name="One" draw:master-page-name="M">${textBox("Box", "<text:p>Box</text:p>", 0, ' xml:id="id1" draw:id="id1"')}${odpPicture("Picture", "picture", 1)}<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence"><anim:par smil:begin="next"><anim:par smil:begin="0s"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear"><anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id1" smil:attributeName="visibility" smil:to="visible"/><anim:audio xlink:href="Media/effect.wav"/></anim:par></anim:par></anim:par></anim:seq></anim:par></draw:page><draw:page draw:name="Two" draw:master-page-name="M">${textBox("Box", "<text:p>Two</text:p>", 0)}</draw:page>`,
				extra: [
					{ name: "Pictures/picture.png", data: png(WIDTHS.picture, 7), mediaType: "image/png" },
					{ name: "Media/effect.wav", data: SOUND, mediaType: "audio/x-wav" }
				]
			}),
			"odp"
		)

		await run(d, d => ({ family: "timing", kind: "setTiming", slide: slideOf(d, 0), timing: undefined }), remove("Picture"))
		expect(await files((await d.save()).bytes)).toEqual([])
		await undo(d, 2)
		expect(await files((await d.save()).bytes)).toEqual(all)
		// The slide's timing is read from what the undo held now: a delete of the slide holds that.
		await run(d, removeSlide(0))
		expect(await files((await d.save()).bytes)).toEqual([])
		await undo(d)
		expect(await files((await d.save()).bytes)).toEqual(all)
		await run(d, move("Box"))
		expect(await files((await d.save()).bytes)).toEqual(all)
	})

	for (const format of BOTH)
		it(`${format}: a cut picture pasted back comes again with the paste's redo, its cut out of the history`, async () => {
			const d = await open(format)
			const held = await clip(d.context, { kind: "shapes", slide: slideOf(d, 1), shapes: [shapeNamed(d, "Other", 1).id] })
			const history = sessionEdits(d.session).history

			if (!held.ok || held.clip.kind !== "shapes") throw new Error("no clip")

			const paste = pasteShapesOp(structuredClone(held.clip), { slide: slideOf(d, 0), boxes: [], sameDeck: true, format })

			if (typeof paste === "string") throw new Error(paste)

			;(history as unknown as { limits: HistoryLimits }).limits = { maxSteps: 1, maxBytes: history.limits.maxBytes }
			await run(d, remove("Other", 1))
			await saved(d, format, ["other"])
			await run(d, () => paste)
			await saved(d, format)
			await undo(d)
			await saved(d, format, ["other"])
			await redo(d)
			await saved(d, format)
			await run(d, move("Box"))
			await saved(d, format)
		})
})

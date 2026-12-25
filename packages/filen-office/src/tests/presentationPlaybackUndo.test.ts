import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import type { InsertedMedia, MediaOp } from "../core/presentation/edit/ops"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import { mediaPlayback } from "../core/presentation/edit/apply/media"
import type { SlideNode } from "../core/presentation/model"
import { mediaCapability } from "../dom/presentation/engine/media"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { authoringDeck } from "./animAuthoringFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { image } from "./presentationObjectsFixtures"

// A medium's playback options (its media node of p:timing), a recorded narration and an effect's timing undone across
// saves: every undo lands, writes the state it went back to (the source's bytes once everything is undone), and an
// edit made twice between two saves goes back to the first one's values, not the file's.

const VIDEO = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/video"
const MEDIA = "http://schemas.microsoft.com/office/2007/relationships/media"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"

function head(size: number, brand: readonly number[]): Uint8Array {
	const bytes = new Uint8Array(size)

	bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, ...brand, 0, 0, 2, 0, ...brand, 0x6d, 0x70, 0x34, 0x31])

	return bytes
}

function videoPic(id: number): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Video ${String(id)}"><a:hlinkClick r:id="" action="ppaction://media"/></p:cNvPr><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr><a:videoFile r:link="rId10"/>` +
		`<p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}"><p14:media xmlns:p14="${P14}" r:embed="rId11"/></p:ext></p:extLst></p:nvPr></p:nvPicPr>` +
		'<p:blipFill><a:blip r:embed="rId12"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
		`<p:spPr><a:xfrm><a:off x="${String(id * 1000000)}" y="1000000"/><a:ext cx="900000" cy="900000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

// An attribute the model does not hold (userInfo) tells the file's node from one written from the model.
function mediaNode(ctn: number, shape: number): string {
	return `<p:video><p:cMediaNode vol="80000"><p:cTn id="${String(ctn)}" fill="hold" display="0" userInfo="x${String(ctn)}"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${String(shape)}"/></p:tgtEl></p:cMediaNode></p:video>`
}

const TITLE_APPEARS =
	'<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
	'<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>' +
	'<p:par><p:cTn id="4" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
	'<p:par><p:cTn id="5" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" grpId="0" nodeType="clickEffect">' +
	'<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
	'<p:set><p:cBhvr><p:cTn id="6" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>' +
	'<p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>' +
	'<p:to><p:strVal val="visible"/></p:to></p:set>' +
	"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>" +
	'</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>' +
	'<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>'

function timing(children: string, builds = ""): string {
	return `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>${children}</p:childTnLst></p:cTn></p:par></p:tnLst>${builds}</p:timing>`
}

// Two videos (4 and 5), each with its media node, unless `after` says otherwise.
function deck(after: string | undefined = timing(mediaNode(2, 4) + mediaNode(3, 5))): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes: sp(2, "Title 1", 'type="title"', "", body(para("Media"))) + videoPic(4) + videoPic(5),
				rels: [
					["rId10", VIDEO, "../media/media1.mp4"],
					["rId11", MEDIA, "../media/media1.mp4"],
					["rId12", "image", "../media/image1.png"]
				],
				...(after === "" ? {} : { after })
			}
		],
		parts: {
			"ppt/media/media1.mp4": { data: head(4096, [0x69, 0x73, 0x6f, 0x6d]), type: "video/mp4" },
			"ppt/media/image1.png": { data: image().bytes, type: "image/png" }
		}
	})
}

type Drive = Awaited<ReturnType<typeof driveSession>>
type Playback = Extract<MediaOp, { readonly kind: "setPlayback" }>["playback"]

function slidePart(bytes: Uint8Array): string {
	return strFromU8(unzipSync(bytes)["ppt/slides/slide1.xml"] ?? new Uint8Array())
}

async function saved(d: Drive): Promise<string> {
	const { result, bytes } = await d.save()

	if (result.kind !== "written" || bytes === undefined) throw new Error(JSON.stringify(result))

	return slidePart(bytes)
}

async function play(d: Drive, playback: Playback, id = 4): Promise<void> {
	expect(
		await d.command({ family: "media", kind: "setPlayback", target: { slide: d.session.deck.slides[0] as never, id }, playback })
	).toMatchObject({ ok: true })
}

async function move(d: Drive): Promise<void> {
	expect(
		await d.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: d.session.deck.slides[0] as never, id: 4 },
			xfrm: { x: 5, y: 5, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false }
		})
	).toMatchObject({ ok: true })
}

async function undo(d: Drive): Promise<void> {
	expect(await d.undo()).toMatchObject({ ok: true })
}

const volumes = (xml: string): string[] => [...xml.matchAll(/<p:cMediaNode[^>]*? vol="(\d+)"/gu)].map(match => match[1] ?? "")

describe("a medium's playback undone across saves", () => {
	for (const [label, playback] of [
		["volume", { volume: 25_000 }],
		["mute", { mute: true }],
		["loop", { loop: true }],
		["hide while not playing", { hideWhenStopped: true }]
	] as const)
		it(`puts the source's bytes back, and the edits before it too (${label})`, { timeout: 60_000 }, async () => {
			const source = deck()
			const d = await driveSession(source, "pptx")

			await move(d)
			await play(d, playback)
			expect(await saved(d)).not.toBe(slidePart(source))
			await undo(d)
			await undo(d)
			expect(await saved(d)).toBe(slidePart(source))
		})

	it("goes back to the first of two edits made between two saves", { timeout: 60_000 }, async () => {
		const source = deck()
		const d = await driveSession(source, "pptx")

		await play(d, { volume: 25_000 })
		await play(d, { volume: 50_000 })
		expect(volumes(await saved(d))).toEqual(["50000", "80000"])
		await undo(d)

		const first = await saved(d)

		expect(volumes(first)).toEqual(["25000", "80000"])
		expect(first).toContain('userInfo="x2"')
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	// Two entries alike but for an attribute only the file has, and another.
	const BUILDS =
		'<p:bldLst><p:bldP spid="2" grpId="0" uiExpand="1"/><p:bldP spid="2" grpId="0" advAuto="7"/><p:bldP spid="2" grpId="1" animBg="1" uiExpand="1"/></p:bldLst>'

	it("keeps what only the file has of the builds, with a save between two undos", { timeout: 60_000 }, async () => {
		const source = deck(timing(TITLE_APPEARS + mediaNode(7, 4), BUILDS))
		const d = await driveSession(source, "pptx")

		await play(d, { volume: 25_000 })
		await play(d, { volume: 50_000 })
		await undo(d)
		expect(await saved(d)).toContain(BUILDS)
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("keeps it when a deleted medium with a build of its own comes back after a save", { timeout: 60_000 }, async () => {
		const own = '<p:bldP spid="5" grpId="0" animBg="1"/>'
		const source = deck(timing(TITLE_APPEARS + mediaNode(7, 4) + mediaNode(8, 5), BUILDS.replace("</p:bldLst>", `${own}</p:bldLst>`)))
		const d = await driveSession(source, "pptx")

		expect(await d.command({ family: "shape", kind: "delete", slide: d.session.deck.slides[0] as never, shapes: [5] })).toMatchObject({
			ok: true
		})
		expect(await saved(d)).toContain(BUILDS)
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("keeps it when the deleted shape the builds are of comes back after a save", { timeout: 60_000 }, async () => {
		const source = deck(timing(TITLE_APPEARS + mediaNode(7, 4), BUILDS))
		const d = await driveSession(source, "pptx")

		expect(await d.command({ family: "shape", kind: "delete", slide: d.session.deck.slides[0] as never, shapes: [2] })).toMatchObject({
			ok: true
		})
		expect(await saved(d)).not.toContain("bldP")
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("goes back to an edit made while a save ran", { timeout: 60_000 }, async () => {
		const d = await driveSession(deck(), "pptx")

		await play(d, { volume: 25_000 })

		const release = d.drive.hold()
		const begun = d.begin()

		await play(d, { volume: 30_000 })
		release()
		await (await begun).commit()
		await play(d, { volume: 50_000 })
		await saved(d)
		await undo(d)
		expect(volumes(await saved(d))).toEqual(["30000", "80000"])
	})

	it("puts back two media edited one after the other", { timeout: 60_000 }, async () => {
		const source = deck()
		const d = await driveSession(source, "pptx")

		await play(d, { volume: 25_000 }, 4)
		await play(d, { volume: 25_000 }, 5)
		await saved(d)
		await undo(d)
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("can be edited again after an undo that put its bytes back", { timeout: 60_000 }, async () => {
		const d = await driveSession(deck(), "pptx")

		await play(d, { volume: 25_000 })
		await saved(d)
		await undo(d)
		await play(d, { volume: 60_000 })
		expect(volumes(await saved(d))).toEqual(["60000", "80000"])
		await undo(d)
		expect(volumes(await saved(d))).toEqual(["80000", "80000"])
	})

	it("takes the timing away again on a slide that had none", { timeout: 60_000 }, async () => {
		const source = deck("")
		const d = await driveSession(source, "pptx")

		await play(d, { volume: 25_000 })
		expect(volumes(await saved(d))).toEqual(["25000"])
		await play(d, { loop: true })
		await saved(d)
		await undo(d)

		const xml = await saved(d)

		expect(volumes(xml)).toEqual(["25000"])
		expect(xml).not.toContain("repeatCount")
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})
})

describe("a recorded narration undone after a save", () => {
	async function narrate(d: Drive, name: string): Promise<boolean> {
		const bytes = head(20_000, [0x4d, 0x34, 0x41, 0x20])
		const media = await mediaCapability.registerMedia(
			{ ...d.context, lane: "background" },
			{
				kind: "file",
				file: {
					size: bytes.length,
					name: "n.m4a",
					type: "audio/mp4",
					slice: (start = 0, end = bytes.length) => ({ arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer) })
				}
			}
		)

		if ("reason" in media) throw new Error(media.reason)

		const inserted: InsertedMedia = { ...media, poster: image(16, 16), durationMs: 4200 }
		const result = await d.command({
			family: "media",
			kind: "insertNarration",
			slide: d.session.deck.slides[0] as never,
			shape: {
				id: 0,
				name,
				hidden: false,
				kind: "pic",
				xfrm: { x: 8_686_800, y: 6_400_800, cx: 457_200, cy: 457_200, rot: 0, flipH: false, flipV: false }
			},
			media: inserted
		})

		return result.ok
	}

	it("puts the source's bytes back over the slide's effects and media, and the edits before it too", { timeout: 60_000 }, async () => {
		const source = deck(timing(TITLE_APPEARS + mediaNode(7, 4) + mediaNode(8, 5)))
		const d = await driveSession(source, "pptx")

		await move(d)
		expect(await narrate(d, "Narration 1")).toBe(true)
		expect(await saved(d)).toContain('isNarration="1"')
		await undo(d)
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("puts back the narration it replaced", { timeout: 60_000 }, async () => {
		const source = deck(timing(TITLE_APPEARS + mediaNode(7, 4)))
		const d = await driveSession(source, "pptx")

		expect(await narrate(d, "Narration 1")).toBe(true)
		await saved(d)
		expect(await narrate(d, "Narration 2")).toBe(true)
		await saved(d)
		await undo(d)

		const xml = await saved(d)

		expect(xml.match(/isNarration="1"/gu)).toHaveLength(1)
		expect(xml).toContain('name="Narration 1"')
		await undo(d)
		expect(await saved(d)).toBe(slidePart(source))
	})

	it("leaves the slide as it was when its last step is refused", { timeout: 60_000 }, async () => {
		// A sequence of a shape the authoring cannot read: the narration's Play effect has no place.
		const source = deck(
			timing(
				'<p:seq><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst><p:set><p:cBhvr><p:cTn id="3" dur="1"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst></p:cTn></p:seq>' +
					mediaNode(4, 4)
			)
		)
		const d = await driveSession(source, "pptx")

		expect(await narrate(d, "Narration 1")).toBe(false)
		expect((await d.save()).result.kind).toBe("unchanged")

		const node = (await pptxParts(d.session.deck)?.slide(d.session.deck.slides[0] as never)) as SlideNode

		expect(mediaPlayback(node.timing, 4)).toEqual({ volume: 80_000 })
		expect(node.shapes.map(shape => shape.id)).toEqual([2, 4, 5])
	})
})

describe("an effect's timing changed more than once between two saves", () => {
	const PAGE =
		'<draw:page draw:name="a" draw:master-page-name="M"><draw:custom-shape draw:name="Box" svg:x="18cm" svg:y="15cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></draw:page>'

	type Format = "pptx" | "odp"

	async function effectOf(d: Drive, format: Format) {
		const parts = format === "pptx" ? pptxParts(d.session.deck) : odpParts(d.session.deck)
		const slide = (await parts?.slide(d.session.deck.slides[0] as never)) as SlideNode
		const effects = slideEffects(slide.timing)

		return { slide, row: effects.kind === "effects" ? effects.rows[0] : undefined }
	}

	// A saved file with one effect (a fade of the box: no delay, 500 ms), and what changes it and reads what a save wrote.
	async function boxEffect(format: Format) {
		const d = await driveSession(format === "pptx" ? authoringDeck() : odpBytes({ body: PAGE }), format)
		const { slide } = await effectOf(d, format)
		const box = slide.shapes.find(shape => shape.name.startsWith("Box"))
		const preset = effectPreset("entr", 10)
		const add =
			box === undefined || preset === undefined ? undefined : addEffectsOp(slide.ref, [], [{ id: box.id }], { preset, aspect: 4 / 3 })

		if (add === undefined) throw new Error("no op")

		await d.command(add)
		await d.save()

		const change = async (timing: { readonly delayMs?: number; readonly durationMs?: number }): Promise<void> => {
			const now = await effectOf(d, format)

			expect(
				await d.command({ family: "timing", kind: "setEffectTiming", slide: now.slide.ref, node: now.row?.id ?? -1, timing })
			).toMatchObject({ ok: true })
		}
		const written = async (): Promise<unknown> => {
			const { bytes } = await d.save()

			if (bytes === undefined) throw new Error("not written")

			const { row } = await effectOf(await driveSession(bytes, format), format)

			return [row?.delayMs, row?.durationMs]
		}

		return { d, change, written }
	}

	for (const format of ["pptx", "odp"] as const)
		it(`goes back to the first change (${format})`, { timeout: 60_000 }, async () => {
			const { d, change, written } = await boxEffect(format)

			await change({ delayMs: 250 })
			await change({ delayMs: 500 })
			expect(await written()).toEqual([500, 500])
			await undo(d)
			expect(await written()).toEqual([250, 500])
			await undo(d)
			expect(await written()).toEqual([0, 500])
		})

	// `during`: made while a save ran; it changes the effect's own node (its delay) or the ones under it (its duration).
	async function backToDuringSave(format: Format, during: { readonly delayMs?: number; readonly durationMs?: number }): Promise<void> {
		const { d, change, written } = await boxEffect(format)

		await change({ delayMs: 110, durationMs: 700 })

		const release = d.drive.hold()
		const begun = d.begin()

		await change(during)
		release()
		await (await begun).commit()
		await change({ delayMs: 330, durationMs: 900 })
		expect(await written()).toEqual([330, 900])
		await undo(d)
		expect(await written()).toEqual([during.delayMs ?? 110, during.durationMs ?? 700])
	}

	for (const format of ["pptx", "odp"] as const) {
		it(`goes back to a delay set while a save ran (${format})`, { timeout: 60_000 }, () => backToDuringSave(format, { delayMs: 220 }))

		it(`goes back to a duration set while a save ran (${format})`, { timeout: 60_000 }, () =>
			backToDuringSave(format, { durationMs: 1300 })
		)
	}
})

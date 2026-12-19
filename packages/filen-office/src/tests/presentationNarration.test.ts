import { describe, expect, it } from "vitest"
import { readSequences } from "../core/anim/presets/effects/index"
import type { TimeNode, TimingTree } from "../core/anim/model"
import { applyMedia } from "../core/presentation/edit/apply/media"
import type { FileLike, InsertedMedia } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode } from "../core/presentation/model"
import { mediaCapability } from "../dom/presentation/engine/media"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { image } from "./presentationObjectsFixtures"
import { openDeck, partsOf, saveEdits, slideNode, text } from "./pptxWriteFixtures"

// Recorded narration (Record Slide Show) as one op: the audio inserted hidden while stopped, its media node marked as
// narration, and a Play effect first in the main sequence that starts with the slide; undone in one step, saved as
// PowerPoint writes it and read back the same.

// An ISO BMFF (m4a) head, then noise.
function m4a(size: number): Uint8Array {
	const bytes = new Uint8Array(size)

	for (let k = 0; k < size; k++) bytes[k] = (k * 31 + 7) & 0xff

	bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 2, 0, 0x4d, 0x34, 0x41, 0x20, 0x69, 0x73, 0x6f, 0x6d], 0)

	return bytes
}

// A Matroska (WebM) EBML head, then noise: the take a browser without MP4 recording makes.
function webm(size: number): Uint8Array {
	const bytes = new Uint8Array(size)

	for (let k = 0; k < size; k++) bytes[k] = (k * 31 + 7) & 0xff

	bytes.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01], 0)

	return bytes
}

function fileLike(bytes: Uint8Array, type = "audio/mp4"): FileLike {
	return {
		size: bytes.length,
		name: `Narration 1.${type === "audio/mp4" ? "m4a" : "webm"}`,
		type,
		slice: (start = 0, end = bytes.length) => ({ arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer) })
	}
}

// A slide whose title appears on a click.
const CLICK_TIMING =
	'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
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
	'<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>' +
	'</p:childTnLst></p:cTn></p:par></p:tnLst><p:bldLst><p:bldP spid="2" grpId="0"/></p:bldLst></p:timing>'

// The same title appearing by itself as the slide starts (After Previous, first in the sequence).
const AFTER_TIMING = CLICK_TIMING.replace(
	'<p:cond delay="indefinite"/></p:stCondLst>',
	'<p:cond delay="indefinite"/><p:cond evt="onBegin" delay="0"><p:tn val="2"/></p:cond></p:stCondLst>'
).replace('nodeType="clickEffect"', 'nodeType="afterEffect"')

function deck(timing = CLICK_TIMING): Uint8Array {
	return buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Narrated"))), after: timing }] })
}

const ICON = { x: 8_686_800, y: 6_400_800, cx: 457_200, cy: 457_200, rot: 0, flipH: false, flipV: false }

function narrationShape(): ShapeNode {
	return { id: 0, name: "Narration 1", hidden: false, kind: "pic", xfrm: ICON, alt: { descr: "Narration 1" } }
}

async function registered(h: EditHarness, durationMs: number | null = 4200, file = fileLike(m4a(20_000))): Promise<InsertedMedia> {
	const media = await mediaCapability.registerMedia({ ...h.context, lane: "background" }, { kind: "file", file })

	if ("reason" in media) throw new Error(media.reason)

	return { ...media, poster: image(16, 16), ...(durationMs === null ? {} : { durationMs }) }
}

function audioNode(timing: TimingTree | undefined, shape: number): Extract<TimeNode, { kind: "behavior" }> | undefined {
	return timing?.root.ctn.children.find(
		(child): child is Extract<TimeNode, { kind: "behavior" }> =>
			child.kind === "behavior" &&
			child.behavior.type === "audio" &&
			child.behavior.target.kind === "shape" &&
			child.behavior.target.shape === shape
	)
}

function narrated(node: SlideNode): ShapeNode | undefined {
	return node.shapes.find(shape => shape.name === "Narration 1")
}

function expectNarration(node: SlideNode, durationMs: number): void {
	const shape = narrated(node)

	if (shape === undefined) throw new Error("no narration shape")

	expect(shape.media?.kind).toBe("audio")
	expect(audioNode(node.timing, shape.id)?.behavior).toMatchObject({ type: "audio", isNarration: true, showWhenStopped: false })

	const main = node.timing === undefined ? undefined : readSequences(node.timing)

	if (main === undefined || "kind" in main) throw new Error("no sequences")

	const [first, second] = main.main.effects

	// The narration starts with the slide; the title still waits for its click.
	expect(first?.start).toBe("after")
	expect(first?.node.ctn).toMatchObject({ presetClass: "mediacall", presetID: 1 })
	expect(first?.node.ctn.children[0]).toMatchObject({
		kind: "behavior",
		behavior: { type: "cmd", cmdType: "call", cmd: "playFrom(0.0)", common: { target: { kind: "shape", shape: shape.id } } },
		ctn: { dur: durationMs }
	})
	expect(second?.start).toBe("click")
}

describe("recorded narration", () => {
	it("inserts the audio as the slide's narration, played first with the slide, and undoes in one step", async () => {
		const h = await editHarness(deck())
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h)
		})

		if (!result.ok) throw new Error(result.refusal)

		expectNarration(await h.slide(0), 4200)

		expect((await h.undo()).ok).toBe(true)

		const undone = await h.slide(0)

		expect(narrated(undone)).toBeUndefined()

		const sequences = undone.timing === undefined ? undefined : readSequences(undone.timing)

		if (sequences === undefined || "kind" in sequences) throw new Error("no sequences")

		expect(sequences.main.effects.map(effect => effect.start)).toEqual(["click"])

		expect((await h.redo()).ok).toBe(true)
		expectNarration(await h.slide(0), 4200)
	})

	it("replaces the slide's narration when it is recorded again, and puts it back on undo", async () => {
		const h = await editHarness(deck())
		const slide = h.session.deck.slides[0] as never
		const first = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h)
		})

		if (!first.ok) throw new Error(first.refusal)

		const before = narrated(await h.slide(0))?.media?.part
		const again = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h, 7000)
		})

		if (!again.ok) throw new Error(again.refusal)

		const node = await h.slide(0)

		expect(node.shapes.filter(shape => shape.name === "Narration 1")).toHaveLength(1)
		expect(narrated(node)?.media?.part).not.toBe(before)
		expectNarration(node, 7000)

		const main = node.timing === undefined ? undefined : readSequences(node.timing)

		if (main === undefined || "kind" in main) throw new Error("no sequences")

		expect(main.main.effects.map(effect => effect.node.ctn.presetClass)).toEqual(["mediacall", "entr"])

		expect((await h.undo()).ok).toBe(true)

		const undone = await h.slide(0)

		expect(narrated(undone)?.media?.part).toBe(before)
		expectNarration(undone, 4200)
	})

	it("saves p:audio isNarration and the playFrom call, read back the same", async () => {
		const h = await editHarness(deck())
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h)
		})

		if (!result.ok) throw new Error(result.refusal)

		const saved = await saveEdits(h, result.revision)
		const xml = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(xml).toMatch(/<p:audio isNarration="1"><p:cMediaNode showWhenStopped="0">/u)
		expect(xml).toMatch(/presetClass="mediacall"[^>]*nodeType="afterEffect"/u)
		expect(xml).toMatch(/<p:cmd type="call" cmd="playFrom\(0\.0\)"><p:cBhvr><p:cTn id="\d+" dur="4200" fill="hold"\/>/u)

		expectNarration(slideNode(await openDeck(saved), 0), 4200)
	})

	it("saves a WebM take under its own extension", async () => {
		const h = await editHarness(deck())
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h, 4200, fileLike(webm(20_000), "audio/webm;codecs=opus"))
		})

		if (!result.ok) throw new Error(result.refusal)

		const parts = await partsOf(await saveEdits(h, result.revision))
		const media = [...parts.keys()].filter(name => name.startsWith("ppt/media/media"))

		expect(media).toEqual([expect.stringMatching(/^ppt\/media\/media\d+\.webm$/u)])
		expect(text(parts.get("[Content_Types].xml"))).toMatch(/PartName="\/ppt\/media\/media\d+\.webm" ContentType="audio\/webm"/u)
	})

	// The Play effect spans the narration, so the slide's timed advance never cuts it short; an After Previous effect
	// that began the slide then follows the narration, as PowerPoint chains it on an automatically played medium.
	it("starts a slide's After Previous effect once the narration has played", async () => {
		const h = await editHarness(deck(AFTER_TIMING))
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(),
			media: await registered(h)
		})

		if (!result.ok) throw new Error(result.refusal)

		const node = await h.slide(0)
		const sequences = node.timing === undefined ? undefined : readSequences(node.timing)

		if (sequences === undefined || "kind" in sequences) throw new Error("no sequences")

		expect(sequences.main.effects.map(effect => [effect.node.ctn.presetClass, effect.start])).toEqual([
			["mediacall", "after"],
			["entr", "after"]
		])
		expect(sequences.main.clicks).toHaveLength(1)

		const groups = sequences.main.clicks[0]?.groups ?? []

		expect(groups.map(group => group.ctn.stCondLst[0]?.delay)).toEqual([0, 4200])
	})

	it("refuses narration without its length, video, and an ODP deck", async () => {
		const h = await editHarness(deck())
		const slide = h.session.deck.slides[0] as never
		const op = { family: "media", kind: "insertNarration", slide, shape: narrationShape() } as const

		expect(await h.command({ ...op, media: await registered(h, null) })).toMatchObject({ ok: false })
		expect(await h.command({ ...op, media: { ...(await registered(h)), kind: "video" } })).toMatchObject({ ok: false })

		const odp = { ...h.session.deck, format: "odp" as const }

		expect(applyMedia.apply(odp, { ...op, media: await registered(h) }, { newShapeId: () => 9 } as never)).toMatchObject({
			kind: "refused",
			reason: "unsupported"
		})
		expect(narrated(await h.slide(0))).toBeUndefined()
	})
})

import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { convertPresentation, type ConversionSource, type PresentationTarget } from "../core/convert/presentation/index"
import { memorySink } from "../core/opc/index"
import { effectTimingOp, slideEffects } from "../core/presentation/edit/commands/timing"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { review } from "../dom/presentation/engine/review"
import { pptxSaveSource } from "../dom/presentation/engine/save"
import { reopened } from "./modelVsFile"
import { odpBytes } from "./odpFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"

// A deck converted while an undo holds an effect as its own format's markup: written from the model in the other.

type Drive = Awaited<ReturnType<typeof reopened>>

const ODP =
	'<draw:page draw:name="a" draw:master-page-name="M"><draw:custom-shape xml:id="id1" draw:id="id1" svg:x="2cm" svg:y="2cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>' +
	'<anim:par smil:dur="indefinite" smil:restart="never" presentation:node-type="timing-root"><anim:seq smil:dur="indefinite" presentation:node-type="main-sequence"><anim:par smil:begin="next" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold">' +
	'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-wipe"><anim:transitionFilter smil:dur="0.5s" smil:targetElement="id1" smil:type="barWipe" smil:subtype="topToBottom"/></anim:par>' +
	"</anim:par></anim:par></anim:seq></anim:par></draw:page>"
const TIMING =
	'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
	'<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="4" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
	'<p:par><p:cTn id="5" presetID="22" presetClass="entr" presetSubtype="1" fill="hold" nodeType="clickEffect"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst><p:animEffect transition="in" filter="wipe(up)"><p:cBhvr><p:cTn id="6" dur="500"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect></p:childTnLst></p:cTn></p:par>' +
	"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"

async function converted(d: Drive, source: ConversionSource, target: PresentationTarget, part: string): Promise<string> {
	const sink = memorySink()

	expect(await convertPresentation(d.session.deck, source, target, sink)).not.toHaveProperty("reason")

	return strFromU8(unzipSync(sink.bytes())[part] ?? new Uint8Array())
}

// An effect's delay changed, saved and put back by an undo.
async function undone(bytes: Uint8Array, format: "pptx" | "odp"): Promise<Drive> {
	const d = await reopened(bytes, format)
	const slide = d.session.deck.slides[0]

	if (slide === undefined) throw new Error("no slide")

	await review(d.context, slide)

	const effects = slideEffects(d.session.deck.nodes.get(slide)?.timing)
	const op = effects.kind === "effects" ? effectTimingOp(slide, [effects.rows[0]?.id ?? -1], { delayMs: 700 }) : undefined

	if (op === undefined) throw new Error("no op")

	expect(await d.command(op)).toMatchObject({ ok: true })
	expect((await d.save()).result.kind).toBe("written")
	expect(await d.undo()).toMatchObject({ ok: true })

	return d
}

describe("a deck converted while an undo holds an effect's markup", () => {
	it("writes the effect as PresentationML from an OpenDocument deck", async () => {
		const d = await undone(odpBytes({ body: ODP }), "odp")
		const parts = odpParts(d.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const slide = await converted(d, { format: "odp", parts }, "pptx", "ppt/slides/slide1.xml")

		expect(slide).not.toContain("<anim:")
		expect(slide).toMatch(/<p:animEffect[^>]*filter="wipe\(up\)"/u)
	})

	it("writes the effect as OpenDocument from a PresentationML deck", async () => {
		const shape = sp(2, "A", undefined, `${xfrm(914400, 914400, 1371600, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`)
		const d = await undone(buildPptx({ slides: [{ shapes: shape, after: TIMING }] }), "pptx")
		const parts = pptxParts(d.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const content = await converted(d, { format: "pptx", parts, source: pptxSaveSource(d.session) }, "odp", "content.xml")

		expect(content).not.toContain("<p:")
		expect(content).toContain('smil:type="barWipe" smil:subtype="topToBottom"')
	})
})

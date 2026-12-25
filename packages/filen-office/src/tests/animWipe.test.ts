import { describe, expect, it } from "vitest"
import type { Behavior, TimeNode } from "../core/anim/model"
import { filterFromOdf, filterToOdf, odpTimingMarkup, readOdpTiming } from "../core/anim/odf"
import { effectPreset } from "../core/anim/presets/effects/index"
import { Fragment } from "../core/odp/read/context"
import { slideTiming, type PptAnimContext } from "../core/ppt/anim"
import { recordAt, RecordCounter } from "../core/ppt/records"
import { Namespaces, encodeUtf8, parseXml } from "../core/xml/index"
import type { ShapeNode } from "../core/presentation/model"
import { filterFrame } from "../react/presentation/show/filters"
import { BUDGETS } from "./animFixtures"
import { ODP_NS } from "./odpFixtures"
import { concat, container, record, u32 } from "./pptFixtures"

// A wipe names the side it starts at, for an entrance and an exit alike, as PowerPoint pairs preset 22's subtypes with
// its filters and LibreOffice names barWipe's directions: authored, played, in ODF and from a .ppt.

// Preset subtype, the side it names, and the SMIL barWipe LibreOffice's preset of that side has.
const SIDES = [
	[1, "up", "topToBottom", false],
	[2, "right", "leftToRight", true],
	[4, "down", "topToBottom", true],
	[8, "left", "leftToRight", false]
] as const

const FRAME =
	'<draw:frame draw:id="id1" xml:id="id1" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box/></draw:frame>'

function effects(nodes: readonly TimeNode[]): Extract<Behavior, { type: "animEffect" }>[] {
	return nodes.flatMap(node => [
		...(node.kind === "behavior" && node.behavior.type === "animEffect" ? [node.behavior] : []),
		...effects(node.ctn.children)
	])
}

function odpPage(timing: string): { readonly fragment: Fragment; readonly page: number; readonly shapes: ShapeNode[] } {
	const document = parseXml(
		encodeUtf8(`<office:fragment ${ODP_NS}><draw:page draw:name="p1">${FRAME}${timing}</draw:page></office:fragment>`)
	)
	const fragment = new Fragment(document, new Namespaces(document, { lenient: true }), "content.xml", 100, "content", 0)
	const page = document.firstChildElement(document.documentElement())

	return { fragment, page, shapes: [{ id: 1, name: "", hidden: false, kind: "sp", src: fragment.src(document.firstChildElement(page)) }] }
}

// Whether the middle of each side shows at a quarter of a filter: [top, right, bottom, left].
function shown(filter: string, reverse: boolean): boolean[] {
	const clip = filterFrame(filter, 0.25, reverse).clip

	if (clip?.kind !== "polygons") throw new Error("no region")

	const box = clip.polygons[0] ?? new Float64Array()
	const xs = box.filter((_, k) => k % 2 === 0)
	const ys = box.filter((_, k) => k % 2 === 1)

	return (
		[
			[0.5, 0.1],
			[0.9, 0.5],
			[0.5, 0.9],
			[0.1, 0.5]
		] as const
	).map(([x, y]) => x > Math.min(...xs) && x < Math.max(...xs) && y > Math.min(...ys) && y < Math.max(...ys))
}

// One Office 97 build of shape 5 (AnimationInfoContainer, [MS-PPT] §2.8.1) as p:timing.
function legacy(effect: number, direction: number): string {
	const atom = concat(
		Uint8Array.of(0, 0, 0xff, 0xfe, 0, 0x44, 0, 0),
		u32(0),
		u32(0),
		Uint8Array.of(1, 0, 0, 0, 1, effect, direction, 0, 0, 0, 0, 0, 0)
	)
	const slide = container(0x03ee, [])
	const data = concat(slide, container(0x1014, [record(0x0ff1, atom, 0, 1)]))
	const context: PptAnimContext = {
		data,
		counter: new RecordCounter(),
		shapes: new Map([[5, { paragraphs: [] }]]),
		sound: () => undefined,
		embeddedSound: () => undefined,
		scheme: [],
		budgets: BUDGETS
	}

	const { start, end } = recordAt(data, slide.length)

	return slideTiming(recordAt(data, 0), [{ spid: 5, start, end }], context).xml
}

describe("wipes", () => {
	it.each(SIDES)("subtype %i is authored as wipe(%s), in and out", (subtype, side) => {
		for (const presetClass of ["entr", "exit"] as const) {
			const nodes = effectPreset(presetClass, 22)?.build({
				target: { kind: "shape", shape: 1 },
				subtype,
				durationMs: 500,
				color: { kind: "srgb", rgb: "000000" },
				aspect: 1
			})

			expect(effects(nodes ?? []).map(({ transition, filter }) => [transition, filter])).toEqual([
				[presetClass === "entr" ? "in" : "out", `wipe(${side})`]
			])
		}
	})

	it.each([
		["up", [true, false, false, false]],
		["right", [false, true, false, false]],
		["down", [false, false, true, false]],
		["left", [false, false, false, true]]
	] as const)("wipe(%s) shows a shape from that side, and takes it away from there", (side, own) => {
		expect(shown(`wipe(${side})`, false)).toEqual(own)
		expect(shown(`wipe(${side})`, true)).toEqual(own.map(is => !is))
	})

	it.each(SIDES)("subtype %i, wipe(%s), is barWipe %s reversed %s in ODF, in and out", (_subtype, side, smil, reverse) => {
		expect(filterToOdf(`wipe(${side})`)).toEqual({ type: "barWipe", subtype: smil, reverse })
		expect(filterFromOdf("barWipe", smil, reverse)).toBe(`wipe(${side})`)

		for (const mode of ["in", "out"] as const) {
			const direction = reverse ? ' smil:direction="reverse"' : ""
			const page = odpPage(
				'<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence"><anim:par smil:begin="indefinite">' +
					`<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id1" smil:type="barWipe" smil:subtype="${smil}"${direction}${mode === "out" ? ' smil:mode="out"' : ""}/>` +
					"</anim:par></anim:seq></anim:par>"
			)
			const tree = readOdpTiming(page.fragment, page.page, page.shapes, BUDGETS)

			if (tree === undefined) throw new Error("no timing")

			expect(effects([tree.root])).toMatchObject([{ transition: mode, filter: `wipe(${side})` }])

			const written = odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, tree, undefined).join("")

			expect(written).toContain(`smil:type="barWipe" smil:subtype="${smil}"${direction}${mode === "out" ? ' smil:mode="out"' : ""}`)
		}
	})

	it("come from a .ppt's builds with the filter of their subtype, an unknown direction from the right", () => {
		for (const effect of [7, 10]) {
			for (const [direction, subtype, side] of [
				[0, 2, "right"],
				[1, 4, "down"],
				[2, 8, "left"],
				[3, 1, "up"],
				[9, 2, "right"]
			] as const) {
				const xml = legacy(effect, direction)

				expect(xml).toContain(`presetSubtype="${String(subtype)}"`)
				expect(xml).toContain(`filter="wipe(${side})"`)
			}
		}
	})
})

describe("attribute names in ODF", () => {
	it("reads LibreOffice's dim and fill-color as colours under PowerPoint's names and writes them back", () => {
		for (const [odf, name] of [
			["dim", "ppt_c"],
			["fill-color", "fillcolor"]
		] as const) {
			const page = odpPage(
				'<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence"><anim:par smil:begin="indefinite">' +
					`<anim:set smil:dur="0.001s" smil:targetElement="id1" smil:attributeName="${odf}" smil:to="#ff0000"/>` +
					"</anim:par></anim:seq></anim:par>"
			)
			const tree = readOdpTiming(page.fragment, page.page, page.shapes, BUDGETS)

			if (tree === undefined) throw new Error("no timing")

			const set = tree.root.ctn.children[0]?.ctn.children[0]?.ctn.children[0]

			expect(set).toMatchObject({ behavior: { type: "set", common: { attrNames: [name] }, to: { kind: "srgb", rgb: "FF0000" } } })
			expect(odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, tree, undefined).join("")).toContain(
				`smil:attributeName="${odf}" smil:to="#ff0000"`
			)
		}
	})
})

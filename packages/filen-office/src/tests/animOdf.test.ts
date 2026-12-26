import { describe, expect, it } from "vitest"
import type { TimeNode, TimingTree } from "../core/anim/model"
import {
	filterFromOdf,
	filterToOdf,
	odpTargetId,
	odpTimingMarkup,
	presetFromOdf,
	presetToOdf,
	readOdpTiming,
	type OdpTimingContext
} from "../core/anim/odf"
import { compile, instantiate } from "../core/anim/timegraph"
import { Fragment } from "../core/odp/read/context"
import type { EmitPiece } from "../core/pptx/write/types"
import type { ShapeNode } from "../core/presentation/model"
import { sameModel } from "../core/pptx/write/emit/shape"
import { Namespaces, decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../core/xml/index"
import { BUDGETS, animatedSlide } from "./animFixtures"
import { ODP_NS } from "./odpFixtures"

// ODF SMIL timing through core/anim/odf.ts: LibreOffice's tree read into the model, untouched timing as its source
// span, an edit rewriting only what changed, the model alone written back, and the preset table both ways.

const TRANSITION = '<anim:par smil:begin="0s"><anim:transitionFilter smil:dur="1s" smil:type="fade" smil:subtype="crossfade"/></anim:par>'
const MAIN =
	'<anim:seq smil:dur="indefinite" presentation:node-type="main-sequence">' +
	'<anim:par smil:begin="indefinite" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold">' +
	'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-fly-in" presentation:preset-sub-type="from-bottom" presentation:group-id="0">' +
	'<anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id1" smil:attributeName="visibility" smil:to="visible"/>' +
	'<anim:animate smil:dur="0.5s" smil:fill="hold" smil:targetElement="id1" smil:attributeName="y" smil:values="1+height/2;y" smil:keyTimes="0;1"/>' +
	"</anim:par></anim:par>" +
	'<anim:par smil:begin="0.5s" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="after-previous" presentation:preset-class="emphasis" presentation:preset-id="ooo-emphasis-spin" loext:extra="kept">' +
	'<anim:animateTransform smil:dur="2s" smil:fill="hold" smil:targetElement="id1" smil:attributeName="transform" smil:by="360" svg:type="rotate"/>' +
	"</anim:par></anim:par></anim:par></anim:seq>"
const INTERACTIVE =
	'<anim:seq presentation:node-type="interactive-sequence"><anim:par smil:begin="id2.click"><anim:par smil:begin="0s">' +
	'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="exit" presentation:preset-id="ooo-exit-dissolve">' +
	'<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id2" smil:type="dissolve" smil:mode="out"/>' +
	'<anim:set smil:begin="0.499s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id2" smil:attributeName="visibility" smil:to="hidden"/>' +
	"</anim:par></anim:par></anim:par></anim:seq>"
const ROOT = `<anim:par smil:dur="indefinite" smil:restart="never" presentation:node-type="timing-root">${TRANSITION}${MAIN}${INTERACTIVE}</anim:par>`
const FRAMES =
	'<draw:frame draw:id="id1" xml:id="id1" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box/></draw:frame>' +
	'<draw:frame draw:id="id2" xml:id="id2" svg:x="8cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box/></draw:frame>'

interface Page {
	readonly document: XmlDocument
	readonly fragment: Fragment
	readonly page: number
	readonly shapes: ShapeNode[]
}

function pageOf(timing: string): Page {
	const document = parseXml(
		encodeUtf8(`<office:fragment ${ODP_NS}><draw:page draw:name="p1">${FRAMES}${timing}</draw:page></office:fragment>`)
	)
	const fragment = new Fragment(document, new Namespaces(document, { lenient: true }), "content.xml", 100, "content", 0)
	const page = document.firstChildElement(document.documentElement())
	const shapes: ShapeNode[] = []
	let id = 1

	for (let child = document.firstChildElement(page); child >= 0; child = document.nextSiblingElement(child)) {
		if (fragment.name(child) === "draw:frame") shapes.push({ id: id++, name: "", hidden: false, kind: "sp", src: fragment.src(child) })
	}

	return { document, fragment, page, shapes }
}

function read(page: Page): TimingTree {
	const tree = readOdpTiming(page.fragment, page.page, page.shapes, BUDGETS)

	if (tree === undefined) throw new Error("no timing")

	return tree
}

function find(tree: TimingTree, test: (node: TimeNode) => boolean): TimeNode {
	const visit = (node: TimeNode): TimeNode | undefined =>
		test(node) ? node : node.ctn.children.map(visit).find(found => found !== undefined)
	const found = visit(tree.root)

	if (found === undefined) throw new Error("not found")

	return found
}

function text(page: Page | undefined, pieces: readonly EmitPiece[]): string {
	return pieces
		.map(piece =>
			typeof piece === "string"
				? piece
				: piece instanceof Uint8Array
					? decodeUtf8(piece)
					: decodeUtf8(page?.document.raw(piece.hole) ?? new Uint8Array())
		)
		.join("")
}

describe("ODF timing", () => {
	const source = pageOf(ROOT)

	it("reads names that are members of Object.prototype as unknown, and the tree stays structured-cloneable", () => {
		const odd =
			'<anim:par smil:dur="indefinite" smil:restart="never" presentation:node-type="timing-root"><anim:seq smil:dur="indefinite" presentation:node-type="main-sequence">' +
			'<anim:par smil:begin="indefinite" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold">' +
			'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="constructor" presentation:preset-class="toString" presentation:preset-id="other-effect">' +
			'<anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id1" smil:attributeName="visibility" smil:to="visible"/>' +
			"</anim:par></anim:par></anim:par></anim:seq></anim:par>"
		const tree = read(pageOf(odd))
		const effect = find(tree, node => node.ctn.presetName === "other-effect")

		expect(effect.ctn.nodeType).toBeUndefined()
		expect(effect.ctn.presetClass).toBeUndefined()
		expect(() => structuredClone(tree)).not.toThrow()
	})

	it("reads LibreOffice's tree into the model: node types, presets, conditions, behaviours and the trigger", () => {
		const tree = read(source)
		const main = find(tree, node => node.ctn.nodeType === "mainSeq")
		const fly = find(tree, node => node.ctn.presetID === 2)

		expect(tree.root.ctn.nodeType).toBe("tmRoot")
		// The transition par is not an effect.
		expect(tree.root.ctn.children.map(child => child.ctn.nodeType)).toEqual(["mainSeq", "interactiveSeq"])
		expect(main.ctn.children[0]?.ctn.stCondLst).toEqual([{ delay: "indefinite" }])
		expect(fly.ctn).toMatchObject({ presetClass: "entr", presetSubtype: 4, nodeType: "clickEffect", grpId: 0 })
		expect(fly.ctn.children[1]).toMatchObject({
			kind: "behavior",
			behavior: {
				type: "anim",
				common: { attrNames: ["ppt_y"], target: { kind: "shape", shape: 1 } },
				tavLst: [
					{ tm: 0, val: "1+#ppt_h/2" },
					{ tm: 100000, val: "#ppt_y" }
				]
			},
			ctn: { dur: 500 }
		})
		expect(find(tree, node => node.kind === "behavior" && node.behavior.type === "animRot")).toMatchObject({
			behavior: { by: 21600000 },
			ctn: { dur: 2000 }
		})
		expect(find(tree, node => node.ctn.presetClass === "exit")).toMatchObject({ ctn: { presetID: 9 } })
		expect(find(tree, node => node.kind === "behavior" && node.behavior.type === "animEffect")).toMatchObject({
			behavior: { transition: "out", filter: "dissolve" }
		})
		expect(find(tree, node => node.ctn.nodeType === "interactiveSeq").ctn.children[0]?.ctn.stCondLst).toEqual([
			{ evt: "onClick", delay: 0, tgtEl: { kind: "shape", shape: 2 } }
		])
	})

	it("plays the read tree: one main step, and the trigger on the second shape", () => {
		const slide = animatedSlide(read(source), [])
		const graph = compile(slide, { shapes: Int32Array.of(1, 2) }, BUDGETS)
		const t = instantiate(graph)

		expect(graph.mainSteps).toBe(1)
		expect(graph.interactive.map(entry => entry.trigger.id)).toEqual([2])
		t.fire({ kind: "slideBegin" }, 0)
		expect(t.sample(0).find(state => state.layer === 0)?.visible).toBe(false)
		t.fire({ kind: "click", shape: 2 }, 100)
		expect(t.sample(1000).find(state => state.layer === 1)?.visible).toBe(false)
	})

	it("writes untouched timing as its source span", () => {
		const tree = read(source)
		const out = odpTimingMarkup({ fragment: source.fragment, shapes: source.shapes }, tree, read(source))

		expect(text(source, out)).toBe(ROOT)
	})

	it("rewrites only the edited node, keeping the transition par, unmodelled attributes and untouched siblings", () => {
		const edited = read(source)
		const spin = find(edited, node => node.ctn.presetID === 8)

		;(spin.ctn.children[0]?.ctn as { dur?: number }).dur = 3000
		delete spin.ctn.presetSubtype

		const out = text(source, odpTimingMarkup({ fragment: source.fragment, shapes: source.shapes }, edited, read(source)))

		expect(out).toContain(TRANSITION)
		expect(out).toContain(INTERACTIVE)
		expect(out).toContain('loext:extra="kept"')
		expect(out).toContain('smil:dur="3s"')
		expect(sameModel(read(pageOf(out)), edited)).toBe(true)
	})

	it("writes the model alone without a source, naming targets by their ids", () => {
		const tree = read(source)
		const out = text(undefined, odpTimingMarkup({ fragment: undefined, shapes: source.shapes }, tree, undefined))

		expect(odpTargetId(source.shapes[0] as ShapeNode)).toBe("id1")
		expect(sameModel(read(pageOf(out)), tree)).toBe(true)
	})

	it("keeps a begin token the model cannot hold, and declares a prefix the page does not bind", () => {
		const page = pageOf(
			'<anim:par xmlns:anim="urn:oasis:names:tc:opendocument:xmlns:animation:1.0" presentation:node-type="timing-root"><anim:par smil:begin="pid1.begin"/>' +
				MAIN +
				"</anim:par>"
		)
		const edited = read(page)

		edited.root.ctn.restart = "never"

		const out = text(page, odpTimingMarkup({ fragment: page.fragment, shapes: page.shapes }, edited, read(page)))

		expect(out).toContain('smil:begin="pid1.begin"')
		expect(out).toMatch(/^<anim:par[^>]* xmlns:anim="urn:oasis:names:tc:opendocument:xmlns:animation:1.0"/u)
		expect(out).toContain('smil:restart="never"')
	})

	it("keeps another application's preset names in the model and writes them back", () => {
		const own = MAIN.replace(
			'presentation:preset-id="ooo-emphasis-spin"',
			'presentation:preset-id="Whirlpool" presentation:preset-sub-type="Full Spin"'
		)
		const page = pageOf(`<anim:par presentation:node-type="timing-root">${own}</anim:par>`)
		const tree = read(page)
		const spin = find(tree, node => node.ctn.presetName !== undefined)

		expect(spin.ctn).toMatchObject({ presetClass: "emph", presetName: "Whirlpool", presetSubtypeName: "Full Spin" })
		expect(spin.ctn.presetID).toBeUndefined()

		const out = text(undefined, odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, tree, undefined))

		expect(out).toContain('presentation:preset-id="Whirlpool" presentation:preset-sub-type="Full Spin"')
		expect(sameModel(read(pageOf(out)), tree)).toBe(true)
	})

	it("writes each preset attribute once when a node with another application's preset names is edited", () => {
		const own = MAIN.replace(
			'presentation:preset-id="ooo-emphasis-spin"',
			'presentation:preset-id="Whirlpool" presentation:preset-sub-type="Full Spin"'
		)
		const page = pageOf(`<anim:par presentation:node-type="timing-root">${own}</anim:par>`)
		const edited = read(page)
		const spin = find(edited, node => node.ctn.presetName !== undefined)

		;(spin.ctn as { dur?: number }).dur = 1500

		const out = text(page, odpTimingMarkup({ fragment: page.fragment, shapes: page.shapes }, edited, read(page)))

		expect(out.match(/presentation:preset-id=/gu)?.length).toBe(2)
		expect(out.match(/presentation:preset-sub-type=/gu)?.length).toBe(2)
		expect(out).toContain('presentation:preset-id="Whirlpool" presentation:preset-sub-type="Full Spin"')
		expect(sameModel(read(pageOf(out)), edited)).toBe(true)
	})

	// The main sequence's anim:animate with `attributes` instead of its own values.
	const animate = (attributes: string): Page =>
		pageOf(
			`<anim:par presentation:node-type="timing-root">${MAIN.replace(
				'smil:attributeName="y" smil:values="1+height/2;y" smil:keyTimes="0;1"',
				attributes
			)}</anim:par>`
		)
	const isAnim = (node: TimeNode): boolean => node.kind === "behavior" && node.behavior.type === "anim"

	it("keeps an anim:animate given by a value to go to or to add, and writes it without a value list", () => {
		for (const [attributes, held] of [
			['smil:attributeName="x" smil:by="(width*0.50)" smil:additive="sum"', { by: "(#ppt_w*0.50)" }],
			['smil:attributeName="y" smil:to="y"', { to: "#ppt_y" }],
			['smil:attributeName="x" smil:from="0" smil:by="0.5"', { from: "0", by: "0.5" }],
			['smil:attributeName="font-size" smil:to="1.5pt"', { to: "1.5" }],
			['smil:attributeName="font-size" smil:to="24pt"', { to: "24pt" }],
			['smil:attributeName="font-size" smil:by="-0.5pt"', { by: "-0.5" }],
			['smil:attributeName="font-size" smil:by="-10pt"', { by: "-10pt" }],
			['smil:attributeName="font-size" smil:by="-1000%"', { by: "-10" }]
		] as const) {
			const page = animate(attributes)
			const edited = read(page)
			const anim = find(edited, isAnim)

			expect(anim).toMatchObject({ behavior: { ...held, tavLst: [] } })

			anim.ctn.dur = 700

			for (const [source, out] of [
				[page, odpTimingMarkup({ fragment: page.fragment, shapes: page.shapes }, edited, read(page))],
				[undefined, odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, edited, undefined)]
			] as const) {
				const written = text(source, out)

				expect(written).toContain('smil:dur="0.7s"')

				for (const attribute of attributes.split(/ (?=smil:)/u)) expect(written.split(attribute)).toHaveLength(2)

				expect(written).not.toMatch(/smil:values|smil:keyTimes/u)
				expect(find(read(pageOf(written)), isAnim)).toMatchObject({ behavior: { ...held, tavLst: [] } })
			}
		}
	})

	it("spreads values without key times over the duration, each discrete one held as long as the others", () => {
		const times = (attributes: string): unknown[] => {
			const node = find(read(animate(`smil:attributeName="x" ${attributes}`)), isAnim)

			return node.kind === "behavior" && node.behavior.type === "anim" ? node.behavior.tavLst.map(tav => tav.tm) : []
		}

		expect(times('smil:values="0;1;2"')).toEqual([0, 50000, 100000])
		expect(times('smil:from="0" smil:to="1"')).toEqual([0, 100000])
		expect(times('smil:values="0;1;2;3" smil:calcMode="discrete"')).toEqual([0, 25000, 50000, 75000])
		expect(times('smil:from="0" smil:to="1" smil:calcMode="discrete"')).toEqual([0, 50000])
		expect(times('smil:values="1" smil:calcMode="discrete"')).toEqual([0])
	})

	it("reads a font size as the factor LibreOffice writes in points, a percentage or a size in points", () => {
		const values = (list: string): unknown[] => {
			const node = find(read(animate(`smil:attributeName="font-size" smil:values="${list}" smil:keyTimes="0;1"`)), isAnim)

			return node.kind === "behavior" && node.behavior.type === "anim" ? node.behavior.tavLst.map(tav => tav.val) : []
		}

		expect(values("1pt;1.5pt")).toEqual([1, 1.5])
		expect(values("100%;150%")).toEqual([1, 1.5])
		expect(values("1;1.5")).toEqual([1, 1.5])
		expect(values("18pt;24pt")).toEqual(["18pt", "24pt"])
		expect(values("18;24")).toEqual(["18pt", "24pt"])
		expect(values("-1.5pt;-6pt")).toEqual([-1.5, "-6pt"])
	})

	// A one-effect main sequence holding `behaviors`, and the page saved after `edit`.
	const effectPage = (behaviors: string): Page =>
		pageOf(
			'<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence"><anim:par smil:begin="next"><anim:par smil:begin="0s">' +
				`<anim:par smil:begin="0s" presentation:node-type="on-click">${behaviors}</anim:par></anim:par></anim:par></anim:seq></anim:par>`
		)
	const saved = (page: Page, edit: (tree: TimingTree) => void, colorHex?: OdpTimingContext["colorHex"]): string => {
		const edited = read(page)

		edit(edited)

		return text(
			page,
			odpTimingMarkup(
				{ fragment: page.fragment, shapes: page.shapes, ...(colorHex === undefined ? {} : { colorHex }) },
				edited,
				read(page)
			)
		)
	}
	const effect = (tree: TimingTree): TimeNode => find(tree, node => node.ctn.nodeType === "clickEffect")
	const behaviorOf = (tree: TimingTree): Record<string, unknown> => {
		const node = find(tree, candidate => candidate.kind === "behavior")

		return node.kind === "behavior" ? (node.behavior as unknown as Record<string, unknown>) : {}
	}
	const longer = (tree: TimingTree): void => {
		find(tree, node => node.kind === "behavior").ctn.dur = 4000
	}

	it("reads the way a circle, oval or plus effect goes as LibreOffice writes it", () => {
		for (const [type, subtype, reverse, filter] of [
			["ellipseWipe", "horizontal", false, "circle(out)"],
			["ellipseWipe", "horizontal", true, "circle(in)"],
			["ellipseWipe", "vertical", false, "circle(out)"],
			["ellipseWipe", "vertical", true, "circle(in)"],
			["fourBoxWipe", "cornersIn", false, "plus(in)"],
			["fourBoxWipe", "cornersIn", true, "plus(out)"],
			["fourBoxWipe", "cornersOut", false, "plus(out)"],
			["fourBoxWipe", "cornersOut", true, "plus(in)"],
			// Names without an entry of their own: the way they go is kept where the type has both.
			["irisWipe", "star", false, "box(out)"],
			["irisWipe", "star", true, "box(in)"],
			["slideWipe", "fromTop", true, "slide(fromTop)"],
			["pinWheelWipe", "sixBlade", true, "wheel(1)"],
			["snakeWipe", "topLeftVertical", true, "snakeWipe(topLeftVertical)"]
		] as const)
			expect([type, subtype, reverse, filterFromOdf(type, subtype, reverse)]).toEqual([type, subtype, reverse, filter])

		expect(filterToOdf("circle(out)")).toEqual({ type: "ellipseWipe", subtype: "circle", reverse: false })
		expect(filterToOdf("plus(out)")).toEqual({ type: "fourBoxWipe", subtype: "cornersOut", reverse: false })
	})

	it("keeps a transition filter's own type, subtype and direction through an edit of its duration", () => {
		for (const filter of [
			'smil:type="ellipseWipe" smil:subtype="horizontal"',
			'smil:type="ellipseWipe" smil:subtype="vertical" smil:direction="reverse"',
			'smil:type="fourBoxWipe" smil:subtype="cornersIn" smil:direction="reverse"',
			'smil:type="snakeWipe" smil:subtype="topLeftVertical" smil:direction="reverse"',
			'smil:type="spiralWipe" smil:subtype="topLeftClockwise"',
			'smil:type="clockWipe" smil:subtype="clockwiseTwelve" smil:direction="reverse"'
		]) {
			const page = effectPage(`<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id1" ${filter}/>`)
			const out = saved(page, longer)

			expect(out).toContain(`<anim:transitionFilter smil:dur="4s" smil:targetElement="id1" ${filter}/>`)

			// Another filter is written as the table has it.
			const changed = saved(page, tree => {
				behaviorOf(tree)["filter"] = "wipe(up)"
			})

			expect(changed).toContain('smil:type="barWipe" smil:subtype="topToBottom"/>')
		}
	})

	it("reads and writes what a colour animation adds, as LibreOffice's Darken and Complementary Color hold it", () => {
		for (const [by, held] of [
			["hsl(0,-12.549%,-25.098%)", { h: 0, s: -12549, l: -25098 }],
			["hsl(-120,0%,0%)", { h: -7200000, s: 0, l: 0 }],
			["#0a0b0c", { kind: "srgb", rgb: "0A0B0C" }]
		] as const) {
			const page = effectPage(
				`<anim:animateColor smil:dur="2s" smil:targetElement="id1" smil:attributeName="fill-color" smil:by="${by}" anim:color-interpolation="hsl"/>`
			)

			expect(behaviorOf(read(page))["by"]).toEqual(held)
			expect(saved(page, longer)).toContain(
				`<anim:animateColor smil:dur="4s" smil:targetElement="id1" smil:attributeName="fill-color" smil:by="${by}"`
			)

			const fresh = text(undefined, odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, read(page), undefined))

			expect(fresh).toContain(`smil:by="${by}"`)
		}

		expect(
			behaviorOf(read(effectPage('<anim:animateColor smil:targetElement="id1" smil:by=" hsl( 10 , 5% , -0.5 % ) "/>')))["by"]
		).toEqual({
			h: 600000,
			s: 5000,
			l: -500
		})
	})

	it("keeps a colour it cannot read or write as the source has it, and drops one that was taken away", () => {
		const page = effectPage(
			'<anim:animateColor smil:dur="2s" smil:targetElement="id1" smil:attributeName="color" smil:from="rgb(1,2,3)" smil:to="#112233" smil:by="hsl(x)"/>'
		)
		const kept = saved(page, longer)

		expect(kept).toContain('smil:from="rgb(1,2,3)"')
		expect(kept).toContain('smil:to="#112233"')
		expect(kept).toContain('smil:by="hsl(x)"')
		expect(
			saved(page, tree => {
				behaviorOf(tree)["to"] = { kind: "scheme", slot: "phClr" }
			})
		).toContain('smil:to="#112233"')
		expect(
			saved(page, tree => {
				delete behaviorOf(tree)["to"]
			})
		).not.toContain("smil:to")
	})

	it("writes a theme colour as the colour it stands for, by the page's theme where it has one", () => {
		const page = effectPage('<anim:animateColor smil:dur="2s" smil:targetElement="id1" smil:attributeName="fill-color"/>')
		const recolored = (tree: TimingTree): void => {
			Object.assign(behaviorOf(tree), {
				from: { kind: "scheme", slot: "bg1" },
				to: { kind: "scheme", slot: "accent2" },
				by: {
					kind: "srgb",
					rgb: "FFFFFF",
					mods: [
						{ name: "lumMod", value: 50000 },
						{ name: "alpha", value: 40000 }
					]
				}
			})
		}
		const own = saved(page, recolored)

		expect(own).toContain('smil:from="#ffffff" smil:to="#f97316" smil:by="#808080"')
		expect(saved(page, recolored, color => (color.kind === "scheme" ? "ED7D31" : undefined))).toMatch(
			/smil:from="#ed7d31" smil:to="#ed7d31"(?! smil:by)/u
		)

		const set = effectPage('<anim:set smil:targetElement="id1" smil:attributeName="color" smil:to="#112233"/>')

		expect(
			saved(set, tree => {
				behaviorOf(tree)["to"] = { kind: "scheme", slot: "accent1" }
			})
		).toContain('smil:to="#2563eb"')
	})

	const PHYSICS = '<loext:animatePhysics smil:dur="4s" smil:fill="hold" smil:targetElement="id1" anim:bounciness="0.6"/>'
	const SET = '<anim:set smil:dur="0.001s" smil:targetElement="id1" smil:attributeName="visibility" smil:to="visible"/>'

	it("keeps the children of an edited effect it does not model, of a shape no longer on the page too", () => {
		const delayed = (tree: TimingTree): void => {
			effect(tree).ctn.stCondLst = [{ delay: 500 }]
		}

		for (const inner of [PHYSICS, PHYSICS + SET, SET + PHYSICS])
			expect(saved(effectPage(inner), delayed)).toContain(
				`<anim:par smil:begin="0.5s" presentation:node-type="on-click">${inner}</anim:par>`
			)

		const page = effectPage(SET + PHYSICS)
		const removed = saved(page, tree => {
			effect(tree).ctn.children = []
		})

		expect(removed).toContain(PHYSICS)
		expect(removed).not.toContain("anim:set")

		const edited = read(page)
		const second = { ...page, shapes: page.shapes.slice(1) }

		delayed(edited)
		expect(text(page, odpTimingMarkup({ fragment: page.fragment, shapes: second.shapes }, edited, read(second)))).toContain(PHYSICS)
	})

	it("keeps such a child at its place between the siblings that stay", () => {
		const own = '<loext:own loext:kept="1"/>'
		const par = (id: string): string => `<anim:par xml:id="${id}"/>`
		const page = pageOf(
			`<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${par("a")}${par("b")}${own}${par("c")}</anim:seq></anim:par>`
		)
		const inside = (edit: (children: TimeNode[]) => TimeNode[]): string => {
			const out = saved(page, tree => {
				const main = find(tree, node => node.ctn.nodeType === "mainSeq")

				main.ctn.children = edit(main.ctn.children)
			})

			return out.slice(out.indexOf("<anim:par xml:id"), out.indexOf("</anim:seq>"))
		}

		expect(inside(([a, , c]) => [a as TimeNode, c as TimeNode])).toBe(par("a") + own + par("c"))
		expect(inside(([a, b, c]) => [c as TimeNode, a as TimeNode, b as TimeNode])).toBe(par("c") + par("a") + par("b") + own)
	})

	it("keeps the parameters of an edited command", () => {
		const command = (name: string): string =>
			`<anim:command smil:targetElement="id1" anim:command="${name}"><anim:param anim:name="verb" anim:value="2"/></anim:command>`
		const page = effectPage(command("play"))
		const out = saved(page, tree => {
			behaviorOf(tree)["cmd"] = "stop"
		})

		expect(out).toContain(command("stop"))
		// One without any still closes itself.
		expect(
			saved(effectPage(command("play").replace(/<anim:param[^>]*>/u, "")), tree => {
				behaviorOf(tree)["cmd"] = "stop"
			})
		).toContain('anim:command="stop"/>')
	})

	it("writes an effect edited since an undo put it back from held markup over that markup", () => {
		const wipe =
			'<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id1" smil:type="snakeWipe" smil:subtype="topLeftVertical" smil:direction="reverse"/>'
		const own = '<loext:own loext:kept="1"/>'
		const inner = `${SET}${PHYSICS}${wipe}${own}`
		const page = effectPage(inner)
		const raw = (declared: string): Uint8Array =>
			encodeUtf8(
				`<anim:par ${declared} xml:id="e1" smil:begin="0s" presentation:node-type="on-click" loext:extra="kept">${inner}</anim:par>`
			)
		const heldFragment = (bytes: Uint8Array): Fragment => {
			const document = parseXml(encodeUtf8(`<held>${decodeUtf8(bytes)}</held>`))

			return new Fragment(document, new Namespaces(document, { lenient: true }), "held", -1, "content", -1)
		}
		const again = (
			held: Uint8Array,
			edit: (node: TimeNode) => void,
			{ sources = false, ids }: { readonly sources?: boolean; readonly ids?: ReadonlyMap<number, string> } = {}
		): string => {
			const edited = read(page)
			const node = effect(edited)
			const strip = (at: TimeNode): void => {
				delete at.ctn.src

				if (!sources) at.ctn.children.forEach(strip)
			}

			strip(node)
			node.ctn.raw = held
			edit(node)

			const out = text(
				page,
				odpTimingMarkup(
					{ fragment: page.fragment, shapes: page.shapes, heldFragment, ...(ids === undefined ? {} : { ids }) },
					edited,
					read(page)
				)
			)

			return out.slice(out.indexOf("<anim:par", out.indexOf('smil:begin="0s"') + 1), out.indexOf("</anim:par></anim:par></anim:par>"))
		}
		const declared = `${ODP_NS} xmlns:other="urn:other"`

		expect(again(raw(declared), () => undefined)).toContain('xml:id="e1" smil:begin="0s"')
		expect(
			again(raw(declared), node => {
				node.ctn.stCondLst = [{ delay: 500 }]
			})
		).toBe(`<anim:par smil:begin="0.5s" presentation:node-type="on-click" xmlns:other="urn:other" loext:extra="kept">${inner}`)
		expect(
			again(raw(declared), node => {
				for (const child of node.ctn.children) child.ctn.dur = 4000
			})
		).toContain(`${PHYSICS}${wipe.replace("0.5s", "4s")}${own}`)
		// One keeps its place beside a sibling a save has a source for since.
		expect(
			again(
				raw(declared),
				node => {
					node.ctn.stCondLst = [{ delay: 500 }]
				},
				{ sources: true }
			)
		).toContain(`loext:extra="kept">${inner}`)
		// One names the shape as the effect beside it does (a copied page's shapes have ids of their own).
		expect(again(raw(declared), () => undefined, { ids: new Map([[page.shapes[0]?.id ?? 0, 'a"b']]) })).toContain(
			inner.replaceAll('"id1"', '"a&quot;b"')
		)
		// A node taken out of it does not come back.
		expect(
			again(raw(declared), node => {
				node.ctn.children = node.ctn.children.slice(0, 1)
			})
		).not.toContain("snakeWipe")
	})

	it("writes a wipe PowerPoint has no name for by its own, without a source too", () => {
		const page = effectPage('<anim:transitionFilter smil:targetElement="id1" smil:type="snakeWipe" smil:subtype="topLeftVertical"/>')

		expect(text(undefined, odpTimingMarkup({ fragment: undefined, shapes: page.shapes }, read(page), undefined))).toContain(
			'smil:type="snakeWipe" smil:subtype="topLeftVertical"'
		)
		expect(filterToOdf("spiralWipe")).toEqual({ type: "spiralWipe", reverse: false })
		expect(filterToOdf("image(x)")).toBeUndefined()
	})

	it("maps ECMA presets to LibreOffice's names and back", () => {
		expect(presetToOdf("entr", 2, 4)).toEqual({ id: "ooo-entrance-fly-in", subtype: "from-bottom" })
		expect(presetToOdf("entr", 5, 10)).toEqual({ id: "ooo-entrance-checkerboard", subtype: "across" })
		expect(presetToOdf("emph", 6, 0)).toEqual({ id: "ooo-emphasis-grow-and-shrink" })
		expect(presetToOdf("path", 64, 0)).toEqual({ id: "ooo-motionpath-up" })
		expect(presetToOdf("entr", 33, 0)).toEqual({})
		expect(presetFromOdf("ooo-entrance-checkerboard", "across")).toEqual({ presetClass: "entr", id: 5, subtype: 10 })
		expect(presetFromOdf("ooo-exit-fly-out", "from-left")).toEqual({ presetClass: "exit", id: 2, subtype: 8 })
	})
})

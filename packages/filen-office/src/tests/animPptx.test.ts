import { describe, expect, it } from "vitest"
import type { CommonTimeNode, TimeNode, TimingTree } from "../core/anim/model"
import { CTN_MODELED, ctnAttributes } from "../core/anim/pptx"
import { DEFAULT_PRESENTATION_BUDGETS } from "../core/presentation/budget"
import { slideRef, type Deck, type SlideNode } from "../core/presentation/model"
import { readTiming } from "../core/pptx/read/timing"
import { partReader } from "../core/pptx/read/xml"
import type { PartsApi } from "../core/pptx/write/types"
import { emitPptxTiming } from "../core/pptx/write/emit/timing"
import { sameModel, type EmitContext } from "../core/pptx/write/emit/shape"
import { assemble } from "../core/pptx/write/splice"
import { decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../core/xml/index"
import { P14, TIMING_XML } from "./animFixtures"
import { NS } from "./pptxFixtures"

// p:timing through the reader and the timing emit: what the model holds, untouched timing as its source span, an edit
// rewriting only the edited node (unmodelled attributes and children kept), and the model alone written back.

const PART = "/ppt/slides/slide1.xml"

function slideXml(timing: string): string {
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS}><p:cSld><p:spTree/></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>${timing}</p:sld>`
}

function read(document: XmlDocument): TimingTree {
	const tree = readTiming(
		{ reader: partReader(document), part: PART, epoch: 0, budgets: DEFAULT_PRESENTATION_BUDGETS.timing },
		document.documentElement()
	)

	if (tree === undefined) throw new Error("no timing")

	return tree
}

function node(slide: TimingTree, id: number): TimeNode {
	const visit = (n: TimeNode): TimeNode | undefined =>
		n.ctn.id === id ? n : n.ctn.children.map(visit).find(found => found !== undefined)
	const found = visit(slide.root)

	if (found === undefined) throw new Error(`no node ${String(id)}`)

	return found
}

function slideOf(timing: TimingTree | undefined): SlideNode {
	return {
		ref: slideRef(1),
		kind: "slide",
		part: PART,
		showMasterShapes: true,
		hidden: false,
		shapes: [],
		...(timing === undefined ? {} : { timing }),
		comments: [],
		revision: 0
	}
}

function context(document: XmlDocument | undefined, pristine: TimingTree | undefined): EmitContext {
	return {
		deck: {} as Deck,
		document,
		parts: { owner: PART } as PartsApi,
		...(document === undefined
			? { mode: "model" as const }
			: {
					mode: "splice" as const,
					pristine: { part: PART, epoch: 0, slide: slideOf(pristine), shapes: new Map(), paragraphs: new Map() }
				})
	}
}

function emit(timing: TimingTree | undefined, ctx: EmitContext): string {
	const result = emitPptxTiming.emit(
		{ slide: slideOf(timing), touch: { kind: "slide", slide: slideRef(1), dirt: { kind: "slidePart", part: "timing" } } },
		ctx
	)

	if (result.kind !== "markup") throw new Error(result.kind)

	return decodeUtf8(assemble(ctx.document, result.pieces))
}

function reread(markup: string): TimingTree {
	return read(parseXml(encodeUtf8(slideXml(markup))))
}

// A p:cBhvr of shape 2 with its cTn `id`.
function bhvr(id: number, attribute: string): string {
	return `<p:cBhvr><p:cTn id="${String(id)}" dur="500"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>${attribute}</p:attrName></p:attrNameLst></p:cBhvr>`
}

describe("pptx timing", () => {
	const document = parseXml(encodeUtf8(slideXml(TIMING_XML)))

	it("reads the time node tree, its conditions, behaviours, targets and builds", () => {
		const tree = read(document)
		const main = node(tree, 2)

		expect(tree.root.ctn.nodeType).toBe("tmRoot")
		expect(main.kind).toBe("seq")
		expect(main.ctn).toMatchObject({ nodeType: "mainSeq", concurrent: true, nextAc: "seek" })
		expect(main.ctn.nextCondLst).toEqual([{ evt: "onNext", delay: 0, tgtEl: { kind: "slide" } }])
		expect(node(tree, 3).ctn.stCondLst).toEqual([{ delay: "indefinite" }])
		expect(node(tree, 5).ctn).toMatchObject({
			presetID: 2,
			presetClass: "entr",
			presetSubtype: 4,
			nodeType: "clickEffect",
			fill: "hold"
		})
		expect(node(tree, 8)).toMatchObject({
			kind: "behavior",
			behavior: {
				type: "anim",
				calcmode: "lin",
				valueType: "num",
				common: { target: { kind: "shape", shape: 4 }, attrNames: ["ppt_y"], additive: "base" },
				tavLst: [
					{ tm: 0, val: "1+#ppt_h/2" },
					{ tm: 100000, val: "#ppt_y" }
				]
			},
			ctn: { dur: 500 }
		})
		expect(node(tree, 11)).toMatchObject({ behavior: { type: "animRot", by: 21600000 } })
		expect(node(tree, 16)).toMatchObject({
			behavior: {
				type: "animEffect",
				transition: "in",
				filter: "fade",
				common: { target: { kind: "text", shape: 3, unit: "para", start: 0, end: 0 } }
			}
		})
		expect(tree.builds).toEqual([{ kind: "bldP", src: expect.objectContaining({ format: "pptx" }), shape: 3, grpId: 0, build: "p" }])
	})

	it("writes untouched timing as its source span", () => {
		const out = emit(read(document), context(document, read(document)))

		expect(out).toBe(TIMING_XML)
	})

	it("rewrites only the edited node, keeping the attributes and children the model does not hold", () => {
		const pristine = read(document)
		const edited = read(document)
		const spin = node(edited, 10)

		spin.ctn.presetSubtype = 3
		;(node(edited, 11).ctn as { dur?: number }).dur = 3000

		const out = emit(edited, context(document, pristine))

		// The p14 attribute and p:subTnLst of the edited effect travel with it.
		expect(out).toContain('p14:presetBounceEnd="40000"')
		expect(out).toContain('<p:subTnLst><p:set><p:cBhvr override="childStyle"><p:cTn dur="1"/>')
		// The untouched click group is its source bytes.
		const second = TIMING_XML.slice(
			TIMING_XML.indexOf('<p:par><p:cTn id="12"'),
			TIMING_XML.indexOf("</p:childTnLst></p:cTn><p:prevCondLst>")
		)

		expect(out).toContain(second)
		expect(out).not.toBe(TIMING_XML)
		expect(sameModel(reread(out), edited)).toBe(true)
	})

	it("writes every cTn attribute the model holds", () => {
		const ctn: CommonTimeNode = {
			id: 1,
			presetID: 2,
			presetClass: "entr",
			presetSubtype: 4,
			nodeType: "clickEffect",
			grpId: 0,
			fill: "hold",
			restart: "never",
			dur: 500,
			repeatCount: 2000,
			repeatDur: 1000,
			spd: 50000,
			accel: 10000,
			decel: 10000,
			autoRev: true,
			syncBehavior: "locked",
			masterRel: "sameClick",
			evtFilter: "cancelBubble",
			tmFilter: "0,0; 1,1",
			display: "0",
			nodePh: "1",
			afterEffect: "1",
			bldLvl: "1",
			stCondLst: [],
			endCondLst: [],
			children: []
		}

		expect(new Set(ctnAttributes(ctn).map(([name]) => name))).toEqual(CTN_MODELED)
	})

	it("keeps syncBehavior on a rewritten node", () => {
		const locked = parseXml(
			encodeUtf8(slideXml(TIMING_XML.replace('id="10" presetID="8"', 'id="10" syncBehavior="locked" presetID="8"')))
		)
		const edited = read(locked)

		node(edited, 10).ctn.presetSubtype = 3

		const out = emit(edited, context(locked, read(locked)))

		expect(out).toMatch(/<p:cTn [^>]*id="10"[^>]*syncBehavior="locked"/)
		expect(node(reread(out), 10).ctn.syncBehavior).toBe("locked")
	})

	it("writes the model alone when there is no source, reading back the same tree", () => {
		const tree = read(document)
		const out = emit(tree, context(undefined, undefined))

		expect(sameModel(reread(out), tree)).toBe(true)
	})

	it("writes no timing when the slide lost it", () => {
		expect(emit(undefined, context(document, read(document)))).toBe("")
	})

	it("reads keyframe times written as numbers, percentages or indefinite", () => {
		const times = ["0", "50000", "100000", "0%", "50%", "100%", " indefinite ", "none"]
		const tree = reread(
			`<p:timing><p:tnLst><p:par><p:cTn id="1"><p:childTnLst><p:anim>${bhvr(2, "ppt_x")}<p:tavLst>${times
				.map(tm => `<p:tav tm="${tm}"/>`)
				.join("")}<p:tav/></p:tavLst></p:anim></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`
		)
		const anim = node(tree, 2)

		expect(anim.kind === "behavior" && anim.behavior.type === "anim" ? anim.behavior.tavLst.map(tav => tav.tm) : []).toEqual([
			0,
			50000,
			100000,
			0,
			50000,
			100000,
			"indefinite",
			0,
			0
		])
	})

	it("holds an anim's own from, to and by, and writes each once with no value list", () => {
		const markup = `<p:timing><p:tnLst><p:par><p:cTn id="1"><p:childTnLst><p:anim by="(#ppt_w*0.1)" from="0" to="1.5" calcmode="lin" valueType="num">${bhvr(2, "style.fontSize")}</p:anim></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`
		const source = parseXml(encodeUtf8(slideXml(markup)))
		const edited = read(source)
		const anim = node(edited, 2)

		expect(anim).toMatchObject({ behavior: { type: "anim", from: "0", to: "1.5", by: "(#ppt_w*0.1)", tavLst: [] } })
		// The attributes of p:cBhvr are its own.
		expect(anim.kind === "behavior" && "common" in anim.behavior ? anim.behavior.common : {}).not.toHaveProperty("to")

		anim.ctn.dur = 700

		for (const out of [emit(edited, context(source, read(source))), emit(edited, context(undefined, undefined))]) {
			for (const attribute of [' from="0"', ' to="1.5"', ' by="(#ppt_w*0.1)"']) expect(out.split(attribute)).toHaveLength(2)

			expect(out).toMatch(/<p:anim [^>]*to="1.5"/)
			expect(out).toContain('dur="700"')
			expect(out).not.toContain("tavLst")
			expect(sameModel(reread(out), edited)).toBe(true)
		}
	})

	it("reads a graphic build's sub-element and writes the same one from the model", () => {
		const builds =
			'<p:bldGraphic spid="7" grpId="0"><p:bldSub><a:bldChart bld="series" animBg="0"/></p:bldSub></p:bldGraphic>' +
			'<p:bldGraphic spid="8" grpId="0"><p:bldSub><a:bldDgm bld="lvlOne"/></p:bldSub></p:bldGraphic>' +
			'<p:bldGraphic spid="9" grpId="0"><p:bldAsOne/></p:bldGraphic>'
		const tree = reread(`<p:timing><p:tnLst><p:par><p:cTn id="1"/></p:par></p:tnLst><p:bldLst>${builds}</p:bldLst></p:timing>`)

		expect(tree.builds).toMatchObject([
			{ kind: "bldGraphic", shape: 7, whole: false, sub: "chart", bld: "series", animBg: false },
			{ kind: "bldGraphic", shape: 8, whole: false, sub: "dgm", bld: "lvlOne" },
			{ kind: "bldGraphic", shape: 9, whole: true }
		])
		// No shape of the slide reads as a chart here (its part missing), and the build is still a chart's.
		expect(emit(tree, context(undefined, undefined))).toContain(`<p:bldLst>${builds}</p:bldLst>`)
	})

	it("refuses a hostile tree past the node budget", () => {
		expect(() =>
			readTiming(
				{
					reader: partReader(document),
					part: PART,
					epoch: 0,
					budgets: { ...DEFAULT_PRESENTATION_BUDGETS.timing, nodesPerSlide: 4 }
				},
				document.documentElement()
			)
		).toThrow(/time nodes/u)
	})
})

describe("p14 markup in a rewritten timing", () => {
	// A spin with a bounce end, as PowerPoint writes it under a Choice that declares p14.
	const effect = (declared = ""): string =>
		`<p:par><p:cTn${declared} id="3" presetID="8" presetClass="emph" presetSubtype="0" fill="hold" p14:presetBounceEnd="40000"><p:childTnLst><p:animRot by="21600000">${bhvr(4, "r")}</p:animRot></p:childTnLst></p:cTn></p:par>`
	const timing = (effects: string): string =>
		`<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" nodeType="tmRoot"><p:childTnLst>${effects}<p:animRot by="60000">${bhvr(5, "r")}</p:animRot></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`
	const wrapped = (inner: string): string =>
		`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="${P14}" Requires="p14">${inner}</mc:Choice><mc:Fallback>${timing("")}</mc:Fallback></mc:AlternateContent>`
	const edit = (tree: TimingTree): void => {
		node(tree, 5).ctn.dur = 900
	}
	const expectWrapped = (out: string): void => {
		expect(out.split("<mc:AlternateContent ")).toHaveLength(2)

		const [choice = "", fallback = ""] = out.split("<mc:Fallback>")

		expect(choice).toContain(`<mc:Choice xmlns:p14="${P14}" Requires="p14"><p:timing>`)
		expect(choice).toContain('p14:presetBounceEnd="40000"')
		expect(fallback).toContain("<p:timing>")
		expect(fallback).toContain('presetID="8"')
		expect(fallback).not.toContain("p14")
	}

	it("is written in an mc:AlternateContent when the tree lost the one it was read from", () => {
		const source = parseXml(encodeUtf8(slideXml(wrapped(timing(effect())))))
		const edited = read(source)

		delete edited.alternate
		edit(edited)

		expectWrapped(emit(edited, context(source, read(source))))
	})

	it("is written in an mc:AlternateContent when an undo puts held bytes back in a slide without one", () => {
		for (const bare of ["", timing("")]) {
			const from = parseXml(encodeUtf8(slideXml(timing(effect(` xmlns:p14="${P14}"`)))))
			const edited = read(from)
			const held = node(edited, 3).ctn

			held.raw = from.raw(held.src?.format === "pptx" ? held.src.node : -1).slice()

			const visit = (n: TimeNode): void => {
				delete n.ctn.src
				n.ctn.children.forEach(visit)
			}

			visit(edited.root)
			delete edited.src

			const document = parseXml(encodeUtf8(slideXml(bare)))

			expectWrapped(emit(edited, context(document, bare === "" ? undefined : read(document))))
		}
	})

	it("is written in an mc:AlternateContent when the bare source leaves the prefix undeclared", () => {
		const source = parseXml(encodeUtf8(slideXml(timing(effect()))))
		const edited = read(source)

		edit(edited)

		expectWrapped(emit(edited, context(source, read(source))))
	})

	it("stays in the bare p:timing of a source that declares it there, as a timing without any does", () => {
		for (const effects of ["", effect(` xmlns:p14="${P14}"`)]) {
			const source = parseXml(encodeUtf8(slideXml(timing(effects))))
			const edited = read(source)

			edit(edited)

			const out = emit(edited, context(source, read(source)))

			expect(out.startsWith("<p:timing>")).toBe(true)
			expect(out).toContain('dur="900"')
		}
	})

	// The namespace each p14 name of a slide is in.
	const p14Uses = (slide: string): (string | undefined)[] => {
		const document = parseXml(encodeUtf8(slide))
		const r = partReader(document)
		const uses: (string | undefined)[] = []
		const visit = (at: number): void => {
			for (const attribute of document.attributes(at)) if (attribute.name.startsWith("p14:")) uses.push(r.namespaces.uri(at, "p14"))
			for (let child = r.first(at); child >= 0; child = r.next(child)) visit(child)
		}

		visit(document.documentElement())

		return uses
	}

	it("stays in the bare p:timing with its declaration, whichever element of the source makes it", () => {
		for (const tag of ["<p:sld", "<p:timing", "<p:tnLst", "<p:par", '<p:cTn id="1"', "<p:childTnLst"]) {
			const slide = slideXml(timing(effect())).replace(tag, `${tag} xmlns:p14="${P14}"`)
			const source = parseXml(encodeUtf8(slide))
			const edited = read(source)

			edit(edited)

			const out = emit(edited, context(source, read(source)))
			const from = slide.indexOf("<p:timing")

			expect(out).toMatch(/^<p:timing[ >]/u)
			expect(out).toContain('dur="900"')
			expect(p14Uses(slide.slice(0, from) + out + "</p:sld>")).toEqual([P14])
		}
	})

	it("is written in an mc:AlternateContent when an edit drops the element that declares it", () => {
		const group = `<p:par xmlns:p14="${P14}"><p:cTn id="2"><p:childTnLst>${effect()}</p:childTnLst></p:cTn></p:par>`
		const source = parseXml(encodeUtf8(slideXml(timing(group))))
		const edited = read(source)

		edited.root.ctn.children[0] = node(edited, 3)

		expectWrapped(emit(edited, context(source, read(source))))
	})

	it("keeps the declarations of the build list of a source", () => {
		const builds = '<p:bldLst xmlns:x="urn:x"><p:bldP spid="2" grpId="0" x:y="1"/><p:bldP spid="3" grpId="0"/></p:bldLst>'
		const source = parseXml(encodeUtf8(slideXml(timing("").replace("</p:tnLst>", `</p:tnLst>${builds}`))))
		const edited = read(source)

		edited.builds = edited.builds.slice(0, 1)

		expect(emit(edited, context(source, read(source)))).toContain(
			'<p:bldLst xmlns:x="urn:x"><p:bldP spid="2" grpId="0" x:y="1"/></p:bldLst>'
		)
	})
})

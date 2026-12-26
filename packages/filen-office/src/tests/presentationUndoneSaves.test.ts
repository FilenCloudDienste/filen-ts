import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { flattenOdp, unflattenOdp } from "../core/odp/flat"
import { pasteShapesOp, type ShapeClip } from "../core/presentation/edit/clip"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { insertEquationOp } from "../core/presentation/edit/commands/insert"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import type { DeckOp } from "../core/presentation/edit/ops"
import { latexEquation, type MathRun } from "../core/presentation/math"
import type { Deck, ShapeNode, SlideRef } from "../core/presentation/model"
import { chartData } from "../dom/presentation/engine/chart"
import { clip } from "../dom/presentation/engine/clip"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { DEFAULT_MASTER, odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf } from "./pptxWriteFixtures"

// Undos that put a whole slide, a group or a copied slide's shape back on the markup it had before a save: what that
// markup names (ids, animated shapes, chart objects) and what the model does not hold go on being written.

type Step = (s: Session) => Promise<void>
type Session = Awaited<ReturnType<typeof start>>

async function parse(deck: Deck): Promise<void> {
	for (const ref of deck.slides) await (deck.format === "odp" ? odpParts(deck) : pptxParts(deck))?.slide(ref)
}

// A slide's shapes by path and the shapes its effects animate.
function outline(deck: Deck, slide: SlideRef | undefined): string {
	const node = slide === undefined ? undefined : deck.nodes.get(slide)
	const names = new Map<number, string>()
	const visit = (shapes: readonly ShapeNode[], path: string): void => {
		for (const shape of shapes) {
			names.set(shape.id, `${path}${shape.hidden ? "-" : ""}${shape.name}`)
			visit(shape.children ?? [], `${path}${shape.name}/`)
		}
	}

	visit(node?.shapes ?? [], "")

	const effects = slideEffects(node?.timing)

	return `${[...names.values()].join()} | ${effects.kind === "effects" ? effects.rows.map(row => names.get(row.shape ?? 0) ?? "?").join() : ""}`
}

// `flat`: the ODP deck as a flat file, its saves read back as a package.
async function start(bytes: Uint8Array, format: "odp" | "pptx", flat = false) {
	const d = await driveSession(flat ? await flattenOdp(bytes) : bytes, format)
	const deck = d.session.deck
	let slide = deck.slides[0] as SlideRef

	await parse(deck)

	const find = (name: string, among: readonly ShapeNode[] = deck.nodes.get(slide)?.shapes ?? []): ShapeNode | undefined => {
		for (const shape of among) {
			const found = shape.name === name ? shape : find(name, shape.children ?? [])

			if (found !== undefined) return found
		}

		return undefined
	}
	const id = (name: string): number => find(name)?.id ?? 0
	const run = async (op: DeckOp | undefined): Promise<void> => expect(await d.command(op as DeckOp)).toMatchObject({ ok: true })
	// The parts the last save wrote.
	let written = new Map<string, Uint8Array>()
	let file = bytes
	const landed = async (result: unknown, bytes: Uint8Array | undefined): Promise<void> => {
		expect(result).toMatchObject({ kind: "written" })

		file = bytes as Uint8Array
		written = new Map(await partsOf(flat ? await unflattenOdp(bytes as Uint8Array) : (bytes as Uint8Array)))

		const read = (await driveSession(bytes as Uint8Array, format)).session.deck

		await parse(read)
		expect(read.slides.map(ref => outline(read, ref))).toEqual(deck.slides.map(ref => outline(deck, ref)))
	}

	return {
		deck,
		find,
		run,
		slide: () => slide,
		use: (index: number): void => {
			slide = deck.slides[index] as SlideRef
		},
		undo: async (): Promise<void> => expect(await d.undo()).toMatchObject({ ok: true }),
		redo: async (): Promise<void> => expect(await d.redo()).toMatchObject({ ok: true }),
		take: async (name: string): Promise<ShapeClip> => {
			const result = await clip(d.context, { kind: "shapes", slide, shapes: [id(name)] })

			if (!result.ok || result.clip.kind !== "shapes") throw new Error(`clip ${JSON.stringify(result)}`)

			return result.clip
		},
		put: (held: ShapeClip) => {
			const op = pasteShapesOp(held, { slide, boxes: [], sameDeck: true, format })

			return run(typeof op === "string" ? undefined : op)
		},
		add: () => {
			const layout = [...deck.nodes.values()].find(node => node.kind === "layout")

			return run({ family: "slide", kind: "add", at: deck.slides.length, layout: layout?.ref ?? (0 as SlideRef) })
		},
		change: (name: string) =>
			run({
				family: "picture",
				kind: "replace",
				target: { slide, id: id(name) },
				image: { bytes: png(21, 10), contentType: "image/png", width: 21, height: 10 }
			}),
		double: (name: string) => run({ family: "shape", kind: "duplicate", slide, shapes: [id(name)], dx: 100000, dy: 100000 }),
		group: (...names: string[]) => run({ family: "shape", kind: "group", slide, shapes: names.map(id), name: "new" }),
		ungroup: (name: string) => run({ family: "shape", kind: "ungroup", slide, group: id(name) }),
		toBack: (name: string) => run({ family: "shape", kind: "zOrder", slide, shapes: [id(name)], to: "back" }),
		remove: (name: string) => run({ family: "shape", kind: "delete", slide, shapes: [id(name)] }),
		hide: (name: string) => run({ family: "shape", kind: "setHidden", slide, shapes: [id(name)], hidden: true }),
		paint: (name: string) =>
			run({
				family: "shape",
				kind: "setProps",
				target: { slide, id: id(name) },
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
			}),
		animate: (name: string) => {
			const effects = slideEffects(deck.nodes.get(slide)?.timing)
			const preset = effectPreset("entr", 10)

			if (preset === undefined) throw new Error("no preset")

			return run(
				addEffectsOp(slide, effects.kind === "effects" ? effects.rows : [], [{ id: id(name) }], { preset, aspect: 4 / 3 }, "with")
			)
		},
		still: () => {
			const effects = slideEffects(deck.nodes.get(slide)?.timing)

			return run({ family: "timing", kind: "removeEffect", slide, node: effects.kind === "effects" ? (effects.rows[0]?.id ?? 0) : 0 })
		},
		background: (rgb = "FF0000") =>
			run({
				family: "design",
				kind: "setBackground",
				slides: [slide],
				background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb } } }
			}),
		fade: () =>
			run({
				family: "transition",
				kind: "set",
				slides: [slide],
				transition: { kind: "fade", namespace: "p", options: {}, durationMs: 700, advance: { onClick: true } }
			}),
		removeSlide: () => run({ family: "slide", kind: "delete", slides: [slide] }),
		copy: () => run({ family: "slide", kind: "duplicate", slide }),
		save: async (): Promise<void> => {
			const { result, bytes } = await d.save()

			await landed(result, bytes)
		},
		// A save whose upload is held open while `change` runs, then landed.
		savedWhile: async (change: () => Promise<void>): Promise<void> => {
			const release = d.drive.hold()
			const begun = d.begin()

			await change()
			release()

			const save = await begun

			expect(save.result).toMatchObject({ kind: "written" })
			await save.commit()
		},
		// The title of the slide's chart as the session reads it; undefined for one it cannot read.
		title: async (name: string): Promise<string | null | undefined> =>
			(await chartData(d.context, { slide, id: id(name) })).info?.title,
		part: (name: string): string => new TextDecoder().decode(written.get(name)),
		bytes: (name: string): Uint8Array | undefined => written.get(name),
		names: (): string[] => [...written.keys()],
		file: (): Uint8Array => file
	}
}

const TYPE = "application/vnd.oasis.opendocument.chart"
const CHART =
	'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"/></office:chart></office:body></office:document-content>'
const frame = (name: string, x: number, content: string): string =>
	`<draw:frame draw:name="${name}" xml:id="i${name}" draw:id="i${name}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">${content}</draw:frame>`
const text = (name: string, x: number): string =>
	frame(name, x, `<draw:text-box><text:p xml:id="p${name}"><text:bookmark text:name="b${name}"/>${name}</text:p></draw:text-box>`)
const chart = (name: string, x: number, n: number): string => frame(name, x, `<draw:object xlink:href="./Object ${String(n)}"/>`)
const effect = (name: string): string =>
	`<anim:par smil:begin="next"><anim:par smil:begin="0s"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear" xml:id="e${name}"><anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="i${name}" smil:attributeName="visibility" smil:to="visible"/></anim:par></anim:par></anim:par>`
const ANIMATED = ["A", "C", "GA", "B"]

// A, P, C (a chart), B, X and G holding GA, GC (a chart) and H, which holds HA and HB; four of them animated.
const ODP = odpBytes({
	body:
		page(
			`${text("A", 0)}${text("P", 2)}${chart("C", 4, 2)}${text("B", 6)}${text("X", 7)}<draw:g draw:name="G" xml:id="iG">${text("GA", 8)}${chart("GC", 10, 3)}<draw:g draw:name="H">${text("HA", 14)}${text("HB", 16)}</draw:g></draw:g><anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${ANIMATED.map(effect).join("")}</anim:seq></anim:par>`
		) + page(text("Z", 0)),
	extra: [2, 3].map(n => ({ name: `Object ${String(n)}/content.xml`, data: new TextEncoder().encode(CHART), mediaType: "text/xml" })),
	manifestEntries: [2, 3]
		.map(n => `<manifest:file-entry manifest:full-path="Object ${String(n)}/" manifest:media-type="${TYPE}"/>`)
		.join("")
})

const matches = (markup: string, pattern: RegExp): string[] => [...markup.matchAll(pattern)].map(match => match[1] ?? "")

// The pages of the last save: every id once, every effect on a shape of its page, every chart in an object of its own.
function pagesOf(s: Session): string[] {
	const content = s.part("content.xml")
	const ids = matches(content, /xml:id="([^"]*)"/gu)
	const objects = matches(content, /<draw:object [^>]*xlink:href="([^"]*)"/gu)
	const pages = matches(content, /(<draw:page .*?<\/draw:page>)/gsu)

	expect(ids.toSorted()).toEqual([...new Set(ids)].toSorted())
	expect(objects.toSorted()).toEqual([...new Set(objects)].toSorted())

	for (const markup of pages) {
		const own = matches(markup, /xml:id="([^"]*)"/gu)

		for (const target of matches(markup, /smil:targetElement="([^"]*)"/gu)) expect(own).toContain(target)
	}

	return pages
}

describe("an ODP slide put back on the markup it had before a save", () => {
	it.each([
		["a background, after an effect saved before it", s => s.animate("X"), true, s => s.background()],
		["a background, after an effect saved with it", s => s.animate("X"), false, s => s.background()],
		["a background, after a shape was deleted", s => s.remove("A"), false, s => s.background()],
		["a background, after shapes were grouped", s => s.group("A", "P"), false, s => s.background()],
		["a background, after a group with a chart was ungrouped", s => s.ungroup("G"), false, s => s.background()],
		["a background, after a saved ungroup", s => s.ungroup("G"), true, s => s.background()],
		["a transition, after an effect", s => s.animate("X"), false, s => s.fade()],
		["the slide's delete, after an effect", s => s.animate("X"), true, s => s.removeSlide()],
		["the slide's delete, after shapes were grouped", s => s.group("A", "P"), false, s => s.removeSlide()],
		["the slide's delete, after a group with a chart was ungrouped", s => s.ungroup("G"), false, s => s.removeSlide()]
	] satisfies [string, Step, boolean, Step][])("keeps its effects and shapes when %s, is undone", async (_what, first, saves, undone) => {
		const s = await start(ODP, "odp")

		await first(s)
		if (saves) await s.save()
		await undone(s)
		await s.save()
		await s.undo()
		await s.save()

		const [markup = ""] = pagesOf(s)
		const left = s.find("A") === undefined ? ANIMATED.filter(name => name !== "A") : ANIMATED

		// Effects as the file had them, and the shapes' own ids and bookmarks.
		expect(matches(markup, /xml:id="e([A-Z]+)"/gu)).toEqual(left)

		for (const name of ["A", "P", "B", "X", "GA", "HA", "HB"])
			if (s.find(name) !== undefined) for (const own of [`xml:id="i${name}"`, `text:name="b${name}"`]) expect(markup).toContain(own)

		await s.undo()
		await s.save()
		pagesOf(s)
	})

	it.each([
		["added to", s => s.animate("X")],
		["taken from", s => s.remove("B")]
	] satisfies [string, Step][])("names its shapes in effects %s after its delete is undone", async (_what, change) => {
		const s = await start(ODP, "odp")

		await s.removeSlide()
		await s.save()
		await s.undo()
		await change(s)
		await s.save()
		pagesOf(s)
	})
})

describe("an effect saved in the step that is undone", () => {
	it("names its shape, one without an id that is grouped in the same save", async () => {
		const s = await start(ODP, "odp")

		await s.animate("H")
		await s.group("X", "G")
		await s.save()
		await s.undo()
		await s.save()
		pagesOf(s)
	})

	it("comes back as it was when the clicks before it moved up", async () => {
		const s = await start(ODP, "odp")

		await s.still()
		await s.remove("B")
		await s.save()
		await s.undo()
		await s.save()
		expect(matches(pagesOf(s)[0] ?? "", /smil:targetElement="i([A-Z]+)"/gu)).toEqual(["C", "GA", "B"])
	})

	// Both begin with one click, only the first of them in the file.
	it.each(["odp", "pptx"] as const)("comes back with its shape's group (%s)", async format => {
		const s = await start(format === "odp" ? ODP : PPTX, format)

		await s.animate("GA")
		await s.save()
		await s.animate("HA")
		await s.remove("G")
		await s.save()
		await s.undo()
		await s.save()
		expect(outline(s.deck, s.deck.slides[0])).toMatch(/G\/GA,G\/H\/HA$/u)
	})
})

describe("a copied ODP slide with markup of its source put back", () => {
	it.each([
		["a fill", s => s.paint("A")],
		["the delete of a shape", s => s.remove("A")],
		["the delete of a chart", s => s.remove("C")],
		["an ungroup", s => s.ungroup("G")],
		["the removal of an effect", s => s.still()],
		["a background", s => s.background()]
	] satisfies [string, Step][])("keeps ids, effects and charts of its own when %s is undone", async (_what, change) => {
		for (const meanwhile of [false, true]) {
			const s = await start(ODP, "odp")

			await s.copy()
			s.use(1)
			await change(s)
			if (meanwhile) await s.savedWhile(s.undo)
			else {
				await s.save()
				await s.undo()
			}
			await s.save()

			const [, copy = ""] = pagesOf(s)

			// The names the copy was given when it was first written.
			for (const name of ANIMATED) expect(copy).toContain(`smil:targetElement="i${name}_2"`)

			await s.hide("B")
			await s.save()
			pagesOf(s)
		}
	})

	it("keeps ids and charts of its own when it is made while a save uploads", async () => {
		const s = await start(ODP, "odp")

		await s.hide("B")
		await s.savedWhile(s.copy)
		await s.save()
		pagesOf(s)
		s.use(1)
		await s.hide("A")
		await s.save()
		pagesOf(s)
	})

	it("keeps ids and charts of its own when it is made of a slide put back, the only one left", async () => {
		const s = await start(ODP, "odp")

		await s.removeSlide()
		await s.save()
		await s.undo()
		s.use(1)
		await s.removeSlide()
		s.use(0)
		await s.copy()
		await s.save()
		expect(pagesOf(s)).toHaveLength(2)
	})

	it("animates its own shapes when it is made after an undone background, an effect of a shape without an id among them", async () => {
		const s = await start(odpBytes({ body: page(text("A", 0).replaceAll(/ (?:xml|draw):id="[^"]*"/gu, "")) }), "odp")

		await s.animate("A")
		await s.background()
		await s.save()
		await s.undo()
		await s.copy()
		await s.save()
		pagesOf(s)
	})

	it("is saved when its slide came back with an ungrouped chart", async () => {
		const s = await start(ODP, "odp")

		await s.ungroup("G")
		await s.removeSlide()
		await s.save()
		await s.undo()
		await s.undo()
		await s.hide("A")
		await s.savedWhile(s.copy)
		await s.save()
		pagesOf(s)
	})
})

// Each shape holds an extension the model does not read, named by it.
const mark = (name: string): string => `<a:extLst><a:ext uri="{M${name}}"/></a:extLst>`
const rect = (id: number, name: string, x: number): string =>
	sp(
		id,
		name,
		undefined,
		`${xfrm(x, 0, 1000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:sp3d z="${String(id)}"/>${mark(name)}`,
		body(para(name))
	)
const picture = (id: number, name: string, x: number): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(x, 0, 500000, 500000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${mark(name)}</p:spPr></p:pic>`
const group = (id: number, name: string, members: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9000000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="9000000" cy="1000000"/></a:xfrm>${mark(name)}</p:grpSpPr>${members}</p:grpSp>`
const branch = rect(20, "GM", 100000)
const PPTX = buildPptx({
	slides: [
		{
			shapes:
				rect(2, "A", 0) +
				rect(3, "B", 2000000) +
				group(
					6,
					"G",
					`${rect(7, "GA", 6000000)}${picture(8, "GP", 100)}<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><mc:Choice Requires="p14">${branch}</mc:Choice><mc:Fallback>${branch}</mc:Fallback></mc:AlternateContent>${group(9, "H", rect(10, "HA", 0) + picture(11, "HP", 300000))}`
				),
			rels: [["rId9", "image", "../media/image1.png"]]
		},
		{ shapes: rect(2, "Z", 0) }
	],
	parts: { "ppt/media/image1.png": { data: png(8, 8) } },
	defaults: '<Default Extension="png" ContentType="image/png"/>'
})

// Every shape of the deck has what only its markup holds.
function expectMarks(s: Session): void {
	const visit = (shapes: readonly ShapeNode[], markup: string): void => {
		for (const { name, children = [] } of shapes) {
			if (name !== "new") expect(markup).toContain(`uri="{M${name}}"`)
			visit(children, markup)
		}
	}

	for (const ref of s.deck.slides) {
		const node = s.deck.nodes.get(ref)

		visit(node?.shapes ?? [], s.part(node?.part.slice(1) ?? ""))
	}
}

describe("a PowerPoint group whose ungroup is undone while the save uploads", () => {
	it.each([
		["a group", ["G"], undefined],
		["a group inside another", ["H"], undefined],
		["a group and one inside it", ["G", "H"], undefined],
		["a group with an edited member", ["G"], "GA"],
		["a group the session made", ["new"], undefined]
	])("keeps its members' markup (%s)", async (_what, groups, hidden) => {
		for (const copied of [undefined, "saved", "new"] as const) {
			const s = await start(PPTX, "pptx")

			if (groups.includes("new")) {
				await s.group("GA", "GP")
				await s.save()
			}

			if (copied !== undefined) {
				await s.copy()
				if (copied === "saved") await s.save()
				s.use(1)
			}

			if (hidden !== undefined) await s.hide(hidden)
			for (const name of groups) await s.ungroup(name)
			await s.savedWhile(s.undo)
			await s.save()
			expectMarks(s)
			await s.hide("B")
			await s.save()
			expectMarks(s)

			// Ungrouped, saved and undone again: from the markup now held.
			await s.ungroup(groups.at(-1) ?? "")
			await s.save()
			await s.undo()
			await s.save()
			expectMarks(s)
		}
	})

	it("keeps them on a slide its undone delete put back", async () => {
		const s = await start(PPTX, "pptx")

		await s.removeSlide()
		await s.save()
		await s.undo()
		await s.ungroup("G")
		await s.savedWhile(s.undo)
		await s.save()
		expectMarks(s)
	})
})

function equation(latex: string): MathRun {
	const read = latexEquation(latex, true)

	if (!read.ok) throw new Error(`no equation of ${latex}`)

	return read.run
}

describe("an ODP equation or drawing on a slide put back on earlier markup", () => {
	const FORMULA = "application/vnd.oasis.opendocument.formula"
	const DECK = odpBytes({
		body: page(text("X", 1) + frame("F", 4, '<draw:object xlink:href="./Object 1"/>')) + page(text("Z", 0)),
		extra: [
			{
				name: "Object 1/content.xml",
				data: new TextEncoder().encode(
					'<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>x</mi><mo>=</mo><mn>1</mn></mrow></math>'
				),
				mediaType: "text/xml"
			}
		],
		manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${FORMULA}"/>`
	})
	const insert: Step = s => s.run(insertEquationOp(s.deck, s.slide(), 0, equation("a+b")))
	const edited =
		(latex: string): Step =>
		s => {
			const shape = s.find("F")
			const [paragraph] = shape?.text?.paragraphs ?? []

			if (shape?.text === undefined || paragraph === undefined) throw new Error("no equation")

			return s.run({
				family: "text",
				kind: "setText",
				target: { slide: s.slide(), id: shape.id },
				body: { ...shape.text, paragraphs: [{ ...paragraph, runs: [equation(latex)] }] }
			})
		}
	const ink: Step = s =>
		s.run({
			family: "ink",
			kind: "add",
			slide: s.slide(),
			strokes: [
				{
					points: new Float64Array([1_000_000, 5_000_000, 2_000_000, 5_500_000, 3_000_000, 5_000_000]),
					width: 12_700,
					color: { kind: "srgb", rgb: "FF0000" },
					highlighter: false
				}
			],
			name: "Ink"
		})
	const save: Step = s => s.save()
	const undo: Step = s => s.undo()
	const copy: Step = async s => {
		await s.copy()
		await s.save()
		s.use(1)
	}
	const equations = (deck: Deck, slide: SlideRef): string[] =>
		(deck.nodes.get(slide)?.shapes ?? []).flatMap(
			shape => shape.text?.paragraphs.flatMap(({ runs }) => runs.flatMap(run => (run.kind === "math" ? [run.text] : []))) ?? []
		)

	it.each(
		(
			[
				["a new equation", [insert, save], ["x=1", "a+b"]],
				["a new equation, a shape hidden since", [insert, save, s => s.hide("X"), save], ["x=1", "a+b"]],
				["a new equation on a copied slide", [insert, save, copy], ["x=1", "a+b"]],
				["an edited equation", [edited("c-d")], ["c-d"]],
				["an edited and saved equation", [edited("c-d"), save], ["c-d"]],
				["an ink drawing", [ink, save], ["x=1"]]
			] satisfies [string, Step[], string[]][]
		).flatMap(([what, steps, left]) => [false, true].map(flat => [what, flat, steps, left] as const))
	)("is saved after the undo: %s (flat: %s)", async (_what, flat, steps, left) => {
		for (const change of [(s: Session) => s.background(), (s: Session) => s.fade()]) {
			const s = await start(DECK, "odp", flat)

			for (const step of steps) await step(s)
			await change(s)
			await s.save()
			await s.undo()
			await s.save()
			expect(equations(s.deck, s.slide()).toSorted()).toEqual(left.toSorted())
			await edited("e")(s)
			await s.save()
		}
	})

	it("has its object again when its edit and the change before it are undone", async () => {
		for (const between of [false, true]) {
			const s = await start(DECK, "odp")

			await s.background()
			if (between) await s.save()
			await edited("c-d")(s)
			await s.save()
			await undo(s)
			await undo(s)
			await s.hide("X")
			await s.save()
			expect(equations(s.deck, s.slide())).toEqual(["x=1"])
		}
	})
})

describe("an ODP slide that shows its master's footers", () => {
	const DATE =
		'<draw:frame presentation:class="date-time" svg:x="1cm" svg:y="19cm" svg:width="6cm" svg:height="1cm"><draw:text-box><text:p><presentation:date-time/></text:p></draw:text-box></draw:frame>'
	const box = (x: number): string =>
		`<draw:frame svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"><draw:text-box><text:p>t</text:p></draw:text-box></draw:frame>`
	const FOOTERS = odpBytes({
		automatic:
			'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-footer="true" presentation:display-page-number="true" presentation:display-date-time="true"/></style:style>',
		body:
			'<presentation:date-time-decl presentation:name="d" presentation:source="fixed">1 May</presentation:date-time-decl><presentation:footer-decl presentation:name="f">Foot</presentation:footer-decl>' +
			page(
				box(1) + box(4),
				'draw:style-name="dp1" draw:master-page-name="M" presentation:use-footer-name="f" presentation:use-date-time-name="d"'
			),
		masters: DEFAULT_MASTER.replace("</style:master-page>", `${DATE}</style:master-page>`)
	})
	const first = (s: Session): number => s.deck.nodes.get(s.slide())?.shapes[0]?.id ?? 0
	const double: Step = s => s.run({ family: "shape", kind: "duplicate", slide: s.slide(), shapes: [first(s)], dx: 9, dy: 9 })
	const hide: Step = s => s.run({ family: "shape", kind: "setHidden", slide: s.slide(), shapes: [first(s)], hidden: true })
	const save: Step = s => s.save()
	const background: Step = s => s.background()

	it.each([
		["saved each time", [double, background, save, s => s.background("00FF00"), save, hide, save], 4],
		["with its copy saved first", [double, save, background, save, hide, save], 3]
	] satisfies [string, Step[], number][])("saves when everything is undone (%s)", async (_what, steps, undos) => {
		for (let left = 1; left <= undos; left++) {
			const s = await start(FOOTERS, "odp")

			expect(s.deck.nodes.get(s.slide())?.shapes.filter(shape => shape.synthetic === true)).toHaveLength(3)
			for (const step of steps) await step(s)
			for (let k = 0; k < left; k++) await s.undo()
			await s.save()
			await hide(s)
			await s.save()
		}
	})
})

describe("ODP shapes without names", () => {
	const at = (x: number, attributes = ""): string =>
		`<draw:frame${attributes} svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">`
	const table = (value: string): string =>
		`<table:table><table:table-column/><table:table-row><table:table-cell><text:p>${value}</text:p></table:table-cell></table:table-row></table:table></draw:frame>`
	const words = (value: string): string => `<draw:text-box><text:p>${value}</text:p></draw:text-box></draw:frame>`
	const UNNAMED = odpBytes({
		body: page(
			at(0, ' presentation:class="title"') +
				words("title") +
				at(3) +
				words("a") +
				at(6) +
				table("b") +
				at(9) +
				'<draw:object xlink:href="./Object 2"/></draw:frame>' +
				at(12) +
				table("c")
		),
		extra: [{ name: "Object 2/content.xml", data: new TextEncoder().encode(CHART), mediaType: "text/xml" }],
		manifestEntries: `<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="${TYPE}"/>`
	})
	const nth = (s: Session, k: number): number => s.deck.nodes.get(s.slide())?.shapes[k]?.id ?? 0
	const gone =
		(k: number): Step =>
		s =>
			s.run({ family: "shape", kind: "delete", slide: s.slide(), shapes: [nth(s, k)] })
	const sent =
		(k: number): Step =>
		s =>
			s.run({ family: "shape", kind: "zOrder", slide: s.slide(), shapes: [nth(s, k)], to: "back" })
	const save: Step = s => s.save()
	const undo: Step = s => s.undo()

	it.each([
		["a delete was undone before it", [gone(1), save, undo], 1],
		["a shape was sent to the back before it", [sent(2)], 2],
		["one was sent to the back and one deleted before it", [sent(4), save, gone(2)], 3]
	] satisfies [string, Step[], number][])("keep their markup when a change of the page is undone and %s", async (_what, steps, undos) => {
		const resize = (s: Session): Promise<void> =>
			s.run({ family: "design", kind: "setSize", cx: 12_192_000, cy: 6_858_000, scale: "ensureFit" })

		for (const change of [(s: Session) => s.background(), (s: Session) => s.fade(), resize]) {
			const s = await start(UNNAMED, "odp")

			for (const step of steps) await step(s)
			await change(s)
			await s.save()

			for (let k = 0; k < undos; k++) {
				await s.undo()
				await s.save()

				const order = s.deck.nodes.get(s.slide())?.shapes.map(shape => shape.xfrm?.x)

				expect(matches(s.part("content.xml"), /<draw:frame[^>]*svg:x="(\d+)cm"/gu).map(x => Number(x) * 360000)).toEqual(order)
			}
		}
	})
})

// A deck whose file holds a chart, "Chart 1", beside two shapes.
const NAME = "Chart 1"
const charts = async (format: "odp" | "pptx"): Promise<Uint8Array> => {
	const bytes =
		format === "odp"
			? odpBytes({ body: page(text("A", 0) + text("B", 4)) })
			: buildPptx({ slides: [{ shapes: rect(2, "A", 0) + rect(3, "B", 2000000) }] })
	const d = await driveSession(bytes, format)
	const { deck } = d.session
	const cells = sampleChartCells({ categories: ["A", "B"], series: ["North", "South"] })

	await parse(deck)
	expect(await d.command(insertChartOp(deck, deck.slides[0] as SlideRef, 0, "column", cells))).toMatchObject({ ok: true })

	return (await d.save()).bytes as Uint8Array
}
const retitle = (s: Session, title: string): Promise<void> =>
	s.run({
		family: "chart",
		kind: "edit",
		target: { slide: s.slide(), id: s.find(NAME)?.id ?? 0 },
		edit: { kind: "title", text: title }
	})
const save: Step = s => s.save()
const undo: Step = s => s.undo()
// The charts of the last save whose title holds `title`.
const titled = (s: Session, title: string): string[] =>
	s.names().filter(part => /^(?:Object \d+\/content|ppt\/charts\/chart\d+)\.xml$/u.test(part) && s.part(part).includes(title))

describe("an edited chart whose delete was saved", () => {
	const kinds = [
		["it", s => s.remove(NAME)],
		["its slide", s => s.removeSlide()]
	] satisfies [string, Step][]

	it.each(
		(["odp", "pptx"] as const).flatMap(format =>
			kinds.flatMap(([what, remove]) =>
				[true, false].map(
					saved => [`${format}, ${what} deleted, the edit saved first: ${String(saved)}`, format, remove, saved] as const
				)
			)
		)
	)("is put back by an undo and edited again (%s)", async (_what, format, remove, saved) => {
		const s = await start(await charts(format), format)

		// Another slide, so the chart's can go.
		await s.add()
		await retitle(s, "First")
		if (saved) await s.save()
		await remove(s)
		await s.save()
		await s.undo()
		s.use(0)
		await s.save()
		expect(titled(s, "First")).toHaveLength(1)
		await retitle(s, "Second")
		await s.save()
		expect(titled(s, "Second")).toHaveLength(1)
		expect(titled(s, "First")).toEqual([])
		await s.undo()
		await s.save()
		expect(titled(s, "First")).toHaveLength(1)
		// The first edit too.
		await s.undo()
		await s.save()
		expect(titled(s, "First")).toEqual([])
		expect(titled(s, "Second")).toEqual([])
		await s.redo()
		await s.redo()
		await s.save()
		expect(titled(s, "Second")).toHaveLength(1)
	})

	it.each(kinds)("is as the file had it when the edit is undone too (%s deleted)", async (_what, remove) => {
		const s = await start(await charts("odp"), "odp")

		await s.add()
		await retitle(s, "First")
		await s.save()
		await remove(s)
		await s.save()
		await s.undo()
		s.use(0)
		await s.undo()
		await s.save()
		expect(titled(s, "First")).toEqual([])
		expect(titled(s, "")).toHaveLength(1)
		await retitle(s, "Second")
		await s.save()
		expect(titled(s, "Second")).toHaveLength(1)
	})

	it("is put back on a copied ODP slide and edited again", async () => {
		const s = await start(await charts("odp"), "odp")

		await s.copy()
		await s.save()
		s.use(1)
		await retitle(s, "First")
		await s.save()
		await s.remove(NAME)
		await s.save()
		await s.undo()
		await retitle(s, "Second")
		await s.save()
		expect(titled(s, "Second")).toHaveLength(1)
		expect(titled(s, "")).toHaveLength(2)
	})
})

describe("a chart on a copied ODP slide, edited after its original was deleted", () => {
	const kinds = [
		["the slide", s => s.removeSlide(), 0],
		["the chart", s => s.remove(NAME), 1]
	] satisfies [string, Step, number][]
	// The titles of the pages' charts in the last save, each page's its own object's.
	const titles = (s: Session): string[] => {
		const objects = pagesOf(s).flatMap(each => matches(each, /xlink:href="\.\/(Object \d+)"/gu))

		expect(new Set(objects).size).toBe(objects.length)

		return objects.map(object => matches(s.part(`${object}/content.xml`), /<chart:title[^>]*>.*?<text:p[^>]*>([^<]*)</gu)[0] ?? "")
	}

	it.each(kinds.flatMap(([what, remove, at]) => [1, 2].map(edits => [what, edits, remove, at] as const)))(
		"leaves the original as it was when both are undone (%s deleted, edits: %i)",
		async (_what, edits, remove, at) => {
			const s = await start(await charts("odp"), "odp")

			await retitle(s, "Before")
			await s.save()

			const deck = await start(s.file(), "odp")

			await deck.copy()
			await remove(deck)
			deck.use(at)
			for (let k = 0; k < edits; k++) await retitle(deck, `Edited ${String(k)}`)
			await deck.save()
			expect(titles(deck)).toEqual([`Edited ${String(edits - 1)}`])
			// The edits and the delete.
			for (let k = 0; k <= edits; k++) await deck.undo()
			await deck.save()
			expect(titles(deck)).toEqual(["Before", "Before"])
			for (const slide of [0, 1]) {
				deck.use(slide)
				expect(await deck.title(NAME)).toBe("Before")
			}
			// The copy too.
			await deck.undo()
			await deck.save()
			expect(titles(deck)).toEqual(["Before"])
			deck.use(0)
			expect(await deck.title(NAME)).toBe("Before")
			for (let k = 0; k < edits + 2; k++) await deck.redo()
			await deck.save()
			expect(titles(deck)).toEqual([`Edited ${String(edits - 1)}`])
			// Everything at once.
			for (let k = 0; k < edits + 2; k++) await deck.undo()
			await deck.save()
			expect(titles(deck)).toEqual(["Before"])
		}
	)
})

describe("an ODP chart as the session reads it after an undo", () => {
	it.each([
		["put back after its delete was saved, on a copy of its slide", [s => s.remove(NAME), save, undo, s => s.copy(), save]],
		[
			"put back after its delete was saved, on a copy whose original is gone",
			[s => s.add(), s => s.remove(NAME), save, undo, s => s.copy(), s => s.removeSlide(), save]
		],
		[
			"sent to the back, edited, both undone in saves of their own",
			[s => s.toBack(NAME), s => retitle(s, "Edited"), save, undo, save, undo, save]
		],
		["the same, on a copy of its slide", [s => s.toBack(NAME), s => retitle(s, "Edited"), save, undo, save, undo, s => s.copy(), save]]
	] satisfies [string, Step[]][])("has its data and can be edited (%s)", async (_what, steps) => {
		const s = await start(await charts("odp"), "odp")

		for (const step of steps) await step(s)

		for (let slide = 0; slide < s.deck.slides.length; slide++) {
			s.use(slide)
			if (s.find(NAME) === undefined) continue
			expect(await s.title(NAME)).toBeNull()
			await retitle(s, `New ${String(slide)}`)
			await s.save()
			expect(titled(s, `New ${String(slide)}`)).toHaveLength(1)
			expect(await s.title(NAME)).toBe(`New ${String(slide)}`)
		}
	})
})

describe("an ODP chart object with pictures of its own", () => {
	const PICTURE = "Pictures/fill.png"
	const REPLACEMENT = "ObjectReplacements/Object 1"
	const styles = `<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3"><office:styles><draw:fill-image draw:name="F" xlink:href="${PICTURE}" xlink:type="simple"/></office:styles></office:document-styles>`
	const deck = async (href: string): Promise<Uint8Array> => {
		const content = (await partsOf(await charts("odp"))).get("Object 1/content.xml") as Uint8Array
		const entry = (name: string, data: Uint8Array, mediaType: string) => ({ name, data, mediaType })

		return odpBytes({
			body: page(
				text("A", 0) +
					frame(NAME, 4, `<draw:object xlink:href="${href}"/><draw:image xlink:href="./${REPLACEMENT}" xlink:type="simple"/>`)
			),
			extra: [
				entry("Object 1/content.xml", content, "text/xml"),
				entry("Object 1/styles.xml", new TextEncoder().encode(styles), "text/xml"),
				entry(`Object 1/${PICTURE}`, png(3, 3), "image/png"),
				entry(REPLACEMENT, png(5, 5), "image/png")
			],
			manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${TYPE}"/>`
		})
	}
	// Every chart object of the last save, whole: its picture beside it, listed as one; no page names an entry the file lacks.
	const whole = (s: Session): void => {
		const names = s.names()
		const objects = names.filter(name => /^Object \d+\/content\.xml$/u.test(name)).map(name => name.slice(0, name.indexOf("/")))

		for (const object of objects) {
			expect(names).toContain(`${object}/styles.xml`)
			expect(s.bytes(`${object}/${PICTURE}`)).toEqual(png(3, 3))
			expect(s.part("META-INF/manifest.xml")).toMatch(
				new RegExp(`full-path="${object}/${PICTURE}" manifest:media-type="image/png"`, "u")
			)
		}

		for (const href of matches(s.part("content.xml"), /xlink:href="(?:\.\/)?([^"]*?)\/?"/gu))
			expect(names.some(name => name === href || name.startsWith(`${href}/`))).toBe(true)
	}
	const edit: Step = s => retitle(s, "New")
	const remove: Step = s => s.remove(NAME)
	const copy: Step = s => s.copy()

	it.each(
		["./Object 1", "Object 1/"].flatMap(href =>
			(
				[
					["edited, saved, deleted, saved, both undone", [edit, save, remove, save, undo, undo, save], 0],
					["edited, deleted, saved, put back", [edit, remove, save, undo, save], 1],
					["deleted, saved, put back, edited", [remove, save, undo, edit, save], 1],
					["deleted, saved, put back, edited, edit undone", [remove, save, undo, edit, save, undo, save], 0],
					["edited, its slide copied", [edit, copy, save], 2],
					["edited and saved, its slide copied", [edit, save, copy, save], 2],
					["edited on a slide copied before", [copy, edit, save], 1],
					["deleted on a slide copied before", [copy, save, remove, save, undo, save], 0]
				] satisfies [string, Step[], number][]
			).map(([what, steps, edited]) => [`${href}: ${what}`, href, steps, edited] as const)
		)
	)("keeps them (%s)", async (_what, href, steps, edited) => {
		const s = await start(await deck(href), "odp")

		for (const step of steps) {
			await step(s)
			if (step === save) whole(s)
		}

		expect(titled(s, "New")).toHaveLength(edited)
	})
})

describe("a PowerPoint chart deleted and put back before its slide changed", () => {
	it.each([
		["grouped", s => s.group("A", NAME)],
		["sent to the back", s => s.toBack(NAME)]
	] satisfies [string, Step][])("is related when its edit is undone with the change (%s)", async (_what, change) => {
		const s = await start(await charts("pptx"), "pptx")
		const related = (): string | undefined => {
			const id = matches(s.part("ppt/slides/slide1.xml"), /<c:chart [^>]*r:id="([^"]*)"/gu)[0]
			const relationship = matches(s.part("ppt/slides/_rels/slide1.xml.rels"), /(<Relationship [^>]*>)/gu).find(each =>
				each.includes(`Id="${id ?? ""}"`)
			)

			return `ppt/${matches(relationship ?? "", /Target="(?:\.\.\/|\/ppt\/)([^"]*)"/gu)[0] ?? ""}`
		}

		await s.remove(NAME)
		await s.save()
		await s.undo()
		await change(s)
		await retitle(s, "Edited")
		await s.save()
		expect(titled(s, "Edited")).toEqual([related()])

		for (let k = 0; k < 2; k++) {
			await s.undo()
			await s.undo()
			await s.save()
			expect(s.names()).toContain(related())
			expect(titled(s, "Edited")).not.toContain(related())
			await s.redo()
			await s.redo()
			await s.save()
			expect(titled(s, "Edited")).toEqual([related()])
		}
	})
})

describe("a chart's edit undone with the change of its slide before it", () => {
	it.each(
		(["odp", "pptx"] as const).flatMap(format =>
			(
				[
					["grouped", [s => s.group("A", NAME)], 1],
					["sent to the back", [s => s.hide("A"), s => s.toBack(NAME)], 2],
					["grouped, saved, and on a copied slide", [s => s.group("A", NAME), s => s.save(), s => s.copy(), s => s.save()], 2]
				] satisfies [string, Step[], number][]
			).map(([what, steps, undos]) => [`${format}, ${what}`, format, steps, undos] as const)
		)
	)("is no longer in the file (%s)", async (_what, format, steps, undos) => {
		const s = await start(await charts(format), format)

		for (const step of steps) await step(s)
		await retitle(s, "Edited")
		await s.save()
		expect(titled(s, "Edited")).toHaveLength(1)
		for (let k = 0; k <= undos; k++) await s.undo()
		await s.save()
		expect(titled(s, "Edited")).toEqual([])
		for (let k = 0; k <= undos; k++) await s.redo()
		await s.save()
		expect(titled(s, "Edited")).toHaveLength(1)
	})
})

describe("an ODP table given a link", () => {
	it("is saved with an edit of its cells", async () => {
		const table = frame(
			"T",
			1,
			"<table:table><table:table-column/><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell></table:table-row></table:table>"
		)
		const s = await start(odpBytes({ body: page(table) }), "odp")
		const shape = s.find("T")
		const cell = shape?.frame?.kind === "table" ? shape.frame.table.rows[0]?.cells[0]?.text : undefined
		const target = { slide: s.slide(), id: shape?.id ?? 0 }

		if (cell === undefined) throw new Error("no cell")

		await s.run({
			family: "shape",
			kind: "setAction",
			target,
			trigger: "click",
			action: { kind: "url", href: "https://example.org/" }
		})
		await s.run({
			family: "table",
			kind: "setCellText",
			target,
			row: 0,
			col: 0,
			body: { ...cell, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "b", rPr: {} }] }] }
		})
		await s.save()
		expect(s.part("content.xml")).toMatch(/https:\/\/example.org\/.*>b<|>b<.*https:\/\/example.org\//u)
	})
})

describe("ODP effects by paragraph of a text box without an id", () => {
	const paragraph = (n: number): string =>
		effect("X")
			.replace('smil:targetElement="iX"', `smil:targetElement="id${String(n)}" anim:sub-item="text"`)
			.replace('"eX"', `"e${String(n)}"`)
	const PARAGRAPHS = odpBytes({
		body: page(
			`<draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="9cm" svg:height="9cm"><draw:text-box>${[1, 2, 3].map(n => `<text:p xml:id="id${String(n)}">${String(n)}</text:p>`).join("")}</draw:text-box></draw:frame>${text("X", 20)}<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${[1, 2, 3].map(paragraph).join("")}</anim:seq></anim:par>`
		)
	})

	it("stay on their paragraphs when its delete is undone", async () => {
		for (const meanwhile of [false, true]) {
			const s = await start(PARAGRAPHS, "odp")

			await s.remove("T")
			if (meanwhile) await s.savedWhile(s.undo)
			else {
				await s.save()
				await s.undo()
			}
			await s.save()

			const [markup = ""] = pagesOf(s)

			for (const n of [1, 2, 3]) expect(markup).toContain(`<text:p xml:id="id${String(n)}">${String(n)}</text:p>`)
			expect(matches(markup, /smil:targetElement="([^"]*)"/gu)).toEqual(["id1", "id2", "id3"])
			await s.animate("T")
			await s.save()
			pagesOf(s)
		}
	})

	const type: Step = s => {
		const shape = s.find("T")
		const [first, ...rest] = shape?.text?.paragraphs ?? []

		if (shape?.text === undefined || first === undefined) throw new Error("no text")

		return s.run({
			family: "text",
			kind: "setText",
			target: { slide: s.slide(), id: shape.id },
			body: { ...shape.text, paragraphs: [{ ...first, runs: [...first.runs, { kind: "r", text: "!", rPr: {} }] }, ...rest] }
		})
	}
	const save: Step = s => s.save()
	const undo: Step = s => s.undo()

	// `landed` compares the shapes the effects play on, so each of these holds the three effects to their box.
	it.each([
		["its text was edited and saved before the delete", [type, save, s => s.remove("T"), save, undo]],
		["its text was edited with the delete", [type, s => s.remove("T"), save, undo]],
		["the edit of its text is undone after the delete", [type, s => s.remove("T"), save, undo, undo]],
		["it is undone after a transition, both saved with it", [type, s => s.fade(), save, undo, save, undo]],
		["a background followed the delete", [s => s.remove("T"), save, s => s.background(), save, undo, undo]],
		["an edit of its text was undone and made again", [type, save, undo, save, s => s.redo()]]
	] satisfies [string, Step[]][])("stay on their paragraphs when %s", async (_what, steps) => {
		const s = await start(PARAGRAPHS, "odp")

		for (const step of steps) await step(s)
		await s.save()

		const [markup = ""] = pagesOf(s)
		const ids = matches(markup, /<text:p[^>]*xml:id="([^"]*)"[^>]*>\d/gu)

		expect(ids).toHaveLength(3)
		expect(matches(markup, /smil:targetElement="([^"]*)"/gu)).toEqual(ids)
	})
})

describe("a duplicated ODP shape with ids", () => {
	it("has ids of its own, and its effects are its", async () => {
		const s = await start(ODP, "odp")

		await s.double("A")
		await s.double("A")
		await s.double("H")
		await s.save()
		pagesOf(s)

		const copies = (s.deck.nodes.get(s.slide())?.shapes ?? []).filter(shape => shape.name === "A").map(shape => shape.id)

		expect(copies).toHaveLength(3)

		const effects = (): number => matches(pagesOf(s)[0] ?? "", /smil:targetElement="(iA)"/gu).length

		expect(effects()).toBe(1)
		await s.run({ family: "shape", kind: "duplicate", slide: s.slide(), shapes: [copies[2] ?? 0], dx: 9, dy: 9 })

		const made = s.deck.nodes.get(s.slide())?.shapes.at(-1)?.id ?? 0
		const preset = effectPreset("entr", 10)
		const rows = slideEffects(s.deck.nodes.get(s.slide())?.timing)

		if (preset === undefined || rows.kind !== "effects") throw new Error("no effects")

		await s.run(addEffectsOp(s.slide(), rows.rows, [{ id: made }], { preset, aspect: 4 / 3 }, "with") as DeckOp)
		await s.save()
		expect(effects()).toBe(1)
		await s.remove("A")
		await s.save()
		await s.undo()
		await s.save()
		pagesOf(s)
	})

	it("comes back beside its copy, which has the ids by then", async () => {
		const s = await start(ODP, "odp")

		await s.double("A")
		await s.remove("A")
		await s.save()
		await s.undo()
		await s.save()
		pagesOf(s)
	})
})

describe("a group of ODP shapes no save wrote yet", () => {
	it.each([["the group"], ["a group of it"], ["the group, animated where it was ungrouped"]])(
		"is duplicated with ids of its own, and its effects are its: %s",
		async what => {
			const s = await start(ODP, "odp")

			await s.group("X", "P")

			const nested = what === "a group of it"

			if (nested) await s.run({ family: "shape", kind: "group", slide: s.slide(), shapes: ["new", "B"].map(n => s.find(n)?.id ?? 0) })

			const top = s.deck.nodes.get(s.slide())?.shapes.find(shape => shape.kind === "grpSp" && s.find("X", [shape]) !== undefined)

			await s.run({ family: "shape", kind: "duplicate", slide: s.slide(), shapes: [top?.id ?? 0], dx: 9000, dy: 9000 })

			const copy = s.deck.nodes.get(s.slide())?.shapes.at(-1)
			const member = s.find("X", copy === undefined ? [] : [copy])?.id ?? 0

			if (what.endsWith("ungrouped")) await s.run({ family: "shape", kind: "ungroup", slide: s.slide(), group: copy?.id ?? 0 })

			const preset = effectPreset("entr", 10)
			const rows = slideEffects(s.deck.nodes.get(s.slide())?.timing)

			if (preset === undefined || rows.kind !== "effects") throw new Error("no effects")

			await s.run(addEffectsOp(s.slide(), rows.rows, [{ id: member }], { preset, aspect: 4 / 3 }, "with") as DeckOp)
			await s.save()

			const markup = pagesOf(s)[0] ?? ""

			expect(matches(markup, /draw:name="(X)"/gu)).toHaveLength(2)
			// The effect names the copy's id, never the original's.
			expect(matches(markup, /smil:targetElement="(iX[^"]*)"/gu).filter(id => id === "iX")).toEqual([])
			await s.undo()
			await s.save()
			pagesOf(s)
		}
	)

	it.each(["move", "fill"])("is pasted on another slide as edits left its members (%s)", async edit => {
		for (const cut of [false, true]) {
			const s = await start(ODP, "odp")
			const member = s.find("X")

			if (edit === "fill") await s.paint("X")
			else {
				const { xfrm } = member ?? {}

				if (member === undefined || xfrm === undefined) throw new Error("no box")

				await s.run({
					family: "shape",
					kind: "setXfrm",
					target: { slide: s.slide(), id: member.id },
					xfrm: { ...xfrm, x: xfrm.x + 360_000 }
				})
			}

			await s.group("X", "P")

			const held = await s.take("new")

			if (cut) await s.remove("new")
			s.use(1)
			await s.put(held)
			await s.save()
			expect(matches(pagesOf(s)[1] ?? "", /text:name="b([XP])"/gu)).toHaveLength(2)
		}
	})
})

describe("an ODP shape pasted on a slide added since the file was read", () => {
	it.each([false, true])("is saved with its markup and edits (the slide saved first: %s)", async first => {
		for (const name of ["A", "G"]) {
			const s = await start(
				ODP.length > 0 && name === "G"
					? odpBytes({ body: page(`<draw:g draw:name="G" xml:id="iG">${text("GA", 1)}</draw:g>`) })
					: ODP,
				"odp"
			)

			if (name === "A") await s.paint("A")

			const held = await s.take(name)

			await s.add()
			if (first) await s.save()
			s.use(s.deck.slides.length - 1)
			await s.put(held)
			await s.save()
			expect(pagesOf(s).at(-1)).toContain(`text:name="b${name === "A" ? "A" : "GA"}"`)
			await s.hide(name)
			await s.save()
			await s.animate(name === "A" ? "A" : "GA")
			await s.save()
			expect(pagesOf(s).at(-1)).toContain(`text:name="b${name === "A" ? "A" : "GA"}"`)
		}
	})
})

describe("an ODP picture whose new image is undone", () => {
	const PAIR = ["Pictures/drawn.svg", "Pictures/cat.png"]
	const deck = (images: readonly string[]): Uint8Array =>
		odpBytes({
			body: page(
				text("A", 4) +
					frame(
						"P",
						0,
						images
							.map(name => `<draw:image xlink:href="${name}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>`)
							.join("")
					)
			),
			extra: images.map(name => ({
				name,
				data: name.endsWith("svg") ? new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>') : png(20, 10),
				mediaType: name.endsWith("svg") ? "image/svg+xml" : "image/png"
			}))
		})

	it.each(
		[["Pictures/cat.png"], PAIR].flatMap(images =>
			(
				[
					["after a save", [s => s.change("P"), s => s.save(), s => s.undo()]],
					["while the save uploads", [s => s.change("P"), s => s.savedWhile(s.undo)]],
					[
						"after a save, with its delete made while that uploaded",
						[s => s.change("P"), s => s.savedWhile(() => s.remove("P")), s => s.undo(), s => s.undo()]
					],
					[
						"after a save and a redo",
						[s => s.change("P"), s => s.save(), s => s.undo(), s => s.save(), s => s.redo(), s => s.save(), s => s.undo()]
					]
				] satisfies [string, Step[]][]
			).map(([when, steps]) => [`${String(images.length)}, ${when}`, images, steps] as const)
		)
	)("is written with the images it had (%s)", async (_what, images, steps) => {
		const s = await start(deck(images), "odp")

		for (const step of steps) await step(s)
		await s.save()

		const hrefs = matches(pagesOf(s)[0] ?? "", /<draw:image [^>]*xlink:href="([^"]*)"/gu)

		expect(hrefs).toEqual(images)
		for (const name of images) {
			expect(s.part(name)).not.toBe("")
			expect(s.part("META-INF/manifest.xml")).toContain(`"${name}"`)
		}
		await s.hide("A")
		await s.save()
		expect(matches(pagesOf(s)[0] ?? "", /<draw:image [^>]*xlink:href="([^"]*)"/gu)).toEqual(images)
	})
})

describe("a shape without a name", () => {
	it.each(["odp", "pptx"] as const)("is without one again when its new name is undone (%s)", async format => {
		const s = await start(
			format === "odp"
				? odpBytes({ body: page(text("A", 0).replace(' draw:name="A"', "")) })
				: buildPptx({ slides: [{ shapes: rect(2, "", 0) }] }),
			format
		)

		for (const saves of [false, true]) {
			await s.run({ family: "shape", kind: "setName", target: { slide: s.slide(), id: s.find("")?.id ?? 0 }, name: "Named" })
			if (saves) await s.save()
			await s.undo()
			expect(s.find("")).toBeDefined()
			if (saves) await s.save()
		}
	})
})

describe("effects of two shapes in one click, deleted in two saves", () => {
	const CLICK = (names: string[]): string =>
		`<anim:par smil:begin="next"><anim:par smil:begin="0s">${names.map(name => /<anim:par smil:begin="0s" smil:fill.*?<\/anim:par>/u.exec(effect(name))?.[0].replace("smil:fill", 'loext:own="1" smil:fill') ?? "").join("")}</anim:par></anim:par>`
	const BOTH = odpBytes({
		body: page(
			`${text("A", 0)}${text("B", 2)}${text("C", 4)}<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${CLICK(["A", "B"])}</anim:seq></anim:par>`
		)
	})

	it.each(["odp", "pptx"] as const)("both come back (%s)", async format => {
		for (const [first, second] of [
			["A", "B"],
			["B", "A"]
		] as const) {
			const s = await start(format === "odp" ? BOTH : PPTX, format)

			if (format === "pptx") {
				await s.animate("A")
				await s.animate("B")
				await s.save()
			}

			const before = outline(s.deck, s.slide())

			await s.remove(first)
			await s.save()
			await s.remove(second)
			await s.save()
			await s.undo()
			await s.undo()
			expect(outline(s.deck, s.slide())).toBe(before)
			await s.save()

			if (format === "odp") expect(matches(pagesOf(s)[0] ?? "", /(loext:own)="1"/gu)).toHaveLength(2)
		}
	})

	it("come back again after a redo", async () => {
		const s = await start(ODP, "odp")
		const before = outline(s.deck, s.slide())

		await s.remove("A")
		await s.save()
		for (let k = 0; k < 2; k++) {
			await s.undo()
			await s.redo()
		}
		await s.undo()
		expect(outline(s.deck, s.slide())).toBe(before)
		await s.save()
		pagesOf(s)
	})
})

describe("ODP shapes without a name or text", () => {
	const square = (id: string, x: number): string =>
		`<draw:custom-shape xml:id="${id}" draw:id="${id}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">` +
		`<draw:glue-point draw:id="${String(x + 3)}" svg:x="-1cm" svg:y="0cm"/><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" ` +
		'draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 Z N"/></draw:custom-shape>'
	const plain = (x: number): string => square("", x).replace(' xml:id="" draw:id=""', "")

	it.each([
		["with ids", square("a1", 1) + square("b1", 4) + square("c1", 7)],
		["without", plain(1) + plain(4) + plain(7)]
	])("keep their own elements when a slide change is undone past a save (%s)", async (_what, shapes) => {
		for (const gone of ["delete", "group"] as const)
			for (const changed of ["move", "alt"] as const) {
				const s = await start(odpBytes({ body: page(shapes) }), "odp")
				const slide = s.slide()
				const nodes = s.deck.nodes.get(slide)?.shapes ?? []
				const [a = 0, b = 0, c = 0] = nodes.map(shape => shape.id)
				const box = nodes[2]?.xfrm
				const { run } = s
				const glue = (): string[] => matches(pagesOf(s)[0] ?? "", /<draw:glue-point draw:id="(\d+)"/gu)

				if (changed === "alt") await run({ family: "shape", kind: "setAlt", target: { slide, id: c }, alt: { descr: "q" } })
				else if (box !== undefined)
					await run({ family: "shape", kind: "setXfrm", target: { slide, id: c }, xfrm: { ...box, x: box.x + 360000 } })

				await run(
					gone === "delete"
						? { family: "shape", kind: "delete", slide, shapes: [a] }
						: { family: "shape", kind: "group", slide, shapes: [a, b] }
				)
				await run({
					family: "design",
					kind: "setBackground",
					slides: [slide],
					background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "0000FF" } } }
				})
				await s.save()
				await s.undo()
				await s.save()
				expect(glue()).toEqual(gone === "delete" ? ["7", "10"] : ["4", "7", "10"])
				await s.undo()
				await s.undo()
				await s.save()
				expect(glue()).toEqual(["4", "7", "10"])
			}
	})
})

describe("an ODP connector put back from its markup", () => {
	const line =
		'<draw:connector draw:name="L" draw:type="line" draw:start-shape="iA" draw:start-glue-point="1" draw:end-shape="iB" draw:end-glue-point="3" svg:x1="2cm" svg:y1="2cm" svg:x2="6cm" svg:y2="2cm"/>'

	it("names no shape that is gone, nor does its copy", async () => {
		for (const first of [true, false]) {
			const s = await start(odpBytes({ body: page(text("A", 0) + text("B", 6) + line) }), "odp")

			if (first) await s.double("L")
			await s.remove("B")
			if (!first) await s.double("L")
			await s.save()
			// (A connector copied without its shapes is glued to none.)
			expect(matches(s.part("content.xml"), /draw:(?:start|end)-shape="([^"]*)"/gu)).toEqual(["iA"])
		}
	})

	it("is still glued to its shapes", async () => {
		for (const change of [(s: Session) => s.remove("L"), (s: Session) => s.hide("L")]) {
			const s = await start(odpBytes({ body: page(text("A", 0) + text("B", 6) + line) }), "odp")

			await change(s)
			await s.save()
			await s.undo()
			await s.save()
			expect(s.part("content.xml")).toMatch(/draw:start-shape="iA"/u)
			expect(s.part("content.xml")).toMatch(/draw:end-shape="iB"/u)
		}
	})
})

describe("a PowerPoint slide put back after its delete was saved", () => {
	it.each([
		["grouped", s => s.group("A", "B")],
		["ungrouped", s => s.ungroup("G")]
	] satisfies [string, Step][])("keeps the markup of shapes %s before", async (_what, change) => {
		const s = await start(PPTX, "pptx")

		await change(s)
		await s.removeSlide()
		await s.save()
		await s.undo()
		await s.save()
		expectMarks(s)
		await s.undo()
		await s.save()
		expectMarks(s)
	})
})

describe("a PowerPoint slide deleted and put back while a save uploads", () => {
	it.each([
		["grouped", s => s.group("A", "B")],
		["ungrouped", s => s.ungroup("G")]
	] satisfies [string, Step][])("keeps the markup of shapes %s in that save", async (_what, change) => {
		for (const copied of [false, true]) {
			const s = await start(PPTX, "pptx")

			await change(s)
			await s.savedWhile(async () => {
				if (copied) await s.copy()
				await s.removeSlide()
				await s.undo()
			})
			await s.hide("GA")
			await s.save()
			expectMarks(s)
		}
	})
})

describe("a PowerPoint slide without a background of its own", () => {
	it.each([
		["a shape is deleted", s => s.remove("A")],
		["shapes are grouped", s => s.group("A", "B")]
	] satisfies [string, Step][])("takes one in the save in which %s", async (_what, change) => {
		for (const first of [true, false]) {
			const s = await start(PPTX, "pptx")

			if (first) await s.background()
			await change(s)
			if (!first) await s.background()
			await s.save()
			expect(s.part("ppt/slides/slide1.xml").split("<p:bg>")).toHaveLength(2)
			await s.undo()
			await s.undo()
			await s.save()
			expect(s.part("ppt/slides/slide1.xml")).not.toContain("<p:bg>")
			expectMarks(s)
		}
	})
})

// Every relationship id a slide's markup names is one of its relationships, to a part the package has.
function expectRelated(s: Session): void {
	for (const ref of s.deck.slides) {
		const part = s.deck.nodes.get(ref)?.part.slice(1) ?? ""
		const rels = s.part(part.replace("slides/", "slides/_rels/") + ".rels")

		for (const id of matches(s.part(part), / r:(?:embed|link|id)="([^"]*)"/gu)) {
			const target = new RegExp(`Id="${id}"[^>]*Target="\\.\\./([^"]*)"`, "u").exec(rels)?.[1]

			expect(target).toBeDefined()
			expect(s.part(`ppt/${target ?? ""}`)).not.toBe("")
		}
	}
}

describe("a PowerPoint slide with a background of its own", () => {
	const BACKGROUNDS = {
		"a colour": '<p:bg bwMode="gray"><p:bgPr><a:solidFill><a:srgbClr val="123456"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>',
		"a picture":
			'<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId8"><a:extLst><a:ext uri="{BLIP}"/></a:extLst></a:blip><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>',
		"a theme style": '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg2"/></p:bgRef></p:bg>'
	}

	it.each(
		Object.entries(BACKGROUNDS).flatMap(([what, markup]) =>
			(
				[
					["", [s => s.background(), s => s.save(), s => s.undo()]],
					[" (undone while the save uploads)", [s => s.background(), s => s.savedWhile(s.undo)]],
					[" (a shape deleted after)", [s => s.background(), s => s.save(), s => s.undo(), s => s.remove("A")]],
					[" (a shape deleted with it)", [s => s.background(), s => s.remove("A"), s => s.save(), s => s.undo(), s => s.undo()]],
					[" (a copy's)", [s => s.copy(), async s => s.use(1), s => s.background(), s => s.save(), s => s.undo()]],
					[" (copied after)", [s => s.background(), s => s.save(), s => s.undo(), s => s.copy()]],
					[
						" (the slide deleted since)",
						[s => s.background(), s => s.save(), s => s.removeSlide(), s => s.save(), s => s.undo(), s => s.undo()]
					]
				] satisfies [string, Step[]][]
			).map(([when, steps]) => [what + when, markup, steps] as const)
		)
	)("gets it back when another is undone: %s", async (_what, markup, steps) => {
		const s = await start(
			buildPptx({
				slides: [
					{
						shapes: `<p:cSld>${markup}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${rect(2, "A", 0)}${rect(3, "B", 2000000)}</p:spTree></p:cSld>`,
						rels: [["rId8", "image", "../media/image1.png"]]
					},
					{ shapes: rect(2, "Z", 0) }
				],
				parts: { "ppt/media/image1.png": { data: png(8, 8) } },
				defaults: '<Default Extension="png" ContentType="image/png"/>'
			}),
			"pptx"
		)

		for (const step of steps) await step(s)
		await s.save()

		const slide = (): string => s.part(s.deck.nodes.get(s.deck.slides.at(-2) as SlideRef)?.part.slice(1) ?? "")

		expect(slide()).toContain(`<p:cSld>${markup}<p:spTree>`)
		expectRelated(s)
		await s.hide("B")
		await s.save()
		expect(slide()).toContain(`<p:cSld>${markup}<p:spTree>`)
		expectRelated(s)
	})
})

describe("a PowerPoint slide whose picture was deleted and put back", () => {
	it("still relates it when the slide's own delete is undone", async () => {
		const s = await start(PPTX, "pptx")

		await s.remove("GP")
		await s.savedWhile(s.undo)
		await s.background()
		await s.save()
		await s.removeSlide()
		await s.save()
		await s.undo()
		await s.save()
		expectMarks(s)
		expectRelated(s)
	})
})

describe("a PowerPoint shape with a compatibility version of itself", () => {
	it("comes back with it when its delete is undone", async () => {
		const wrapper = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><mc:Choice Requires="p14">${rect(4, "W", 0)}</mc:Choice><mc:Fallback>${rect(4, "Old", 0)}</mc:Fallback></mc:AlternateContent>`

		for (const saves of [false, true]) {
			const s = await start(buildPptx({ slides: [{ shapes: rect(2, "A", 0) + wrapper + rect(3, "B", 100) }] }), "pptx")

			await s.remove("W")
			if (saves) await s.save()
			else await s.hide("B")
			await s.undo()
			await s.hide("A")
			await s.save()
			if (saves) expect(s.part("ppt/slides/slide1.xml")).toContain(wrapper)
		}
	})
})

describe("a PowerPoint shape on a slide copied since the last save", () => {
	it("is duplicated with its markup", async () => {
		const s = await start(PPTX, "pptx")

		await s.copy()
		s.use(1)
		for (const name of ["A", "GP"]) await s.double(name)
		await s.save()
		expectMarks(s)
		expect(s.part(s.deck.nodes.get(s.slide())?.part.slice(1) ?? "").split('uri="{MGP}"')).toHaveLength(3)
		expectRelated(s)
	})
})

describe("a PowerPoint picture pasted on a slide copied since the last save", () => {
	it.each([
		["one the file has", false],
		["one inserted since", true]
	])("is related there (%s)", async (_what, inserted) => {
		for (const saves of [false, true]) {
			const s = await start(PPTX, "pptx")

			if (inserted)
				await s.run({
					family: "picture",
					kind: "insert",
					slide: s.slide(),
					shape: {
						id: 0,
						name: "New",
						kind: "pic",
						hidden: false,
						xfrm: { x: 0, y: 0, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false }
					},
					image: { bytes: png(20, 10), contentType: "image/png", width: 20, height: 10 }
				})
			if (saves) {
				await s.hide("B")
				await s.save()
			}

			const held = await s.take(inserted ? "New" : "GP")

			for (const from of [1, 0]) {
				s.use(from)
				await s.copy()
				s.use(from + 1)
				await s.put(held)
			}

			await s.save()
			expectRelated(s)
			for (const step of [s.undo, s.redo]) {
				await step()
				await s.save()
				expectRelated(s)
			}
		}
	})

	it.each(["G", "new"])("keeps the compatibility versions of a copied group's members (%s)", async name => {
		for (const pastes of [false, true]) {
			const s = await start(PPTX, "pptx")

			if (name === "new") await s.group("GM", "GA")
			if (pastes) await s.put(await s.take(name))
			else await s.double(name)

			const markup = (): string => s.part("ppt/slides/slide1.xml")

			for (const step of [undefined, s.undo, s.redo]) {
				await step?.()
				await s.save()

				const count = step === s.undo ? 1 : 2

				expect(matches(markup(), /(<mc:AlternateContent)/gu)).toHaveLength(count)
				// Both branches of each hold the same id, no other shape's.
				expect(new Set(matches(markup(), /<p:cNvPr id="(\d+)" name="GM"/gu)).size).toBe(count)
				expect(matches(markup(), /uri="(\{MGM\})"/gu)).toHaveLength(2 * count)
				expectRelated(s)
			}
		}
	})

	it("keeps what only the markup of a group's members holds, grouped since or not", async () => {
		for (const saves of [false, true]) {
			const s = await start(PPTX, "pptx")

			await s.group("GA", "GP")
			if (saves) await s.save()

			const held = await s.take("new")

			s.use(1)
			await s.put(held)
			await s.save()
			expectMarks(s)
			expectRelated(s)
		}
	})

	// One read from held markup (put back after a save), the other from the slide's part.
	it("keeps what only the markup of a group's members holds, one put back since", async () => {
		const s = await start(PPTX, "pptx")

		await s.remove("A")
		await s.save()
		await s.undo()
		await s.group("A", "B")

		const held = await s.take("new")

		s.use(1)
		await s.put(held)
		await s.save()
		expectMarks(s)
		expectRelated(s)
	})
})

describe("a PowerPoint slide's copy made again after its save", () => {
	it("is written with its source's markup and pictures", async () => {
		const s = await start(PPTX, "pptx")

		await s.copy()
		await s.save()
		await s.undo()
		await s.redo()
		s.use(1)
		await s.hide("A")
		await s.save()
		expectMarks(s)
		expectRelated(s)
		await s.undo()
		await s.undo()
		await s.redo()
		await s.remove("B")
		await s.save()
		expectMarks(s)
		expectRelated(s)
	})

	it("has back what its save no longer held", async () => {
		const s = await start(PPTX, "pptx")

		await s.copy()
		s.use(1)
		await s.remove("G")
		await s.save()
		await s.undo()
		await s.undo()
		await s.redo()
		s.use(0)
		await s.hide("A")
		await s.save()
		expectMarks(s)
		expectRelated(s)
		s.use(1)
		await s.hide("B")
		await s.save()
		expectMarks(s)
		expectRelated(s)
	})
})

describe("a PowerPoint picture cut, and pasted once the cut is saved", () => {
	it.each([
		["the same slide", 0],
		["another slide", 1]
	] as const)("is saved on %s, and where it was when all is undone", async (_what, to) => {
		const s = await start(
			buildPptx({
				slides: [
					{ shapes: rect(2, "A", 0) + picture(3, "P", 2000000), rels: [["rId9", "image", "../media/image7.png"]] },
					{ shapes: rect(2, "B", 0) }
				],
				parts: { "ppt/media/image7.png": { data: png(9, 4) } },
				defaults: '<Default Extension="png" ContentType="image/png"/>'
			}),
			"pptx"
		)
		const shown = (slide: number): (Uint8Array | undefined)[] => {
			const name = `ppt/slides/slide${String(slide + 1)}.xml`
			const rels = s.part(name.replace("slides/", "slides/_rels/") + ".rels")

			return matches(s.part(name), / r:embed="([^"]*)"/gu).map(id => {
				const target = matches(rels, new RegExp(`Id="${id}"[^>]*/image"[^>]*Target="\\.\\./([^"]*)"`, "gu"))[0]

				return s.bytes(`ppt/${target ?? ""}`)
			})
		}
		const cut = await s.take("P")

		await s.remove("P")
		await s.save()
		expect(shown(0)).toEqual([])
		s.use(to)
		await s.put(cut)
		await s.save()
		expect(shown(to)).toEqual([png(9, 4)])
		await s.put(cut)
		await s.save()
		expect(shown(to)).toEqual([png(9, 4), png(9, 4)])
		await s.undo()
		await s.undo()
		await s.save()
		expect(shown(to)).toEqual([])
		await s.redo()
		await s.save()
		expect(shown(to)).toEqual([png(9, 4)])
		await s.undo()
		await s.undo()
		await s.save()
		expect(shown(0)).toEqual([png(9, 4)])
	})
})

describe("a PowerPoint picture two slides showed", () => {
	it("is related again when the deletes of the picture and of the other slide are undone", async () => {
		const s = await start(PPTX, "pptx")

		await s.copy()
		for (const name of ["GP", "HP"]) await s.remove(name)
		await s.save()
		s.use(1)
		await s.removeSlide()
		await s.save()
		for (let n = 0; n < 4; n++) await s.undo()
		await s.save()
		expectMarks(s)
		expectRelated(s)
	})
})

describe("a PowerPoint picture and transition sound a save let go of", () => {
	it("are related again after the undo, whatever was edited in between", async () => {
		const sound = '<p:transition><p:fade/><p:sndAc><p:stSnd><p:snd r:embed="rId7" name="a.wav"/></p:stSnd></p:sndAc></p:transition>'
		const s = await start(
			buildPptx({
				slides: [
					{
						shapes: rect(2, "A", 0) + picture(3, "P", 100),
						after: sound,
						rels: [
							["rId7", "audio", "../media/audio1.wav"],
							["rId9", "image", "../media/image1.png"]
						]
					}
				],
				parts: { "ppt/media/image1.png": { data: png(8, 8) }, "ppt/media/audio1.wav": { data: new Uint8Array(64) } },
				defaults: '<Default Extension="png" ContentType="image/png"/><Default Extension="wav" ContentType="audio/wav"/>'
			}),
			"pptx"
		)

		await s.fade()
		await s.remove("P")
		await s.save()
		await s.undo()
		await s.undo()
		await s.hide("A")
		await s.save()
		expect(s.part("ppt/slides/slide1.xml")).toContain(sound)
		expectRelated(s)
	})
})

describe("a group's own effects", () => {
	it.each(["odp", "pptx"] as const)("go when it is ungrouped and come back with it (%s)", async format => {
		const s = await start(format === "odp" ? ODP : PPTX, format)
		const before = outline(s.deck, s.deck.slides[0])

		await s.animate("GA")
		await s.animate("G")

		const both = outline(s.deck, s.deck.slides[0])

		expect(both).toContain("G/GA,G")
		await s.ungroup("G")
		expect(outline(s.deck, s.deck.slides[0])).toBe(`${before.replaceAll("G/", "").replace(",G,", ",")}${format === "odp" ? "," : ""}GA`)
		await s.save()
		await s.undo()
		expect(outline(s.deck, s.deck.slides[0])).toBe(both)
		await s.save()
	})
})

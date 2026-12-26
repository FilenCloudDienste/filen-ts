import { describe, expect, it } from "vitest"
import { findShape } from "../core/presentation/edit/changes"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Paragraph, ShapeNode, SlideRef, TextBody } from "../core/presentation/model"
import { bytesSource } from "../core/opc/index"
import { flattenOdp, unflattenOdp } from "../core/odp/flat"
import { openOdp } from "../core/odp/read/document"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf } from "./pptxWriteFixtures"

// Groups whose members a session groups, ungroups, deletes or reorders: each save writes the groups the slide holds,
// and later edits, undos and saves go on from it, each shape written from its own markup (its text:p's xml:id).

const TYPE = "application/vnd.oasis.opendocument."
const box = (name: string, x: number, content: string): string =>
	`<draw:frame draw:name="${name}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">${content}</draw:frame>`
const text = (name: string, x: number): string => box(name, x, `<draw:text-box><text:p xml:id="p${name}">${name}</text:p></draw:text-box>`)
const object = (name: string, x: number, n: number): string => box(name, x, `<draw:object xlink:href="./Object ${String(n)}"/>`)
const entry = (n: number, kind: string): string =>
	`<manifest:file-entry manifest:full-path="Object ${String(n)}/" manifest:media-type="${TYPE}${kind}"/>`
const data = (n: number, xml: string) => ({
	name: `Object ${String(n)}/content.xml`,
	data: new TextEncoder().encode(xml),
	mediaType: "text/xml"
})
const FORMULA = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>x</mi><mo>=</mo><mn>1</mn></mrow></math>'
const CHART =
	'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"/></office:chart></office:body></office:document-content>'

// A, F (an equation), C (a chart), B, and G holding GA, GC (a chart), GB and H, which holds HA and HB.
const DECK = odpBytes({
	body: page(
		`${text("A", 0)}${object("F", 2, 1)}${object("C", 4, 2)}${text("B", 6)}<draw:g draw:name="G">${text("GA", 8)}${object("GC", 10, 3)}${text("GB", 12)}<draw:g draw:name="H">${text("HA", 14)}${text("HB", 16)}</draw:g></draw:g>`
	),
	extra: [data(1, FORMULA), data(2, CHART), data(3, CHART)],
	manifestEntries: `${entry(1, "formula")}${entry(2, "chart")}${entry(3, "chart")}`
})
const G = "G{GA,GC,GB,H{HA,HB}}"
const TEXTS = ["A", "B", "GA", "GB", "HA", "HB"]

const outline = (shapes: readonly ShapeNode[]): string =>
	shapes
		.map(
			shape =>
				`${shape.hidden ? "-" : ""}${shape.name.startsWith("Group ") ? "" : shape.name}${shape.children === undefined ? "" : `{${outline(shape.children)}}`}`
		)
		.join(",")

async function start(flat = false, deck = DECK) {
	const d = await driveSession(flat ? await flattenOdp(deck) : deck)
	const slide = d.session.deck.slides[0] as SlideRef
	const shapes = (): readonly ShapeNode[] => d.session.deck.nodes.get(slide)?.shapes ?? []

	await odpParts(d.session.deck)?.slide(slide)

	const find = (name: string, among: readonly ShapeNode[] = shapes()): ShapeNode | undefined => {
		for (const shape of among) {
			const found = shape.name === name ? shape : find(name, shape.children ?? [])

			if (found !== undefined) return found
		}

		return undefined
	}
	const id = (name: string): number => find(name)?.id ?? 0
	const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })

	// What the last save wrote (packaged).
	let written = new Uint8Array()
	let first = ""
	const saved = async (at: number): Promise<string> => {
		const opened = await openOdp(bytesSource(written))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		return outline((await opened.parts.slide(opened.deck.slides[at] as SlideRef)).shapes)
	}

	return {
		slide,
		deck: d.session.deck,
		find,
		run,
		undo: d.undo,
		redo: d.redo,
		group: (names: readonly string[], name: string) =>
			run({ family: "shape", kind: "group", slide, shapes: names.map(id), name: `Group ${name}` }),
		ungroup: (name: string) => run({ family: "shape", kind: "ungroup", slide, group: id(name) }),
		remove: (name: string) => run({ family: "shape", kind: "delete", slide, shapes: [id(name)] }),
		hide: (name: string, hidden = true) => run({ family: "shape", kind: "setHidden", slide, shapes: [id(name)], hidden }),
		front: (name: string) => run({ family: "shape", kind: "zOrder", slide, shapes: [id(name)], to: "front" }),
		// The first page the save writes, as it reads back; `texts`: the text boxes it holds, each its source's.
		save: async (texts: readonly string[] = TEXTS): Promise<string> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			written = new Uint8Array(flat ? await unflattenOdp(bytes as Uint8Array) : (bytes as Uint8Array))

			const read = await saved(0)

			expect(read).toBe(outline(shapes()))

			const content = new TextDecoder().decode((await partsOf(written)).get("content.xml"))
			first = /<draw:page .*?<\/draw:page>/su.exec(content)?.[0] ?? ""

			expect([...first.matchAll(/xml:id="p([A-Z]+)"/gu)].map(match => match[1] ?? "").sort()).toEqual([...texts].sort())

			return read
		},
		// A page of the last save, as it reads back.
		saved,
		// The first page of the last save.
		markup: (): string => first,
		savedWhile: (change: () => Promise<unknown>) => savedWhile(d, change)
	}
}

// A save whose upload is held open while `change` runs, then landed.
async function savedWhile(d: Awaited<ReturnType<typeof driveSession>>, change: () => Promise<unknown>): Promise<void> {
	const release = d.drive.hold()
	const begun = d.begin()

	await change()
	release()

	const save = await begun

	expect(save.result).toMatchObject({ kind: "written" })
	await save.commit()
}

describe("ODP groups of a session", () => {
	for (const flat of [false, true])
		it.each([
			["an equation", "F", `{{A,F},B},C,${G}`, `{{A,F},-B},C,${G}`, `A,F,C,B,${G}`],
			["a chart", "C", `{{A,C},B},F,${G}`, `{{A,C},-B},F,${G}`, `A,F,C,B,${G}`],
			["a group with a chart", "G", `{{A,${G}},B},F,C`, `{{A,${G}},-B},F,C`, `A,F,C,B,${G}`]
		])(`save on with %s in a new group inside another${flat ? ", flat" : ""}`, async (_what, member, nested, hidden, before) => {
			const s = await start(flat)

			await s.group(["A", member], "inner")
			await s.group(["Group inner", "B"], "outer")
			expect(await s.save()).toBe(nested)
			await s.hide("B")
			expect(await s.save()).toBe(hidden)
			for (let k = 0; k < 3; k++) await s.undo()
			expect(await s.save()).toBe(before)
		})

	it.each([
		["ungrouped", "ungroup"],
		["deleted", "remove"],
		["moved to the front", "front"]
	] as const)(
		"come back whole, each member from its own markup, when one %s before a save is put back after it",
		async (_what, change) => {
			for (const nested of [false, true]) {
				const s = await start()
				const top = nested ? "Group outer" : "Group inner"
				const grouped = nested ? `{{A,C},B},F,${G}` : `{A,C},F,B,${G}`

				await s.group(["A", "C"], "inner")
				if (nested) await s.group(["Group inner", "B"], "outer")
				await s[change](top)
				await s.save(change === "remove" ? TEXTS.filter(name => name !== "A" && !(nested && name === "B")) : TEXTS)
				await s.undo()
				expect(await s.save()).toBe(grouped)
				await s.hide(top)
				expect(await s.save()).toBe(`-${grouped}`)
			}
		}
	)
})

describe("the members of an ODP group of the file", () => {
	it.each([
		["deleted", async s => s.remove("GA"), "G{GC,GB,H{HA,HB}}", ["GA"]],
		["deleted in a group inside it", async s => s.remove("HA"), "G{GA,GC,GB,H{HB}}", ["HA"]],
		["moved to the front", async s => s.front("GA"), "G{GC,GB,H{HA,HB},GA}", []],
		["ungrouped", async s => s.ungroup("H"), "G{GA,GC,GB,HA,HB}", []],
		["grouped", async s => s.group(["GA", "GC"], "new"), "G{{GA,GC},GB,H{HA,HB}}", []]
	] satisfies [string, (s: Awaited<ReturnType<typeof start>>) => Promise<void>, string, string[]][])(
		"are saved %s, and as they were once that is undone",
		async (_what, change, changed, gone) => {
			const s = await start()

			await change(s)
			expect(await s.save(TEXTS.filter(name => !gone.includes(name)))).toBe(`A,F,C,B,${changed}`)
			await s.hide("GB")
			expect(await s.save(TEXTS.filter(name => !gone.includes(name)))).toBe(`A,F,C,B,${changed.replace("GB", "-GB")}`)
			await s.undo()
			await s.undo()
			expect(await s.save()).toBe(`A,F,C,B,${G}`)
		}
	)

	it.each([
		["ungrouped", async s => s.ungroup("H"), "G{GA,GC,GB,HA,HB}"],
		["grouped", async s => s.group(["GA", "GC"], "new"), "G{{GA,GC},GB,H{HA,HB}}"]
	] satisfies [string, (s: Awaited<ReturnType<typeof start>>) => Promise<void>, string][])(
		"stay %s when the group is deleted, saved and put back",
		async (_what, change, changed) => {
			const s = await start()

			await change(s)
			await s.remove("G")
			await s.save(["A", "B"])
			await s.undo()
			expect(await s.save()).toBe(`A,F,C,B,${changed}`)
			await s.hide("A")
			expect(await s.save()).toBe(`-A,F,C,B,${changed}`)
		}
	)
})

describe("an ODP slide edited while a save of it uploads", () => {
	const nested = "{{A,F},C}"

	it.each([
		["the delete of a text box", async s => s.remove("A"), ""],
		["the delete of a chart", async s => s.remove("C"), ""],
		["the delete of a group", async s => s.remove("G"), ""],
		["the delete of a member", async s => s.remove("GA"), ""],
		["a reorder", async s => s.front("A"), ""],
		["a reorder of members", async s => s.front("GA"), ""],
		["a group", async s => s.group(["A", "F"], "new"), ""],
		["a group of members", async s => s.group(["GA", "GC"], "new"), ""],
		["an ungroup", async s => s.ungroup("G"), ""],
		["an ungroup of a member", async s => s.ungroup("H"), ""],
		[
			"the ungroup of a group the session made",
			async s => {
				await s.group(["A", "F"], "inner")
				await s.group(["Group inner", "C"], "outer")
				await s.save()
				await s.ungroup("Group outer")
			},
			nested
		]
	] satisfies [string, (s: Awaited<ReturnType<typeof start>>) => Promise<void>, string][])(
		"saves on when %s is undone meanwhile, each shape from its own markup",
		async (_what, change, groups) => {
			for (const flat of [false, true]) {
				const s = await start(flat)
				const before = groups === "" ? `A,F,C,B,${G}` : `${groups},B,${G}`

				await change(s)
				await s.savedWhile(s.undo)
				expect(s.find("C")?.frame).toMatchObject({ part: "/Object 2/chart.xml" })
				expect(s.find("GC")?.frame).toMatchObject({ part: "/Object 3/chart.xml" })
				expect(await s.save()).toBe(before)
				await s.hide("GB")
				expect(await s.save()).toBe(before.replace("GB", "-GB"))
				await s.redo()
				await s.undo()
				await s.hide("B")
				await s.save()
			}
		}
	)

	it("writes a page of animated shapes as it was, and an effect by the id its shape has", async () => {
		const shape = (name: string, x: number): string => text(name, x).replace("<draw:frame", `<draw:frame xml:id="i${name}"`)
		const effect = (name: string): string =>
			`<anim:par smil:begin="next"><anim:par smil:begin="0s"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear"><anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="i${name}" smil:attributeName="visibility" smil:to="visible"/></anim:par></anim:par></anim:par>`
		const markup = page(
			`${shape("A", 0)}${shape("B", 3)}<draw:g draw:name="G">${shape("GA", 6)}${shape("GB", 9)}</draw:g><anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${["B", "A", "GA"].map(effect).join("")}</anim:seq></anim:par>`
		)
		const deck = odpBytes({ body: markup })

		const all = ["A", "B", "GA", "GB"]

		for (const [change, left] of [
			[async s => s.remove("A"), ["B", "GA", "GB"]],
			[async s => s.remove("G"), ["A", "B"]],
			[async s => s.front("A"), all],
			[async s => s.group(["A", "B"], "new"), all],
			[async s => s.ungroup("G"), all]
		] satisfies [(s: Awaited<ReturnType<typeof start>>) => Promise<void>, string[]][])
			for (const meanwhile of [true, false]) {
				const s = await start(false, deck)

				await change(s)
				if (meanwhile) await s.savedWhile(s.undo)
				else {
					await s.save(left)
					await s.undo()
				}

				await s.save(all)
				expect(s.markup()).toBe(markup)
			}
	})

	it("keeps the charts of a group whose members are reordered meanwhile", async () => {
		const deck = odpBytes({
			body: page(`${text("A", 0)}<draw:g draw:name="G">${object("", 4, 2)}${object("", 8, 3)}</draw:g>`),
			extra: [data(2, CHART), data(3, CHART)],
			manifestEntries: `${entry(2, "chart")}${entry(3, "chart")}`
		})
		const s = await start(false, deck)
		const charts = (): (string | undefined)[] =>
			(s.find("G")?.children ?? []).map(({ frame }) => (frame?.kind === "chart" ? frame.part : undefined))
		const first = s.find("G")?.children?.[0]?.id ?? 0

		await s.hide("A")
		await s.savedWhile(() => s.run({ family: "shape", kind: "zOrder", slide: s.slide, shapes: [first], to: "front" }))
		expect(charts()).toEqual(["/Object 3/chart.xml", "/Object 2/chart.xml"])
		await s.save(["A"])
		await s.undo()
		expect(charts()).toEqual(["/Object 2/chart.xml", "/Object 3/chart.xml"])
		await s.save(["A"])
	})

	it("keeps text typed and paragraphs put back meanwhile", async () => {
		const deck = odpBytes({
			body: page(
				box(
					"T",
					0,
					'<draw:text-box><text:p xml:id="pA">one</text:p><text:p xml:id="pB">two</text:p><text:p xml:id="pC">three</text:p></draw:text-box>'
				)
			)
		})
		const type = async (s: Awaited<ReturnType<typeof start>>, change: (all: readonly Paragraph[]) => Paragraph[]): Promise<void> => {
			const shape = s.find("T") as ShapeNode
			const body = shape.text as TextBody

			await s.run({
				family: "text",
				kind: "setText",
				target: { slide: s.slide, id: shape.id },
				body: { ...body, paragraphs: change(body.paragraphs) }
			})
		}
		const words = (s: Awaited<ReturnType<typeof start>>): string[] =>
			(s.find("T")?.text?.paragraphs ?? []).map(({ runs }) => runs.map(run => ("text" in run ? run.text : "")).join(""))
		const added: Paragraph = { pPr: {}, runs: [{ kind: "r", text: "new", rPr: {} }] }

		// Without the first paragraph, which the undo puts back.
		const undone = await start(false, deck)

		await type(undone, all => all.slice(1))
		await undone.savedWhile(undone.undo)
		await undone.hide("T")
		await undone.save(["A", "B", "C"])
		expect(words(undone)).toEqual(["one", "two", "three"])

		// More typed on what the save wrote.
		const typed = await start(false, deck)

		await type(typed, all => all.slice(1))
		await typed.savedWhile(() => type(typed, all => [added, ...all]))
		await typed.save(["B", "C"])
		expect(words(typed)).toEqual(["new", "two", "three"])
	})
})

describe("a page copied with members of a group edited since the last save", () => {
	it.each([
		["hidden", async s => s.hide("GA"), "G{-GA,GC,GB,H{HA,HB}}"],
		["hidden in a group inside it", async s => s.hide("HA"), "G{GA,GC,GB,H{-HA,HB}}"],
		["moved to the front", async s => s.front("GA"), "G{GC,GB,H{HA,HB},GA}"],
		[
			"given a click action",
			async s =>
				s.run({
					family: "shape",
					kind: "setAction",
					target: { slide: s.slide, id: s.find("GA")?.id ?? 0 },
					trigger: "click",
					action: { kind: "url", href: "https://example.com/" }
				}),
			G
		]
	] satisfies [string, (s: Awaited<ReturnType<typeof start>>) => Promise<void>, string][])(
		"keeps the copy's group editable (%s)",
		async (_what, change, changed) => {
			const s = await start()

			await change(s)
			await s.run({ family: "slide", kind: "duplicate", slide: s.slide })

			const copy = s.deck.slides[1] as SlideRef
			const shapes = (): readonly ShapeNode[] => s.deck.nodes.get(copy)?.shapes ?? []
			const id = (name: string): number => s.find(name, shapes())?.id ?? 0

			await s.run({ family: "shape", kind: "setHidden", slide: copy, shapes: [id("A")], hidden: true })
			expect(outline(shapes())).toBe(`-A,F,C,B,${changed}`)
			expect(s.find("G", shapes())?.lock).toBeUndefined()
			await s.save()
			await s.run({ family: "shape", kind: "ungroup", slide: copy, group: id("G") })
			expect(await s.save()).toBe(`A,F,C,B,${changed}`)
			expect(await s.saved(1)).toBe(`-A,F,C,B,${changed.slice(2, -1)}`)
		}
	)

	it("locks on the copy what the proof locked on its source", async () => {
		const s = await start(
			false,
			odpBytes({
				body: page(
					`${text("A", 0)}<draw:g draw:name="G"><draw:frame draw:name="S" svg:width="4cm" svg:height="2cm" draw:transform="skewX (0.3) translate (2cm 2cm)"><draw:text-box><text:p>S</text:p></draw:text-box></draw:frame></draw:g>`
				)
			})
		)

		await s.run({ family: "slide", kind: "duplicate", slide: s.slide })

		const shapes = s.deck.nodes.get(s.deck.slides[1] as SlideRef)?.shapes ?? []

		await s.run({
			family: "shape",
			kind: "setHidden",
			slide: s.deck.slides[1] as SlideRef,
			shapes: [s.find("A", shapes)?.id ?? 0],
			hidden: true
		})
		expect(shapes.map(shape => shape.lock)).toEqual([undefined, "proofFailed"])
	})
})

describe("a chart an undo put back after a save let it go", () => {
	it.each(["C", "GC"])("is copied with its page (%s)", async name => {
		const s = await start()

		expect(s.find(name)?.frame?.kind).toBe("chart")
		await s.remove(name)
		await s.save()
		await s.undo()
		await s.run({ family: "slide", kind: "duplicate", slide: s.slide })
		expect(await s.save()).toBe(`A,F,C,B,${G}`)
		await s.hide("A")
		expect(await s.save()).toBe(`-A,F,C,B,${G}`)
	})
})

const rect = (id: number, name: string, x: number): string =>
	sp(id, name, undefined, `${xfrm(x, 0, 1000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, body(para(name)))
const pptxGroup = (id: number, name: string, x: number, cx: number, members: string): string => {
	const extent = `<a:off x="${String(x)}" y="0"/><a:ext cx="${String(cx)}" cy="1000000"/><a:chOff x="${String(x)}" y="0"/><a:chExt cx="${String(cx)}" cy="1000000"/>`

	return `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>${extent}</a:xfrm></p:grpSpPr>${members}</p:grpSp>`
}

describe("a PowerPoint group of a session inside another", () => {
	it("comes back whole, deleted before a save and put back after it", async () => {
		const d = await driveSession(
			buildPptx({
				slides: [
					{
						shapes:
							rect(2, "A", 0) +
							rect(3, "B", 2000000) +
							rect(4, "C", 4000000) +
							pptxGroup(6, "G", 0, 9000000, rect(7, "D", 6000000) + rect(8, "E", 8000000))
					}
				]
			}),
			"pptx"
		)
		const slide = d.session.deck.slides[0] as SlideRef
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
		const save = async (): Promise<void> => expect((await d.save()).result).toMatchObject({ kind: "written" })

		await run({ family: "shape", kind: "group", slide, shapes: [2, 3], id: 50, name: "Group inner" })
		await run({ family: "shape", kind: "group", slide, shapes: [50, 4], id: 60, name: "Group outer" })
		await run({ family: "shape", kind: "delete", slide, shapes: [60] })
		await save()
		await d.undo()
		await save()
		await run({ family: "shape", kind: "setHidden", slide, shapes: [60], hidden: true })
		await save()
		expect(outline(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe("-{{A,B},C},G{D,E}")
	})

	it("is duplicated with members of its own, not painted with the ones copied", async () => {
		const d = await driveSession(buildPptx({ slides: [{ shapes: rect(2, "A", 0) + rect(3, "B", 2000000) }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
		const save = async (): Promise<Uint8Array> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			return bytes as Uint8Array
		}

		await run({ family: "shape", kind: "group", slide, shapes: [2, 3], id: 50, name: "Group" })
		await run({ family: "shape", kind: "duplicate", slide, shapes: [50], dx: 0, dy: 2000000 })
		await save()
		await run({
			family: "shape",
			kind: "setProps",
			target: { slide, id: 2 },
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
		})
		await save()

		const copy = d.session.deck.nodes.get(slide)?.shapes[1]

		await run({ family: "shape", kind: "setHidden", slide, shapes: [copy?.children?.[0]?.id ?? 0], hidden: true })

		const xml = new TextDecoder().decode((await partsOf(await save())).get("ppt/slides/slide1.xml"))

		expect(xml.match(/name="A"/gu)).toHaveLength(2)
		expect(xml.match(/00FF00/gu)).toHaveLength(1)
	})
})

describe("a PowerPoint group holding shapes an undo puts back", () => {
	// D at 0, E at 3000000 and H, which holds HA and HB, up to 9000000.
	const DECK_G = buildPptx({
		slides: [
			{
				shapes: pptxGroup(
					6,
					"G",
					0,
					9000000,
					rect(7, "D", 0) +
						rect(8, "E", 3000000) +
						pptxGroup(9, "H", 6000000, 3000000, rect(10, "HA", 6000000) + rect(11, "HB", 8000000))
				)
			}
		]
	})

	it.each([
		["ungrouped", { kind: "ungroup", group: 9 }],
		["grouped", { kind: "group", shapes: [7, 8] }],
		["reordered", { kind: "zOrder", shapes: [7], to: "front" }],
		["deleted", { kind: "delete", shapes: [9] }],
		["given alt text", { kind: "setAlt", target: { id: 7 }, alt: { descr: "d" } }]
	])("keeps its box when members are %s and that is undone", async (_what, change) => {
		const d = await driveSession(DECK_G, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const op = {
			family: "shape",
			...change,
			...("target" in change ? { target: { ...change.target, slide } } : { slide })
		} as unknown as DeckOp

		expect(await d.command(op)).toMatchObject({ ok: true })
		await d.undo()

		const g = d.session.deck.nodes.get(slide)?.shapes[0]

		expect(outline(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe("G{D,E,H{HA,HB}}")
		expect(g?.xfrm).toMatchObject({ x: 0, y: 0, cx: 9000000, cy: 1000000, chX: 0, chY: 0, chCx: 9000000, chCy: 1000000 })
		expect(await d.redo()).toMatchObject({ ok: true })
		await d.undo()
		expect(d.session.deck.nodes.get(slide)?.shapes[0]?.xfrm).toEqual(g?.xfrm)
	})
})

describe("a PowerPoint group whose own markup changed", () => {
	const DECK_M = buildPptx({
		slides: [
			{
				shapes: pptxGroup(
					6,
					"G",
					0,
					9000000,
					rect(7, "D", 0) + pptxGroup(9, "H", 3000000, 6000000, rect(10, "HA", 3000000) + rect(11, "HB", 8000000))
				)
			}
		]
	})
	const box = { x: 3100000, y: 0, cx: 1000000, cy: 1000000, rot: 0, flipH: true, flipV: false }

	// `alt`: the groups given alt text (their p:cNvPr), before or after their members change.
	it.each([
		["the group", [6]],
		["a group inside it", [9]],
		["both", [9, 6]]
	])("is written once with the members that changed too (%s)", async (_what, alt) => {
		for (const first of [false, true]) {
			const d = await driveSession(DECK_M, "pptx")
			const slide = d.session.deck.slides[0] as SlideRef
			const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
			const describeGroups = async (): Promise<void> => {
				for (const id of alt)
					await run({ family: "shape", kind: "setAlt", target: { slide, id }, alt: { descr: `group ${String(id)}` } })
			}

			if (first) await describeGroups()
			await run({ family: "shape", kind: "setHidden", slide, shapes: [7], hidden: true })
			await run({ family: "shape", kind: "setXfrm", target: { slide, id: 10 }, xfrm: box })
			await run({ family: "shape", kind: "setAlt", target: { slide, id: 11 }, alt: { descr: "member" } })
			if (!first) await describeGroups()

			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			const markup = new TextDecoder().decode((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

			for (const id of alt) expect(markup.split(`descr="group ${String(id)}"`)).toHaveLength(2)
			expect(markup.split('descr="member"')).toHaveLength(2)
			expect(markup.split('hidden="1"')).toHaveLength(2)
			expect(markup.split('flipH="1"')).toHaveLength(2)
			await run({ family: "shape", kind: "setHidden", slide, shapes: [6], hidden: true })
			expect((await d.save()).result).toMatchObject({ kind: "written" })
		}
	})

	it("holds a moved member of mc:AlternateContent in every branch", async () => {
		const branch = rect(8, "M", 2000000)
		const member = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${branch}</mc:Choice><mc:Fallback>${branch}</mc:Fallback></mc:AlternateContent>`
		const d = await driveSession(buildPptx({ slides: [{ shapes: pptxGroup(6, "G", 0, 3000000, rect(7, "D", 0) + member) }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "shape", kind: "setAlt", target: { slide, id: 6 }, alt: { descr: "g" } })).toMatchObject({
			ok: true
		})
		expect(findShape(d.session.deck.nodes.get(slide)?.shapes ?? [], 8)?.shape.lock).toBe("alternateContent")
		expect(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: 8 }, xfrm: { ...box, x: 1900000 } })).toMatchObject(
			{ ok: true }
		)

		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })

		const markup = new TextDecoder().decode((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

		expect(markup.split('descr="g"')).toHaveLength(2)
		expect(markup.split('<a:off x="1900000" y="0"/>')).toHaveLength(3)
	})
})

describe("a PowerPoint group of a session holding a shape kept in mc:AlternateContent", () => {
	const MATH =
		'<a14:m><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath></a14:m>'
	const alternate = (requires: string, choice: string, fallback: string): string =>
		`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><mc:Choice Requires="${requires}">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`
	const M = rect(12, "M", 2000000)
	const MEMBERS = {
		equation: alternate("a14", M.replace("<a:p>", `<a:p>${MATH}`), M),
		"p14 shape": alternate("p14", M, M),
		// A shape whose id another one repeats is not found again in the file a save wrote.
		"shape with a repeated id": rect(12, "M", 2000000) + rect(12, "N", 3000000)
	}

	for (const nested of [false, true])
		it.each(Object.entries(MEMBERS))(
			`is deleted, moved, grouped and put back after a save (%s${nested ? ", inside a group of the file" : ""})`,
			async (_what, member) => {
				const two = rect(7, "D", 6000000) + member
				const e = rect(8, "E", 8000000)
				const deck = buildPptx({
					slides: [{ shapes: rect(2, "A", 0) + (nested ? pptxGroup(6, "G", 0, 9000000, two + e) : two + e) }]
				})
				const others = member.includes('name="N"') ? "N," : ""
				const at = (list: string): string => (nested ? `A,G{${list}}` : `A,${list}`)
				const grouped = at(`{D,M},${others}E`)

				for (const change of [
					{ kind: "delete", shapes: [50] },
					{ kind: "zOrder", shapes: [50], to: "front" },
					{ kind: "group", shapes: [50, 8] },
					{ kind: "ungroup", group: 50 },
					...(nested ? [{ kind: "ungroup", group: 6 }] : [])
				]) {
					const d = await driveSession(deck, "pptx")
					const slide = d.session.deck.slides[0] as SlideRef
					const run = async (op: object): Promise<void> =>
						expect(await d.command({ family: "shape", slide, ...op } as unknown as DeckOp)).toMatchObject({ ok: true })
					const save = async (): Promise<void> => expect((await d.save()).result).toMatchObject({ kind: "written" })
					const now = (): string => outline(d.session.deck.nodes.get(slide)?.shapes ?? [])

					await run({ kind: "group", shapes: [7, 12], id: 50, name: "Group new" })
					expect(now()).toBe(grouped)
					await save()
					await run(change)
					await save()
					expect(await d.undo()).toMatchObject({ ok: true })
					expect(now()).toBe(grouped)
					await save()
					expect(await d.undo()).toMatchObject({ ok: true })
					expect(now()).toBe(at(`D,M,${others}E`))
					await save()
					await run({ kind: "setHidden", shapes: [7], hidden: true })
					await save()
				}
			}
		)
})

describe("a PowerPoint shape in mc:AlternateContent put back", () => {
	it.each([
		["while the save uploads", true],
		["after the save", false]
	])("is moved and saved (%s)", async (_what, meanwhile) => {
		const branch = rect(20, "M", 100000)
		const member = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${branch}</mc:Choice><mc:Fallback>${branch}</mc:Fallback></mc:AlternateContent>`
		const d = await driveSession(buildPptx({ slides: [{ shapes: rect(2, "A", 0) + member + rect(3, "B", 0) }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const at = { x: 460000, y: 0, cx: 1000000, cy: 1000000, rot: 0, flipH: false, flipV: false }

		expect(await d.command({ family: "shape", kind: "delete", slide, shapes: [20] })).toMatchObject({ ok: true })
		if (meanwhile) await savedWhile(d, d.undo)
		else {
			await d.save()
			await d.undo()
		}

		expect(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: 20 }, xfrm: at })).toMatchObject({ ok: true })

		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })

		const markup = new TextDecoder().decode((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

		expect(outline(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe("A,M,B")
		// In both branches.
		expect(markup.split('<a:off x="460000" y="0"/>')).toHaveLength(3)
	})
})

describe("a PowerPoint slide edited while a save of it uploads", () => {
	it.each([
		["the delete of a shape", { kind: "delete", shapes: [2] }],
		["the delete of a group", { kind: "delete", shapes: [6] }],
		["the delete of a member", { kind: "delete", shapes: [7] }],
		["an ungroup", { kind: "ungroup", group: 6 }],
		["a group", { kind: "group", shapes: [2, 3] }],
		["a reorder", { kind: "zOrder", shapes: [2], to: "front" }]
	])("saves on when %s is undone meanwhile", async (_what, change) => {
		for (const copied of [false, true]) {
			const d = await driveSession(
				buildPptx({
					slides: [
						{
							shapes:
								rect(2, "A", 0) +
								rect(3, "B", 2000000) +
								pptxGroup(6, "G", 4000000, 5000000, rect(7, "D", 4000000) + rect(8, "E", 8000000))
						}
					]
				}),
				"pptx"
			)
			const run = async (op: object): Promise<void> =>
				expect(await d.command({ family: "shape", ...op } as unknown as DeckOp)).toMatchObject({ ok: true })

			if (copied) await run({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[0] })

			const slide = d.session.deck.slides[copied ? 1 : 0] as SlideRef

			await run({ slide, ...change })
			await savedWhile(d, d.undo)
			expect((await d.save()).result).toMatchObject({ kind: "written" })

			for (const id of [3, 7, 2, 6]) {
				await run({ kind: "setHidden", slide, shapes: [id], hidden: true })
				expect((await d.save()).result).toMatchObject({ kind: "written" })
			}

			expect(outline(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe("-A,-B,-G{-D,E}")
		}
	})
})

describe("a PowerPoint group on a copied slide whose member an undo puts back", () => {
	it("is editable", async () => {
		const d = await driveSession(
			buildPptx({ slides: [{ shapes: rect(2, "A", 0) + pptxGroup(6, "G", 0, 5000000, rect(7, "D", 0) + rect(8, "E", 4000000)) }] }),
			"pptx"
		)
		const run = async (op: object): Promise<void> =>
			expect(await d.command({ family: "shape", ...op } as unknown as DeckOp)).toMatchObject({ ok: true })

		await run({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[0] })

		const slide = d.session.deck.slides[1] as SlideRef

		await run({ slide, kind: "delete", shapes: [7] })
		await d.save()
		await d.undo()

		for (const id of [2, 6, 7]) await run({ kind: "setHidden", slide, shapes: [id], hidden: true })

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(outline(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe("-A,-G{-D,E}")
	})
})

describe("a PowerPoint slide copied before its source lost a shape", () => {
	it.each([
		["deleted", { kind: "delete", shapes: [2] }],
		["ungrouped", { kind: "ungroup", group: 6 }]
	])("saves on after the save that wrote both (%s)", async (_what, change) => {
		const d = await driveSession(
			buildPptx({
				slides: [
					{
						shapes:
							rect(2, "A", 0) +
							rect(3, "B", 2000000) +
							pptxGroup(6, "G", 4000000, 5000000, rect(7, "D", 4000000) + rect(8, "E", 8000000))
					}
				]
			}),
			"pptx"
		)
		const slide = d.session.deck.slides[0] as SlideRef
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })

		await run({ family: "slide", kind: "duplicate", slide })
		await run({ family: "shape", slide, ...change } as unknown as DeckOp)
		expect((await d.save()).result).toMatchObject({ kind: "written" })

		const copy = d.session.deck.slides[1] as SlideRef

		for (const id of [3, 7, 2]) {
			await run({ family: "shape", kind: "setHidden", slide: copy, shapes: [id], hidden: true })
			expect((await d.save()).result).toMatchObject({ kind: "written" })
		}

		expect(outline(d.session.deck.nodes.get(copy)?.shapes ?? [])).toBe("-A,-B,G{-D,E}")
	})
})

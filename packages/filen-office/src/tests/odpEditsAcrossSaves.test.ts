import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { pasteShapesOp, pasteSlidesOps } from "../core/presentation/edit/clip"
import { insertChartOp } from "../core/presentation/edit/commands/chart"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import type { DeckOp, FileLike } from "../core/presentation/edit/ops"
import type {
	Action,
	FillProps,
	Paragraph,
	Run,
	RunProps,
	ShapeNode,
	SlideNode,
	SlideRef,
	TableCellProps,
	TextBody
} from "../core/presentation/model"
import { decodeUtf8 } from "../core/xml/index"
import { clip } from "../dom/presentation/engine/clip"
import { mediaCapability } from "../dom/presentation/engine/media"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile } from "./modelVsFile"
import { DEFAULT_MASTER, odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { image, png } from "./presentationObjectsFixtures"

// Edits of an OpenDocument page that change which shapes are where (their order, their groups, a shape gone), made
// before a save, while it uploads or after it and undone: each later save writes the page as the session shows it.

const frame = (name: string, y: number, inner: string): string =>
	`<draw:frame draw:name="${name}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="8cm" svg:height="3cm">${inner}</draw:frame>`
const picture = (name: string, y: number): string =>
	frame(
		name,
		y,
		'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image>'
	)
const box = (name: string, y: number): string =>
	frame(name, y, `<draw:text-box><text:p text:style-name="P1">${name}</text:p></draw:text-box>`)

async function opened(bytes = deck()) {
	const events: unknown[] = []
	const d = await driveSession(bytes, "odp", events)
	const slide = d.session.deck.slides[0] as SlideRef

	for (const each of d.session.deck.slides) await review(d.context, each)

	return { d, slide, events }
}

function deck(): Uint8Array {
	return odpBytes({
		styles:
			'<style:style style:name="Shared" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.5cm"/><style:text-properties fo:font-size="15pt"/></style:style>' +
			'<style:default-style style:family="graphic"><style:paragraph-properties fo:margin-left="0.4cm"/></style:default-style><style:style style:name="Graphic" style:family="graphic"><style:paragraph-properties fo:margin-top="0.2cm"/><style:text-properties fo:font-size="18pt"/></style:style>',
		automatic:
			'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Shared"><style:paragraph-properties fo:margin-top="6pt"/></style:style>' +
			'<style:style style:name="G1" style:family="graphic" style:parent-style-name="Graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#00ff00"/></style:style>',
		body:
			`<draw:page draw:name="One" draw:master-page-name="M">${picture("A", 1)}${box("B", 5)}<draw:g draw:name="G">${picture("C", 9)}${box("D", 13)}</draw:g>` +
			'<presentation:notes><draw:frame draw:style-name="G1" presentation:class="notes" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="12cm"><draw:text-box><text:p>Note</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>' +
			'<draw:page draw:name="Two" draw:master-page-name="M"></draw:page>',
		extra: [{ name: "Pictures/cat.png", data: png(20, 10), mediaType: "image/png" }]
	})
}

type Opened = Awaited<ReturnType<typeof opened>>

function idOf({ d, slide }: Opened, name: string): number {
	const find = (shapes: readonly ShapeNode[]): number | undefined => {
		for (const shape of shapes) {
			const id = shape.name === name ? shape.id : find(shape.children ?? [])

			if (id !== undefined) return id
		}

		return undefined
	}

	return find(d.session.deck.nodes.get(slide)?.shapes ?? []) ?? -1
}

function shapeOf(o: Opened, name: string): ShapeNode {
	const id = idOf(o, name)
	const find = (shapes: readonly ShapeNode[]): ShapeNode | undefined =>
		shapes.find(each => each.id === id) ?? shapes.map(each => find(each.children ?? [])).find(each => each !== undefined)
	const shape = find(o.d.session.deck.nodes.get(o.slide)?.shapes ?? [])

	if (shape === undefined) throw new Error(name)

	return shape
}

type Step = "undo" | "redo" | "save" | ((o: Opened) => DeckOp)

const order =
	(name: string, to: "front" | "back"): Step =>
	o => ({ family: "shape", kind: "zOrder", slide: o.slide, shapes: [idOf(o, name)], to })
const remove =
	(name: string): Step =>
	o => ({ family: "shape", kind: "delete", slide: o.slide, shapes: [idOf(o, name)] })
const group: Step = o => ({ family: "shape", kind: "group", slide: o.slide, shapes: [idOf(o, "A"), idOf(o, "B")] })
const ungroup: Step = o => ({ family: "shape", kind: "ungroup", slide: o.slide, group: idOf(o, "G") })
const replace: Step = o => ({ family: "picture", kind: "replace", target: { slide: o.slide, id: idOf(o, "A") }, image: image(40, 20) })
const type: Step = o => ({
	family: "text",
	kind: "setText",
	target: { slide: o.slide, id: idOf(o, "B") },
	body: { bodyPr: {}, paragraphs: ["New", "Two"].map(text => ({ pPr: {}, runs: [{ kind: "r" as const, text, rPr: {} }] })) }
})
const linked =
	(name: string, to: number): Step =>
	o => ({
		family: "shape",
		kind: "setAction",
		target: { slide: o.slide, id: idOf(o, name) },
		trigger: "click",
		action: { kind: "slide", slide: o.d.session.deck.slides[to] as SlideRef }
	})
const NEW_BOX = { x: 100_000, y: 100_000, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false } as const
const insertPicture =
	(at: number): Step =>
	({ d }) => ({
		family: "picture",
		kind: "insert",
		slide: d.session.deck.slides[at] as SlideRef,
		shape: { id: 0, name: "New", hidden: false, kind: "pic", xfrm: { ...NEW_BOX } },
		image: image(9, 9)
	})
const insertBox: Step = o => ({
	family: "shape",
	kind: "insert",
	slide: o.slide,
	shape: {
		id: 0,
		name: "New",
		hidden: false,
		kind: "sp",
		xfrm: { ...NEW_BOX },
		props: { geometry: { kind: "preset", preset: "rect", guides: [] } },
		text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "New", rPr: {} }] }] }
	}
})
const noLine: Step = o => ({ family: "shape", kind: "setProps", target: { slide: o.slide, id: idOf(o, "B") }, props: { ln: "none" } })
const fade: Step = o => ({
	family: "transition",
	kind: "set",
	slides: [o.slide],
	transition: { kind: "fade", namespace: "p", options: {}, advance: { onClick: true } }
})
const removeSlide: Step = o => ({ family: "slide", kind: "delete", slides: [o.slide] })
const copySlide: Step = o => ({ family: "slide", kind: "duplicate", slide: o.slide })

const rename: Step = o => ({ family: "shape", kind: "setName", target: { slide: o.slide, id: idOf(o, "C") }, name: "Named" })
const scaled =
	(scale: number, content: "ensureFit" | "none" = "ensureFit"): Step =>
	({ d }) => {
		const { cx, cy } = d.session.deck.size

		return { family: "design", kind: "setSize", scale: content, cx: cx * scale, cy: cy * scale }
	}

const theme =
	(id: string, slides?: number): Step =>
	({ d }) => ({
		family: "design",
		kind: "setTheme",
		theme: { kind: "gallery", id, variant: 0 },
		...(slides === undefined ? {} : { slides: d.session.deck.slides.slice(0, slides) })
	})

// A gradient, a picture, a pattern or a colour behind the slide at `at`.
const background =
	(at: number, fill: "gradient" | "gradient 2" | "picture" | "pattern" | "solid"): Step =>
	({ d }) => {
		const stop = (pos: number, rgb: string) => ({ pos, color: { kind: "srgb" as const, rgb } })
		const slides = [d.session.deck.slides[at] as SlideRef]
		const given: FillProps =
			fill === "solid"
				? { kind: "solid", color: { kind: "srgb", rgb: "123456" } }
				: fill === "picture"
					? { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } }
					: fill === "pattern"
						? {
								kind: "pattern",
								preset: "pct50",
								fg: { kind: "srgb", rgb: "FF0000" },
								bg: { kind: "srgb", rgb: "FFFFFF" }
							}
						: {
								kind: "gradient",
								stops: [stop(0, fill === "gradient" ? "FF0000" : "00FF00"), stop(100_000, "0000FF")],
								linear: { angle: 5_400_000, scaled: false }
							}

		return {
			family: "design",
			kind: "setBackground",
			slides,
			background: { kind: "fill", fill: given },
			...(fill === "picture" ? { image: image(7, 7) } : {})
		} as DeckOp
	}

async function take(o: Opened, steps: readonly Step[]): Promise<void> {
	for (const step of steps)
		if (step === "save") await saved(o)
		else expect(await (typeof step === "string" ? o.d[step]() : o.d.command(step(o)))).toMatchObject({ ok: true })
}

async function saved({ d }: Opened): Promise<void> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: expect.stringMatching(/^(?:written|unchanged)$/u) as unknown })

	if (bytes === undefined) return

	expect(await modelVsFile(d, bytes, "odp")).toBe("")

	const file = await driveSession(bytes)

	expect(await masters(file)).toEqual(await masters(d))
	expect(backgrounds(file)).toEqual(backgrounds(d))
	expect(cellLooks(file)).toEqual(cellLooks(d))
	expect(effects(file)).toEqual(effects(d))
	expect(await unresolved(d)).toEqual([])
}

// Each slide's own background (its picture named by nothing but that it has one; a pattern is one once written).
function backgrounds({ session: { deck } }: Pick<Opened["d"], "session">): unknown[] {
	return deck.slides.map(slide => {
		const background = deck.nodes.get(slide)?.background
		const fill = background?.kind === "fill" ? background.fill : undefined

		return fill?.kind === "gradient"
			? fill.stops
			: fill?.kind === "solid"
				? fill.color
				: fill?.kind === "pattern"
					? "picture"
					: fill?.kind
	})
}

// Each slide's effects: which, on which shape (by its place on the slide) or paragraph, when and how long.
function effects({ session: { deck } }: Pick<Opened["d"], "session">): unknown[] {
	return deck.slides.map(slide => {
		const node = deck.nodes.get(slide)
		const ids: number[] = []
		const visit = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				ids.push(shape.id)
				visit(shape.children ?? [])
			}
		}

		visit(node?.shapes ?? [])

		const rows = slideEffects(node?.timing)

		return rows.kind === "effects"
			? rows.rows.map(row => [
					row.presetClass,
					row.presetID,
					ids.indexOf(row.shape ?? -1),
					row.paragraph,
					row.start,
					row.step,
					row.durationMs,
					row.delayMs
				])
			: rows.kind
	})
}

// The cells' own fill, borders, margins, anchor and text direction, table by table.
function cellLooks({ session: { deck } }: Pick<Opened["d"], "session">): unknown[] {
	return deck.slides
		.flatMap(slide => deck.nodes.get(slide)?.shapes ?? [])
		.flatMap(({ frame }) => (frame?.kind === "table" ? [frame.table.rows.map(row => row.cells.map(cell => cell.props))] : []))
}

// What the pages of the session's file name that its styles.xml, the package or (an animation's targets) the pages lack,
// and the ids two elements have.
async function unresolved({ session }: Opened["d"]): Promise<string[]> {
	const { archive } = session.package
	const read = async (name: string): Promise<string> => {
		const entry = archive?.get(name)

		return archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))
	}
	const [content, styles] = await Promise.all([read("content.xml"), read("styles.xml")])

	const ids = [...content.matchAll(/ xml:id="([^"]*)"/gu)].map(match => match[1] ?? "")

	return [
		...ids.filter((id, k) => ids.indexOf(id) !== k),
		...[...content.matchAll(/ smil:targetElement="([^"]*)"/gu)].map(match => match[1] ?? "").filter(id => !ids.includes(id)),
		...[...content.matchAll(/draw:(?:fill-gradient|fill-image|master-page)-name="([^"]*)"/gu)]
			.map(match => match[1] ?? "")
			.filter(name => !new RegExp(`(?:draw|style):name="${name}"`, "u").test(styles)),
		...[...`${content}${styles}`.matchAll(/xlink:href="(Pictures\/[^"]*)"/gu)]
			.map(match => match[1] ?? "")
			.filter(name => archive?.get(name) === undefined)
	]
}

// The name of each slide's master.
async function masters(d: Opened["d"]): Promise<(string | undefined)[]> {
	const { deck } = d.session
	const parent = (ref: SlideRef | undefined): SlideNode | undefined => (ref === undefined ? undefined : deck.nodes.get(ref))
	const out: (string | undefined)[] = []

	for (const slide of deck.slides) {
		await review(d.context, slide)
		out.push(parent(parent(parent(slide)?.parent)?.parent)?.name)
	}

	return out
}

// The text sizes styles.xml states for the common paragraph and graphic styles.
async function commonSizes({ d }: Opened): Promise<readonly string[]> {
	const { archive } = d.session.package
	const entry = archive?.get("styles.xml")
	const styles = archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))

	return [...styles.matchAll(/<style:text-properties fo:font-size="([^"]*)"/gu)].map(match => match[1] ?? "")
}

// What `first` leaves is saved, `meanwhile` done while that uploads, then the rest.
async function uploading(first: readonly Step[], meanwhile: readonly Step[], then: readonly Step[], bytes?: Uint8Array): Promise<Opened> {
	const o = await opened(bytes)

	await take(o, first)
	await during(o, meanwhile)
	await take(o, then)

	return o
}

async function during(o: Opened, meanwhile: readonly Step[]): Promise<void> {
	const release = o.d.drive.hold()
	const saving = o.d.begin()

	while (o.d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

	await take(o, meanwhile)
	release()

	const begun = await saving

	expect(begun.result).toMatchObject({ kind: "written" })
	await begun.commit()
	expect(o.events).not.toContainEqual(expect.objectContaining({ type: "error" }))
}

// Shapes copied now, pasted on the slide at `at` later.
async function copied(o: Opened, slide: SlideRef, ...shapes: readonly (number | undefined)[]): Promise<(at: number) => Step> {
	const copy = await clip(o.d.context, { kind: "shapes", slide, shapes: shapes.map(shape => shape ?? -1) })

	if (!copy.ok || copy.clip.kind !== "shapes") throw new Error(JSON.stringify(copy))

	const held = copy.clip

	return at => () => {
		const target = o.d.session.deck.slides[at] as SlideRef
		const op = pasteShapesOp(structuredClone(held), { slide: target, boxes: [], sameDeck: true, format: "odp" })

		if (typeof op === "string") throw new Error(op)

		return op
	}
}

const LATER: readonly Step[] = ["save", order("A", "front"), "save", "undo", "save"]

describe("shapes of an ODP page moved about and undone across saves", () => {
	const cases: readonly (readonly [string, readonly Step[]])[] = [
		["a group's member put behind the other", [order("D", "back"), "save", "undo", "save", "redo"]],
		["a member of a group a save made put behind the other", [group, "save", order("B", "back")]],
		["a group's members deleted one save after another", [remove("C"), "save", remove("D"), "save", "undo", "save", "undo"]],
		["a page put back whose picture has its former image again", [replace, "save", "undo", removeSlide, "save", "undo"]],
		["a renamed member of a page a size change put back", [rename, scaled(0.5), "save", "undo"]],
		["notes beside sizes changed back and forth", [scaled(0.5), "save", "undo", "redo", scaled(2), "save", scaled(0.5)]]
	]

	it.each(cases)("%s", async (_name, steps) => {
		const o = await opened()

		await take(o, steps)
		await take(o, LATER)
	})

	it.each([
		["put back with its slide", [removeSlide, scaled(2), "save", "undo", "undo"]],
		["in a size change undone after a save", [scaled(0.5), "save", scaled(0.5), "save", "undo"]]
	] as readonly (readonly [string, readonly Step[]])[])("a group kept as written, %s", async (_name, steps) => {
		const o = await opened()

		for (const shape of o.d.session.deck.nodes.get(o.slide)?.shapes ?? []) if (shape.name === "G") shape.lock = "proofFailed"

		await take(o, steps)
		await take(o, LATER)
	})

	it("ink drawn as a save uploads or before one, grouped, the group undone after a save", async () => {
		const draw =
			(name: string): Step =>
			o => ({
				family: "ink",
				kind: "add",
				slide: o.slide,
				name,
				strokes: [
					{
						points: new Float64Array([100_000, 100_000, 520_000, 400_000, 700_000, 200_000]),
						width: 9525,
						color: { kind: "srgb", rgb: "FF0000" },
						highlighter: false
					}
				]
			})
		const join: Step = o => ({ family: "shape", kind: "group", slide: o.slide, shapes: [idOf(o, "First"), idOf(o, "Second")] })
		const o = await uploading([draw("First")], [draw("Second")], [join, "save", "undo", "save", "redo", "save", "undo", "save"])

		await take(o, LATER)
	})

	it("a scaled size change whose size a second change had put back, undone after a save", async () => {
		const o = await opened()
		const before = await commonSizes(o)

		await take(o, [scaled(2, "none"), scaled(0.5), "save"])
		expect(await commonSizes(o)).toEqual(before.map(size => `${String(Number.parseFloat(size) / 2)}pt`))
		await take(o, ["undo", "save"])
		expect(await commonSizes(o)).toEqual(before)
		await take(o, LATER)
	})

	it("a shape kept as written, put back in a scaled deck after a save", async () => {
		const o = await opened()

		for (const shape of o.d.session.deck.nodes.get(o.slide)?.shapes ?? []) if (shape.name === "B") shape.lock = "proofFailed"

		await take(o, [scaled(2), remove("B"), "save", "undo"])
		await take(o, LATER)
	})

	it("a copied group no save had written yet, pasted after one", async () => {
		const o = await opened()
		const other = o.d.session.deck.slides[1] as SlideRef

		await take(o, [group])

		const made = o.d.session.deck.nodes.get(o.slide)?.shapes.find(shape => shape.src === undefined)
		const paste = await copied(o, o.slide, made?.id)

		await take(o, ["save", order("A", "front"), "save", paste(1), "save"])

		const pasted = o.d.session.deck.nodes.get(other)?.shapes[0]

		expect(pasted?.children?.map(shape => shape.name)).toEqual(["A", "B"])
		await take(o, [() => ({ family: "shape", kind: "ungroup", slide: other, group: pasted?.id ?? -1 }), "save", "undo", "save", "undo"])
		await take(o, LATER)
	})
})

describe("shapes pasted on an ODP page", () => {
	const table = frame(
		"T",
		12,
		"<table:table><table:table-column/><table:table-row><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row></table:table>"
	)
	const pages = (): Uint8Array =>
		odpBytes({
			body:
				`<draw:page draw:name="One" draw:master-page-name="M">${picture("A", 1)}${box("B", 5)}${table}</draw:page>` +
				'<draw:page draw:name="Two" draw:master-page-name="M"/>',
			extra: [{ name: "Pictures/cat.png", data: png(20, 10), mediaType: "image/png" }]
		})
	const add: Step = ({ d }) => ({ family: "slide", kind: "add", at: 1, layout: d.session.deck.layouts[0] as SlideRef })

	it.each(["A", "B", "T"])("%s, on a page no save wrote yet and on one written as an empty element", async name => {
		const o = await opened(pages())
		const paste = await copied(o, o.slide, idOf(o, name))

		await take(o, [add, paste(1), paste(2), "save", "undo", "save", "redo", "undo", "undo", "save", "redo", "save"])
		await take(o, LATER)
	})

	it("one linked to a slide deleted since it was copied", async () => {
		const o = await opened(linkDeck())
		const paste = await copied(o, o.slide, 2)

		await take(o, [
			({ d }) => ({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] }),
			paste(1),
			"save",
			removeSlide,
			"undo",
			"save",
			"undo",
			"undo",
			"save"
		])
		expect(await landings({ d: await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array) })).toEqual(await landings(o))
	})
})

it("a shape naming a style the file lacks, put back while its delete uploads, takes no new style's look", async () => {
	const bare = (name: string): string => box(name, 1).replace("<draw:frame ", '<draw:frame draw:style-name="gr1" ')
	const page = (name: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${bare(name)}</draw:page>`
	const at =
		(index: number, op: (slide: SlideRef) => DeckOp): Step =>
		({ d }) =>
			op(d.session.deck.slides[index] as SlideRef)
	const fill = (rgb: string): Step =>
		at(0, slide => ({
			family: "shape",
			kind: "setProps",
			target: { slide, id: 2 },
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb } } }
		}))
	const o = await uploading(
		[fill("FF0000"), at(1, slide => ({ family: "shape", kind: "delete", slide, shapes: [2] }))],
		["undo"],
		[fill("00FF00"), "save"],
		odpBytes({ body: page("One") + page("Two") })
	)
	const file = await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array)
	const second = file.session.deck.slides[1] as SlideRef

	await review(file.context, second)
	expect(file.session.deck.nodes.get(second)?.shapes[0]?.props?.fill).toBeUndefined()
})

it("a line whose arrow was saved and undone comes back without it", async () => {
	const o = await opened()
	const line =
		(tail: boolean): Step =>
		each => ({
			family: "shape",
			kind: "setProps",
			target: { slide: each.slide, id: idOf(each, "B") },
			props: {
				ln: {
					w: 25_200,
					fill: { kind: "solid", color: { kind: "srgb", rgb: "FF00FF" } },
					...(tail ? { tail: { type: "triangle", w: "med", len: "med" } } : {})
				}
			}
		})

	await take(o, [noLine, line(false), line(true), "save", "undo", "undo", "save", "redo", "save"])

	const file = await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array)

	await review(file.context, file.session.deck.slides[0] as SlideRef)

	const { props } = file.session.deck.nodes.get(file.session.deck.slides[0] as SlideRef)?.shapes.find(each => each.name === "B") ?? {}

	expect(props?.ln).toMatchObject({ w: 25_200 })
	expect(props?.ln).not.toHaveProperty("tail.type", "triangle")
})

describe("an ODP page whose placeholders have no names", () => {
	// (Its master's page number is shown on it.)
	const unnamed = (): Uint8Array => {
		const placeholder = (kind: string, y: number): string =>
			`<draw:frame presentation:class="${kind}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>${kind}</text:p></draw:text-box></draw:frame>`

		return odpBytes({
			automatic:
				'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-page-number="true"/></style:style>',
			body: `<draw:page draw:name="One" draw:style-name="dp1" draw:master-page-name="M">${placeholder("title", 1)}${placeholder("outline", 6)}</draw:page>`
		})
	}
	const join =
		(at: number): Step =>
		o => ({
			family: "shape",
			kind: "group",
			slide: o.slide,
			shapes: [idOf(o, "New"), o.d.session.deck.nodes.get(o.slide)?.shapes[at]?.id ?? -1]
		})

	// (The session lists what it shows of the master before the shapes put in since, a file after them.)
	const saving = async (o: Opened, steps: readonly Step[]): Promise<void> => {
		for (const step of steps)
			if (step !== "save") await take(o, [step])
			else expect((await o.d.save()).result.kind).toMatch(/^(?:written|unchanged)$/u)
	}

	it("the boxes of the master's fields go back with a size change", async () => {
		const o = await opened(unnamed())
		const boxes = (): unknown[] => (o.d.session.deck.nodes.get(o.slide)?.shapes ?? []).map(({ xfrm }) => xfrm)
		const before = boxes()

		await take(o, [scaled(0.5), "undo"])
		expect(boxes()).toEqual(before)
		await saving(o, [scaled(0.5), "save", "undo", "save", "redo", "save", "undo", "save"])
		expect(boxes()).toEqual(before)
	})

	it.each([0, 1])("one grouped (%i) before a transition is saved, that undone after it", async at => {
		const o = await opened(unnamed())

		await saving(o, [insertBox, "save", join(at), fade, "save", "undo", "save", "undo", "save", "redo", "redo", "save"])
	})

	it("one deleted beside a new shape before a transition is saved, that undone after it", async () => {
		const o = await opened(unnamed())
		const first: Step = ({ d, slide }) => ({
			family: "shape",
			kind: "delete",
			slide,
			shapes: [d.session.deck.nodes.get(slide)?.shapes[0]?.id ?? -1]
		})

		await saving(o, [first, insertBox, fade, "save", "undo", "save", "undo", "undo", "save"])
	})
})

describe("shapes of an ODP page edited while a save uploads", () => {
	const cases: readonly (readonly [string, readonly Step[], readonly Step[]])[] = [
		["an order put back", [order("B", "back")], ["undo"]],
		["a shape deleted after another moved", [order("B", "back")], [remove("B")]],
		["a group taken apart after a shape moved", [order("B", "back")], [ungroup]],
		["a group's deleted member put back", [remove("C")], ["undo"]],
		["a group undone", [group], ["undo"]],
		["a group taken apart put back", [ungroup], ["undo"]],
		["a body typed anew", [order("B", "back")], [type]],
		["a typed body typed again and put back", [type], [type, "undo"]],
		["the page copied after its shapes were put back", [remove("A")], ["undo", copySlide]],
		["a shape of a page an undo put back, put back itself", [scaled(0.5), "save", "undo", remove("A")], ["undo"]],
		["a new picture undone, two shapes grouped", [insertPicture(0)], ["undo", group]],
		["a new text box undone, two shapes grouped", [insertBox], ["undo", group]],
		["a size change taken back beside a shape put back", [remove("B"), "save", "undo", scaled(0.5)], ["undo"]]
	]

	it.each(cases)("%s", async (_name, first, meanwhile) => {
		await uploading(first, meanwhile, LATER)
	})

	it("a size changed, taken back after its slide was put back", async () => {
		await uploading([type], [scaled(0.5)], ["save", removeSlide, "save", "undo", "undo", ...LATER])
	})

	it.each([
		["set", [type], [theme("filen")], ["save", "undo", "save", "redo", "save"]],
		["taken back", [theme("harbor")], ["undo"], ["save", "redo", "save", "undo", "save"]],
		["taken back and set again", [theme("harbor")], ["undo", "redo"], ["save", "undo", "save"]],
		["changed for another", [theme("harbor")], [theme("filen")], ["save", "undo", "save", "undo", "save"]],
		["taken off one slide", [theme("harbor"), theme("filen", 1)], ["undo"], ["save", "redo", "save"]]
	] as readonly (readonly [string, readonly Step[], readonly Step[], readonly Step[]])[])(
		"a theme %s",
		async (_name, first, meanwhile, then) => {
			const o = await uploading(first, meanwhile, then)

			await take(o, LATER)
		}
	)
})

// A page with a table, its cells without a style of their own, with one (LibreOffice's: the fill and anchor in
// loext:graphic-properties, the borders in the paragraph properties) or with one that inherits all that.
type CellStyle = "none" | "own" | "inherited"
const tableDeck = (styled: CellStyle): Uint8Array => {
	const name = { none: "", own: ' table:style-name="ce1"', inherited: ' table:style-name="ce2"' }[styled]
	// (The second column's text has a size of its own from a common style.)
	const cell = (text: string, col: number): string =>
		`<table:table-cell${name}><text:p${col === 1 ? ' text:style-name="PC"' : ""}>${text}</text:p></table:table-cell>`

	const rows = [
		["cell", "other"],
		["third", "fourth"]
	]
		.map(row => `<table:table-row>${row.map(cell).join("")}</table:table-row>`)
		.join("")

	return odpBytes({
		styles: '<style:style style:name="Big" style:family="paragraph"><style:text-properties fo:font-size="20pt"/></style:style><style:style style:name="Sized" style:family="table-cell"><style:text-properties fo:font-size="16pt"/></style:style><style:default-style style:family="graphic"><style:text-properties fo:font-size="18pt"/></style:default-style><style:style style:name="Cell" style:family="table-cell"><style:text-properties fo:font-size="15pt"/><loext:graphic-properties draw:fill="solid" draw:fill-color="#ddeeff" draw:textarea-vertical-align="middle" fo:padding-top="0.13cm"/><style:paragraph-properties fo:border="0.03pt solid #ffffff"/></style:style>',
		automatic:
			'<style:style style:name="PC" style:family="paragraph" style:parent-style-name="Big"/>' +
			'<style:style style:name="ce2" style:family="table-cell" style:parent-style-name="Cell"/>' +
			'<style:style style:name="ce1" style:family="table-cell" style:parent-style-name="Sized"><loext:graphic-properties draw:fill="solid" draw:fill-color="#ddeeff" draw:textarea-vertical-align="middle" fo:padding-top="0.13cm"/><style:paragraph-properties fo:border="0.03pt solid #ffffff"/></style:style>',
		body: `<draw:page draw:name="One" draw:master-page-name="M">${box("B", 1)}${frame("T", 12, `<table:table><table:table-column/><table:table-column/>${rows}</table:table>`)}</draw:page>`
	})
}
const typeCell: Step = o => ({
	family: "table",
	kind: "setCellText",
	target: { slide: o.slide, id: idOf(o, "T") },
	row: 0,
	col: 0,
	body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "typed", rPr: {} }] }] }
})
const columns =
	(kind: "insertColumns" | "deleteColumns"): Step =>
	o => ({ family: "table", kind, target: { slide: o.slide, id: idOf(o, "T") }, at: 0, count: 1 })
const RED = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } as const
const cellProps =
	(props: TableCellProps): Step =>
	o => ({
		family: "table",
		kind: "setCellProps",
		target: { slide: o.slide, id: idOf(o, "T") },
		range: { row: 0, col: 0, rows: 1, cols: 1 },
		props
	})

describe("a table on an ODP page whose frame and a cell are changed, the cell put back while they upload", () => {
	const numbered = (id: string, text: string, from = ""): string =>
		`<table:table-cell><text:list xml:id="${id}"${from}><text:list-item><text:p xml:id="p${id}">${text}</text:p></text:list-item></text:list></table:table-cell>`
	const deckOf = () =>
		odpBytes({
			body: `<draw:page draw:name="One" draw:master-page-name="M">${frame(
				"T",
				12,
				`<table:table><table:table-column/><table:table-column/><table:table-column/><table:table-row>${numbered("l1", "One")}${numbered("l2", "Two", ' text:continue-list="l1"')}${numbered("l3", "Three", ' text:continue-list="l2"')}</table:table-row></table:table>`
			)}</draw:page>`
		})
	const target = (o: Opened) => ({ slide: o.slide, id: idOf(o, "T") })
	const page = async ({ d }: Opened): Promise<string> => {
		const { archive } = d.session.package
		const entry = archive?.get("content.xml")
		const content = archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))

		return content.slice(content.indexOf("<draw:page "), content.indexOf("</draw:page>"))
	}

	it.each([
		[
			"moved",
			o => {
				const { xfrm } = shapeOf(o, "T")

				return {
					family: "shape",
					kind: "setXfrm",
					target: target(o),
					xfrm: xfrm === undefined ? undefined : { ...xfrm, x: xfrm.x + 90_000 }
				}
			}
		],
		["described", o => ({ family: "shape", kind: "setAlt", target: target(o), descr: "Described" })]
	] as readonly (readonly [string, Step])[])("%s", async (_name, change) => {
		const o = await opened(deckOf())
		const original = await page(o)
		const tableOf = (markup: string): string => markup.slice(markup.indexOf("<table:table"), markup.indexOf("</table:table>"))

		await take(o, [change, typeCell])
		await during(o, ["undo"])
		await take(o, ["save"])
		expect(tableOf(await page(o))).toBe(tableOf(original))
		await take(o, ["undo", "save"])
		expect(await page(o)).toBe(original)
		await take(o, ["redo", "redo", "save", "undo", "save"])
		expect(await page(o)).toContain('text:continue-list="l2"')
	})
})

describe.each(["none", "own", "inherited"] as const)("a table on an ODP page, its cells' style: %s", styled => {
	it("a cell's fill changed, taken off and put back", async () => {
		const o = await opened(tableDeck(styled))

		await take(o, [
			cellProps({ fill: RED }),
			"save",
			cellProps({ fill: "none" }),
			"save",
			"undo",
			"save",
			"undo",
			"save",
			"redo",
			"save"
		])
	})

	it.each([
		["typed in after a scaled size change, both undone", [scaled(0.75), "save", typeCell, "save", "undo", "undo", "save"]],
		["deleted after a scaled size change, both undone", [scaled(0.75), "save", remove("T"), "save", "undo", "undo", "save"]],
		["typed in and linked in one save", [typeCell, linked("T", 0), "save", "undo", "undo", "save"]],
		// (What a style it inherits from states cannot be taken off a cell.)
		[
			"a cell's fill, borders, margins and anchor set, then taken off",
			[
				cellProps({
					fill: RED,
					borders: { l: { w: 12_700, fill: RED }, tl2br: { w: 12_700, fill: RED } },
					marL: 200_000,
					anchor: "b",
					vert: "vert"
				}),
				"save",
				...(styled === "inherited"
					? []
					: [
							cellProps({
								fill: undefined,
								borders: { l: undefined, tl2br: undefined, r: undefined },
								marL: undefined,
								marT: undefined,
								anchor: undefined,
								vert: undefined
							} as unknown as TableCellProps)
						]),
				"save",
				"undo",
				"save"
			]
		]
	] as readonly (readonly [string, readonly Step[]])[])("%s", async (_name, steps) => {
		const o = await opened(tableDeck(styled))

		await take(o, steps)
		await take(o, ["save", order("B", "front"), "save", "undo", "save"])
	})

	it("typed in between two size changes, the second scaled and saved, both undone", async () => {
		const o = await opened(tableDeck(styled))
		const sizes = (): unknown =>
			o.d.session.deck.nodes
				.get(o.slide)
				?.shapes.flatMap(({ frame }) =>
					frame?.kind === "table"
						? frame.table.rows.flatMap(row => row.cells.map(({ text }) => [text.lstStyle, text.bodyPr]))
						: []
				)
		const before = structuredClone(sizes())

		await take(o, [scaled(1.25, "none"), typeCell, scaled(0.75), "save", "undo", "undo"])
		expect(sizes()).toEqual(before)
		await take(o, ["save", "undo", "save"])
	})

	it.each(["insertColumns", "deleteColumns"] as const)(
		"%s beside a new background, undone while it uploads, made again while that uploads",
		async kind => {
			const o = await uploading([background(0, "pattern"), columns(kind)], ["undo"], [], tableDeck(styled))

			await during(o, ["redo"])
			await take(o, ["save", typeCell, "save", "undo", "undo", "save", "redo", "save"])
		}
	)

	it("a column put in and saved, then a cell typed in", async () => {
		const o = await opened(tableDeck(styled))

		await take(o, [columns("insertColumns"), "save", typeCell, "save", "undo", "undo", "save"])
	})

	it("a scaled size change taken back while its save uploads", async () => {
		await uploading([scaled(0.75)], ["undo"], ["save", typeCell, "save", "redo", "undo", "undo", "save"], tableDeck(styled))
	})
})

// Three pages: a shape and its text on One link to Two, on Two to Two itself, on Three to One. `names`: One, Two, Three
// or LibreOffice's own names.
const linkDeck = (names: readonly [string, string, string] = ["One", "Two", "Three"]): Uint8Array => {
	const [one, two, three] = names
	const page = (name: string, to: string): string =>
		`<draw:page draw:name="${name}" draw:master-page-name="M"><draw:rect draw:name="${name}" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"><office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="show" xlink:href="#${to}" xlink:type="simple"/></office:event-listeners><text:p>to <text:a xlink:type="simple" xlink:href="#${to}">there</text:a></text:p></draw:rect></draw:page>`

	return odpBytes({ body: page(one, two) + page(two, two) + page(three, one) })
}

// The pages each shape's and its text's links land on, page by page.
async function landings({ d }: Pick<Opened, "d">): Promise<string[]> {
	const { slides, nodes } = d.session.deck
	const out: string[] = []

	for (const [at, slide] of slides.entries()) {
		await review(d.context, slide)

		// (A jump to a slide the deck has not is written as one to the next.)
		const land = (action: Action | undefined): number =>
			action?.kind === "slide" && slides.includes(action.slide)
				? slides.indexOf(action.slide)
				: (action?.kind === "slide" || action?.kind === "internal") && at + 1 < slides.length
					? at + 1
					: -1

		for (const { name, actions, text } of nodes.get(slide)?.shapes ?? [])
			out.push(
				`${name}: ${[
					actions?.click,
					...(text?.paragraphs ?? []).flatMap(({ runs }) =>
						runs.map(run => (run.kind === "opaque" ? undefined : run.rPr.hlinkClick))
					)
				]
					.map(land)
					.filter(to => to >= 0)
					.join(" ")}`
			)
	}

	return out
}

describe("links between ODP pages deleted, copied and put back", () => {
	const on =
		(at: number, op: (slide: SlideRef) => DeckOp): Step =>
		({ d }) =>
			op(d.session.deck.slides[at] as SlideRef)
	const removePage = (at: number): Step => on(at, slide => ({ family: "slide", kind: "delete", slides: [slide] }))
	const copyPage = (at: number): Step => on(at, slide => ({ family: "slide", kind: "duplicate", slide }))
	const move = (at: number): Step =>
		on(at, slide => ({ family: "shape", kind: "setName", target: { slide, id: 2 }, name: `Moved ${String(at)}` }))
	const unlink = (at: number): Step =>
		on(at, slide => ({ family: "shape", kind: "setAction", target: { slide, id: 2 }, trigger: "click", action: undefined }))
	const cases: Readonly<Record<string, readonly Step[]>> = {
		"a page linked to itself, its link taken off, deleted": [unlink(1), removePage(1), "save", "undo", "save", "undo", "save"],
		"a page linked to itself copied and deleted": [copyPage(1), "save", removePage(1), "save", "undo", "save", "undo", "save"],
		"a linked page deleted beside its copy": [copyPage(0), removePage(0), "save", "undo", "save", "undo", "save"],
		"a page deleted, one added in its place, both undone": [
			removePage(1),
			({ d }) => ({ family: "slide", kind: "add", at: 1, layout: d.session.deck.layouts[0] as SlideRef }),
			"save",
			"undo",
			"save",
			"undo",
			"save",
			move(0),
			"save"
		],
		"a link taken off, the page it named deleted and put back": [
			unlink(0),
			removePage(1),
			scaled(0.75),
			"save",
			"undo",
			"save",
			move(0),
			"save",
			"undo",
			"undo",
			"save"
		]
	}

	const numbered = ["page1", "page2", "page3"] as const

	it.each([
		...Object.entries(cases).map(([name, steps]) => [name, undefined, steps] as const),
		...Object.entries(cases).map(([name, steps]) => [`${name}, the pages named by number`, numbered, steps] as const)
	])("%s", async (_name, names, steps) => {
		const o = await opened(linkDeck(names))

		for (const step of steps) {
			await take(o, [step])

			if (step === "save")
				expect(await landings({ d: await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array) })).toEqual(
					await landings(o)
				)
		}
	})

	describe.each([undefined, numbered])("a page cut and pasted after the page it links to was deleted (names: %s)", names => {
		const [one, two, three] = names ?? ["One", "Two", "Three"]

		it.each([
			["before any save", [], [], []],
			["with saves between", ["save"], ["save"], ["save"]],
			["the delete saved", [], ["save"], []],
			["the paste undone", [], [], ["undo", "save", "redo"]]
		] as readonly (readonly [string, readonly Step[], readonly Step[], readonly Step[]])[])(
			"%s",
			async (_name, afterCut, afterDelete, afterPaste) => {
				const o = await opened(linkDeck(names))
				const cut = await clip(o.d.context, { kind: "slides", slides: [o.slide], cut: true })

				if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

				const held = cut.clip
				const paste: Step = ({ d }) => {
					const ops = pasteSlidesOps(structuredClone(held), d.session.deck.slides, -1, true)

					if (typeof ops === "string" || ops[0] === undefined) throw new Error(String(ops))

					return ops[0]
				}

				await take(o, [removePage(0), ...afterCut, removePage(0), ...afterDelete, paste, ...afterPaste])
				expect(await landings(o)).toEqual([`${one}: 1 1`, `${three}: `])
				await take(o, ["save"])
				expect(await landings({ d: await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array) })).toEqual(
					await landings(o)
				)

				await take(o, ["undo", "save", "undo", "save", "undo", "save"])
				expect(await landings(o)).toEqual([`${one}: 1 1`, `${two}: 1 1`, `${three}: 0 0`])
				await take(o, ["redo", "save", "redo", "save", "redo", "save", move(0), "save"])
				expect(await landings({ d: await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array) })).toEqual(
					await landings(o)
				)
			}
		)
	})

	it("a page linked to itself copied and deleted, the delete undone while its save uploads", async () => {
		const o = await uploading([copyPage(1), removePage(1)], ["undo"], ["save", "undo", "save"], linkDeck())

		expect(await landings({ d: await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array) })).toEqual(await landings(o))
	})
})

it("a page a new link names deleted while the link uploads, then the linked shape, all undone", async () => {
	const removeTwo: Step = ({ d }) => ({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] })

	await uploading([linked("B", 1)], [removeTwo], [remove("B"), "save", "undo", "undo", "undo", "save", "redo", "save"])
})

describe("an ODP save with nothing of the file's to write", () => {
	it("leaves an undone picture's entry to the next save that writes", async () => {
		const o = await opened()
		const entries = (): readonly string[] =>
			(o.d.session.package.archive?.entries ?? []).map(entry => entry.name).filter(name => name.startsWith("Pictures/"))

		await take(o, [
			insertPicture(1),
			"save",
			"undo",
			"save",
			// (ODF holds no sections.)
			({ d }) => ({
				family: "slide",
				kind: "setSections",
				sections: [{ id: "{11111111-2222-4333-8444-555555555555}", name: "S", slides: [...d.session.deck.slides] }]
			}),
			"save",
			order("A", "front"),
			"save"
		])
		expect(entries()).toEqual(["Pictures/cat.png"])
	})
})

describe("backgrounds of ODP pages across saves", () => {
	it.each([
		["a gradient changed for another", [background(0, "gradient"), "save", background(0, "gradient 2")]],
		["a picture changed for a gradient", [background(0, "picture"), "save", background(0, "gradient 2")]],
		["a gradient changed for a picture", [background(0, "gradient"), "save", background(0, "picture")]]
	] as readonly (readonly [string, readonly Step[]])[])("%s, undone while its save uploads", async (_name, first) => {
		const o = await uploading(first, ["undo"], ["save"])

		await take(o, [...LATER, "redo", "save", "undo", "save", "undo", "save"])
	})

	const next: readonly (readonly [string, readonly Step[]])[] = [
		["another", [background(0, "gradient 2")]],
		["a picture", [background(0, "picture")]],
		["a theme", [theme("harbor")]],
		["a scaled size", [scaled(0.75)]],
		["its page copied", [copySlide]],
		["its page deleted", [removeSlide]]
	]

	describe.each(["gradient", "picture", "pattern"] as const)("a %s undone while its save uploads, then", fill => {
		it.each(next)("%s", async (_name, steps) => {
			await uploading([background(0, fill)], ["undo"], [...steps, "save", "undo", "save", "redo", "save"])
		})

		it.each(next)("%s, while the next save uploads", async (_name, steps) => {
			const o = await uploading([background(0, fill)], ["undo"], [])

			await during(o, steps)
			await take(o, ["save", "undo", "save", "redo", "save"])
		})
	})

	// A tile ODF centres, which no resource written from the model does.
	describe("the file's own tile put back while another background uploads, then", () => {
		const tiled = (): Uint8Array =>
			odpBytes({
				styles: '<draw:fill-image draw:name="Tile" xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>',
				automatic:
					'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties draw:fill="bitmap" draw:fill-image-name="Tile" style:repeat="repeat" draw:fill-image-ref-point="center"/></style:style><style:style style:name="P1" style:family="paragraph"/>',
				body:
					`<draw:page draw:name="One" draw:style-name="dp1" draw:master-page-name="M">${box("B", 5)}</draw:page>` +
					'<draw:page draw:name="Two" draw:master-page-name="M"/>',
				extra: [{ name: "Pictures/cat.png", data: png(20, 10), mediaType: "image/png" }]
			})
		const tiles = async ({ d }: Opened): Promise<number> => {
			const { archive } = d.session.package
			const entry = archive?.get("content.xml")

			return archive === undefined || entry === undefined
				? 0
				: (decodeUtf8(await archive.read(entry)).match(/draw:fill-image-ref-point="center"/gu)?.length ?? 0)
		}

		it.each(next)("%s", async (_name, steps) => {
			for (const fill of ["solid", "gradient"] as const) {
				const o = await uploading([background(0, fill), type], ["undo", "undo"], ["save"], tiled())

				expect(await tiles(o)).toBeGreaterThan(0)
				await take(o, [...steps, "save", "undo", "save", "redo", "save", "undo", "save"])
				expect(await tiles(o)).toBeGreaterThan(0)
				await take(o, ["redo", "undo", "redo", "save"])
			}
		})

		it.each(next)("%s, its page put back after its delete was saved", async (_name, steps) => {
			for (const fill of ["solid", "gradient"] as const) {
				const o = await uploading([removeSlide, "save", "undo", background(0, fill)], ["undo"], ["save"], tiled())

				expect(await tiles(o)).toBeGreaterThan(0)
				await take(o, [...steps, "save", "undo", "save", "redo", "save", "undo", "save"])
				expect(await tiles(o)).toBeGreaterThan(0)
			}
		})
	})

	it("a gradient put back beside one on another page", async () => {
		const o = await opened()

		await take(o, [
			background(1, "gradient"),
			background(1, "solid"),
			"save",
			"undo",
			background(0, "gradient 2"),
			"save",
			"undo",
			"save"
		])
		await take(o, LATER)
	})
})

it("an object put back after its delete was saved stays with its markup when a later change of its page is undone", async () => {
	const files = unzipSync(deck())
	const object = frame("P", 1, '<draw:plugin xlink:href="Models/duck.json" xlink:type="simple" draw:mime-type="model/vnd.gltf+json"/>')
	const content = strFromU8(files["content.xml"] ?? new Uint8Array()).replace("<draw:g ", `${object}<draw:g `)

	for (const change of [background(0, "solid"), theme("harbor"), scaled(0.5), fade])
		await take(await opened(zipSync({ ...files, "content.xml": strToU8(content) })), [
			remove("P"),
			"save",
			"undo",
			change,
			"save",
			"undo",
			"save",
			"redo",
			"save"
		])
})

it("an inserted picture has no outline of the deck's default style once an undo put its page back", async () => {
	const files = unzipSync(deck())
	const styles = strFromU8(files["styles.xml"] ?? new Uint8Array()).replace(
		'<style:default-style style:family="graphic">',
		'<style:default-style style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-width="0.1cm" svg:stroke-color="#3465a4"/>'
	)
	const outline = async (o: Opened): Promise<unknown> => {
		const file = await opened(o.d.drive.files.get(o.d.drive.current))

		return file.d.session.deck.nodes.get(file.slide)?.shapes.find(({ name }) => name === "New")?.props?.ln
	}
	const border: Step = o => ({
		family: "shape",
		kind: "setProps",
		target: { slide: o.slide, id: idOf(o, "New") },
		props: { ln: { w: 25_200, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF00FF" } } } }
	})

	for (const change of [background(0, "solid"), theme("harbor"), scaled(0.5), border]) {
		const o = await opened(zipSync({ ...files, "styles.xml": strToU8(styles) }))

		await take(o, [insertPicture(0), "save"])
		expect(await outline(o)).toBe("none")
		await take(o, [change, "save", "undo", "save"])
		expect(await outline(o)).toBe("none")
	}
})

it("shapes of new and pasted ODP pages have ids of their own", async () => {
	const o = await opened()
	const { deck } = o.d.session
	const added: Step = () => ({ family: "slide", kind: "add", at: 1, layout: deck.layouts[0] as SlideRef })

	for (let page = 0; page < 2; page++) {
		await take(o, [added])

		const slide = deck.slides[1] as SlideRef
		const at = { size: deck.size, format: "odp" } as const

		await take(o, [
			() => insertShapeOp(at, slide, "rect", 0),
			() => insertShapeOp(at, slide, "ellipse", 0),
			() => insertShapeOp(at, slide, "bentConnector3", 0, { ...NEW_BOX })
		])

		const shapes = deck.nodes.get(slide)?.shapes ?? []
		const glued = shapes.at(-3)

		await take(o, [
			() => ({
				family: "shape",
				kind: "setConnection",
				target: { slide, id: shapes.at(-1)?.id ?? 0 },
				connection: { start: { id: glued?.id ?? 0, idx: 1 } }
			})
		])
	}

	await take(o, ["save"])

	const named = deck.nodes.get(deck.slides[1] as SlideRef)?.shapes.at(-3)?.id
	const pasted = await copied(o, deck.slides[1] as SlideRef, named)

	// In a group copied before any save, beside its original, on another page and on a new one.
	const slide = deck.slides[2] as SlideRef

	await take(o, [
		() => ({
			family: "shape",
			kind: "group",
			slide,
			shapes: (deck.nodes.get(slide)?.shapes ?? []).slice(-3, -1).map(({ id }) => id)
		}),
		() => ({
			family: "shape",
			kind: "duplicate",
			slide,
			shapes: [deck.nodes.get(slide)?.shapes.find(({ kind }) => kind === "grpSp")?.id ?? 0],
			dx: 1000,
			dy: 777
		}),
		"save"
	])
	await take(o, [pasted(1), pasted(2), pasted(0), added, pasted(1), "save", "undo", "undo", "save", "redo", "redo", "save"])
})

describe("an ODP page whose shapes are animated", () => {
	const lasting =
		(durationMs: number): Step =>
		o => {
			const rows = slideEffects(o.d.session.deck.nodes.get(o.slide)?.timing)

			return {
				family: "timing",
				kind: "setEffectTiming",
				slide: o.slide,
				node: rows.kind === "effects" ? (rows.rows[0]?.id ?? 0) : 0,
				timing: { durationMs }
			}
		}
	const unanimated: Step = o => {
		const rows = slideEffects(o.d.session.deck.nodes.get(o.slide)?.timing)

		return { family: "timing", kind: "removeEffect", slide: o.slide, node: rows.kind === "effects" ? (rows.rows[0]?.id ?? 0) : 0 }
	}
	const animate =
		(...names: readonly string[]): Step =>
		o => {
			const { timing } = o.d.session.deck.nodes.get(o.slide) as SlideNode
			const rows = slideEffects(timing)
			const preset = effectPreset("entr", 10)

			if (rows.kind !== "effects" || preset === undefined) throw new Error("no effects")

			return addEffectsOp(
				o.slide,
				rows.rows,
				names.map(name => ({ id: idOf(o, name) })),
				{ preset, aspect: 4 / 3 },
				"click"
			) as DeckOp
		}

	it.each([
		["another background saved first", [background(0, "solid"), "save", remove("A"), type, "save"], 3],
		["no save first", [remove("A"), type, "save"], 2],
		["grouped", [group, "save"], 1],
		["a shape put back, then another typed in", [remove("A"), "save", "undo", type, "save"], 1]
	] as readonly (readonly [string, readonly Step[], number])[])(
		"one deleted and another typed in, undone after a save: %s",
		async (_name, steps, undos) => {
			const first = await opened()

			await take(first, [animate("A", "B", "C"), "save"])

			const o = await opened(first.d.drive.files.get(first.d.drive.current))
			const undo = Array<Step>(undos).fill("undo")

			await take(o, [...steps, ...undo, "save", ...LATER, ...undo.map((): Step => "redo"), "save"])
		}
	)

	it.each([
		["given to one put back with its background", [background(0, "solid"), type, "save", "undo", "undo", animate("B"), "save"]],
		["given to one put back with its transition", [fade, type, "save", "undo", "undo", animate("B"), "save", "undo", "save", "redo"]],
		["given to one put back after its delete", [remove("B"), "save", "undo", animate("B"), "save"]],
		["on one typed in before the first save", [animate("B"), type, "save", "undo", "save"]],
		["on one deleted before the first save", [animate("B"), remove("B"), "save", "undo", "save"]],
		["on one typed in after it", [animate("B"), "save", type, "save", "undo", "save"]],
		["on one deleted with another slide size", [animate("B"), remove("B"), scaled(0.5), "save", "undo", "undo", "save"]],
		["on two put in a new group before the first save", [animate("A", "B"), group, "save", "undo", "save"]],
		[
			"on one copied, then deleted",
			[animate("B"), "save", type, copySlide, remove("B"), "save", "undo", "save", "undo", "undo", "save"]
		],
		["a second one, its shape deleted", [animate("B"), "save", animate("B"), remove("B"), "save", "undo", "save"]],
		["one lengthened twice", [animate("B"), "save", lasting(1100), lasting(2200), "save", "undo", "save"]],
		["one lengthened, its shape deleted", [animate("B"), "save", lasting(1100), remove("B"), "save", "undo", "save"]],
		["one taken off after another shape's delete", [animate("A", "B"), "save", remove("B"), unanimated, "save", "undo", "save"]],
		["taken off and put back, then taken off again after a save", [animate("B"), unanimated, "undo", "save", "redo", "save"]],
		["its shape deleted, put back and deleted again", [animate("A", "B"), "save", remove("A"), "save", "undo", "redo", "undo", "save"]]
	] as readonly (readonly [string, readonly Step[]])[])("an effect is written on its shape: %s", async (_name, steps) => {
		await take(await opened(), steps)
	})

	it("one of a copied page typed in while the copy uploads, undone as the next save does, keeps the copy's own ids", async () => {
		const first = await opened()

		await take(first, [animate("B"), "save"])

		const o = await opened(first.d.drive.files.get(first.d.drive.current))

		await take(o, [copySlide])
		o.slide = o.d.session.deck.slides[1] as SlideRef
		await during(o, [type])
		await during(o, ["undo"])
		await take(o, [background(1, "solid"), "save", "undo", "save"])
	})

	it("a shape without a name put behind another, that and a background undone after a save, keeps its element", async () => {
		const unnamed = (id: string, y: number): string => box("", y).replace('draw:name=""', `xml:id="${id}" draw:style-name="G1"`)
		const o = await opened(
			odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${unnamed("a", 1)}${unnamed("b", 9)}</draw:page>` })
		)
		const { archive } = o.d.session.package
		const [first, second] = o.d.session.deck.nodes.get(o.slide)?.shapes ?? []
		const content = async (from: typeof archive): Promise<string> => {
			const entry = from?.get("content.xml")

			return from === undefined || entry === undefined
				? ""
				: (/<draw:page.*<\/draw:page>/su.exec(decodeUtf8(await from.read(entry)))?.[0] ?? "")
		}
		const was = await content(archive)

		expect(first?.name).toBe(second?.name)
		await take(o, [
			() => ({ family: "shape", kind: "zOrder", slide: o.slide, shapes: [second?.id ?? 0], to: "back" }),
			background(0, "solid"),
			"save",
			"undo",
			"undo",
			"save"
		])
		expect(await content(o.d.session.package.archive)).toBe(was)
	})

	// A page's timing: the elements named `ids` appear one by one.
	const appearing = (ids: readonly string[]): string =>
		`<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">${ids
			.map(
				id =>
					`<anim:par smil:begin="next"><anim:par smil:begin="0s"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear"><anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="${id}" anim:sub-item="text" smil:attributeName="visibility" smil:to="visible"/></anim:par></anim:par></anim:par>`
			)
			.join("")}</anim:seq></anim:par>`

	it("paragraphs with effects of their own are named when their page or shape is put back, and in a copy", async () => {
		const files = unzipSync(deck())
		const content = strFromU8(files["content.xml"] ?? new Uint8Array())
			.replace('<text:p text:style-name="P1">B</text:p>', '<text:p xml:id="one">B</text:p><text:p xml:id="two">C</text:p>')
			.replace("<presentation:notes>", `${appearing(["one", "two"])}<presentation:notes>`)
		const bytes = zipSync({ ...files, "content.xml": strToU8(content) })
		const copyShape: Step = o => ({ family: "shape", kind: "duplicate", slide: o.slide, shapes: [idOf(o, "B")], dx: 1000, dy: 777 })
		const sequences: readonly (readonly Step[])[] = [
			[background(0, "solid"), "save", "undo", animate("A"), "save"],
			[animate("A"), scaled(0.5), "save", "undo", "save"],
			[remove("B"), "save", "undo", "save"],
			[copyShape, "save", "undo", "save"],
			[noLine, "save", "undo", copySlide, "save", "undo", "save"],
			[noLine, "save", "undo", copySlide, copyShape, "save"]
		]

		for (const steps of sequences) {
			const o = await opened(bytes)

			expect(effects(o.d)).toMatchObject([[{ 3: 0 }, { 3: 1 }], []])
			await take(o, steps)
		}
	})

	// The body of B as `change` leaves it, its paragraphs naming their sources.
	const edited =
		(change: (paragraphs: Paragraph[]) => void): Step =>
		o => {
			const body = structuredClone(shapeOf(o, "B").text) as TextBody

			change(body.paragraphs as Paragraph[])

			return { family: "text", kind: "setText", target: { slide: o.slide, id: idOf(o, "B") }, body }
		}
	const run = (text: string, rPr: RunProps = {}): Paragraph => ({ pPr: {}, runs: [{ kind: "r", text, rPr }] })
	const byParagraphOf =
		(name: string): Step =>
		o => {
			const rows = slideEffects(o.d.session.deck.nodes.get(o.slide)?.timing)
			const preset = effectPreset("entr", 10)

			if (rows.kind !== "effects" || preset === undefined) throw new Error("no effects")

			return addEffectsOp(
				o.slide,
				rows.rows,
				[{ id: idOf(o, name), paragraphs: shapeOf(o, name).text?.paragraphs.length ?? 0 }],
				{ preset, aspect: 4 / 3, byParagraph: true },
				"click"
			) as DeckOp
		}
	const byParagraph = byParagraphOf("B")

	// The deck with `inner` as B's text.
	const withText = (inner: string): Uint8Array => {
		const files = unzipSync(deck())

		files["content.xml"] = strToU8(
			strFromU8(files["content.xml"] ?? new Uint8Array()).replace('<text:p text:style-name="P1">B</text:p>', inner)
		)

		return zipSync(files)
	}

	describe.each([
		["typed in", edited(paragraphs => ((paragraphs[1]?.runs[0] as Run & { text: string }).text += " more"))],
		["made bold", edited(paragraphs => ((paragraphs[1]?.runs[0] as Run & { rPr: RunProps }).rPr = { b: true }))],
		["taken out", edited(paragraphs => paragraphs.splice(0, 1))],
		["split", edited(paragraphs => paragraphs.splice(1, 0, run("Split")))],
		["all typed anew", type]
	] as readonly (readonly [string, Step])[])("one of the paragraphs with effects of their own %s, then its shape", (_name, change) => {
		it.each([
			["deleted", [remove("B")]],
			["grouped", [group]],
			["put in front", [order("B", "front")]],
			["left alone", []]
		] as readonly (readonly [string, readonly Step[]])[])("%s, both undone after a save", async (_then, then) => {
			const undo = Array<Step>(then.length + 1).fill("undo")
			const bytes = withText('<text:p text:style-name="P1">One</text:p><text:p>Two</text:p><text:p>Three</text:p>')

			for (const first of [[], [scaled(0.5), "save", "undo"], [background(0, "solid"), "save", "undo"]] as Step[][]) {
				const o = await opened(bytes)

				await take(o, [...first, byParagraph, "save", change, ...then, "save", ...undo, "save"])
				await take(o, [...undo.map((): Step => "redo"), "save", ...undo])
				await during(o, [change, ...then])
				await take(o, ["save", "undo", ...undo, "save"])
			}
		})
	})

	it("a paragraph an effect names keeps its id when its text is replaced after an undo", async () => {
		const files = unzipSync(withText('<text:p xml:id="pa">One</text:p><text:p>Two</text:p>'))
		const content = strFromU8(files["content.xml"] ?? new Uint8Array()).replace(
			"<presentation:notes>",
			`${appearing(["pa"])}<presentation:notes>`
		)
		const bytes = zipSync({ ...files, "content.xml": strToU8(content) })
		const joined = edited(paragraphs => paragraphs.splice(1, 1))
		const typed = edited(paragraphs => ((paragraphs[0]?.runs[0] as Run & { text: string }).text += " more"))
		const shadow: Step = o => ({
			family: "shape",
			kind: "patchEffects",
			target: { slide: o.slide, id: idOf(o, "B") },
			kinds: ["outerShdw"],
			effects: [{ kind: "outerShdw", blurRad: 0, dist: 36_000, dir: 2_700_000, color: { kind: "srgb", rgb: "000000" } }]
		})

		for (const change of [typed, joined, shadow])
			for (const uploads of [true, false])
				for (const grouped of [true, false]) {
					const o = await opened(bytes)

					if (grouped) await take(o, [group, "save"])
					if (uploads) {
						await take(o, [change])
						await during(o, ["undo"])
					} else await take(o, [change, "save", "undo"])

					await take(o, [type, "save", "undo", "save"])
				}

		await take(await opened(bytes), [type, joined, "save", "undo", shadow, "save", "undo", "save"])
	})

	it.each([
		["removed", unanimated],
		["taken with its shape", remove("A")],
		["put last", o => ({ ...(unanimated(o) as DeckOp & { family: "timing" }), kind: "moveEffect", to: 2 }) as DeckOp]
	] as readonly (readonly [string, Step])[])(
		"an effect %s, that undone while it uploads, keeps its own markup",
		async (_name, change) => {
			const files = unzipSync(deck())
			const content = ["A", "G"]
				.reduce(
					(text, name) => text.replace(`draw:name="${name}"`, `draw:name="${name}" xml:id="i${name}" draw:id="i${name}"`),
					strFromU8(files["content.xml"] ?? new Uint8Array())
				)
				.replace('<text:p text:style-name="P1">B', '<text:p xml:id="iB" text:style-name="P1">B')
				.replace(
					"<presentation:notes>",
					`${appearing(["iA", "iB", "iG"])
						.replaceAll(/(?<="i[AG]" anim:sub-item=)"text"/gu, '"whole"')
						.split(' presentation:preset-id="')
						.map((part, k) => (k === 0 ? part : `presentation:preset-property="P${String(k)}" presentation:preset-id="${part}`))
						.join(" ")}<presentation:notes>`
				)
			const o = await opened(zipSync({ ...files, "content.xml": strToU8(content) }))

			await take(o, [change])
			await during(o, ["undo"])
			await take(o, ["save"])
			expect(await contentOf(o)).toBe(content)
			await take(o, ["redo", "save", "undo", "save"])
			expect(await contentOf(o)).toBe(content)
		}
	)

	it("an effect of a shape put back after its delete keeps its own markup when a later page edit is undone", async () => {
		const files = unzipSync(deck())
		const content = ["A", "G"]
			.reduce(
				(text, name) => text.replace(`draw:name="${name}"`, `draw:name="${name}" xml:id="i${name}" draw:id="i${name}"`),
				strFromU8(files["content.xml"] ?? new Uint8Array())
			)
			.replace('<text:p text:style-name="P1">B', '<text:p xml:id="iB" text:style-name="P1">B')
			.replace(
				"<presentation:notes>",
				`${appearing(["iA", "iB", "iG"]).replaceAll(' presentation:node-type="on-click"', ' smil:end="begin" presentation:preset-property="P"$&')}<presentation:notes>`
			)
		const bytes = zipSync({ ...files, "content.xml": strToU8(content) })

		expect(content).toContain('smil:end="begin"')

		for (const name of ["A", "B", "G"])
			for (const change of [background(0, "solid"), fade])
				for (const uploads of [true, false]) {
					const o = await opened(bytes)

					if (uploads) {
						await take(o, [remove(name)])
						await during(o, ["undo"])
					} else await take(o, [remove(name), "save", "undo"])

					await take(o, [change, "save", "undo", "save"])
					expect(await contentOf(o)).toBe(content)
				}

		// Taken out of a page an undo had put back on the markup it had.
		for (const name of ["A", "B", "G"])
			for (const change of [background(0, "solid"), fade, scaled(0.75)]) {
				const o = await opened(bytes)

				await take(o, [change, "save", "undo", remove(name), "save", "undo", "save"])
				expect(await contentOf(o)).toBe(content)
			}
	})

	it("an effect of a shape's paragraphs is not named by the shape that has its number on the page as read", async () => {
		const bytes = odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${box("A", 1)}${box("B", 9)}</draw:page>` })

		await take(await opened(bytes), [byParagraph, order("B", "back"), "save", byParagraphOf("A"), "save"])
		await take(await opened(bytes), [byParagraph, byParagraphOf("A"), remove("A"), "save", "undo", "save", "redo", "save"])
		await take(await opened(bytes), [byParagraph, remove("A"), "save", "undo", byParagraphOf("A"), "save"])
	})

	it.each([
		["ungrouped, with ids of their own", 2, true, "ungroup"],
		["ungrouped, without", 2, false, "ungroup"],
		["three of them ungrouped", 3, true, "ungroup"],
		["two of three grouped", 3, true, "group"],
		["two of three grouped, without", 3, false, "group"]
	] as const)("effects of paragraphs stay on their shape of a group: %s", async (_name, count, ids, change) => {
		const members = ["A", "B", "C"].slice(0, count)
		const id = (name: string): string => (ids ? ` xml:id="s${name}" draw:id="s${name}"` : "")
		const inner = members
			.map(
				(name, at) =>
					`<draw:custom-shape draw:name="${name}"${id(name)} svg:x="2cm" svg:y="${String(1 + at * 4)}cm" svg:width="8cm" svg:height="3cm"><text:p xml:id="p${name}">One</text:p><text:p>Two</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N"/></draw:custom-shape>`
			)
			.join("")
		const bytes = odpBytes({
			body: `<draw:page draw:name="One" draw:master-page-name="M">${box("T", 14)}<draw:g draw:name="G">${inner}</draw:g>${appearing(members.map(name => `p${name}`))}</draw:page>`
		})

		for (const shorter of ["A", "B"])
			for (const gone of [0, 1])
				for (const uploads of [true, false])
					for (const late of [true, false]) {
						const o = await opened(bytes)
						const gid = idOf(o, "G")
						const restructured: Step = () =>
							change === "group" ? group(o) : { family: "shape", kind: "ungroup", slide: o.slide, group: gid }
						const joined: Step = () => {
							const body = structuredClone(shapeOf(o, shorter).text) as TextBody

							;(body.paragraphs as Paragraph[]).splice(gone, 1)

							return { family: "text", kind: "setText", target: { slide: o.slide, id: idOf(o, shorter) }, body }
						}

						if (change === "group")
							await take(o, [() => ({ family: "shape", kind: "ungroup", slide: o.slide, group: gid }), "save"])

						await take(o, [joined])

						if (uploads) await during(o, ["undo"])
						else await take(o, ["save", "undo"])

						await take(o, [restructured])

						if (late) await during(o, ["undo"])
						else await take(o, ["save", "undo"])

						await take(o, ["save", "redo", "save"])
					}
	})

	it("a paragraph typed under another's element has its own effect", async () => {
		// (The second names the element of the first, as a body given by a macro may.)
		const twice = edited(paragraphs => {
			const second = structuredClone(paragraphs[0] as Paragraph)

			;(second.runs[0] as Run & { text: string }).text = "Two"
			paragraphs.push(second)
		})
		const typed = edited(paragraphs => ((paragraphs[0]?.runs[0] as Run & { text: string }).text += " more"))

		for (const first of [[], ["save", background(0, "solid")]] as Step[][]) {
			const o = await opened()

			await take(o, [byParagraph, twice, ...first])
			await during(o, [typed])
			await take(o, ["undo", order("B", "front"), "save", typed, "save"])
		}
	})

	it("the effects of paragraphs keep their order when a redo after a save takes one out", async () => {
		const bold = edited(paragraphs => ((paragraphs[1]?.runs[0] as Run & { rPr: RunProps }).rPr = { b: true }))
		const without = edited(paragraphs => paragraphs.splice(0, 1))
		// The last effect, A's, put between those of the second paragraph and the third.
		const between: Step = o => {
			const rows = slideEffects(o.d.session.deck.nodes.get(o.slide)?.timing)

			return {
				family: "timing",
				kind: "moveEffect",
				slide: o.slide,
				node: rows.kind === "effects" ? (rows.rows.at(-1)?.id ?? 0) : 0,
				to: 2
			}
		}

		for (const uploads of [false, true]) {
			const o = await opened(withText('<text:p text:style-name="P1">One</text:p><text:p>Two</text:p><text:p>Three</text:p>'))

			await take(o, [byParagraph, animate("A"), between, "save", bold, "save", "undo", without])

			const shown = effects(o.d)

			if (uploads) await during(o, ["undo"])
			else await take(o, ["save", "undo"])

			await take(o, ["redo"])
			expect(effects(o.d)).toEqual(shown)
			await take(o, ["save", "undo", "save"])
		}
	})

	it("an id given on a page put back after its delete was saved is none the page has", async () => {
		const o = await opened(
			odpBytes({
				body: `<draw:page draw:name="One" draw:master-page-name="M"><draw:g draw:name="G" xml:id="gg" draw:id="gg">${box("D", 1).replace("<text:p", '<text:p xml:id="d"')}${box("C", 9)}</draw:g>${appearing(["gg", "d"])}</draw:page><draw:page draw:name="Two" draw:master-page-name="M"/>`
			})
		)
		const gid = idOf(o, "G")
		const ungrouped: Step = () => ({ family: "shape", kind: "ungroup", slide: o.slide, group: gid })
		const typed: Step = () => {
			const body = structuredClone(shapeOf(o, "D").text) as TextBody

			;(body.paragraphs[0]?.runs[0] as Run & { text: string }).text += " more"

			return { family: "text", kind: "setText", target: { slide: o.slide, id: idOf(o, "D") }, body }
		}

		await take(o, [ungrouped, "save", "undo", "save", removeSlide, "save", "undo"])
		await take(o, [typed, "save", rename, "save", "undo", "undo", "save"])
	})

	it("notes typed on a page with effects of its paragraphs take none of their ids", async () => {
		const notes =
			(text: string): Step =>
			o => ({ family: "notes", kind: "setNotes", slide: o.slide, body: { bodyPr: {}, paragraphs: [run(text), run("Two")] } })
		const bytes = odpBytes({
			body: `<draw:page draw:name="One" draw:master-page-name="M">${box("A", 1)}${box("B", 9)}</draw:page><draw:page draw:name="Two" draw:master-page-name="M"/>`
		})

		for (const steps of [
			[byParagraph, "save", notes("Note"), "save", notes("Other"), "save", "undo", "undo", "save"],
			[byParagraph, notes("Note"), "save", notes("Other"), "save"],
			[byParagraph, notes("Note"), copySlide, "save", "undo", "save", "redo", "save"]
		] as Step[][]) {
			const o = await opened(bytes)

			await take(o, [type, ...steps])
		}
	})

	describe("of a group's members, copied with it after an edit of theirs was saved and undone", () => {
		const LISTS =
			'<text:list xml:id="l1"><text:list-item><text:p xml:id="p1">One</text:p></text:list-item></text:list><text:list text:continue-list="l1"><text:list-item><text:p>Two</text:p></text:list-item></text:list>'
		// The group B is in, by its members' ids: on the slide itself, or in another group.
		const holder = (o: Opened): number =>
			o.d.session.deck.nodes.get(o.slide)?.shapes.find(shape => JSON.stringify(shape.children ?? []).includes('"name":"B"'))?.id ?? -1
		const copyGroup: Step = o => ({ family: "shape", kind: "duplicate", slide: o.slide, shapes: [holder(o)], dx: 1000, dy: 777 })
		const inFront: Step = o => ({ family: "shape", kind: "zOrder", slide: o.slide, shapes: [holder(o)], to: "front" })
		const taken: Step = o => ({ family: "shape", kind: "ungroup", slide: o.slide, group: holder(o) })
		const bold = edited(paragraphs => ((paragraphs[1]?.runs[0] as Run & { rPr: RunProps }).rPr = { b: true }))
		const shadow: Step = o => ({
			family: "shape",
			kind: "patchEffects",
			target: { slide: o.slide, id: idOf(o, "B") },
			kinds: ["outerShdw"],
			effects: [{ kind: "outerShdw", blurRad: 0, dist: 38100, dir: 2_700_000, color: { kind: "srgb", rgb: "000000" } }]
		})
		const edits: readonly (readonly [string, readonly Step[]])[] = [
			["typed in", [type]],
			["made bold", [bold]],
			["given a line", [noLine]],
			["given a shadow", [shadow]],
			["taken out of it", [taken]],
			["left alone", []]
		]
		const back = (steps: readonly Step[]): Step[] => steps.map((): Step => "undo")

		it.each(edits)("%s", async (_name, change) => {
			for (const before of [["save"], []] as Step[][]) {
				const start: Step[] = [group, animate("B"), byParagraph, ...before]

				// Duplicated, and duplicated again beside the copies; then copied and pasted, on its page and on another.
				await take(await opened(withText(LISTS)), [
					...start,
					...change,
					"save",
					...back(change),
					copyGroup,
					"save",
					copyGroup,
					"save"
				])

				const o = await opened(withText(LISTS))

				await take(o, [...start, ...change, "save", ...back(change)])

				const paste = await copied(o, o.slide, holder(o))

				await take(o, [paste(0), paste(0), paste(1), "save", "undo", "save", "redo", "save"])

				if (change.length === 0) continue

				const uploaded = await opened(withText(LISTS))

				await take(uploaded, [...start, ...change])
				await during(uploaded, back(change))
				await take(uploaded, [copyGroup, inFront, "save"])
			}
		})
	})

	it("a shape copied beside itself shares none of the ids its lists and paragraphs have", async () => {
		const list =
			'<text:list xml:id="l1"><text:list-item xml:id="li1"><text:p xml:id="p1">B</text:p></text:list-item></text:list><text:list text:continue-list="l1"><text:list-item><text:p>C</text:p></text:list-item></text:list>'
		const bytes = withText(list)
		const copyShape: Step = o => ({ family: "shape", kind: "duplicate", slide: o.slide, shapes: [idOf(o, "B")], dx: 1000, dy: 777 })
		const o = await opened(bytes)

		await take(o, [copyShape, "save", copyShape, copyShape, "save", "undo", "save"])

		const pasted = await copied(o, o.slide, idOf(o, "B"))

		await take(o, [pasted(0), pasted(1), pasted(1), "save", remove("B"), "save", "undo", "save"])
		await take(await opened(bytes), [byParagraph, copySlide, copyShape, "save", copyShape, byParagraph, "save"])

		// Members of a group no save has written yet.
		const copyGroup: Step = o => ({
			family: "shape",
			kind: "duplicate",
			slide: o.slide,
			shapes: [
				o.d.session.deck.nodes.get(o.slide)?.shapes.find(({ children }) => children?.some(({ name }) => name === "B"))?.id ?? -1
			],
			dx: 1000,
			dy: 777
		})

		await take(await opened(bytes), [byParagraph, group, copyGroup, "save", "undo", "save", "redo", copyGroup, "save"])

		// Each copy's second list continues its own first.
		const { archive } = o.d.session.package
		const entry = archive?.get("content.xml")
		const content = archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))
		const continued = [...content.matchAll(/ text:continue-list="([^"]*)"/gu)].map(match => match[1] ?? "")

		expect(continued.length).toBeGreaterThan(5)
		expect(new Set(continued).size).toBe(continued.length)
		expect(continued.every(id => content.includes(`<text:list xml:id="${id}"`))).toBe(true)
	})
})

it("a list continuing that of a shape copied with it continues the copy's", async () => {
	const list = (name: string, attributes: string, y: number): string =>
		box(name, y).replace(
			/<text:p.*<\/text:p>/u,
			`<text:list ${attributes}><text:list-item><text:p>${name}</text:p></text:list-item></text:list>`
		)
	const lists = `${list("A", 'xml:id="l1"', 1)}${list("B", 'xml:id="l2" text:continue-list="l1"', 5)}`
	const deckOf = (shapes: string): Uint8Array =>
		odpBytes({
			body: `<draw:page draw:name="One" draw:master-page-name="M">${shapes}</draw:page><draw:page draw:name="Two" draw:master-page-name="M"></draw:page>`
		})
	const continues = async (o: Opened): Promise<readonly string[]> => {
		const lists = [...(await contentOf(o)).matchAll(/<text:list xml:id="([^"]*)"(?: text:continue-list="([^"]*)")?/gu)]

		// Each second list follows the one it continues.
		return lists.flatMap(([, , continued], k) => (continued === undefined ? [] : [lists[k - 1]?.[1] === continued ? "own" : continued]))
	}

	for (const [names, shapes] of [
		[["G"], `<draw:g draw:name="G">${lists}</draw:g>`],
		[["A", "B"], lists]
	] as const)
		for (const gone of [true, false]) {
			const o = await opened(deckOf(shapes))
			const pasted = await copied(o, o.slide, ...names.map(name => idOf(o, name)))
			const own = Array<string>(gone ? 2 : 3).fill("own")

			await take(o, [...(gone ? names.map(remove) : []), pasted(1), pasted(1), "save"])
			expect(await continues(o)).toEqual(own)
			await take(o, ["undo", "save", "redo", "save"])
			expect(await continues(o)).toEqual(own)
		}
})

it("a connector copied without the shape it is glued to is glued to nothing", async () => {
	const glued =
		'<draw:connector draw:name="K" svg:x1="6cm" svg:y1="4cm" svg:x2="6cm" svg:y2="9cm" draw:start-shape="a" draw:start-glue-point="2" draw:end-shape="b" draw:end-glue-point="0"/>'
	const bytes = odpBytes({
		body: `<draw:page draw:name="One" draw:master-page-name="M">${box("A", 1).replace("<draw:frame", '<draw:frame xml:id="a"')}${box("B", 9).replace("<draw:frame", '<draw:frame xml:id="b"')}${glued}</draw:page>`
	})
	const copy =
		(name: string): Step =>
		o => ({ family: "shape", kind: "duplicate", slide: o.slide, shapes: [idOf(o, name)], dx: 1000, dy: 777 })
	const together: Step = o => ({ family: "shape", kind: "group", slide: o.slide, shapes: [idOf(o, "A"), idOf(o, "K")] })
	const copyGroup: Step = o => ({
		family: "shape",
		kind: "duplicate",
		slide: o.slide,
		shapes: [o.d.session.deck.nodes.get(o.slide)?.shapes.find(({ kind }) => kind === "grpSp")?.id ?? -1],
		dx: 1000,
		dy: 777
	})
	// The ends each connector of the file is glued by.
	const ends = async ({ d }: Opened): Promise<string[]> => {
		const { archive } = d.session.package
		const entry = archive?.get("content.xml")
		const content = archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))

		return [...content.matchAll(/<draw:connector[^>]*>/gu)].map(([tag]) =>
			[...tag.matchAll(/ draw:(start|end)-shape="([^"]*)"/gu)].map(([, end, id]) => `${end ?? ""} ${id ?? ""}`).join()
		)
	}
	const cases: readonly (readonly [readonly Step[], readonly string[]])[] = [
		[
			[copy("K"), "save"],
			["start a,end b", ""]
		],
		[
			[together, copyGroup, "save"],
			["start a,end b", "start a_2"]
		],
		[
			[remove("B"), "save", copy("K"), "save"],
			["start a", ""]
		]
	]

	for (const [steps, expected] of cases) {
		const o = await opened(bytes)

		await take(o, steps)
		expect(await ends(o)).toEqual(expected)
		await take(o, ["undo", "save", "redo", "save"])
	}

	// Its slide copied while the delete of the shape uploads.
	const o = await opened(bytes)

	await take(o, [remove("B")])
	await during(o, [copySlide])
	await take(o, ["save"])
	expect(await ends(o)).toEqual(["start a", "start a_2"])
})

it("a page with a chart that shares an id with another page, put back after its delete was saved, has its chart", async () => {
	const made = await opened()
	const insertChart =
		(at: number): Step =>
		({ d }) =>
			insertChartOp(d.session.deck, d.session.deck.slides[at] as SlideRef, 0, "column", [
				["", "Sales"],
				["Q1", 4 + at]
			])

	await take(made, [insertChart(0), insertChart(1), "save"])

	const files = unzipSync(made.d.drive.files.get(made.d.drive.current) as Uint8Array)

	files["content.xml"] = strToU8(
		strFromU8(files["content.xml"] as Uint8Array).replace(/<draw:frame (?=[^>]*>\s*<draw:object )/gu, '<draw:frame draw:id="chart" ')
	)

	const o = await opened(zipSync(files))
	const charts = async (d: Pick<Opened["d"], "session" | "context">): Promise<number> => {
		for (const slide of d.session.deck.slides) await review(d.context, slide)

		return d.session.deck.slides
			.flatMap(slide => d.session.deck.nodes.get(slide)?.shapes ?? [])
			.filter(({ frame }) => frame?.kind === "chart").length
	}

	expect(await charts(o.d)).toBe(2)
	await take(o, [
		({ d }) => ({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] }),
		"save",
		"undo",
		"save"
	])
	expect(await charts(await driveSession(o.d.drive.files.get(o.d.drive.current) as Uint8Array))).toBe(2)
	await take(o, ["redo", "save", "undo", "save"])
})

it("a copy of a page with a chart given a background, that undone after a save, keeps a chart of its own", async () => {
	const made = await opened()

	await take(made, [
		({ d }) =>
			insertChartOp(d.session.deck, d.session.deck.slides[1] as SlideRef, 0, "column", [
				["", "Sales"],
				["Q1", 4]
			]),
		"save"
	])

	const o = await opened(made.d.drive.files.get(made.d.drive.current))
	const copyTwo: Step = ({ d }) => ({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[1] as SlideRef })

	await take(o, [copyTwo, background(2, "solid"), "save", "undo", "save", "redo", "save", "undo", "undo", "save"])
	await take(o, [copyTwo, background(2, "picture"), "save", "undo"])
	await during(o, [copySlide])
	await take(o, ["save"])

	const { archive } = o.d.session.package
	const entry = archive?.get("content.xml")
	const content = archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))
	const objects = [...content.matchAll(/xlink:href="\.\/(Object [^"/]*)"/gu)].map(match => match[1])

	expect(objects).toHaveLength(2)
	expect(new Set(objects).size).toBe(2)
})

it("a chart put back after its delete was saved is written again after a theme on its page is undone", async () => {
	const o = await opened()
	const chart = ({ d }: Opened): number =>
		d.session.deck.nodes.get(d.session.deck.slides[1] as SlideRef)?.shapes.find(({ frame }) => frame?.kind === "chart")?.id ?? -1
	const themed: Step = ({ d }) => ({
		family: "design",
		kind: "setTheme",
		theme: { kind: "gallery", id: "ember", variant: 0 },
		slides: [d.session.deck.slides[1] as SlideRef]
	})

	await take(o, [
		({ d }) =>
			insertChartOp(d.session.deck, d.session.deck.slides[1] as SlideRef, 0, "column", [
				["", "Sales"],
				["Q1", 4]
			]),
		"save"
	])

	const file = await opened(o.d.drive.files.get(o.d.drive.current))

	await take(file, [
		each => ({ family: "shape", kind: "delete", slide: each.d.session.deck.slides[1] as SlideRef, shapes: [chart(each)] }),
		"save",
		"undo",
		themed,
		"save",
		"undo",
		"save"
	])
	expect(chart(await opened(file.d.drive.files.get(file.d.drive.current)))).toBeGreaterThan(0)
})

describe("an ODP page with a transition", () => {
	it("copied while an edit of it uploads, has ids of its own", async () => {
		const o = await uploading([fade, "save", rename], [copySlide], ["save", order("A", "front"), "save", "undo", "undo", "save"])

		await take(o, ["redo", "save"])
	})
})

describe("a theme on one ODP page of a deck with two master pages, undone while its save uploads", () => {
	const two = (): Uint8Array =>
		odpBytes({
			masters: `${DEFAULT_MASTER}${DEFAULT_MASTER.replace('style:name="M"', 'style:name="N"')}`,
			body: ["N", "M"]
				.map(master => `<draw:page draw:name="${master}" draw:master-page-name="${master}">${box("B", 1)}</draw:page>`)
				.join("")
		})

	it.each([
		["a background", background(1, "gradient")],
		["a size", scaled(0.5)],
		["the theme of the other", theme("harbor", 1)]
	] as readonly (readonly [string, Step])[])("then %s set, saved and undone", async (_name, step) => {
		const onTwo: Step = ({ d }) => ({
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "filen", variant: 0 },
			slides: [d.session.deck.slides[1] as SlideRef]
		})
		const o = await uploading([onTwo], ["undo"], [step, "save", "undo", "save"], two())

		await take(o, [background(0, "gradient"), "save", "undo", "save"])
	})
})

describe("themes on an ODP deck without a master page", () => {
	const bare = (): Uint8Array => odpBytes({ masters: "", body: `<draw:page draw:name="One">${box("B", 1)}</draw:page>` })

	it("a slide added, a theme applied to all, both undone", async () => {
		const o = await opened(bare())

		await take(o, [
			({ d }) => ({ family: "slide", kind: "add", at: 1, layout: d.session.deck.layouts[0] as SlideRef }),
			"save",
			theme("harbor"),
			"save",
			"undo",
			"save",
			"undo",
			"save"
		])
	})

	it("applied and undone, each saved", async () => {
		const o = await opened(bare())

		await take(o, [theme("harbor"), "save", theme("filen"), "save", "undo", "save", "undo", "save", "redo", "save"])
	})

	it("undone while its save uploads", async () => {
		await uploading([theme("harbor")], ["undo"], ["save", "redo", "save"], bare())
	})

	it.each([
		["a gradient", background(0, "gradient")],
		["a picture", background(0, "picture")],
		["a scaled size", scaled(0.5)]
	] as readonly (readonly [string, Step])[])("undone while its save uploads or after it, then %s", async (_name, step) => {
		await uploading([linked("B", 0), "save", theme("harbor")], ["undo"], [step, "save", "undo", "save"], bare())

		const o = await opened(bare())

		await take(o, [theme("harbor"), "save", "undo", "save", step, "save", "undo", "save"])
	})

	it("changed twice, the second undone while its save uploads or after it", async () => {
		const o = await uploading(
			[theme("harbor"), "save", theme("ember"), theme("filen")],
			["undo"],
			["save", theme("harbor"), "save"],
			bare()
		)

		await take(o, ["undo", "save", "undo", "save"])

		const other = await opened(bare())

		await take(other, [theme("harbor"), "save", theme("ember"), theme("filen", 1), "save", "undo", "save"])
	})
})

async function contentOf({ d }: Opened): Promise<string> {
	const { archive } = d.session.package
	const entry = archive?.get("content.xml")

	return archive === undefined || entry === undefined ? "" : decodeUtf8(await archive.read(entry))
}

// Inserts a video, as the session registers a picked file.
async function videoOf(o: Opened): Promise<Step> {
	const bytes = strToU8("\0\0\0\u0018ftypisom\0\0\u0002\0isommp41", true)
	const file: FileLike = {
		size: bytes.length,
		name: "clip.mp4",
		type: "video/mp4",
		slice: (start = 0, end = bytes.length) => ({ arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer) })
	}
	const registered = await mediaCapability.registerMedia(o.d.context, { kind: "file", file })

	if ("reason" in registered) throw new Error(registered.reason)

	return ({ slide }) => ({
		family: "media",
		kind: "insert",
		slide,
		shape: { id: 0, name: "clip.mp4", hidden: false, kind: "pic", xfrm: { ...NEW_BOX } },
		media: { ...registered, poster: image(6, 7) }
	})
}

it("a connector glued to a field its master draws names no shape its page has not", async () => {
	const o = await opened(
		odpBytes({
			body: `<draw:page draw:name="One" draw:style-name="Shown" draw:master-page-name="M">${box("A", 1)}</draw:page>`,
			automatic:
				'<style:style style:name="Shown" style:family="drawing-page"><style:drawing-page-properties presentation:display-page-number="true"/></style:style>'
		})
	)
	const field = o.d.session.deck.nodes.get(o.slide)?.shapes.find(shape => shape.synthetic === true)?.id ?? -1

	expect(field).not.toBe(-1)

	const line: Step = ({ d, slide }) => {
		const op = insertShapeOp(d.session.deck, slide, "line", 0, NEW_BOX) as DeckOp & { family: "shape"; kind: "insert" }

		return { ...op, shape: { ...op.shape, connection: { start: { id: idOf(o, "A"), idx: 1 }, end: { id: field, idx: 1 } } } }
	}

	for (const step of [line, background(0, "solid"), "undo"] as const) {
		await take(o, [step])
		// (A field reads back after the shapes of its page.)
		expect((await o.d.save()).result).toMatchObject({ kind: "written" })

		const content = await contentOf(o)

		expect(content).toMatch(/ draw:start-shape="[^"]+"/u)
		expect(content).not.toContain("draw:end-shape")
	}
})

it("text put back after typing over it was saved keeps what its fields say beyond the model", async () => {
	const named = (name: string, y: number): string =>
		box(name, y).replace("</text:p>", '<text:file-name text:display="name-and-extension">a.odp</text:file-name></text:p>')
	const o = await opened(
		odpBytes({
			body: ["One", "Two"]
				.map(name => `<draw:page draw:name="${name}" draw:master-page-name="M">${named("A", 1)}${named("B", 9)}</draw:page>`)
				.join("")
		})
	)
	const before = await contentOf(o)

	await take(o, [type, "save", "undo", "save"])
	expect(await contentOf(o)).toBe(before)
})

describe("a paragraph whose style inherits what its text no longer has", () => {
	const clear: Step = o => {
		const id = idOf(o, "B")
		const body = structuredClone(o.d.session.deck.nodes.get(o.slide)?.shapes.find(shape => shape.id === id)?.text) as TextBody

		return {
			family: "text",
			kind: "setText",
			target: { slide: o.slide, id },
			body: { ...body, paragraphs: body.paragraphs.map(each => ({ ...each, runs: [{ kind: "r", text: "Plain", rPr: {} }] })) }
		}
	}

	it.each([
		["as opened", []],
		["put back after its delete was saved", [remove("B"), "save", "undo"]],
		["put back after typing over it was saved", [type, "save", "undo"]]
	] as readonly (readonly [string, readonly Step[]])[])("is written plain, %s", async (_name, first) => {
		const o = await opened()

		await take(o, [...first, clear, "save"])
		await take(o, ["undo", "save", "redo", "save"])

		const plain = /<draw:frame draw:name="B".*?<\/draw:frame>/su.exec(await contentOf(o))?.[0] ?? ""

		expect(plain).toContain(">Plain<")
		expect(plain).not.toContain('"P1"')
	})

	it("keeps what else the style says", async () => {
		const o = await opened(
			odpBytes({
				styles: '<style:style style:name="Shared" style:family="paragraph"><style:text-properties fo:font-size="15pt" style:text-scale="80%"/></style:style>',
				automatic:
					'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Shared"><style:paragraph-properties fo:orphans="3"/></style:style>',
				body: `<draw:page draw:name="One" draw:master-page-name="M">${box("B", 5)}</draw:page>`
			})
		)

		await take(o, [clear, "save"])

		const content = await contentOf(o)
		const name = /<text:p text:style-name="([^"]*)">Plain/u.exec(content)?.[1] ?? ""
		const style = new RegExp(`<style:style [^>]*style:name="${name}".*?</style:style>`, "u").exec(content)?.[0] ?? ""

		expect(style).toContain('fo:orphans="3"')
		expect(style).toContain('style:text-scale="80%"')
		expect(style).not.toContain("fo:font-size")
	})
})

it("a title reset to the text area of its new master keeps the ids of its lists", async () => {
	const list = (words: string, id: string, continued = ""): string =>
		`<text:list xml:id="${id}"${continued}><text:list-header><text:p>${words}</text:p></text:list-header></text:list>`
	const o = await opened(
		odpBytes({
			automatic:
				'<style:style style:name="T" style:family="presentation"><style:graphic-properties fo:padding-left="0.7cm" draw:textarea-vertical-align="bottom"/></style:style>',
			body:
				'<draw:page draw:name="One" draw:master-page-name="M"><draw:frame presentation:style-name="T" presentation:class="title" svg:x="3cm" svg:y="2cm" svg:width="8cm" svg:height="3cm">' +
				`<draw:text-box>${list("Title", "l1")}</draw:text-box></draw:frame>${frame("B", 9, `<draw:text-box>${list("Two", "l2", ' text:continue-list="l1"')}</draw:text-box>`)}</draw:page>`
		})
	)
	const before = await contentOf(o)

	await take(o, [theme("harbor"), ({ slide }) => ({ family: "slide", kind: "reset", slide }), "save"])

	const content = await contentOf(o)

	expect(content).toContain('<text:list xml:id="l1">')
	expect(content).toContain(' text:continue-list="l1"')
	await take(o, ["undo", "undo", "save"])
	expect(await contentOf(o)).toBe(before)
})

describe("an ODP page put back on the markup it had", () => {
	it("keeps the markup of shapes taken out of a group before, when two later page edits are undone", async () => {
		const o = await opened(
			odpBytes({
				body: `<draw:page draw:name="One" draw:master-page-name="M">${["A", "B"].map((name, k) => box(name, k * 5).replace("<text:p", '<text:p text:class-names="x"')).join("")}</draw:page>`
			})
		)

		await take(o, [group, "save", "undo", background(0, "solid"), "save", background(0, "gradient"), "save", "undo", "undo", "save"])

		expect([...(await contentOf(o)).matchAll(/ text:class-names="x"/gu)]).toHaveLength(2)
	})

	describe("when a scaled size change is undone", () => {
		const shape = (name: string, x: number, type: string, path: string, inner = ""): string =>
			`<draw:custom-shape draw:name="${name}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><text:p text:style-name="P1">${name}</text:p>` +
			`<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:glue-points="10800 0 0 10800" draw:text-areas="3163 3163 18437 18437" draw:type="${type}"${inner === "" ? "" : ' draw:modifiers="17520"'} draw:enhanced-path="${path}">${inner}</draw:enhanced-geometry></draw:custom-shape>`
		const smiley =
			'<draw:equation draw:name="f0" draw:formula="$0 -15510"/><draw:equation draw:name="f1" draw:formula="17520-?f0 "/><draw:equation draw:name="f2" draw:formula="15510+?f0 "/>' +
			'<draw:handle draw:handle-position="10800 $0" draw:handle-range-y-minimum="15510" draw:handle-range-y-maximum="17520"/>'
		const list = (words: string, continued = ""): string =>
			`<text:list${continued} text:style-name="L1"><text:list-item><text:p text:style-name="P1">${words}</text:p></text:list-item></text:list>`
		const sized = (): Uint8Array =>
			odpBytes({
				automatic:
					'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:margin-left="0cm" fo:text-indent="0cm"/><style:text-properties fo:font-size="18pt"/></style:style>' +
					'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:space-before="0.3cm" text:min-label-width="0.9cm"/></text:list-level-style-number></text:list-style>',
				body:
					'<draw:page draw:name="One" draw:master-page-name="M">' +
					shape("Ellipse", 1, "ellipse", "U 10800 10800 10800 10800 0 360 Z N") +
					shape(
						"Smiley",
						6,
						"smiley",
						"U 10800 10800 10800 10800 0 360 Z N U 7305 7515 1165 1165 0 360 Z N U 14295 7515 1165 1165 0 360 Z N M 4870 ?f1 C 8680 ?f2 12920 ?f2 16730 ?f1 F N",
						smiley
					) +
					`${frame("Lists", 5, `<draw:text-box>${list("One")}${list("Two")}</draw:text-box>`)}${frame(
						"Table",
						10,
						"<table:table><table:table-column/><table:table-column/><table:table-row>" +
							`<table:table-cell>${list("One", ' xml:id="tl1"')}</table:table-cell><table:table-cell>${list("Two", ' xml:id="tl2" text:continue-list="tl1"')}</table:table-cell>` +
							"</table:table-row></table:table>"
					)}</draw:page>`
			})
		const pageOf = async (o: Opened): Promise<string> => /<draw:page .*<\/draw:page>/su.exec(await contentOf(o))?.[0] ?? ""
		const retype =
			(name: string): Step =>
			o => ({ ...(type(o) as DeckOp & { family: "text"; kind: "setText" }), target: { slide: o.slide, id: idOf(o, name) } })

		for (const name of ["Ellipse", "Smiley", "Lists"])
			it.each([
				["after a save", false],
				["while it uploads", true]
			])(`${name}, typed over before and that undone %s, keeps its markup`, async (_name, uploads) => {
				const o = await opened(sized())
				const before = await pageOf(o)

				await take(o, [retype(name)])
				if (uploads) await during(o, ["undo"])
				else await take(o, ["save", "undo"])
				await take(o, [scaled(0.75), "save", "undo", "save"])
				expect(await pageOf(o)).toBe(before)
				await take(o, ["redo", "save", "undo", "save"])
				expect(await pageOf(o)).toBe(before)
			})

		// A table and a text whose elements hold what the model does not say of them.
		const noted = (): Uint8Array =>
			odpBytes({
				automatic:
					'<style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-size="20pt"/></style:style>' +
					'<style:style style:name="ce1" style:family="table-cell"><style:table-cell-properties fo:background-color="#ff0000" fo:padding="0.2cm"/></style:style>',
				body: `<draw:page draw:name="One" draw:master-page-name="M">${frame("B", 1, '<draw:text-box><text:p text:style-name="P1"><text:bookmark text:name="b1"/>Text</text:p></draw:text-box>')}${frame(
					"T",
					10,
					'<table:table><table:table-column table:number-columns-repeated="2"/><table:table-header-rows><table:table-row><table:table-cell table:style-name="ce1"><text:p text:style-name="P1">a</text:p></table:table-cell><table:table-cell><text:p><text:bookmark text:name="b2"/>b</text:p></table:table-cell></table:table-row></table:table-header-rows>' +
						"<table:table-row><table:table-cell><text:p>c</text:p></table:table-cell><table:table-cell><text:p>d<office:annotation><dc:creator>N</dc:creator><text:p>note</text:p></office:annotation></text:p></table:table-cell></table:table-row></table:table>"
				)}</draw:page>`
			})
		const merge: Step = o => ({
			family: "table",
			kind: "merge",
			target: { slide: o.slide, id: idOf(o, "T") },
			range: { row: 0, col: 0, rows: 1, cols: 2 }
		})

		it.each([
			["a cell typed in", typeCell],
			["a cell filled", cellProps({ fill: RED })],
			["cells merged", merge],
			["a column taken out", columns("deleteColumns")],
			["text typed over", type]
		] as const)("%s and saved after it, both undone after that save, keep their markup", async (_name, edit) => {
			for (const between of [[], [order("B", "front")]] as const) {
				const o = await opened(noted())
				const before = await pageOf(o)

				await take(o, [
					scaled(0.75),
					"save",
					edit,
					"save",
					...between,
					...between.map(() => "undo" as const),
					"undo",
					"undo",
					"save"
				])
				expect(await pageOf(o)).toBe(before)
				await take(o, ["redo", "redo", "save", "undo", "undo", "save"])
				expect(await pageOf(o)).toBe(before)
				await take(o, [edit, "save", "undo", "save"])
				expect(await pageOf(o)).toBe(before)
			}
		})

		it("while it uploads, a table whose cells continue one list keeps its markup", async () => {
			for (const steps of [[scaled(0.75)], [scaled(0.75), background(0, "solid")]]) {
				const o = await opened(sized())
				const before = await pageOf(o)

				await take(o, steps)
				await during(
					o,
					steps.map(() => "undo" as const)
				)
				await take(o, ["save"])
				expect(await pageOf(o)).toBe(before)
				await take(o, [retype("Lists"), "save", "undo", "save"])
				expect(await pageOf(o)).toBe(before)
			}
		})
	})

	it("holds a video inserted before the edit undone", async () => {
		const o = await opened()
		const video = await videoOf(o)

		await take(o, [video, "save", fade, "save", "undo", "save", "redo", "save"])

		expect([...(await contentOf(o)).matchAll(/<draw:plugin\b/gu)]).toHaveLength(1)
	})

	it("writes a video grouped since it was inserted", async () => {
		const grouped: Step = o => ({ family: "shape", kind: "group", slide: o.slide, shapes: [idOf(o, "A"), idOf(o, "clip.mp4")] })
		const holder = (o: Opened): number =>
			o.d.session.deck.nodes.get(o.slide)?.shapes.find(shape => shape.children?.some(({ name }) => name === "clip.mp4"))?.id ?? -1
		const taken: Step = o => ({ family: "shape", kind: "delete", slide: o.slide, shapes: [holder(o)] })
		const apart: Step = o => ({ family: "shape", kind: "ungroup", slide: o.slide, group: holder(o) })

		for (const change of [background(0, "solid"), fade, taken, apart])
			for (const saves of [0, 1, 2]) {
				const o = await opened()

				await take(o, [await videoOf(o), ...(saves > 0 ? ["save" as const] : []), grouped, ...(saves > 1 ? ["save" as const] : [])])
				await take(o, [change, "save", "undo", "save", "redo", "save", "undo", "save", change])
				await during(o, ["undo"])
				await take(o, ["save"])

				expect([...(await contentOf(o)).matchAll(/<draw:plugin\b/gu)]).toHaveLength(1)
			}
	})

	it("writes ink drawn before the edit undone as it did", async () => {
		const o = await opened()
		const ink: Step = ({ slide }) => ({
			family: "ink",
			kind: "add",
			slide,
			name: "Ink",
			strokes: [
				{
					points: Float64Array.from([100_000, 100_000, 573_000, 400_000, 700_000, 200_000]),
					width: 9525,
					color: { kind: "srgb", rgb: "FF0000" },
					highlighter: false
				}
			]
		})

		await take(o, [ink, "save"])

		const before = await contentOf(o)

		await take(o, [background(0, "solid"), "save", "undo", "save"])

		expect(before).toContain("<draw:path")
		expect(await contentOf(o)).toBe(before)
	})
})

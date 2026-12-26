import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, TextBody } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { mediaCapability } from "../dom/presentation/engine/media"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile } from "./modelVsFile"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { image } from "./presentationObjectsFixtures"

// Edits undone across saves in an ODP: what the file held that the model has no words of its own for (a macro's click,
// a link to a file beside the deck) and what a save wrote for the session (an inserted medium) are in the file again.

type Drive = Awaited<ReturnType<typeof driveSession>>

const MACRO =
	'<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.Module1.Go?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>'
const RELATIVE = ["../other.odt", "sub/a b.odt", "sub/a%20b.odt?x=1&amp;y=2#top", "file:///C:/dir/x y.odt"]
const links = RELATIVE.map(href => `<text:p>see <text:a xlink:type="simple" xlink:href="${href}">it</text:a> there</text:p>`).join("")
const box = (y: number): string => `svg:x="1cm" svg:y="${String(y)}cm" svg:width="8cm" svg:height="4cm"`
const onPage = (name: string, shapes: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`
const DECK = odpBytes({
	body:
		onPage(
			"One",
			`<draw:rect draw:name="Button" ${box(1)}>${MACRO}<text:p>Go</text:p></draw:rect>` +
				`<draw:frame draw:name="Links" ${box(6)}><draw:text-box>${links}</draw:text-box></draw:frame>`
		) + onPage("Two", `<draw:frame draw:name="Other" ${box(1)}><draw:text-box><text:p>Other</text:p></draw:text-box></draw:frame>`)
})

function content(bytes: Uint8Array): string {
	return strFromU8(unzipSync(bytes, { filter: file => file.name === "content.xml" })["content.xml"] ?? new Uint8Array(0))
}

async function open() {
	const d = await driveSession(DECK, "odp")

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

	return {
		d,
		first,
		second,
		named: (name: string): ShapeNode => d.session.deck.nodes.get(first)?.shapes.find(shape => shape.name === name) as ShapeNode,
		run: async (op: DeckOp): Promise<void> => {
			expect(await d.command(op)).toMatchObject({ ok: true })
		},
		undo: async (steps = 1): Promise<void> => {
			for (let k = 0; k < steps; k++) expect(await d.undo()).toMatchObject({ ok: true })
		},
		save: () => written(d)
	}
}

async function written(d: Drive): Promise<Uint8Array> {
	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })
	expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")

	return saved.bytes as Uint8Array
}

describe("edits undone across saves in an ODP", () => {
	it("a link set over a macro's click gives the macro back", { timeout: 60_000 }, async () => {
		const o = await open()
		const target = { slide: o.first, id: o.named("Button").id }
		const link: DeckOp = { family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "slide", slide: o.second } }

		await o.run(link)
		expect(content(await o.save())).not.toContain("Standard.Module1.Go")
		await o.undo()
		expect(content(await o.save())).toContain(MACRO)

		// With a background and the shape's text changed since, all undone in one save.
		await o.run(link)
		await o.run({
			family: "design",
			kind: "setBackground",
			slides: [o.first],
			background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } } }
		})
		await o.save()
		await o.run({
			family: "text",
			kind: "setText",
			target,
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Typed", rPr: {} }] }] }
		})
		await o.save()
		await o.undo(3)
		expect(content(await o.save())).toBe(content(DECK))
	})

	it("text beside links to files next to the deck keeps each as the file has it", { timeout: 60_000 }, async () => {
		const o = await open()
		const target = { slide: o.first, id: o.named("Links").id }
		const hrefs = (bytes: Uint8Array): string[] =>
			[...content(bytes).matchAll(/<text:a [^>]*xlink:href="([^"]*)"/gu)].map(match => match[1] ?? "")
		const body = structuredClone(o.named("Links").text) as { paragraphs: TextBody["paragraphs"][number][] } & TextBody

		for (const paragraph of body.paragraphs) (paragraph.runs[0] as { text: string }).text = "open "

		// Beside them a copy of each paragraph as a paste brings it, without the source's element.
		body.paragraphs.push(...body.paragraphs.map(({ src: _src, ...paragraph }) => structuredClone(paragraph)))

		await o.run({ family: "text", kind: "setText", target, body })
		expect(hrefs(await o.save())).toEqual([...RELATIVE, ...RELATIVE])
		await o.undo()
		expect(content(await o.save())).toBe(content(DECK))
		await o.run({ family: "shape", kind: "duplicate", slide: o.first, shapes: [target.id], dx: 36_000, dy: 36_000 })
		expect(hrefs(await o.save())).toEqual([...RELATIVE, ...RELATIVE])
	})

	for (const how of ["deleted", "cut"] as const)
		it(`an inserted video's slide ${how} comes back with the video`, { timeout: 60_000 }, async () => {
			const o = await open()
			const bytes = new Uint8Array(400).fill(7)

			bytes.set([
				0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31
			])

			const registered = await mediaCapability.registerMedia(o.d.context, {
				kind: "file",
				file: new File([bytes], "clip.mp4", { type: "video/mp4" })
			} as never)

			await o.run({
				family: "media",
				kind: "insert",
				slide: o.second,
				shape: {
					id: 0,
					name: "clip.mp4",
					hidden: false,
					kind: "pic",
					xfrm: { x: 360_000, y: 360_000, cx: 1_800_000, cy: 1_080_000, rot: 0, flipH: false, flipV: false }
				},
				media: { ...registered, poster: image(16, 9), durationMs: 1000 }
			} as unknown as DeckOp)

			// The medium the page shows, in the package and its manifest.
			const medium = async (saved: Uint8Array): Promise<Uint8Array | undefined> => {
				const path = /<draw:plugin [^>]*xlink:href="(?:\.\/)?([^"]+)"/u.exec(content(saved))?.[1]

				if (path === undefined) return undefined

				const entries = await entriesOf(saved)

				expect(text(entries.get("META-INF/manifest.xml"))).toContain(`manifest:full-path="${path}"`)

				return entries.get(path)
			}

			expect(await medium(await o.save())).toEqual(bytes)

			if (how === "cut")
				expect(await clip(o.d.context, { kind: "slides", slides: [o.second], cut: true } as never)).toMatchObject({ ok: true })

			await o.run({ family: "slide", kind: "delete", slides: [o.second] })
			expect(await medium(await o.save())).toBeUndefined()
			await o.undo()
			expect(await medium(await o.save())).toEqual(bytes)
		})
})

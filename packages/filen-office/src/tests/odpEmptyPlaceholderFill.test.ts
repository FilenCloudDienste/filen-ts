import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { ShapeNode, ShapePropsEdit, SlideRef, TextBody } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { CORPUS_DIR } from "./corpusDir"
import { modelVsFile, reopened } from "./modelVsFile"
import { DEFAULT_MASTER, odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// A fill, line or shadow given to an empty ODP presentation object (presentation:placeholder="true", a prompt nothing
// draws) makes it a drawn object: the save writes it without the placeholder flag and with every graphic property the
// model shows, so the file reads back as the session, and the slide's other edits stay.

const RED = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } as const
const typed = (text: string): TextBody => ({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] })
const has = (name: string): boolean => existsSync(join(CORPUS_DIR, "odp", name))

async function opened(name: string) {
	const d = await driveSession(new Uint8Array(readFileSync(join(CORPUS_DIR, "odp", name))), "odp")
	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	return { d, slide, shapes: d.session.deck.nodes.get(slide)?.shapes ?? [] }
}

const empty = (shape: ShapeNode): boolean =>
	shape.ph !== undefined && !(shape.text?.paragraphs.some(paragraph => paragraph.runs.length > 0) ?? false) && shape.kind === "sp"

describe("a graphic property given to an empty ODP placeholder", () => {
	for (const [name, props] of [
		["lo__tdf156955.odp", { fill: RED }],
		["lo__tdf156955.odp", { ln: { w: 25_400, fill: RED } }],
		["lo__media_embedding.odp", { fill: RED }],
		["lo__LostPlaceholderFill.odp", { ln: { w: 25_400, fill: RED } }]
	] as const)
		it.runIf(has(name))(
			`${name} ${Object.keys(props).join()}: written, read back, the flag dropped`,
			{ timeout: 120_000 },
			async () => {
				const { d, slide, shapes } = await opened(name)
				const target = shapes.find(empty) as ShapeNode
				const other = shapes.find(shape => shape !== target && shape.ph !== undefined && shape.kind === "sp")

				if (other !== undefined)
					expect(
						(await d.command({ family: "text", kind: "setText", target: { slide, id: other.id }, body: typed("My title") })).ok
					).toBe(true)
				expect(
					(
						await d.command({
							family: "shape",
							kind: "setProps",
							target: { slide, id: target.id },
							props: props as ShapePropsEdit
						})
					).ok
				).toBe(true)

				const saved = await d.save()

				expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))
				expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")

				const content = strFromU8(
					unzipSync(saved.bytes as Uint8Array, { filter: file => file.name === "content.xml" })["content.xml"] as Uint8Array
				)

				if (other !== undefined) expect(content).toContain("My title")

				const again = await reopened(saved.bytes as Uint8Array, "odp")
				const first = again.session.deck.slides[0] as SlideRef

				await review(again.context, first)

				const read = again.session.deck.nodes
					.get(first)
					?.shapes.find(shape => shape.name === target.name && shape.ph?.type === target.ph?.type)

				for (const [key, value] of Object.entries(props))
					expect((read?.props as Record<string, unknown> | undefined)?.[key]).toMatchObject(value)
			}
		)

	it.runIf(has("lo__tdf156955.odp"))(
		"filled, then the fill taken off again: the flag comes back and the file reads as the session",
		{ timeout: 120_000 },
		async () => {
			const { d, slide, shapes } = await opened("lo__tdf156955.odp")
			const target = shapes.find(empty) as ShapeNode

			expect(
				(await d.command({ family: "shape", kind: "setProps", target: { slide, id: target.id }, props: { fill: RED } })).ok
			).toBe(true)
			expect((await d.save()).result).toEqual(expect.objectContaining({ kind: "written" }))
			expect(
				(await d.command({ family: "shape", kind: "setProps", target: { slide, id: target.id }, props: { fill: "none" } })).ok
			).toBe(true)

			const saved = await d.save()

			expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))
			expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")
		}
	)

	// An outline object whose own style holds a fill, a line and a shadow the prompt never shows.
	const UNDRAWN =
		'draw:stroke="dash" svg:stroke-width="0.106cm" svg:stroke-color="#ff4000" draw:fill="solid" draw:fill-color="#afd095" draw:shadow="visible" draw:shadow-offset-x="0.2cm" draw:shadow-offset-y="0.2cm" draw:shadow-color="#808080"'
	const styled = (graphic = UNDRAWN): Uint8Array =>
		odpBytes({
			automatic: `<style:style style:name="pr1" style:family="presentation" style:parent-style-name="M-outline1"><style:graphic-properties ${graphic}/></style:style>`,
			styles: '<style:style style:name="M-outline1" style:family="presentation"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
			body: page(
				'<draw:frame presentation:style-name="pr1" svg:x="2cm" svg:y="5cm" svg:width="20cm" svg:height="10cm" presentation:class="outline" presentation:placeholder="true"><draw:text-box/></draw:frame>'
			)
		})
	const frameStyle = (bytes: Uint8Array): { readonly flagged: boolean; readonly attributes: Record<string, string> } => {
		const content = strFromU8(unzipSync(bytes, { filter: file => file.name === "content.xml" })["content.xml"] as Uint8Array)
		const tag = /<draw:frame [^>]*presentation:class="outline"[^>]*>/u.exec(content)?.[0] ?? ""
		const name = /presentation:style-name="([^"]+)"/u.exec(tag)?.[1] ?? ""
		const style = new RegExp(`<style:style style:name="${name}"[^>]*><style:graphic-properties([^>]*)>`, "u").exec(content)?.[1] ?? ""

		return {
			flagged: tag.includes('presentation:placeholder="true"'),
			attributes: Object.fromEntries([...style.matchAll(/([\w:-]+)="([^"]*)"/gu)].map(match => [match[1], match[2]]))
		}
	}

	it("text typed into it is saved as the session shows it, and an undo gives the style back", async () => {
		const d = await driveSession(styled(), "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const target = { slide, id: d.session.deck.nodes.get(slide)?.shapes.find(empty)?.id ?? 0 }

		expect((await d.command({ family: "text", kind: "setText", target, body: typed("Typed") })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))
		expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")
		expect(frameStyle(saved.bytes as Uint8Array)).toMatchObject({
			flagged: false,
			attributes: { "draw:stroke": "none", "draw:fill": "none", "draw:shadow": "hidden" }
		})
		expect((await d.undo()).ok).toBe(true)
		expect(frameStyle((await d.save()).bytes as Uint8Array)).toEqual(frameStyle(styled()))
	})

	it("text typed into one whose style holds a shadow alone leaves the style as it is, undone and done again", async () => {
		const source = styled('draw:stroke="none" draw:fill="none" draw:shadow="visible"')
		const d = await driveSession(source, "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const target = { slide, id: d.session.deck.nodes.get(slide)?.shapes.find(empty)?.id ?? 0 }
		const held = frameStyle(source)
		const save = async (): Promise<ReturnType<typeof frameStyle>> => {
			const saved = await d.save()

			expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))

			return frameStyle(saved.bytes as Uint8Array)
		}

		expect((await d.command({ family: "text", kind: "setText", target, body: typed("Typed") })).ok).toBe(true)
		expect(await save()).toEqual({ flagged: false, attributes: held.attributes })
		expect((await d.undo()).ok).toBe(true)
		expect(await save()).toEqual(held)
		expect((await d.redo()).ok).toBe(true)
		await save()
		expect((await d.undo()).ok).toBe(true)
		expect(await save()).toEqual(held)
	})

	it("text typed into one drawn by the class style of a master with a display name is saved as the session shows it", async () => {
		const outline = (master: string, graphic: string): string =>
			`<style:style style:name="${master}-outline1" style:family="presentation"><style:graphic-properties ${graphic}/></style:style>`
		const d = await driveSession(
			odpBytes({
				automatic: '<style:style style:name="pr1" style:family="presentation"/>',
				styles:
					outline("M", 'draw:stroke="none" draw:fill="none"') +
					outline("My_20_Master", 'draw:stroke="none" draw:fill="solid" draw:fill-color="#afd095"'),
				masters:
					DEFAULT_MASTER + DEFAULT_MASTER.replace('style:name="M"', 'style:name="My_20_Master" style:display-name="My Master"'),
				body: '<draw:page draw:name="Second" draw:master-page-name="My_20_Master"><draw:frame presentation:style-name="pr1" svg:x="2cm" svg:y="5cm" svg:width="20cm" svg:height="10cm" presentation:class="outline" presentation:placeholder="true"><draw:text-box/></draw:frame></draw:page>'
			}),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const target = { slide, id: d.session.deck.nodes.get(slide)?.shapes.find(empty)?.id ?? 0 }

		expect((await d.command({ family: "text", kind: "setText", target, body: typed("Typed") })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))
		expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")
		expect(frameStyle(saved.bytes as Uint8Array)).toMatchObject({ flagged: false, attributes: { "draw:fill": "none" } })
	})

	for (const [what, props] of [
		["line", { ln: { w: 25_400, fill: RED } }],
		["fill", { fill: RED }],
		["shadow", { effects: { effects: [{ kind: "outerShdw", blurRad: 0, dist: 50_800, dir: 0, color: RED.color }] } }]
	] as const)
		it(`a ${what} given to one whose style holds others undrawn is drawn alone, and an undo gives the style back`, async () => {
			const d = await driveSession(styled(), "odp")
			const slide = d.session.deck.slides[0] as SlideRef

			await review(d.context, slide)

			const source = frameStyle(styled())
			const target = { slide, id: d.session.deck.nodes.get(slide)?.shapes.find(empty)?.id ?? 0 }
			const save = async (): Promise<ReturnType<typeof frameStyle>> => {
				const saved = await d.save()

				expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))
				expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")

				return frameStyle(saved.bytes as Uint8Array)
			}

			expect(source.flagged).toBe(true)
			expect((await d.command({ family: "shape", kind: "setProps", target, props: props as ShapePropsEdit })).ok).toBe(true)

			const drawn = await save()

			expect(drawn.flagged).toBe(false)
			expect([
				drawn.attributes["draw:stroke"] !== "none",
				drawn.attributes["draw:fill"] !== "none",
				drawn.attributes["draw:shadow"] !== "hidden"
			]).toEqual([what === "line", what === "fill", what === "shadow"])
			expect((await d.undo()).ok).toBe(true)
			expect(await save()).toEqual(source)
			expect((await d.redo()).ok).toBe(true)
			expect(await save()).toEqual(drawn)
			expect((await d.undo()).ok).toBe(true)
			expect(await save()).toEqual(source)
		})
})

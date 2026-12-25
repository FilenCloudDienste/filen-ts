import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"

// Copies on a page put back on held markup by an undo. A shape the writer keeps as it is, duplicated and saved with a change of its page: the undo of that change alone puts
// the page back on markup without the copy, which is still written from its own.

const SKEWED =
	'<draw:frame draw:name="Skewed" svg:width="4cm" svg:height="2cm" draw:transform="skewX (0.3) translate (2cm 2cm)"><draw:text-box><text:p>Skewed</text:p></draw:text-box></draw:frame>'

const CHANGES: Readonly<Record<string, (slide: SlideRef) => DeckOp>> = {
	"a background": slide => ({
		family: "design",
		kind: "setBackground",
		slides: [slide],
		background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
	}),
	"its master's shapes hidden": slide => ({
		family: "design",
		kind: "setBackground",
		slides: [slide],
		background: undefined,
		keepBackground: true,
		hideGraphics: true
	}),
	"a transition": slide => ({
		family: "transition",
		kind: "set",
		slides: [slide],
		transition: { kind: "fade", namespace: "p", options: {}, durationMs: 700, advance: { onClick: true } }
	})
}

describe("odp: a copy of a shape kept as it is", () => {
	for (const [what, change] of Object.entries(CHANGES))
		it(`${what} saved with it and undone`, async () => {
			const drive = await driveSession(
				odpBytes({
					body: `<draw:page draw:name="One" draw:master-page-name="M">${SKEWED}<draw:rect draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/></draw:page>`
				}),
				"odp"
			)
			const slide = drive.session.deck.slides[0] as SlideRef

			await viewCapability.render(drive.context, [slide])

			const shapes = (): ShapeNode[] => (drive.session.deck.nodes.get(slide) as SlideNode).shapes
			const run = async (op: DeckOp): Promise<void> => expect(await drive.command(op)).toMatchObject({ ok: true })
			const copies = async (): Promise<number> => {
				const { result, bytes } = await drive.save()

				expect(result).toMatchObject({ kind: "written" })

				return text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml")).split(">Skewed<").length - 1
			}

			await run({ family: "shape", kind: "delete", slide, shapes: [shapes()[1]?.id ?? 0] })
			expect(shapes()[0]?.lock).toBe("proofFailed")
			expect(await copies()).toBe(1)
			await run({ family: "shape", kind: "duplicate", slide, shapes: [shapes()[0]?.id ?? 0], dx: 36_000, dy: 0 })
			await run(change(slide))
			expect(await copies()).toBe(2)

			for (const [step, count] of [
				["undo", 2],
				["undo", 1],
				["redo", 2],
				["redo", 2]
			] as const) {
				expect(await drive[step]()).toMatchObject({ ok: true })
				expect(await copies()).toBe(count)
			}
		})
})

describe("odp: a copy of a placeholder on a page that shows its master's fields", () => {
	for (const [what, change] of Object.entries(CHANGES))
		it(`${what} saved after it and undone`, async () => {
			const frame = (kind: string, y: number): string =>
				`<draw:frame presentation:class="${kind}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>${kind}</text:p></draw:text-box></draw:frame>`
			const drive = await driveSession(
				odpBytes({
					automatic:
						'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-footer="true" presentation:display-page-number="true"/></style:style>',
					body: `<draw:page draw:name="One" draw:style-name="dp1" draw:master-page-name="M">${frame("title", 1)}${frame("subtitle", 6)}</draw:page>`
				}),
				"odp"
			)
			const slide = drive.session.deck.slides[0] as SlideRef

			await viewCapability.render(drive.context, [slide])

			const shapes = (drive.session.deck.nodes.get(slide) as SlideNode).shapes
			const run = async (op: DeckOp): Promise<void> => expect(await drive.command(op)).toMatchObject({ ok: true })
			const copies = async (): Promise<number> => {
				const { result, bytes } = await drive.save()

				expect(result).toMatchObject({ kind: "written" })

				return text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml")).split(">subtitle<").length - 1
			}

			expect(shapes.filter(shape => shape.synthetic === true)).toHaveLength(1)
			await run({ family: "shape", kind: "duplicate", slide, shapes: [shapes[1]?.id ?? 0], dx: 36_000, dy: 0 })
			expect(await copies()).toBe(2)
			await run(change(slide))
			expect(await copies()).toBe(2)

			for (const [step, count] of [
				["undo", 2],
				["undo", 1],
				["redo", 2],
				["redo", 2]
			] as const) {
				expect(await drive[step]()).toMatchObject({ ok: true })
				expect(await copies()).toBe(count)
			}
		})
})

describe("odp: the member left in a group of placeholders without names", () => {
	it("is written as itself once the page is back on markup with both", async () => {
		const frame = (kind: string, y: number): string =>
			`<draw:frame presentation:class="${kind}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>${kind}</text:p></draw:text-box></draw:frame>`
		const drive = await driveSession(
			odpBytes({
				body: `<draw:page draw:name="One" draw:master-page-name="M">${frame("title", 1)}${frame("subtitle", 6)}</draw:page>`
			}),
			"odp"
		)
		const slide = drive.session.deck.slides[0] as SlideRef

		await viewCapability.render(drive.context, [slide])

		const own = (): ShapeNode[] => (drive.session.deck.nodes.get(slide) as SlideNode).shapes.filter(shape => shape.synthetic !== true)
		const run = async (op: DeckOp): Promise<void> => expect(await drive.command(op)).toMatchObject({ ok: true })
		const saved = async (): Promise<string[]> => {
			const { result, bytes } = await drive.save()

			expect(result).toMatchObject({ kind: "written" })

			return [
				...text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml")).matchAll(
					/<draw:frame [^>]*presentation:class="(\w+)"[^>]*>.*?<text:p[^>]*>(\w+)</gu
				)
			].map(match => `${match[1] ?? ""} ${match[2] ?? ""}`)
		}

		await run({ family: "shape", kind: "group", slide, shapes: own().map(shape => shape.id), name: "G" })
		await saved()

		const grouped = own()[0]?.children ?? []

		await run({ family: "shape", kind: "delete", slide, shapes: [grouped[0]?.id ?? 0] })
		await run((CHANGES["a background"] as (slide: SlideRef) => DeckOp)(slide))
		expect(await saved()).toEqual(["subtitle subtitle"])
		await drive.undo()
		expect(await saved()).toEqual(["subtitle subtitle"])
		await drive.undo()
		expect((await saved()).sort()).toEqual(["subtitle subtitle", "title title"])
	})
})

describe("odp: shapes made and saved with a change of their page, which is undone alone", () => {
	// What the model does not hold of each: its insets, its glue point and its text's style.
	const STYLES =
		'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties fo:padding-left="1cm" draw:auto-grow-height="false" fo:min-height="1cm"/></style:style><style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:orphans="7"/></style:style>'
	const box = (name: string, x: number): string =>
		`<draw:custom-shape draw:name="${name}" draw:style-name="gr1" svg:x="${String(x)}cm" svg:y="2cm" svg:width="4cm" svg:height="3cm"><text:p text:style-name="P1">Text ${name}</text:p><draw:glue-point draw:id="4" svg:x="1cm" svg:y="0cm"/><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N"/></draw:custom-shape>`
	const resized = (_slide: SlideRef): DeckOp => ({ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })
	const MADE: Readonly<Record<string, (slide: SlideRef, ids: readonly number[]) => DeckOp>> = {
		"a group": (slide, ids) => ({ family: "shape", kind: "group", slide, shapes: ids, name: "G" }),
		"a copy": (slide, ids) => ({ family: "shape", kind: "duplicate", slide, shapes: ids.slice(0, 1), dx: 360_000, dy: 0 })
	}

	for (const [made, make] of Object.entries(MADE))
		for (const [what, change] of Object.entries({ ...CHANGES, "another slide size": resized }))
			for (const moved of [false, true])
				it(`${made}, ${what}${moved ? ", moved after it" : ""}`, async () => {
					const drive = await driveSession(
						odpBytes({
							automatic: STYLES,
							body: `<draw:page draw:name="One" draw:master-page-name="M">${box("A", 1)}${box("B", 8)}</draw:page>`
						}),
						"odp"
					)
					const slide = drive.session.deck.slides[0] as SlideRef

					await viewCapability.render(drive.context, [slide])

					const shapes = (): ShapeNode[] =>
						(drive.session.deck.nodes.get(slide) as SlideNode).shapes.filter(shape => shape.synthetic !== true)
					const run = async (op: DeckOp): Promise<void> => expect(await drive.command(op)).toMatchObject({ ok: true })
					const saved = async (): Promise<readonly [glue: number, groups: number]> => {
						const { result, bytes } = await drive.save()

						expect(result).toMatchObject({ kind: "written" })

						const content = text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml"))

						return [content.split('<draw:glue-point draw:id="4"').length - 1, content.split("<draw:g ").length - 1]
					}

					await run(
						make(
							slide,
							shapes().map(shape => shape.id)
						)
					)
					await run(change(slide))

					const whole = await saved()

					expect(whole).toEqual(made === "a group" ? [2, 1] : [3, 0])
					expect(await drive.undo()).toMatchObject({ ok: true })

					if (moved) {
						const last = shapes().at(-1) as ShapeNode

						await run({
							family: "shape",
							kind: "setXfrm",
							target: { slide, id: last.id },
							xfrm: { ...(last.xfrm as Xfrm), y: 3_600_000 }
						})
					}

					expect(await saved()).toEqual(whole)
					expect(await drive.undo()).toMatchObject({ ok: true })
					expect(await saved()).toEqual(moved ? whole : [2, 0])
				})
})

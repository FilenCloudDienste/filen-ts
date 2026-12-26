import { describe, expect, it } from "vitest"
import { flattenOdp, unflattenOdp } from "../core/odp/flat"
import { groupMapping, IDENTITY, placed, type Affine } from "../core/odp/write/emit/shape"
import { sitePoint } from "../core/presentation/connectors"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { isRefused } from "../core/presentation/refusal"
import { review } from "../dom/presentation/engine/review"
import { driveSession } from "./odpWriteDrive"
import { odpBytes, page } from "./odpFixtures"

// Kept ink flipped or turned (itself or its group) before its first save: the draw:path written draws it where the
// session does, on every later save and undo, packaged and flat.

type Drive = Awaited<ReturnType<typeof driveSession>>

const slideOf = (d: Drive): SlideRef => d.session.deck.slides[0] as SlideRef

async function shapesOf(d: Drive): Promise<readonly ShapeNode[]> {
	await review(d.context, slideOf(d))

	return d.session.deck.nodes.get(slideOf(d))?.shapes ?? []
}

// Every freeform's points as the slide shows them, in thousandths of an inch (914 EMU).
function drawn(shapes: readonly ShapeNode[], m: Affine = IDENTITY): number[][] {
	return shapes.flatMap(shape => {
		if (shape.children !== undefined) {
			const inner = groupMapping(m, shape.xfrm)

			if (isRefused(inner)) throw new Error(inner.reason)

			return drawn(shape.children, inner)
		}

		const geometry = shape.props?.geometry
		const path = geometry?.kind === "custom" ? geometry.paths[0] : undefined

		if (path === undefined || shape.xfrm === undefined) return []

		const box = placed(shape.xfrm, m)
		const out: number[] = []

		for (let k = 0; k < path.coords.length; k += 2) {
			const point = sitePoint(box, ((path.coords[k] ?? 0) * box.cx) / path.w, ((path.coords[k + 1] ?? 0) * box.cy) / path.h)

			out.push(Math.round(point.x / 914), Math.round(point.y / 914))
		}

		return [out]
	})
}

async function inked(): Promise<{ readonly d: Drive; readonly group: ShapeNode }> {
	const d = await driveSession(odpBytes({ body: page('<draw:rect svg:width="1cm" svg:height="1cm"/>') }), "odp")

	await shapesOf(d)
	expect(
		await d.command({
			family: "ink",
			kind: "add",
			slide: slideOf(d),
			name: "Ink",
			strokes: [
				{
					points: new Float64Array([1_000_000, 1_000_000, 2_000_000, 1_500_000, 4_000_000, 1_200_000]),
					width: 28_575,
					color: { kind: "srgb", rgb: "FF0000" },
					highlighter: false
				},
				{
					points: new Float64Array([1_500_000, 2_000_000, 1_600_000, 2_900_000]),
					width: 28_575,
					color: { kind: "srgb", rgb: "00FF00" },
					highlighter: true
				}
			]
		})
	).toMatchObject({ ok: true })

	return { d, group: (await shapesOf(d)).find(shape => shape.kind === "grpSp") as ShapeNode }
}

async function savedAsShown(d: Drive): Promise<void> {
	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })

	const shown = drawn(await shapesOf(d))
	const bytes = saved.bytes as Uint8Array

	expect(drawn(await shapesOf(await driveSession(bytes, "odp")))).toEqual(shown)
	expect(drawn(await shapesOf(await driveSession(await unflattenOdp(await flattenOdp(bytes)), "odp")))).toEqual(shown)
}

const turned = (shape: ShapeNode, box: Partial<Xfrm>): Xfrm => ({ ...(shape.xfrm as Xfrm), ...box })

describe("a freeform mirrored before its first save", () => {
	for (const [name, box] of [
		["horizontally", { flipH: true }],
		["vertically", { flipV: true }],
		["both ways", { flipH: true, flipV: true }],
		["horizontally and turned", { flipH: true, rot: 2_700_000 }],
		["vertically and turned", { flipV: true, rot: 12_000_000 }]
	] as const)
		for (const which of ["group", "stroke"] as const)
			it(`${which} ${name}: saved as shown, also after an edit and undos`, { timeout: 60_000 }, async () => {
				const { d, group } = await inked()
				const shape = which === "group" ? group : (group.children?.[0] as ShapeNode)
				const before = drawn(await shapesOf(d))
				const target = { slide: slideOf(d), id: shape.id }

				expect(await d.command({ family: "shape", kind: "setXfrm", target, xfrm: turned(shape, box) })).toMatchObject({ ok: true })
				expect(drawn(await shapesOf(d))).not.toEqual(before)
				await savedAsShown(d)

				const held = (await shapesOf(d)).find(each => each.id === group.id) as ShapeNode
				const now = which === "group" ? held : (held.children?.[0] as ShapeNode)

				expect(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target,
						xfrm: turned(now, { x: (now.xfrm as Xfrm).x + 720_000 })
					})
				).toMatchObject({ ok: true })
				await savedAsShown(d)
				expect(await d.undo()).toMatchObject({ ok: true })
				await savedAsShown(d)
				expect(await d.undo()).toMatchObject({ ok: true })
				await savedAsShown(d)
				expect(drawn(await shapesOf(d))).toEqual(before)
			})

	it("a stroke given a fill keeps its mirror", { timeout: 60_000 }, async () => {
		const { d, group } = await inked()
		const pen = group.children?.[0] as ShapeNode
		const target = { slide: slideOf(d), id: pen.id }

		expect(await d.command({ family: "shape", kind: "setXfrm", target, xfrm: turned(pen, { flipH: true }) })).toMatchObject({
			ok: true
		})
		await savedAsShown(d)
		expect(
			await d.command({
				family: "shape",
				kind: "setProps",
				target,
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "0000FF" } } }
			})
		).toMatchObject({ ok: true })
		await savedAsShown(d)
	})
})

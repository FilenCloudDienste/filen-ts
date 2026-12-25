import { expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { openOdpDeck, slideAt } from "./odpWriteFixtures"

// A save takes a deleted shape's automatic style out of content.xml; the shape an undo puts back names it, and an edit of
// that shape derives a new style from it, everything it says kept.

it("keeps the rest of a retired style in the style an edit of the restored shape derives", async () => {
	const d = await driveSession(
		odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-color="#00ff00" svg:stroke-width="0.1cm" draw:fill="none"/></style:style>',
			body:
				'<draw:page draw:name="One" draw:master-page-name="M">' +
				'<draw:rect draw:name="Box" draw:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm"/></draw:page>'
		}),
		"odp"
	)
	const slide = d.session.deck.slides[0] as SlideRef
	const source = (await odpParts(d.session.deck)?.slide(slide))?.shapes[0]
	const id = source?.id ?? -1
	const fill = (rgb: string): DeckOp => ({
		family: "shape",
		kind: "setProps",
		target: { slide, id },
		props: { fill: { kind: "solid", color: { kind: "srgb", rgb } } }
	})
	const save = async () => {
		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })

		return slideAt(await openOdpDeck(bytes ?? new Uint8Array()), 0).shapes
	}

	expect(await d.command(fill("FF0000"))).toMatchObject({ ok: true })
	await save()
	expect(await d.command({ family: "shape", kind: "delete", slide, shapes: [id] })).toMatchObject({ ok: true })
	expect(await save()).toEqual([])
	expect(await d.undo()).toMatchObject({ ok: true })
	expect(await d.command(fill("0000FF"))).toMatchObject({ ok: true })

	const [shape] = await save()

	expect(shape?.props?.fill).toMatchObject({ kind: "solid", color: { rgb: "0000FF" } })
	expect(shape?.props?.ln).toEqual(source?.props?.ln)
})

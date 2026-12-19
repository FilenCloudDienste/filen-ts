import { describe, expect, it } from "vitest"
import { applyOp, opTouches } from "../core/presentation/edit/apply"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { emitPptx } from "../core/pptx/write/emit"
import { odpApplier, odpDeck, openOdpDeck, saveDeck, slideAt } from "./odpWriteFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { openDeck, partsOf, saveEdits, slideNode, text } from "./pptxWriteFixtures"
import { editHarness, P14 } from "./presentationEditFixtures"
import { context } from "./showSettingsFixtures"

// Rehearse Timings kept: each slide's advance-after time set by the setAdvance op with the rest of its transition as
// it was (a p14 kind and its fallback, a push), an instant cut for a slide without one, its undo, and the timings
// written by the pptx and ODP saves.

const EMIT = { emit: emitPptx }

const RIPPLE =
	'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice ' +
	P14 +
	' Requires="p14"><p:transition spd="slow" p14:dur="1500"><p14:ripple dir="ld"/></p:transition></mc:Choice><mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>'

function deck(): Uint8Array {
	const title = (value: string): string => sp(2, "Title 1", 'type="title"', "", body(para(value)))

	return buildPptx({
		slides: [
			{ shapes: title("One"), after: RIPPLE },
			{ shapes: title("Two"), after: '<p:transition spd="med" advClick="0"><p:push dir="u"/></p:transition>' },
			{ shapes: title("Three") }
		]
	})
}

function timings(entries: readonly (readonly [SlideRef | undefined, number])[]): DeckOp {
	return {
		family: "transition",
		kind: "setAdvance",
		timings: entries.map(([slide, afterMs]) => {
			if (slide === undefined) throw new Error("no slide")

			return { slide, afterMs }
		})
	}
}

describe("rehearsed timings", () => {
	it("sets each slide's advance time, keeping the rest of its transition, and the undo puts every one back", async () => {
		const opened = await openDeck(deck())
		const [one, two, three] = opened.deck.slides
		const before = [0, 1, 2].map(index => structuredClone(slideNode(opened, index).transition))
		const op = timings([
			[one, 3210.4],
			[two, 0],
			[three, 1500]
		])
		const result = applyOp(opened.deck, op, context)

		if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

		expect(slideNode(opened, 0).transition).toMatchObject({
			kind: "ripple",
			namespace: "p14",
			durationMs: 1500,
			options: { dir: "ld" },
			advance: { onClick: true, afterMs: 3210 }
		})
		expect(slideNode(opened, 0).transition?.fallback).toBeDefined()
		expect(slideNode(opened, 1).transition).toMatchObject({ kind: "push", advance: { onClick: false, afterMs: 0 } })
		expect(slideNode(opened, 2).transition).toEqual({
			kind: "cut",
			namespace: "p",
			options: {},
			advance: { onClick: true, afterMs: 1500 }
		})
		expect(opTouches(op)).toEqual(
			[one, two, three].map(slide => ({ kind: "slide", slide, dirt: { kind: "slidePart", part: "transition" } }))
		)

		for (const back of result.inverse.ops) expect(applyOp(opened.deck, back, context)).toMatchObject({ kind: "applied" })

		expect([0, 1, 2].map(index => slideNode(opened, index).transition)).toEqual(before)
	})

	it("refuses timings it cannot write, changing no slide", async () => {
		const opened = await openDeck(deck())
		const [one, two] = opened.deck.slides
		const before = structuredClone(slideNode(opened, 0).transition)

		for (const [op, reason] of [
			[timings([]), "malformed"],
			[
				timings([
					[one, 1000],
					[one, 2000]
				]),
				"malformed"
			],
			[timings([[one, -1]]), "unsupported"],
			[timings([[one, Number.NaN]]), "unsupported"],
			[timings([[one, 86_399_001]]), "unsupported"],
			[timings([[opened.deck.layouts[0], 1000]]), "unsupported"],
			[
				timings([
					[two, 1000],
					[opened.deck.masters[0], 1000]
				]),
				"unsupported"
			]
		] as const) {
			expect(applyOp(opened.deck, op, context), JSON.stringify(op)).toMatchObject({ kind: "refused", reason })
			expect(slideNode(opened, 0).transition).toEqual(before)
			expect(slideNode(opened, 1).transition?.advance.afterMs).toBeUndefined()
		}
	})

	it("saves the timings with the show set to use them, the p14 kind kept with its fallback, read back as set", async () => {
		const h = await editHarness(deck(), EMIT)
		const slides = await Promise.all([0, 1, 2].map(index => h.slide(index)))
		const show = { ...h.session.deck.show, useTimings: true }

		expect(
			(
				await h.command({
					family: "batch",
					kind: "batch",
					ops: [
						timings([
							[slides[0]?.ref, 4000],
							[slides[2]?.ref, 2500]
						]),
						{ family: "presentation", kind: "setShow", show }
					]
				})
			).ok
		).toBe(true)

		const saved = await saveEdits(h, 1)
		const reopened = await openDeck(saved)

		expect(slideNode(reopened, 0).transition).toMatchObject({ kind: "ripple", advance: { afterMs: 4000 } })
		expect(slideNode(reopened, 1).transition).toMatchObject({ kind: "push", advance: { onClick: false } })
		expect(slideNode(reopened, 1).transition?.advance.afterMs).toBeUndefined()
		expect(slideNode(reopened, 2).transition).toMatchObject({ advance: { onClick: true, afterMs: 2500 } })
		expect(reopened.deck.show.useTimings).toBe(true)

		const one = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(one).toContain('<p14:ripple dir="ld"/>')
		expect(one).toContain('<p:transition spd="slow" advTm="4000" p14:dur="1500">')
		expect(one).toMatch(/<mc:Fallback><p:transition spd="slow" advTm="4000">/u)
		h.close()
	})

	it("writes an ODP page's timing and reads it back, the other pages left", async () => {
		const opened = await openOdpDeck(odpDeck())
		const apply = odpApplier(opened)

		expect(apply(timings([[slideAt(opened, 1).ref, 6500]]))).toBeUndefined()

		const read = await openOdpDeck((await saveDeck(opened)).bytes)

		expect(slideAt(read, 1).transition?.advance.afterMs).toBe(6500)
		expect(slideAt(read, 2).transition?.advance.afterMs).toBeUndefined()
	})
})

import { describe, expect, it } from "vitest"
import type { Transition } from "../core/anim/model"
import type { TransitionPatch } from "../core/anim/presets/transitions/patch"
import { applyOp, opTouches } from "../core/presentation/edit/apply"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { emitPptx } from "../core/pptx/write/emit"
import { driveSession } from "./odpWriteDrive"
import { odpApplier, odpDeck, openOdpDeck, saveDeck, slideAt } from "./odpWriteFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { openDeck, partsOf, rebaseSession, saveEdits, slideNode, text } from "./pptxWriteFixtures"
import { editHarness } from "./presentationEditFixtures"
import { context } from "./showSettingsFixtures"

// One field of the transitions of several slides changed (transition patch): each slide keeps the rest of its own.

const EMIT = { emit: emitPptx }
const PUSH = '<p:transition spd="med" advTm="5000"><p:push dir="u"/></p:transition>'
const FADE = '<p:transition spd="slow" advClick="0"><p:fade/></p:transition>'
const FILE_OWN = "<p:transition><p:sparkle/></p:transition>"

function deck(after: readonly (string | undefined)[] = [PUSH, FADE, undefined]): Uint8Array {
	return buildPptx({
		slides: after.map(markup => ({
			shapes: sp(2, "Title 1", 'type="title"', "", body(para("Title"))),
			...(markup === undefined ? {} : { after: markup })
		}))
	})
}

function patched(slides: readonly SlideRef[], patch: TransitionPatch): DeckOp {
	return { family: "transition", kind: "patch", slides, patch }
}

async function transitions(patch: TransitionPatch, after?: readonly (string | undefined)[]): Promise<(Transition | undefined)[]> {
	const opened = await openDeck(deck(after))
	const slides = [...opened.deck.slides]
	const before = slides.map((_, index) => structuredClone(slideNode(opened, index).transition))
	const result = applyOp(opened.deck, patched(slides, patch), context)

	if (result.kind !== "applied") throw new Error(`refused: ${String(result.detail)}`)

	const now = slides.map((_, index) => slideNode(opened, index).transition)

	for (const back of result.inverse.ops) expect(applyOp(opened.deck, back, context)).toMatchObject({ kind: "applied" })

	expect(slides.map((_, index) => slideNode(opened, index).transition)).toEqual(before)

	return now
}

describe("a transition patch on several slides", () => {
	it("changes one half of the advance and keeps each slide's effect, options, duration and the other half", async () => {
		const before = await transitions({})
		const click = await transitions({ onClick: false })

		const { src: _src, ...push } = before[0] as Transition

		// Without the file's element, whose fallback no longer says it.
		expect(click[0]).toEqual({ ...push, advance: { onClick: false, afterMs: 5000 } })
		expect(click[0]).toMatchObject({ kind: "push", options: { dir: "u" } })
		expect(click[1]).toEqual(before[1])
		expect(click[2]).toEqual({ kind: "cut", namespace: "p", options: {}, advance: { onClick: false } })

		const after = await transitions({ afterMs: 3000 })

		expect(after.map(each => each?.kind)).toEqual(["push", "fade", "cut"])
		expect(after.map(each => each?.advance)).toEqual([
			{ onClick: true, afterMs: 3000 },
			{ onClick: false, afterMs: 3000 },
			{ onClick: true, afterMs: 3000 }
		])

		const never = await transitions({ afterMs: "none" })

		expect(never[0]?.advance).toEqual({ onClick: true })
		expect(never[2]).toBeUndefined()
	})

	it("gives a duration to the slides that have one to change", async () => {
		const [push, fade, none, cut] = await transitions({ durationMs: 1200 }, [
			PUSH,
			FADE,
			undefined,
			"<p:transition><p:cut/></p:transition>"
		])

		expect(push).toMatchObject({ kind: "push", durationMs: 1200, advance: { onClick: true, afterMs: 5000 } })
		expect(push?.speed).toBeUndefined()
		expect(fade).toMatchObject({ kind: "fade", durationMs: 1200 })
		expect(none).toBeUndefined()
		expect(cut?.durationMs ?? 0).toBe(0)
	})

	it("gives an option to the slides with its effect only", async () => {
		const [push, fade, none] = await transitions({ options: { kind: "push", namespace: "p", values: { dir: "l" } } })

		expect(push).toMatchObject({ kind: "push", options: { dir: "l" }, advance: { onClick: true, afterMs: 5000 } })
		expect(fade).toMatchObject({ kind: "fade" })
		expect(fade?.options["dir"]).toBeUndefined()
		expect(none).toBeUndefined()
	})

	it("sets and removes a sound, and repeats only the slides' embedded ones", async () => {
		const sound = "<p:sndAc><p:endSnd/></p:sndAc>"
		const stop = `<p:transition><p:fade/>${sound}</p:transition>`

		expect((await transitions({ sound: { kind: "stop" } })).map(each => [each?.kind, each?.sound?.kind])).toEqual([
			["push", "stop"],
			["fade", "stop"],
			["cut", "stop"]
		])
		expect((await transitions({ sound: "none" }, [stop, undefined])).map(each => [each?.kind, each?.sound])).toEqual([
			["fade", undefined],
			[undefined, undefined]
		])
		expect((await transitions({ loop: true }, [stop, undefined])).map(each => each?.sound)).toEqual([{ kind: "stop" }, undefined])
	})

	it("puts an effect on every slide, each keeping its own advance and sound", async () => {
		const effect = { kind: "wipe", namespace: "p", options: { dir: "d" }, durationMs: 1000 } as const
		const [push, fade, none] = await transitions({ effect })

		expect(push).toEqual({ ...effect, advance: { onClick: true, afterMs: 5000 } })
		expect(fade).toEqual({ ...effect, advance: { onClick: false } })
		expect(none).toEqual({ ...effect, advance: { onClick: true } })
	})

	it("times a slide whose effect the catalog does not have, and refuses fields it cannot write", async () => {
		expect((await transitions({ afterMs: 1000 }, [FILE_OWN]))[0]).toMatchObject({ kind: "sparkle", advance: { afterMs: 1000 } })

		const opened = await openDeck(deck())
		const slides = [...opened.deck.slides]

		for (const patch of [
			{ durationMs: 60_000 },
			{ afterMs: -1 },
			{ effect: { kind: "sparkle", namespace: "p", options: {} } },
			{ sound: { kind: "embedded", part: "inserted:4", loop: false } }
		] satisfies TransitionPatch[])
			expect(applyOp(opened.deck, patched(slides, patch), context), JSON.stringify(patch)).toMatchObject({ kind: "refused" })

		expect(opTouches(patched(slides, { onClick: false }))).toHaveLength(3)
	})

	it("writes the file's own element again once undone, and the change before it when only the last is undone", async () => {
		const h = await editHarness(deck(), EMIT)
		const slides = await Promise.all([0, 1, 2].map(index => h.slide(index)))
		const refs = slides.map(slide => slide.ref)

		expect((await h.command(patched(refs, { afterMs: 1000 }))).ok).toBe(true)
		expect((await h.command(patched(refs, { afterMs: 2000 }))).ok).toBe(true)
		expect((await h.undo()).ok).toBe(true)

		const saved = await saveEdits(h, 1)
		const first = await openDeck(saved)

		await rebaseSession(h, deck(), saved)

		expect([0, 1, 2].map(index => slideNode(first, index).transition)).toMatchObject([
			{ kind: "push", options: { dir: "u" }, advance: { onClick: true, afterMs: 1000 } },
			{ kind: "fade", advance: { onClick: false, afterMs: 1000 } },
			{ kind: "cut", advance: { onClick: true, afterMs: 1000 } }
		])

		expect((await h.undo()).ok).toBe(true)
		expect((await h.redo()).ok).toBe(true)
		expect((await h.undo()).ok).toBe(true)

		const one = text((await partsOf(await saveEdits(h, 2))).get("ppt/slides/slide1.xml"))

		expect(one).toContain(PUSH)
		h.close()
	})

	it("undoes a change on a copy of a slide back to what the copied slide had", async () => {
		const d = await driveSession(deck(), "pptx")
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
		const source = d.session.deck.slides[0] as SlideRef

		await run({ family: "transition", kind: "setAdvance", timings: [{ slide: source, afterMs: 1000 }] })
		await run({ family: "slide", kind: "duplicate", slide: source })

		const copy = d.session.deck.slides[1] as SlideRef

		await run(patched([copy], { durationMs: 2000 }))
		expect(await d.undo()).toMatchObject({ ok: true })

		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })

		const read = await openDeck(bytes as Uint8Array)

		for (const index of [0, 1])
			expect(slideNode(read, index).transition).toMatchObject({ kind: "push", advance: { onClick: true, afterMs: 1000 } })
	})

	it("undoes a change after another on a slide with an advance time past what an edit may set", async () => {
		const opened = await openDeck(deck(['<p:transition advTm="90000000"><p:fade/></p:transition>']))
		const slides = [...opened.deck.slides]

		expect(applyOp(opened.deck, patched(slides, { onClick: false }), context)).toMatchObject({ kind: "applied" })

		const second = applyOp(opened.deck, patched(slides, { durationMs: 900 }), context)

		if (second.kind !== "applied") throw new Error(String(second.detail))

		for (const back of second.inverse.ops) expect(applyOp(opened.deck, back, context)).toMatchObject({ kind: "applied" })

		expect(slideNode(opened, 0).transition).toMatchObject({ durationMs: 500, advance: { onClick: false, afterMs: 90_000_000 } })
	})

	it("times an ODP page without another transition", async () => {
		const opened = await openOdpDeck(odpDeck())
		const apply = odpApplier(opened)
		const refs = [slideAt(opened, 1).ref, slideAt(opened, 2).ref]

		expect(
			apply({
				family: "transition",
				kind: "set",
				slides: [refs[0] as SlideRef],
				transition: { kind: "push", namespace: "p", options: { dir: "u" }, durationMs: 900, advance: { onClick: true } }
			})
		).toBeUndefined()
		expect(apply(patched(refs, { afterMs: 6500 }))).toBeUndefined()

		const read = await openOdpDeck((await saveDeck(opened)).bytes)

		expect(slideAt(read, 1).transition).toMatchObject({
			kind: "push",
			options: { dir: "u" },
			durationMs: 900,
			advance: { afterMs: 6500 }
		})
		expect(slideAt(read, 2).transition?.advance.afterMs).toBe(6500)
	})
})

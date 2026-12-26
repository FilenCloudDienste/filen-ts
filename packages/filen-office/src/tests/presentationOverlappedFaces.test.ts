import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import type { SlideRender } from "../core/presentation/output"
import { fontRequests } from "../core/presentation/text/body"
import { resolveBody } from "../core/presentation/text/resolve"
import type { Slicing } from "../core/slicing"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { presentationTextServices, renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { HmtxMeasurer, nodeFontAssets } from "./layoutFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { frameIn } from "./smartartDriveFixtures"

// Renders that overlap while faces load: each answers with text laid out in the faces it asked for itself, whichever
// of them the other loaded first, and a render whose faces were all ready is not made twice.

type Drive = Awaited<ReturnType<typeof driveSession>>

const text = (id: number, face: string): string =>
	sp(
		id,
		`T${String(id)}`,
		undefined,
		`${xfrm(100_000, 100_000 * id, 9_000_000, 500_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(
			`<a:p><a:r><a:rPr lang="en-GB"><a:latin typeface="${face}"/></a:rPr><a:t>The quick brown fox jumps over the lazy dog</a:t></a:r></a:p>`
		)
	)
const texts = (...faces: readonly string[]): string => faces.map((face, at) => text(2 + at, face)).join("")

// The font files read, each held until its gate opens.
let gates: { readonly match: RegExp; readonly open: Promise<void> }[] = []

function gate(match: RegExp): () => void {
	const held = Promise.withResolvers<void>()

	gates.push({ match, open: held.promise })

	return held.resolve
}

beforeEach(() => {
	gates = []
	installPresentationRealm({
		text: {
			fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
			replayFonts: true,
			fontAssets: {
				...nodeFontAssets,
				read: async file => {
					for (const { match, open } of gates) if (match.test(file)) await open

					return nodeFontAssets.read()
				}
			},
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: () => undefined,
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterEach(() => {
	installPresentationRealm(undefined)
})

async function open(...slides: readonly string[]): Promise<{ readonly d: Drive; readonly refs: readonly SlideRef[] }> {
	const d = await driveSession(buildPptx({ slides: slides.map(shapes => ({ layout: 2, shapes })) }), "pptx")

	return { d, refs: d.session.deck.slides }
}

// Slices of no length: a render waits at every pause, and runs what `at` has for that pause first.
function slicing(at: Readonly<Record<number, () => Promise<unknown>>> = {}): { readonly slicing: Slicing; readonly pauses: () => number } {
	let pauses = 0

	return {
		slicing: {
			sliceMs: 0,
			now: () => performance.now(),
			pause: async () => {
				await at[++pauses]?.()
				await new Promise(resolve => setImmediate(resolve))
			}
		},
		pauses: () => pauses
	}
}

const turn = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

function laidOut(render: SlideRender): unknown {
	return render.layers.map(({ role, text: own, drawing }) => [
		role,
		own?.styles.map(({ font }) => font),
		own === undefined ? null : [...own.page.fragmentFloats],
		[...drawing.coords]
	])
}

// Pauses of a render spread over reading its slide's parts, the first texts laid out and the last ones.
const PAUSES = Array.from({ length: 10 }, (_, k) => 8 + 2 * k)

describe("a render another one overlaps", () => {
	it("is laid out in a face the other one loaded and finished with meanwhile", async () => {
		for (const at of PAUSES) {
			const { d, refs } = await open(texts(...Array.from({ length: 12 }, () => "Calibri")), texts("Calibri"))
			const [many, one] = refs as [SlideRef, SlideRef]
			const overlapped = await renderSlideFor(
				{ ...d.context, slicing: slicing({ [at]: () => renderSlideFor(d.context, one) }).slicing },
				many
			)

			expect(laidOut(overlapped), `at pause ${String(at)}`).toEqual(laidOut(await renderSlideFor(d.context, many)))
		}
	})

	it("waits for each face it asked for, not for the last load begun", async () => {
		// (Pauses of the first layout: it goes no further while the face is loading.)
		for (const at of PAUSES.slice(0, 5)) {
			gates = []

			const { d, refs } = await open(texts("Calibri", ...Array.from({ length: 6 }, () => "Cambria")), texts("Calibri"))
			const [both, one] = refs as [SlideRef, SlideRef]
			const load = gate(/carlito/iu)
			let other: Promise<SlideRender> | undefined
			let answered = false
			const render = renderSlideFor(
				{
					...d.context,
					slicing: slicing({
						// The other render is loading Calibri when this one goes on to Cambria.
						[at]: async () => {
							other = renderSlideFor(d.context, one)
							await turn()
						}
					}).slicing
				},
				both
			).then(result => {
				answered = true

				return result
			})

			while (other === undefined) await turn()

			await turn()
			await turn()
			expect(answered, `at pause ${String(at)}`).toBe(false)
			load()

			const result = await render

			await other
			expect(laidOut(result), `at pause ${String(at)}`).toEqual(laidOut(await renderSlideFor(d.context, both)))
		}
	})

	it("is laid out in a face the editor's own layout loaded meanwhile", async () => {
		for (const at of PAUSES) {
			const { d, refs } = await open(texts(...Array.from({ length: 12 }, () => "Calibri")), texts("Arial"))
			const [many, one] = refs as [SlideRef, SlideRef]
			await pptxParts(d.session.deck)?.slide(many)

			const editor = await presentationTextServices.shapeText(d.session, { slide: one, id: 2 }, d.context.slicing)

			const typed = d.session.deck.nodes.get(many)?.shapes[0]?.text

			if (editor.kind !== "shapeText" || typed === undefined) throw new Error("refused")

			const overlapped = await renderSlideFor(
				{
					...d.context,
					slicing: slicing({
						[at]: () => editor.prepare(fontRequests(resolveBody(typed, editor.context)))
					}).slicing
				},
				many
			)

			expect(laidOut(overlapped), `at pause ${String(at)}`).toEqual(laidOut(await renderSlideFor(d.context, many)))
		}
	})

	it("draws a diagram laid out in its faces, whichever of the two laid it out first", async () => {
		const { d, refs } = await open(texts(...Array.from({ length: 4 }, () => "Calibri")))
		const [slide] = refs as [SlideRef]
		const insert: DeckOp = {
			family: "smartart",
			kind: "insert",
			slide,
			shape: {
				id: 0,
				name: "Diagram",
				hidden: false,
				kind: "frame",
				xfrm: { x: 100_000, y: 1_000_000, cx: 4_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }
			} as ShapeNode,
			layout: { uniqueId: "urn:filen:smartart:layout:process-basic", source: "gallery" },
			texts: ["A longer first label that wraps", "Beta"]
		}

		expect(await d.command(insert)).toMatchObject({ ok: true })
		expect(frameIn(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBeDefined()

		const [first, second] = await Promise.all([
			renderSlideFor({ ...d.context, slicing: slicing().slicing }, slide),
			renderSlideFor({ ...d.context, slicing: slicing().slicing }, slide)
		])
		const settled = laidOut(await renderSlideFor(d.context, slide))

		expect(laidOut(first)).toEqual(settled)
		expect(laidOut(second)).toEqual(settled)
	})
})

describe("a render whose faces are all ready", () => {
	it("is made once, whatever faces another one asks for meanwhile", async () => {
		const { d, refs } = await open(texts("Calibri", "Calibri", "Calibri"), texts("Cambria"))
		const [ready, one] = refs as [SlideRef, SlideRef]

		await renderSlideFor(d.context, ready)

		const alone = slicing()

		await renderSlideFor({ ...d.context, slicing: alone.slicing }, ready)

		const beside = slicing({ 2: () => renderSlideFor(d.context, one) })

		await renderSlideFor({ ...d.context, slicing: beside.slicing }, ready)
		expect(alone.pauses()).toBeGreaterThan(2)
		expect(beside.pauses()).toBe(alone.pauses())
	})
})

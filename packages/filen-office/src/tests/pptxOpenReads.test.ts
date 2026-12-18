import { describe, expect, it } from "vitest"
import { bytesSource, type ByteSource } from "@filen/office/core/opc"
import { openPptx } from "../core/pptx/package"
import { buildPptx, DEFAULT_LAYOUTS, sp } from "./pptxFixtures"

// Opening a deck over a source where every read is a round trip (the range port): the .rels parts, each slide's
// relationships and its hidden-flag peek are independent reads, kept in flight together rather than awaited one
// after another, and what they give is the same as reading them in order.

const SLIDES = 40

// A source whose reads resolve a macrotask later, counting how many are pending at once.
function remote(bytes: Uint8Array): { readonly source: ByteSource; readonly peak: () => number; readonly reads: () => number } {
	const inner = bytesSource(bytes)
	let pending = 0
	let peak = 0
	let reads = 0

	return {
		source: {
			size: inner.size,
			read: async (offset, length) => {
				pending++
				reads++
				peak = Math.max(peak, pending)

				try {
					await new Promise(resolve => setTimeout(resolve, 0))

					return await inner.read(offset, length)
				} finally {
					pending--
				}
			}
		},
		peak: () => peak,
		reads: () => reads
	}
}

function deck(): Uint8Array {
	return buildPptx({
		slides: Array.from({ length: SLIDES }, (_, k) => ({
			shapes: sp(2, `Shape ${String(k)}`, undefined),
			layout: k % 2 === 0 ? 1 : 2,
			...(k % 3 === 0 ? { attributes: ' show="0"' } : {}),
			...(k === 0 ? { rels: [["rId5", "video", "../media/clip.mp4"] as const] } : {})
		})),
		// A media candidate, so the open reads every .rels part for the media policy.
		parts: { "ppt/media/clip.mp4": { data: new Uint8Array(16) } },
		defaults: '<Default Extension="mp4" ContentType="video/mp4"/>'
	})
}

describe("pptxOpenReads", () => {
	it("keeps the open's independent part reads in flight together", async () => {
		const bytes = deck()
		const { source, peak } = remote(bytes)
		const open = await openPptx(source)

		if (open.kind !== "opened") throw new Error(open.detail)

		expect(peak()).toBeGreaterThan(4)
	})

	it("reads the same hidden flags and layouts as an in-order open", async () => {
		const bytes = deck()
		const { source } = remote(bytes)
		const [parallel, direct] = await Promise.all([openPptx(source), openPptx(bytesSource(bytes))])

		if (parallel.kind !== "opened" || direct.kind !== "opened") throw new Error("not opened")

		const hiddenIndexes = (open: typeof parallel): number[] =>
			open.kind === "opened" ? open.deck.slides.flatMap((ref, k) => (open.deck.hiddenSlides?.has(ref) === true ? [k] : [])) : []
		const expected = Array.from({ length: SLIDES }, (_, k) => k).filter(k => k % 3 === 0)

		expect(hiddenIndexes(parallel)).toEqual(expected)
		expect(hiddenIndexes(direct)).toEqual(expected)
		expect(parallel.deck.layouts.map(ref => parallel.parts.partOf(ref))).toEqual(
			direct.deck.layouts.map(ref => direct.parts.partOf(ref))
		)
		expect(parallel.deck.layouts.length).toBe(direct.deck.layouts.length)
	})

	it("lists layouts the master does not list in slide order, whatever order their reads finish in", async () => {
		// Layouts 3-5 are not in the master's sldLayoutIdLst; the slides name them 5, 3, 4 (each more than once).
		const order = [1, 5, 2, 3, 5, 4, 3, 1]
		const bytes = buildPptx({
			slides: order.map((layout, k) => ({ shapes: sp(2, `Shape ${String(k)}`, undefined), layout })),
			unlistedLayouts: [
				{ name: "Orphan 3", shapes: "" },
				{ name: "Orphan 4", shapes: "" },
				{ name: "Orphan 5", shapes: "" }
			]
		})
		const inner = bytesSource(bytes)
		let calls = 0
		// Later reads resolve sooner, so the slide heads finish out of order.
		const reversed: ByteSource = {
			size: inner.size,
			read: async (offset, length) => {
				const delay = Math.max(0, 40 - calls++)

				await new Promise(resolve => setTimeout(resolve, delay))

				return await inner.read(offset, length)
			}
		}
		const layoutNames = (open: Awaited<ReturnType<typeof openPptx>>): (string | undefined)[] =>
			open.kind === "opened" ? open.deck.layouts.map(ref => open.parts.partOf(ref)) : []
		const expected = [1, 2, 5, 3, 4].map(n => `/ppt/slideLayouts/slideLayout${String(n)}.xml`)

		expect(DEFAULT_LAYOUTS.length).toBe(2)
		expect(layoutNames(await openPptx(reversed))).toEqual(expected)
		expect(layoutNames(await openPptx(bytesSource(bytes)))).toEqual(expected)
	})
})

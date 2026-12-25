import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { FontFaceDescriptor, FontHost } from "../core/fonts/index"
import { viewCapability } from "../dom/presentation/engine/view"
import { handoutsJob } from "../dom/presentation/jobs/handouts"
import { pdfJob } from "../dom/presentation/jobs/pdf"
import { rasterJob } from "../dom/presentation/jobs/raster"
import type { JobDefinition, JobKind, JobOutcome, JobRequests, JobSession } from "../dom/presentation/jobs/registry"
import { videoJob } from "../dom/presentation/jobs/video"
import { installJobsRealm } from "../dom/presentation/raster"
import { installPresentationRealm, type RasterCanvas, type RasterImage, type RealmCanvas } from "../dom/presentation/services"
import { pdfAssets } from "./docxPdfFixtures"
import { HmtxMeasurer, nodeFontAssets } from "./layoutFixtures"
import { JPEG_32x24 } from "./pdfWriteFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { jobSession, openDeck } from "./presentationExportFixtures"

// The faces a jobs worker draws text with: a face the session first lays text out in on a later slide is registered
// with the job's font host before that slide is painted, each face's bytes sent once.

const EMU = 9525

// A line of text in a font, glowing (a shape without fill or line: its text casts the glow).
function slide(font: string, bold: boolean, text: string): { shapes: string } {
	const run = `<a:r><a:rPr lang="en-GB" sz="2400"${bold ? ' b="1"' : ""}><a:latin typeface="${font}"/></a:rPr><a:t>${text}</a:t></a:r>`
	const glow = '<a:effectLst><a:glow rad="63500"><a:srgbClr val="FFC000"/></a:glow></a:effectLst>'

	return { shapes: sp(4, "Box", undefined, xfrm(100 * EMU, 100 * EMU, 600 * EMU, 90 * EMU) + glow, body(`<a:p>${run}</a:p>`)) }
}

// Aptos is drawn by an installed copy where there is one.
const DECK = buildPptx({
	sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
	slides: [slide("Courier New", false, "First"), slide("Cambria", true, "Second"), slide("Aptos", false, "Third")]
})

class Canvas extends RecordingCanvas implements RasterCanvas {
	getContext(): RecordingCanvas {
		return this
	}

	readonly close = (): undefined => undefined

	transferToImageBitmap(): RasterImage {
		return { width: this.width, height: this.height, close: () => undefined }
	}

	convertToBlob(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }> {
		return Promise.resolve({ arrayBuffer: () => Promise.resolve(JPEG_32x24.slice().buffer) })
	}
}

function faceKey(face: FontFaceDescriptor): string {
	return `${face.family}|${String(face.weight)}|${face.italic ? 1 : 0}`
}

// The face a CSS font names: its alias, weight and slant.
function fontKey(font: string): string {
	const match = /^(italic )?(\d+) .*"([^"]+)"/u.exec(font)

	return `${match?.[3] ?? ""}|${match?.[2] ?? ""}|${match?.[1] === undefined ? 0 : 1}`
}

interface Exported {
	readonly outcome: JobOutcome
	// The fonts asked for as a slide is about to be painted, and those the job's host did not hold then.
	readonly wanted: ReadonlySet<string>
	readonly missing: readonly string[]
	// Every face the session answered with, in order.
	readonly sent: readonly string[]
	// The font files a PDF embeds from.
	readonly opened: readonly string[]
}

// Runs a job in a session that has rendered its first slide alone.
async function exported<K extends JobKind>(job: JobDefinition<K>, request: JobRequests[K]): Promise<Exported> {
	const context = await openDeck(DECK)

	await viewCapability.render(context, context.session.deck.slides.slice(0, 1))

	const held = new Set<string>()
	const wanted = new Set<string>()
	const missing: string[] = []
	const sent: string[] = []
	const hold = (face: FontFaceDescriptor): Promise<boolean> => {
		held.add(faceKey(face))

		return Promise.resolve(true)
	}
	const fonts: FontHost = { addBytes: hold, addLocal: hold, remove: () => undefined }
	const canvas: RealmCanvas = {
		canvas: (width, height) => new Canvas(width, height),
		decode: () => Promise.resolve(undefined),
		copy: () => Promise.resolve(undefined),
		fontsReady: asked => {
			for (const font of asked) {
				wanted.add(fontKey(font))

				if (!held.has(fontKey(font))) missing.push(font)
			}

			return Promise.resolve()
		}
	}
	const reader = jobSession(context)
	const session: JobSession = {
		...reader.session,
		faces: async from => {
			const answer = await reader.session.faces?.(from)

			if (answer === undefined) throw new Error("no faces")

			sent.push(...answer.faces.map(face => faceKey(face.face)))

			return answer
		}
	}
	const opened: string[] = []

	installJobsRealm({
		assets: {
			open: file => {
				opened.push(file)

				return pdfAssets.open(file)
			}
		},
		canvas,
		fonts
	})

	try {
		const outcome = await job.run(request, {
			session,
			output: { write: () => Promise.resolve(), close: () => Promise.resolve() },
			signal: { aborted: false, onAbort: () => undefined },
			progress: () => undefined
		})

		return { outcome, wanted, missing, sent, opened }
	} finally {
		reader.close()
		installJobsRealm(undefined)
	}
}

function expectFacesHeld({ outcome, wanted, missing, sent }: Exported): void {
	expect(outcome.kind).toBe("done")
	// A face per slide.
	expect(wanted.size).toBeGreaterThanOrEqual(3)
	expect(missing).toEqual([])
	expect(sent.length).toBeGreaterThanOrEqual(3)
	expect(new Set(sent).size).toBe(sent.length)
}

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: {
				addBytes: () => Promise.resolve(true),
				addLocal: (_face, name) => Promise.resolve(name === "Aptos"),
				remove: () => undefined
			},
			replayFonts: true,
			fontAssets: nodeFontAssets,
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

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("faces first used on slides the session has not rendered", { timeout: 60_000 }, () => {
	it("reach the images of several slides, and of one", async () => {
		expectFacesHeld(await exported(rasterJob, { format: "png", widthPx: 320, zip: true }))

		const last = (await openDeck(DECK)).session.deck.slides.slice(2)
		const one = await exported(rasterJob, { format: "png", widthPx: 320, zip: false, slides: last })

		expect(one.outcome.kind).toBe("done")
		expect(one.wanted.size).toBeGreaterThanOrEqual(1)
		expect(one.missing).toEqual([])
	})

	it("reach the handouts' pictures", async () => {
		expectFacesHeld(await exported(handoutsJob, { includeHidden: true }))
	})

	it("reach the frames of an animated GIF", async () => {
		expectFacesHeld(await exported(videoJob, { format: "gif", heightPx: 120, defaultSlideMs: 500 }))
	})

	it.each(["slides", "handouts"] as const)("reach a PDF's effect rasters and its text (%s)", async layout => {
		const made = await exported(pdfJob, { layout, perPage: 1, includeHidden: true, protect: false, deterministic: true })

		expectFacesHeld(made)
		// The installed font's text is set in its own substitute, not the generic family's.
		expect(made.opened).toContain("carlito/Carlito-Regular.ttf.gz")
		expect(made.opened.some(file => file.startsWith("arimo/"))).toBe(false)
	})
})

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Transition } from "../core/anim/model"
import { transitionFrame } from "../core/anim/transitions"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { GIF_TRAILER, gifFrame, gifHeader, gifLzw, gifPalette } from "../core/presentation/gif"
import { applyOp } from "../core/presentation/edit/apply"
import type { Paragraph, RunProps, TextBody } from "../core/presentation/model"
import { handoutsRtfHead, handoutsRtfSlide, handoutsRtfTail, outlineRtf } from "../core/presentation/rtfExport"
import { MAX_TRANSITION_MS, showTransition, slideFrames, slideShowTiming } from "../core/presentation/showVideo"
import { readRtf } from "../core/rtf/index"
import { decodeUtf8 } from "../core/xml/index"
import { handoutsJob } from "../dom/presentation/jobs/handouts"
import type { JobDefinition, JobKind, JobOutcome } from "../dom/presentation/jobs/registry"
import { composeTransition, videoFrameSize, videoJob } from "../dom/presentation/jobs/video"
import { installJobsRealm, type VideoHost } from "../dom/presentation/raster"
import { installPresentationRealm, type RasterCanvas, type RasterImage, type RealmCanvas } from "../dom/presentation/services"
import { pdfAssets } from "./docxPdfFixtures"
import { JPEG_32x24 } from "./pdfWriteFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { installTestRealm, jobSession, openDeck } from "./presentationExportFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { context as applyContext } from "./showSettingsFixtures"

// A deck as a video, an animated GIF, an outline and handouts in RTF: the frame plan (transitions sampled, slides at
// rest), the GIF encoder (palette, LZW, file structure), the RTF writers (read back by the RTF reader) and the jobs run
// over a real session port.

const EMU = 9525

function transition(partial: Partial<Transition>): Transition {
	return { kind: "fade", namespace: "p", options: {}, advance: { onClick: true }, ...partial }
}

// --- GIF reading (GIF89a appendix F) ---

function lzwDecode(data: Uint8Array, minCodeSize: number): number[] {
	const clear = 1 << minCodeSize
	const eoi = clear + 1
	let size = minCodeSize + 1
	let table: number[][] = []
	const reset = (): void => {
		table = []

		for (let k = 0; k < clear; k++) table.push([k])

		table.push([], [])
		size = minCodeSize + 1
	}
	const out: number[] = []
	let bit = 0
	let previous: number[] | undefined

	reset()

	for (;;) {
		let code = 0

		for (let k = 0; k < size; k++, bit++) code |= (((data[bit >> 3] ?? 0) >> (bit & 7)) & 1) << k

		if (code === clear) {
			reset()
			previous = undefined
			continue
		}

		if (code === eoi) break

		let entry: number[]

		if (code < table.length) entry = table[code] as number[]
		else if (previous !== undefined) entry = [...previous, previous[0] as number]
		else throw new Error("bad code")

		out.push(...entry)

		if (previous !== undefined && table.length < 4096) table.push([...previous, entry[0] as number])
		if (table.length === 1 << size && size < 12) size++

		previous = entry
	}

	return out
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

// The data of LZW sub-blocks starting at `at` (after the code size byte), and where they end.
function subBlocks(bytes: Uint8Array, at: number): { data: Uint8Array; end: number } {
	const parts: Uint8Array[] = []
	let k = at

	while ((bytes[k] ?? 0) !== 0) {
		const length = bytes[k] ?? 0

		parts.push(bytes.subarray(k + 1, k + 1 + length))
		k += length + 1
	}

	return { data: concat(parts), end: k + 1 }
}

interface ReadGif {
	readonly width: number
	readonly height: number
	readonly loops: boolean
	readonly frames: { readonly delay: number; readonly pixels: number[][] }[]
}

function readGif(bytes: Uint8Array): ReadGif {
	expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe("GIF89a")

	const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8)
	const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8)
	let at = 13
	let loops = false
	let delay = 0
	const frames: { delay: number; pixels: number[][] }[] = []

	for (;;) {
		const kind = bytes[at]

		if (kind === 0x3b) break

		if (kind === 0x21) {
			const label = bytes[at + 1]

			if (label === 0xff) loops = String.fromCharCode(...bytes.subarray(at + 3, at + 14)) === "NETSCAPE2.0"
			if (label === 0xf9) delay = (bytes[at + 4] ?? 0) | ((bytes[at + 5] ?? 0) << 8)

			at = subBlocks(bytes, at + 2).end
			continue
		}

		expect(kind).toBe(0x2c)

		const packed = bytes[at + 9] ?? 0
		const entries = 1 << ((packed & 7) + 1)
		const table = bytes.subarray(at + 10, at + 10 + entries * 3)

		at += 10 + entries * 3

		const minCodeSize = bytes[at] ?? 0
		const { data, end } = subBlocks(bytes, at + 1)
		const indices = lzwDecode(data, minCodeSize)

		expect(indices).toHaveLength(width * height)
		frames.push({ delay, pixels: indices.map(index => [table[index * 3] ?? 0, table[index * 3 + 1] ?? 0, table[index * 3 + 2] ?? 0]) })
		at = end
	}

	return { width, height, loops, frames }
}

function rgba(pixels: readonly (readonly [number, number, number])[]): Uint8Array {
	const out = new Uint8Array(pixels.length * 4)

	pixels.forEach(([r, g, b], k) => {
		out.set([r, g, b, 255], k * 4)
	})

	return out
}

// --- RTF reading ---

async function rtfParagraphs(chunks: readonly Uint8Array[]): Promise<{ paragraphs: string[]; document: string }> {
	const read = await readRtf(concat(chunks))

	if (!read.ok) throw new Error(read.reason)

	const archive = await ZipArchive.open(bytesSource(read.docx))
	const entry = archive.entries.find(item => item.name === "word/document.xml")

	if (entry === undefined) throw new Error("no document part")

	const document = decodeUtf8(await archive.read(entry))
	const paragraphs = [...document.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)].map(match =>
		[...(match[1] ?? "").matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/gu)].map(run => run[1]).join("")
	)

	return { paragraphs, document }
}

function textBody(paragraphs: readonly Paragraph[]): TextBody {
	return { paragraphs } as unknown as TextBody
}

function paragraph(text: string, level = 0, rPr: RunProps = {}): Paragraph {
	return { pPr: { lvl: level }, runs: [{ kind: "r", text, rPr }] }
}

// --- A fake canvas realm ---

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

function canvasRealm(): { readonly canvases: Canvas[]; readonly canvas: RealmCanvas } {
	const canvases: Canvas[] = []

	return {
		canvases,
		canvas: {
			canvas(width, height) {
				const made = new Canvas(width, height, `canvas${String(canvases.length)}`)

				canvases.push(made)

				return made
			},
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
	}
}

const TITLE = (text: string): string => sp(2, "Title 1", 'type="title"', xfrm(100 * EMU, 40 * EMU, 760 * EMU, 80 * EMU), body(para(text)))

// Four slides, the third hidden: the second fades in over 1 s and stays 2 s, the fourth pushes in at medium speed.
function deck(): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: [
			{ shapes: TITLE("Opening"), notes: para("Welcome everyone") + para("Say hello", ' b="1"') },
			{ shapes: TITLE("Fade"), after: '<p:transition spd="slow" advTm="2000"><p:fade/></p:transition>' },
			{ shapes: TITLE("Hidden"), attributes: ' show="0"' },
			{ shapes: TITLE("Push"), after: '<p:transition spd="med"><p:push dir="u"/></p:transition>', notes: para("Closing words") }
		]
	})
}

async function runJob<K extends JobKind>(
	job: JobDefinition<K>,
	request: Parameters<JobDefinition<K>["run"]>[0],
	video?: VideoHost,
	options: { readonly deck?: Uint8Array; readonly signal?: { readonly aborted: boolean }; readonly onRelease?: () => void } = {}
): Promise<{ outcome: JobOutcome; bytes: Uint8Array; canvases: Canvas[]; progress: [number, number][] }> {
	const realm = canvasRealm()

	installJobsRealm({ assets: pdfAssets, canvas: realm.canvas, ...(video === undefined ? {} : { video }) })

	const context = await openDeck(options.deck ?? deck())
	const reader = jobSession(context)
	const signal = options.signal ?? { aborted: false }
	const chunks: Uint8Array[] = []
	const progress: [number, number][] = []

	try {
		const outcome = await job.run(request, {
			session: {
				...reader.session,
				release: () => {
					options.onRelease?.()
					reader.session.release?.()
				}
			},
			output: {
				write: chunk => {
					chunks.push(chunk.slice())

					return Promise.resolve()
				},
				close: () => Promise.resolve()
			},
			signal: {
				get aborted() {
					return signal.aborted
				},
				onAbort: () => undefined
			},
			progress: (done, total) => progress.push([done, total])
		})

		return { outcome, bytes: concat(chunks), canvases: realm.canvases, progress }
	} finally {
		reader.close()
		installJobsRealm(undefined)
	}
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("show timing", () => {
	it("plays no transition for an instant cut, a drawn kind for random, a fade for morph, clamped in length", () => {
		expect(showTransition(transition({ kind: "cut" }), 0)).toBeUndefined()
		expect(showTransition(undefined, 0)).toBeUndefined()
		expect(showTransition(transition({ kind: "random" }), 0)).toEqual({ kind: "blinds", options: {}, durationMs: 500 })
		expect(showTransition(transition({ kind: "morph", namespace: "morph", durationMs: 2000 }), 0)).toEqual({
			kind: "fade",
			options: {},
			durationMs: 2000
		})
		expect(showTransition(transition({ kind: "push", options: { dir: "u" }, durationMs: 1e9 }), 0)?.durationMs).toBe(MAX_TRANSITION_MS)
		expect(slideShowTiming(transition({ speed: "med", advance: { onClick: false, afterMs: 3000 } }), 0)).toEqual({
			transition: { kind: "fade", options: {}, durationMs: 750 },
			afterMs: 3000
		})
	})

	it("samples the transition at the frame rate, then holds the slide for its time in bounded frames", () => {
		const frames = slideFrames(
			{ transition: { kind: "fade", options: {}, durationMs: 250 }, afterMs: 4500 },
			{ startMs: 1000, fps: 10, defaultMs: 5000, maxStillMs: 2000 }
		)

		expect(frames.filter(frame => frame.progress !== undefined).map(frame => [frame.startMs, frame.endMs])).toEqual([
			[1000, 1083],
			[1083, 1167],
			[1167, 1250]
		])
		expect(frames.filter(frame => frame.progress === undefined).map(frame => [frame.startMs, frame.endMs])).toEqual([
			[1250, 3250],
			[3250, 5250],
			[5250, 5750]
		])
		// An own time shorter than a frame (advTm="0": after the animations, which are not played) takes the default.
		expect(slideFrames({ afterMs: 0 }, { startMs: 0, fps: 30, defaultMs: 5000, maxStillMs: 2000 })).toEqual([
			{ startMs: 0, endMs: 2000 },
			{ startMs: 2000, endMs: 4000 },
			{ startMs: 4000, endMs: 5000 }
		])
		expect(slideFrames({ afterMs: 20 }, { startMs: 0, fps: 30, defaultMs: 3000, maxStillMs: 5000 })).toEqual([
			{ startMs: 0, endMs: 3000 }
		])
		expect(slideFrames({ afterMs: 40 }, { startMs: 0, fps: 30, defaultMs: 3000, maxStillMs: 5000 })).toEqual([
			{ startMs: 0, endMs: 40 }
		])
		// Without its own time, the default.
		expect(slideFrames({}, { startMs: 0, fps: 30, defaultMs: 3000, maxStillMs: 5000 })).toEqual([{ startMs: 0, endMs: 3000 }])
	})

	it("sizes frames by height with the deck's proportions, even for a video", () => {
		expect(videoFrameSize({ cx: 9144000, cy: 5143500 }, 720, "mp4")).toEqual({ width: 1280, height: 720 })
		expect(videoFrameSize({ cx: 9144000, cy: 6858000 }, 481, "mp4")).toEqual({ width: 640, height: 480 })
		expect(videoFrameSize({ cx: 9144000, cy: 5143500 }, 99_999, "gif").height).toBe(1080)
		expect(videoFrameSize({ cx: 9144000 * 10, cy: 5143500 }, 1080, "mp4").width).toBe(3840)
	})

	it("composes a transition frame in the show's stacking order", () => {
		const ctx = new RecordingCanvas(100, 50)
		const outgoing = { width: 100, height: 50, name: "out", close: () => undefined }
		const incoming = { width: 100, height: 50, name: "in", close: () => undefined }
		const images = (): string[] => ctx.calls.filter(call => call.op === "drawImage").map(call => String(call.args[0]))

		composeTransition(ctx, outgoing, incoming, transitionFrame("wipe", { dir: "r" }, 0.5), { w: 100, h: 50 })
		expect(images()).toEqual(["out", "in"])
		// The wipe reveals the left half of the incoming slide.
		expect(ctx.calls.find(call => call.op === "rect")?.args).toEqual([0, 0, 50, 50])

		ctx.calls.length = 0
		composeTransition(ctx, outgoing, incoming, transitionFrame("zoom", { dir: "in" }, 0.5), { w: 100, h: 50 })
		expect(images()).toEqual(["in", "out"])

		// The first slide enters from black: nothing outgoing is drawn.
		ctx.calls.length = 0
		composeTransition(ctx, undefined, incoming, transitionFrame("fade", {}, 0.5), { w: 100, h: 50 })
		expect(images()).toEqual(["in"])
		expect(ctx.calls.find(call => call.op === "drawImage")?.alpha).toBe(0.5)
	})
})

describe("GIF encoder", () => {
	it("round-trips LZW through table resets", () => {
		let seed = 7
		const random = new Uint8Array(40_000).map(() => {
			seed = (seed * 1103515245 + 12345) >>> 0

			return (seed >>> 16) & 0xff
		})
		const runs = new Uint8Array(40_000).map((_, k) => Math.floor(k / 300) % 3)

		for (const [indices, size] of [
			[random, 8],
			[runs, 2],
			[Uint8Array.of(1), 2]
		] as const) {
			const [codeSize, ...blocks] = gifLzw(indices, size)

			expect(codeSize).toEqual(Uint8Array.of(size))
			expect(lzwDecode(subBlocks(concat(blocks), 0).data, size)).toEqual([...indices])
		}
	})

	it("keeps up to 256 colours exactly and reduces more", () => {
		const few = rgba([
			[255, 0, 0],
			[0, 128, 255],
			[255, 0, 0],
			[10, 20, 30]
		])
		const palette = gifPalette(few, 4)

		expect(palette.bits).toBe(2)

		const many: [number, number, number][] = []

		for (let k = 0; k < 4096; k++) many.push([(k & 15) * 16, ((k >> 4) & 15) * 16, (k >> 8) * 16])

		expect(gifPalette(rgba(many), many.length).bits).toBe(8)
	})

	it("writes a looping file of frames with their delays and pixels", () => {
		const pixels: [number, number, number][] = [
			[255, 255, 255],
			[0, 0, 0],
			[200, 30, 40],
			[255, 255, 255],
			[0, 0, 0],
			[200, 30, 40]
		]
		const bytes = concat([
			gifHeader(3, 2),
			...gifFrame(rgba(pixels), 3, 2, 250),
			...gifFrame(rgba(pixels.slice().reverse()), 3, 2, 1e9),
			GIF_TRAILER
		])
		const read = readGif(bytes)

		expect(read).toMatchObject({ width: 3, height: 2, loops: true })
		expect(read.frames.map(frame => frame.delay)).toEqual([250, 0xffff])
		expect(read.frames[0]?.pixels).toEqual(pixels)
		expect(read.frames[1]?.pixels).toEqual(pixels.slice().reverse())
	})
})

describe("RTF documents", () => {
	it("writes the outline: titles at outline level 1, body paragraphs below at their levels", async () => {
		const chunks = outlineRtf([
			{
				title: textBody([paragraph("Quarterly results")]),
				body: textBody([paragraph("Revenue up", 0, { b: true }), paragraph("By 12 % — café", 1)])
			},
			{ body: textBody([paragraph("Untitled body")]) }
		])
		const text = decodeUtf8(concat(chunks))
		const { paragraphs, document } = await rtfParagraphs(chunks)

		expect(paragraphs).toEqual(["Quarterly results", "Revenue up", "By 12 % — café", "", "Untitled body"])
		expect(text).toContain("\\outlinelevel0")
		expect(text).toContain("\\outlinelevel2")
		expect(document).toContain("<w:b/>")
	})

	it("writes handouts: a row per slide with its number, picture and notes", async () => {
		const chunks = [
			...handoutsRtfHead(),
			...handoutsRtfSlide({
				number: 1,
				picture: JPEG_32x24,
				aspect: 0.75,
				notes: [{ level: 0, start: 0, first: 0, runs: [{ text: "Say " }, { text: "hello", b: true }] }],
				description: ""
			}),
			...handoutsRtfSlide({ number: 2, picture: JPEG_32x24, aspect: 0.75, notes: [], description: "" }),
			...handoutsRtfTail()
		]
		const { paragraphs, document } = await rtfParagraphs(chunks)

		expect(paragraphs.filter(text => text !== "")).toEqual(["1", "Say hello", "2"])
		expect(document.match(/<w:tr\b/gu)).toHaveLength(2)
		expect(document).toContain("<w:drawing>")
	})
})

describe("show export jobs", () => {
	it("encodes the visible slides as a video: transitions frame by frame, slides at rest as key frames", { timeout: 60_000 }, async () => {
		const added: [number, number, boolean][] = []
		let finished = false
		const video: VideoHost = {
			open: options => {
				expect([options.width, options.height, options.frameRate]).toEqual([852, 480, 30])

				return Promise.resolve({
					contentType: "video/mp4",
					extension: "mp4",
					writer: {
						add: (timestamp, duration, key) => {
							added.push([timestamp, duration, key])

							return Promise.resolve()
						},
						finish: async () => {
							finished = true
							await options.sink.close()
						},
						cancel: () => Promise.resolve()
					}
				})
			}
		}
		const { outcome, progress } = await runJob(videoJob, { format: "mp4", heightPx: 480, defaultSlideMs: 3000 }, video)

		expect(outcome).toMatchObject({ kind: "done", contentType: "video/mp4" })
		expect(finished).toBe(true)
		expect(progress).toEqual([
			[1, 3],
			[2, 3],
			[3, 3]
		])

		// Slide 1: 3 s at rest; slide 2: a 1 s fade (30 frames) then its own 2 s; slide 4 (3 hidden): a 750 ms push then 3 s.
		const transitionFrames = added.filter(([, , key]) => !key)
		const total = added.reduce((sum, [, duration]) => sum + duration, 0)

		expect(transitionFrames).toHaveLength(30 + 23)
		expect(total).toBeCloseTo(3 + 1 + 2 + 0.75 + 3, 6)
		expect(added[0]).toEqual([0, 2, true])

		for (let k = 1; k < added.length; k++) {
			const [previousAt, previousDuration] = added[k - 1] as [number, number, boolean]

			expect(added[k]?.[0]).toBeCloseTo(previousAt + previousDuration, 6)
		}
	})

	it("plays each slide's transition as the slideshow does: the file's Fallback, else ours, for kinds the stage does not draw", async () => {
		const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
		const P14 = 'xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"'
		const context = await openDeck(
			buildPptx({
				slides: [
					{
						shapes: TITLE("Ripple with a Fallback"),
						after:
							`<mc:AlternateContent ${MC}><mc:Choice ${P14} Requires="p14">` +
							'<p:transition spd="slow" p14:dur="1500" advTm="0"><p14:ripple dir="ld"/></p:transition></mc:Choice>' +
							'<mc:Fallback><p:transition spd="slow" advTm="0"><p:dissolve/></p:transition></mc:Fallback></mc:AlternateContent>'
					},
					{
						shapes: TITLE("Ripple alone"),
						after:
							`<mc:AlternateContent ${MC}><mc:Choice ${P14} Requires="p14">` +
							'<p:transition spd="slow" p14:dur="1500" advTm="4000"><p14:ripple dir="ld"/></p:transition></mc:Choice></mc:AlternateContent>'
					},
					{ shapes: TITLE("Flash"), after: `<p:transition ${P14} spd="med"><p14:flash/></p:transition>` }
				]
			})
		)
		const reader = jobSession(context)

		try {
			const info = await reader.session.deckInfo?.()
			const timings = await Promise.all((info?.slides ?? []).map(slide => reader.session.slideTiming?.(slide.ref)))

			expect(timings.map(timing => timing?.transition?.kind)).toEqual(["dissolve", "circle", "flash"])
			expect(timings.map(timing => timing?.afterMs)).toEqual([0, 4000, undefined])

			const refs = context.session.deck.slides

			expect(
				applyOp(
					context.session.deck,
					{ family: "transition", kind: "patch", slides: refs, patch: { afterMs: 2000, durationMs: 2500 } },
					applyContext
				)
			).toMatchObject({ kind: "applied" })

			const edited = await Promise.all(refs.map(ref => reader.session.slideTiming?.(ref)))

			expect(edited.map(timing => timing?.transition?.durationMs)).toEqual([2500, 2500, 2500])
			expect(edited.map(timing => timing?.afterMs)).toEqual([2000, 2000, 2000])
		} finally {
			reader.close()
		}
	})

	it("stops at the next frame when cancelled, and refuses a show longer than an export makes", { timeout: 60_000 }, async () => {
		let added = 0
		let cancelled = 0
		const signal = { aborted: false }
		const video: VideoHost = {
			open: () =>
				Promise.resolve({
					contentType: "video/mp4",
					extension: "mp4",
					writer: {
						add: () => {
							added++
							// Cancelled during the second slide's fade.
							if (added === 5) signal.aborted = true

							return Promise.resolve()
						},
						finish: () => Promise.resolve(),
						cancel: () => {
							cancelled++

							return Promise.resolve()
						}
					}
				})
		}
		const aborted = await runJob(videoJob, { format: "mp4", heightPx: 480, defaultSlideMs: 3000 }, video, { signal })

		expect(aborted.outcome).toMatchObject({ kind: "refused", reason: "aborted" })
		expect([added, cancelled]).toEqual([5, 1])

		// Three slides of an hour each: the third would run past two hours.
		added = 0
		cancelled = 0

		const long = buildPptx({
			slides: ["One", "Two", "Three"].map(text => ({
				shapes: TITLE(text),
				after: '<p:transition advClick="0" advTm="3600000"><p:cut/></p:transition>'
			}))
		})
		const tooLong = await runJob(videoJob, { format: "mp4", heightPx: 480, defaultSlideMs: 3000 }, video, { deck: long })

		expect(tooLong.outcome).toMatchObject({ kind: "refused", reason: "tooLarge" })
		expect(added).toBe(3600)
		expect(cancelled).toBe(1)
	})

	it("lets the deck go once the last slide is read, before its frames are encoded", { timeout: 60_000 }, async () => {
		let added = 0
		const releasedAt: number[] = []
		const video: VideoHost = {
			open: () =>
				Promise.resolve({
					contentType: "video/mp4",
					extension: "mp4",
					writer: {
						add: () => Promise.resolve(void added++),
						finish: () => Promise.resolve(),
						cancel: () => Promise.resolve()
					}
				})
		}
		const { outcome } = await runJob(videoJob, { format: "mp4", heightPx: 480, defaultSlideMs: 3000 }, video, {
			onRelease: () => releasedAt.push(added)
		})

		expect(outcome).toMatchObject({ kind: "done" })
		// The last slide: a 750 ms push (23 frames) and 3 s at rest in 2 s key frames.
		expect(releasedAt).toEqual([added - 23 - 2])
	})

	it("refuses a video without an encoder", async () => {
		const { outcome } = await runJob(videoJob, { format: "mp4", heightPx: 480, defaultSlideMs: 3000 })

		expect(outcome).toMatchObject({ kind: "refused", reason: "unsupported" })
	})

	it("writes the visible slides as an animated GIF", { timeout: 60_000 }, async () => {
		const { outcome, bytes } = await runJob(videoJob, { format: "gif", heightPx: 130, defaultSlideMs: 4000 })

		expect(outcome).toMatchObject({ kind: "done", contentType: "image/gif", bytes: bytes.length })

		const read = readGif(bytes)

		expect([read.width, read.height, read.loops]).toEqual([231, 130, true])
		// Slide 1 at rest, 10 fade frames, slide 2 at rest, 8 push frames, slide 4 at rest.
		expect(read.frames).toHaveLength(1 + 10 + 1 + 8 + 1)
		expect(read.frames.reduce((sum, frame) => sum + frame.delay, 0)).toBe(400 + 100 + 200 + 75 + 400)
	})

	it("writes handouts with each slide's notes beside its picture", { timeout: 60_000 }, async () => {
		const { outcome, bytes, progress } = await runJob(handoutsJob, { includeHidden: false })

		expect(outcome).toMatchObject({ kind: "done", contentType: "application/rtf", bytes: bytes.length })
		expect(progress.at(-1)).toEqual([3, 3])

		const { paragraphs, document } = await rtfParagraphs([bytes])

		expect(paragraphs.filter(text => text !== "")).toEqual(["1", "Welcome everyone", "Say hello", "2", "4", "Closing words"])
		expect(document.match(/<w:tr\b/gu)).toHaveLength(3)
	})
})

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { crc32, ZipArchive, bytesSource } from "@filen/office/core/opc"
import { mediaPlayback } from "../core/presentation/edit/apply/media"
import type { FileLike, InsertedMedia } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import type { CallContext, CallSignal, EngineSession, MediaPortServer, Task } from "../dom/presentation/engine"
import { findInDeck } from "../dom/presentation/engine/find"
import { mediaCapability } from "../dom/presentation/engine/media"
import { RESIDENT_SLIDES } from "../dom/presentation/engine/residency"
import { showCapability } from "../dom/presentation/engine/show"
import { viewCapability } from "../dom/presentation/engine/view"
import { indexesOver } from "../dom/presentation/media"
import type { MediaRefusal, PortLike, PortStreamMeta, PresentationEvent } from "../dom/presentation/protocol"
import { CORPUS_DIR } from "./corpusDir"
import { fixedHuffman } from "./fixedHuffman"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { image } from "./presentationObjectsFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { ODP_DECK } from "./odpWriteFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"
import { buildZip } from "./zipBuilder"

// Media served by range from the deck's package or a registered file: a stored entry where the zip has it, a
// deflated one only once its inflate index is built (meanwhile "preparing" with progress notices), an inserted
// medium from where it was registered; nothing that is not a medium a shape plays.

// Bytes an ISO BMFF sniff recognises (ftyp first), then noise.
function mp4(size: number, seed = 1): Uint8Array {
	const bytes = new Uint8Array(size)
	let state = seed

	for (let k = 0; k < size; k++) {
		state = (state * 1_103_515_245 + 12_345) >>> 0
		bytes[k] = state >>> 24
	}

	bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31], 0)

	return bytes
}

const VIDEO_PIC = (id: number, video: string, media: string, poster: string): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Video ${String(id)}"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="${video}"/>` +
	`<p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}"><p14:media xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" r:embed="${media}"/></p:ext></p:extLst></p:nvPr></p:nvPicPr>` +
	`<p:blipFill><a:blip r:embed="${poster}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
	'<p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="4000" cy="3000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'

const VIDEO = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/video"
const MEDIA = "http://schemas.microsoft.com/office/2007/relationships/media"

// A slide with a video (its bytes as given) and a picture beside it, the first of `slides`.
function videoDeck(video: Uint8Array, slides = 1): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes: sp(2, "Title 1", 'type="title"', "", body(para("Media"))) + VIDEO_PIC(4, "rId10", "rId11", "rId12"),
				rels: [
					["rId10", VIDEO, "../media/media1.mp4"],
					["rId11", MEDIA, "../media/media1.mp4"],
					["rId12", "image", "../media/image1.png"]
				]
			},
			...Array.from({ length: slides - 1 }, () => ({ shapes: sp(2, "Title 1", 'type="title"', "", body(para("No media"))) }))
		],
		parts: {
			"ppt/media/media1.mp4": { data: video, type: "video/mp4" },
			"ppt/media/image1.png": { data: image().bytes, type: "image/png" }
		}
	})
}

// The deck with its media entry stored (as PowerPoint and our own inserts write media).
function storedMedia(deck: Uint8Array): Uint8Array {
	const files = unzipSync(deck)

	return zipSync(
		Object.fromEntries(Object.entries(files).map(([name, data]) => [name, [data, { level: name.endsWith(".mp4") ? 0 : 6 }] as const]))
	)
}

interface Served {
	readonly read: (start: number, end: number, signal: CallSignal) => Promise<Uint8Array>
}

interface SessionMedia {
	readonly session: EngineSession
	readonly served: Served[]
	readonly tasks: Task[]
	readonly events: PresentationEvent[]
	readonly context: CallContext
	media(part: string): Promise<PortStreamMeta | MediaRefusal>
	register(file: FileLike): Promise<InsertedMedia | MediaRefusal>
	runTasks(): Promise<void>
}

interface MediaHarness extends SessionMedia {
	readonly h: EditHarness
}

const PORT: PortLike = { postMessage: () => undefined, close: () => undefined }
const SIGNAL: CallSignal = { aborted: false, onAbort: () => undefined }
const SLICING = { pause: () => Promise.resolve(), sliceMs: 8, now: () => Date.now() }

// The media of a session whose background tasks run when asked to.
function mediaOf(opened: Pick<EditHarness, "session" | "context">): SessionMedia {
	const served: Served[] = []
	const tasks: Task[] = []
	const events: PresentationEvent[] = []
	const server: MediaPortServer = {
		serve: (_port, read) => {
			served.push({ read })
		}
	}
	const session: EngineSession = Object.assign(opened.session, {
		services: { ...opened.session.services, media: server },
		schedule: (_lane: unknown, task: Task) => {
			tasks.push(task)
		},
		emit: (event: PresentationEvent) => {
			events.push(event)
		}
	})
	const context = { ...opened.context, session, lane: "background" as const }

	return {
		session,
		context,
		served,
		tasks,
		events,
		media: part => mediaCapability.media(context, part, PORT),
		register: file => mediaCapability.registerMedia(context, { kind: "file", file }),
		runTasks: async () => {
			for (const task of tasks.splice(0)) await task(SLICING, SIGNAL)
		}
	}
}

async function mediaHarness(bytes: Uint8Array): Promise<MediaHarness> {
	const h = await editHarness(bytes)

	for (let index = 0; index < h.session.deck.slides.length; index++) await h.slide(index)

	return { h, ...mediaOf(h) }
}

function fileLike(bytes: Uint8Array, name: string, type: string, reads: { count: number; bytes: number }): FileLike {
	return {
		size: bytes.length,
		name,
		type,
		slice: (start = 0, end = bytes.length) => ({
			arrayBuffer: () => {
				reads.count++
				reads.bytes += end - start

				return Promise.resolve(bytes.slice(start, end).buffer)
			}
		})
	}
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((value, k) => value === b[k])
}

describe("presentation media serving", () => {
	it("serves a stored video by range where the zip has it", async () => {
		const video = mp4(300_000)
		const deck = storedMedia(videoDeck(video))
		const { media, served } = await mediaHarness(deck)
		const archive = await ZipArchive.open(bytesSource(deck))

		expect(archive.get("ppt/media/media1.mp4")?.method).toBe(0)

		const meta = await media("/ppt/media/media1.mp4")

		expect(meta).toEqual({ size: video.length, contentType: "video/mp4", seekable: true })

		const read = served[0]?.read

		if (read === undefined) throw new Error("nothing served")

		const bytes = await read(1000, 70_000, SIGNAL)

		expect(equal(bytes, video.subarray(1000, 70_000))).toBe(true)
		// Its own buffer: the host transfers it, which must not take the deck's bytes with it.
		expect(bytes.buffer.byteLength).toBe(bytes.length)
		expect(equal(await read(video.length - 10, video.length, SIGNAL), video.subarray(video.length - 10))).toBe(true)
	})

	it("offers a deflated video only once its index is built, with progress notices meanwhile", async () => {
		// Compressible enough that the fixture's zip deflates it.
		const video = mp4(3_000_000)

		video.fill(7, 100_000, 2_900_000)

		const deck = videoDeck(video)
		const archive = await ZipArchive.open(bytesSource(deck))

		expect(archive.get("ppt/media/media1.mp4")?.method).toBe(8)

		const harness = await mediaHarness(deck)

		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "preparing" })
		expect(harness.served).toHaveLength(0)
		// Asked again while it builds: still preparing, one build.
		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "preparing" })
		expect(harness.tasks).toHaveLength(1)

		await harness.runTasks()

		const notices = harness.events.flatMap(event => (event.type === "notice" && event.notice.kind === "media" ? [event.notice] : []))

		expect(notices.at(-1)).toMatchObject({ part: "/ppt/media/media1.mp4", reason: "preparing", progress: 1 })

		const meta = await harness.media("/ppt/media/media1.mp4")

		expect(meta).toMatchObject({ size: video.length, seekable: true })
		expect(equal(await (harness.served[0] as Served).read(2_950_000, 3_000_000, SIGNAL), video.subarray(2_950_000))).toBe(true)
	})

	it("starts preparing a rendered slide's deflated video, so a play finds it ready", async () => {
		const video = mp4(3_000_000)

		video.fill(7, 100_000, 2_900_000)

		const harness = await mediaHarness(videoDeck(video))
		const context = { ...harness.h.context, session: harness.session, lane: "background" as const }

		expect(harness.tasks).toHaveLength(0)

		await viewCapability.render(context, [harness.session.deck.slides[0] as never])

		expect(harness.tasks).toHaveLength(1)

		await harness.runTasks()

		expect(await harness.media("/ppt/media/media1.mp4")).toMatchObject({ size: video.length, seekable: true })
		// Rendered again: built already, nothing scheduled.
		await viewCapability.render(context, [harness.session.deck.slides[0] as never])

		expect(harness.tasks).toHaveLength(0)
	})

	it("prepares and serves a video an encoder without stored blocks deflated to more than its size", async () => {
		const video = mp4(300_000)
		const deck = buildZip(
			Object.entries(unzipSync(videoDeck(video))).map(([name, data]) =>
				name.endsWith(".mp4") ? { name, data, compressed: fixedHuffman(data) } : { name, data }
			)
		)
		const entry = (await ZipArchive.open(bytesSource(deck))).get("ppt/media/media1.mp4")

		expect(entry?.compressedSize).toBeGreaterThan(video.length * 1.05)

		const harness = await mediaHarness(deck)
		const context = { ...harness.h.context, session: harness.session, lane: "background" as const }

		await viewCapability.render(context, [harness.session.deck.slides[0] as never])

		expect(harness.tasks).toHaveLength(1)

		await harness.runTasks()

		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ size: video.length, contentType: "video/mp4", seekable: true })
		expect(equal(await (harness.served[0] as Served).read(100_000, 200_000, SIGNAL), video.subarray(100_000, 200_000))).toBe(true)
	})

	it("stops a deflated read whose request was cancelled", async () => {
		const video = mp4(3_000_000)

		video.fill(7, 100_000, 2_900_000)

		const harness = await mediaHarness(videoDeck(video))

		await harness.media("/ppt/media/media1.mp4")
		await harness.runTasks()
		await harness.media("/ppt/media/media1.mp4")

		const read = (harness.served[0] as Served).read

		await expect(read(2_000_000, 2_900_000, { aborted: true, onAbort: () => undefined })).rejects.toThrow()
		expect(equal(await read(2_000_000, 2_000_100, SIGNAL), video.subarray(2_000_000, 2_000_100))).toBe(true)
	})

	it("reads media through the source's media reads when the host has them", async () => {
		const video = mp4(300_000)
		const harness = await mediaHarness(storedMedia(videoDeck(video)))
		const base = harness.session.package.source
		const reads = { media: 0 }
		const source = Object.assign(Object.create(null) as object, {
			size: base.size,
			read: (offset: number, length: number) => base.read(offset, length),
			readMedia: (offset: number, length: number) => {
				reads.media += length

				return base.read(offset, length)
			}
		})

		// The session's archive reads its own source, as an opened package's does.
		harness.session.package = { ...harness.session.package, source, archive: await ZipArchive.open(source) }

		await harness.media("/ppt/media/media1.mp4")

		const bytes = await (harness.served[0] as Served).read(1000, 51_000, SIGNAL)

		expect(equal(bytes, video.subarray(1000, 51_000))).toBe(true)
		expect(reads.media).toBeGreaterThanOrEqual(50_000)
	})

	// A deflated video's deck whose media reads go through `read` (the base source's bytes, or not).
	async function mediaReadsThrough(
		read: (base: (offset: number, length: number) => Promise<Uint8Array>, offset: number, length: number) => Promise<Uint8Array>
	): Promise<{ readonly harness: MediaHarness; readonly video: Uint8Array }> {
		const video = mp4(3_000_000)

		video.fill(7, 100_000, 2_900_000)

		const harness = await mediaHarness(videoDeck(video))
		const base = harness.session.package.source
		const source = Object.assign(Object.create(null) as object, {
			size: base.size,
			read: (offset: number, length: number) => base.read(offset, length),
			readMedia: (offset: number, length: number) => read((at, size) => base.read(at, size), offset, length)
		})

		harness.session.package = { ...harness.session.package, source, archive: await ZipArchive.open(source) }

		return { harness, video }
	}

	function unplayable(events: readonly PresentationEvent[]): number {
		return events.filter(event => event.type === "notice" && event.notice.kind === "media" && event.notice.reason === "unplayable")
			.length
	}

	it("builds a deflated video again after a read failed once, without calling it unplayable", async () => {
		let failures = 1
		const { harness, video } = await mediaReadsThrough((base, offset, length) =>
			failures-- > 0 ? Promise.reject(new Error("the connection dropped")) : base(offset, length)
		)

		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "preparing" })
		await harness.runTasks()
		expect(unplayable(harness.events)).toBe(0)

		// The next request starts a new build, which serves.
		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "preparing" })
		expect(harness.tasks).toHaveLength(1)
		await harness.runTasks()
		expect(await harness.media("/ppt/media/media1.mp4")).toMatchObject({ size: video.length, seekable: true })
		expect(equal(await (harness.served[0] as Served).read(2_950_000, 3_000_000, SIGNAL), video.subarray(2_950_000))).toBe(true)
		expect(unplayable(harness.events)).toBe(0)
	})

	it("tells each deflated video's build apart, from its start to an end without the medium", async () => {
		const { harness } = await mediaReadsThrough(() => Promise.reject(new Error("offline")))
		const notices = () =>
			harness.events.flatMap(event => (event.type === "notice" && event.notice.kind === "media" ? [event.notice] : []))

		await harness.media("/ppt/media/media1.mp4")
		// Known before the page is told to wait for it.
		expect(notices()).toMatchObject([{ reason: "preparing", progress: 0 }])

		await harness.runTasks()
		await harness.media("/ppt/media/media1.mp4")
		await harness.runTasks()

		const seen = notices()

		expect(seen.map(notice => notice.reason)).toEqual(["preparing", "stopped", "preparing", "stopped"])
		expect(seen[0]?.build).toBe(seen[1]?.build)
		expect(seen[2]?.build).toBe(seen[3]?.build)
		expect(seen[2]?.build).toBeGreaterThan(seen[0]?.build ?? Number.POSITIVE_INFINITY)
	})

	it("calls a damaged deflated video unplayable once, and starts no build per render while its reads fail", async () => {
		const damaged = await mediaReadsThrough(async (base, offset, length) => (await base(offset, length)).map(byte => byte ^ 0xff))

		await damaged.harness.media("/ppt/media/media1.mp4")
		await damaged.harness.runTasks()
		expect(await damaged.harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "notMedia" })
		expect(damaged.harness.tasks).toHaveLength(0)
		expect(unplayable(damaged.harness.events)).toBe(1)

		const failing = await mediaReadsThrough(() => Promise.reject(new Error("offline")))
		const context = { ...failing.harness.h.context, session: failing.harness.session, lane: "background" as const }
		const slide = failing.harness.session.deck.slides[0] as never

		await viewCapability.render(context, [slide])
		expect(failing.harness.tasks).toHaveLength(1)
		await failing.harness.runTasks()

		for (let render = 0; render < 3; render++) await viewCapability.render(context, [slide])

		expect(failing.harness.tasks).toHaveLength(0)
		expect(unplayable(failing.harness.events)).toBe(0)
	})

	it("drops the indexes used longest ago once their windows pass the session's budget", () => {
		const build = (used: number, windowBytes: number) => ({ used, index: { windowBytes } })
		const builds = new Map<string, { readonly used: number; readonly index: { readonly windowBytes: number } | undefined }>([
			["a", build(1, 40)],
			["b", build(3, 40)],
			["c", build(2, 40)],
			["d", { used: 0, index: undefined }]
		])

		expect(indexesOver(builds, 200, "b")).toEqual([])
		// The one just built is kept whatever its age; the oldest built ones go first.
		expect(indexesOver(builds, 50, "a")).toEqual(["c", "b"])
		expect(indexesOver(builds, 90, "b")).toEqual(["a"])
	})

	it("refuses a part no shape plays, and media bytes that are no container", async () => {
		const harness = await mediaHarness(storedMedia(videoDeck(new TextEncoder().encode("not a video at all, just text that goes on"))))

		expect(await harness.media("/ppt/media/image1.png")).toEqual({ kind: "refused", reason: "notFound" })
		expect(await harness.media("/ppt/media/nothing.mp4")).toEqual({ kind: "refused", reason: "notFound" })
		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "notMedia" })
	})

	it.each(["stored", "deflated"])("serves a %s video whose slide the session let go of", { timeout: 60_000 }, async kind => {
		const video = mp4(300_000)

		if (kind === "deflated") video.fill(7, 1000, 290_000)

		const harness = await mediaHarness(
			kind === "stored" ? storedMedia(videoDeck(video, RESIDENT_SLIDES + 4)) : videoDeck(video, RESIDENT_SLIDES + 4)
		)
		const deck = harness.session.deck

		await findInDeck(harness.context, "Media")

		expect(deck.nodes.has(deck.slides[0] as SlideRef)).toBe(false)

		if (kind === "deflated") {
			expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ kind: "refused", reason: "preparing" })
			await harness.runTasks()
		}

		expect(await harness.media("/ppt/media/media1.mp4")).toEqual({ size: video.length, contentType: "video/mp4", seekable: true })
		expect(equal(await (harness.served[0] as Served).read(290_000, 300_000, SIGNAL), video.subarray(290_000))).toBe(true)
		// Served without parsing its slide again.
		expect(deck.nodes.has(deck.slides[0] as SlideRef)).toBe(false)
		expect(await harness.media("/ppt/media/image1.png")).toEqual({ kind: "refused", reason: "notFound" })
		expect(await harness.media("/ppt/media/nothing.mp4")).toEqual({ kind: "refused", reason: "notFound" })
	})

	it("registers a device file in one pass and serves it as inserted:<id>", async () => {
		const video = mp4(9 * 1024 * 1024, 3)
		const reads = { count: 0, bytes: 0 }
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const registered = await harness.register(fileLike(video, "clip.mp4", "video/mp4", reads))

		expect(registered).toEqual({ id: 1, kind: "video", contentType: "video/mp4", size: video.length, crc32: crc32(video) })
		expect(reads.bytes).toBe(video.length)

		const meta = await harness.media("inserted:1")

		expect(meta).toEqual({ size: video.length, contentType: "video/mp4", seekable: true })
		expect(equal(await (harness.served[0] as Served).read(5_000_000, 5_000_100, SIGNAL), video.subarray(5_000_000, 5_000_100))).toBe(
			true
		)
		expect(await harness.media("inserted:2")).toEqual({ kind: "refused", reason: "notFound" })
	})

	it("refuses a file that is no audio or video", async () => {
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const reads = { count: 0, bytes: 0 }

		expect(await harness.register(fileLike(new TextEncoder().encode("plain text"), "notes.txt", "text/plain", reads))).toEqual({
			kind: "refused",
			reason: "notMedia"
		})
	})

	it("reads an audio file as audio whatever its container", async () => {
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const mp3 = new Uint8Array(5000)

		mp3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0])

		const registered = await harness.register(fileLike(mp3, "song.mp3", "", { count: 0, bytes: 0 }))

		expect(registered).toMatchObject({ kind: "audio", contentType: "audio/mpeg" })
	})
})

describe("transition sounds of the package", () => {
	const PPTX_SOUND = "/ppt/media/audio1.wav"
	const ODP_SOUND = "/Media/chime.wav"

	function wav(): Uint8Array {
		const bytes = new Uint8Array(40_044)

		bytes.set(new TextEncoder().encode("RIFF"))
		bytes.set(new TextEncoder().encode("WAVEfmt "), 8)
		bytes.set(new TextEncoder().encode("data"), 36)

		for (let k = 44; k < bytes.length; k++) bytes[k] = (k * 7) & 0xff

		return bytes
	}

	function pptxDeck(): Uint8Array {
		const title = sp(2, "Title 1", 'type="title"', "", body(para("Chime")))

		return buildPptx({
			slides: [
				{ shapes: title },
				{
					shapes: title,
					after: '<p:transition><p:fade/><p:sndAc><p:stSnd><p:snd r:embed="rId10" name="chime.wav"/></p:stSnd></p:sndAc></p:transition>',
					rels: [["rId10", "audio", "../media/audio1.wav"]]
				}
			],
			parts: { "ppt/media/audio1.wav": { data: wav(), type: "audio/wav" } }
		})
	}

	function odpDeck(): Uint8Array {
		const settings = ODP_DECK.body.indexOf("<presentation:settings")
		const page =
			'<draw:page draw:name="Timed" draw:master-page-name="M" xml:id="pid1" draw:id="pid1"><anim:par presentation:node-type="timing-root">' +
			'<anim:par smil:begin="pid1.begin"><anim:transitionFilter smil:dur="1.6s" smil:type="fade" smil:subtype="crossfade"/><anim:audio xlink:href="Media/chime.wav"/></anim:par>' +
			"</anim:par></draw:page>"

		return odpBytes({
			...ODP_DECK,
			body: ODP_DECK.body.slice(0, settings) + page + ODP_DECK.body.slice(settings),
			extra: [{ name: "Media/chime.wav", data: wav(), mediaType: "audio/wav" }]
		})
	}

	const CASES = [
		{ format: "pptx", method: "stored" },
		{ format: "pptx", method: "deflated" },
		{ format: "odp", method: "stored" },
		{ format: "odp", method: "deflated" }
	] as const

	it.each(CASES)("serves a $format's $method one, ready once the show has its slide", async ({ format, method }) => {
		const files = Object.entries(unzipSync(format === "pptx" ? pptxDeck() : odpDeck()))
		const deck = zipSync(
			Object.fromEntries(
				files.map(([name, data]) => [
					name,
					[data, { level: name === "mimetype" || (method === "stored" && name.endsWith(".wav")) ? 0 : 6 }] as const
				])
			)
		)
		const part = format === "pptx" ? PPTX_SOUND : ODP_SOUND
		const opened = format === "pptx" ? await editHarness(deck) : await driveSession(deck, "odp")
		const harness = mediaOf(opened)
		const graph = await showCapability.timegraph(harness.context, harness.session.deck.slides.at(-1) as SlideRef)

		expect((graph.source?.authored ?? graph.source?.transition)?.sound).toMatchObject({ kind: "embedded", part })

		if (method === "deflated") {
			// Started by the show, which may reach a slide the editor never rendered.
			expect(harness.tasks).toHaveLength(1)
			expect(await harness.media(part)).toEqual({ kind: "refused", reason: "preparing" })
			expect(harness.tasks).toHaveLength(1)
		}

		await harness.runTasks()

		expect(await harness.media(part)).toEqual({ size: 40_044, contentType: "audio/wav", seekable: true })
		expect(equal(await (harness.served[0] as Served).read(0, 40_044, SIGNAL), wav())).toBe(true)
	})
})

describe("presentation media edits", () => {
	async function inserted(): Promise<{ harness: MediaHarness; id: number }> {
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const registered = await harness.register(fileLike(mp4(200_000, 9), "clip.mp4", "video/mp4", { count: 0, bytes: 0 }))

		if ("reason" in registered) throw new Error(registered.reason)

		const shape: ShapeNode = {
			id: 0,
			name: "clip.mp4",
			hidden: false,
			kind: "pic",
			xfrm: { x: 1000, y: 1000, cx: 3000, cy: 2000, rot: 0, flipH: false, flipV: false }
		}
		const slide = harness.session.deck.slides[0] as never
		const result = await harness.h.command({
			family: "media",
			kind: "insert",
			slide,
			shape,
			media: { ...registered, poster: image(16, 9) }
		})

		expect(result.ok).toBe(true)

		const shapes = (await harness.h.slide(0)).shapes

		return { harness, id: (shapes[shapes.length - 1] as ShapeNode).id }
	}

	it("inserts a medium as a picture shape playing inserted:<id> over its poster, and undoes it", async () => {
		const { harness, id } = await inserted()
		const shape = (await harness.h.slide(0)).shapes.find(candidate => candidate.id === id)

		expect(shape?.media).toEqual({ kind: "video", part: "inserted:1", contentType: "video/mp4", size: 200_000 })
		expect(shape?.props?.fill).toMatchObject({ kind: "picture" })

		await harness.h.undo()
		expect((await harness.h.slide(0)).shapes.some(candidate => candidate.id === id)).toBe(false)
	})

	it("refuses an insert without a poster or of a medium never registered", async () => {
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const slide = harness.session.deck.slides[0] as never
		const shape: ShapeNode = {
			id: 0,
			name: "x",
			hidden: false,
			kind: "pic",
			xfrm: { x: 0, y: 0, cx: 10, cy: 10, rot: 0, flipH: false, flipV: false }
		}
		const media: InsertedMedia = { id: 5, kind: "video", contentType: "video/mp4", size: 10, crc32: 0, poster: image() }

		expect(await harness.h.command({ family: "media", kind: "insert", slide, shape, media })).toMatchObject({
			ok: false,
			refusal: "notFound"
		})
		expect(
			await harness.h.command({ family: "media", kind: "insert", slide, shape, media: { ...media, poster: undefined } as never })
		).toMatchObject({
			ok: false,
			refusal: "malformed"
		})
	})

	it("sets volume, hiding and looping as the slide timing's media node, and undoes them", async () => {
		const harness = await mediaHarness(videoDeck(mp4(1000)))
		const slide = harness.session.deck.slides[0] as never
		const target = { slide, id: 4 }

		expect(
			(await harness.h.command({ family: "media", kind: "setPlayback", target, playback: { volume: 50_000, loop: true } })).ok
		).toBe(true)
		expect((await harness.h.command({ family: "media", kind: "setPlayback", target, playback: { hideWhenStopped: true } })).ok).toBe(
			true
		)
		expect(mediaPlayback((await harness.h.slide(0)).timing, 4)).toEqual({ volume: 50_000, hideWhenStopped: true, loop: true })

		await harness.h.undo()
		expect(mediaPlayback((await harness.h.slide(0)).timing, 4)).toEqual({ volume: 50_000, loop: true })

		await harness.h.undo()
		expect(mediaPlayback((await harness.h.slide(0)).timing, 4)).toEqual({})
		expect(await harness.h.command({ family: "media", kind: "setPlayback", target, playback: { autoPlay: true } })).toMatchObject({
			ok: false,
			refusal: "unsupported"
		})
		expect(
			await harness.h.command({ family: "media", kind: "setPlayback", target: { slide, id: 2 }, playback: { loop: true } })
		).toMatchObject({
			ok: false,
			refusal: "unsupported"
		})
	})
})

const EMBEDDED = join(CORPUS_DIR, "pptx", "poi__EmbeddedVideo.pptx")

describe.skipIf(!existsSync(EMBEDDED))("presentation media serving over the corpus", () => {
	it("serves poi EmbeddedVideo's video byte for byte", async () => {
		const deck = new Uint8Array(readFileSync(EMBEDDED))
		const harness = await mediaHarness(deck)
		const archive = await ZipArchive.open(bytesSource(deck))
		const parts = new Set<string>()

		for (const ref of harness.session.deck.slides) {
			for (const shape of harness.session.deck.nodes.get(ref)?.shapes ?? [])
				if (shape.media?.part !== undefined) parts.add(shape.media.part)
		}

		expect(parts.size).toBeGreaterThan(0)

		for (const part of parts) {
			let meta = await harness.media(part)

			if ("reason" in meta && meta.reason === "preparing") {
				await harness.runTasks()
				meta = await harness.media(part)
			}

			if ("reason" in meta) throw new Error(`${part}: ${meta.reason}`)

			const entry = archive.get(part.slice(1))

			if (entry === undefined) throw new Error(`no entry ${part}`)

			const read = (harness.served.at(-1) as Served).read

			expect(equal(await read(0, meta.size, SIGNAL), await archive.read(entry))).toBe(true)
			expect(meta.contentType).toMatch(/^video\//u)
		}
	})
})

describe("a poster set on a video the file has", () => {
	const TIMING =
		'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:video><p:cMediaNode vol="80000">' +
		'<p:cTn id="2" fill="hold" display="0"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="4"/></p:tgtEl>' +
		"</p:cMediaNode></p:video></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"
	const FILL = '<p:blipFill><a:blip r:embed="rId12"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'

	it.each([
		["stretched", FILL],
		["turning with its shape", FILL.replace("<p:blipFill>", '<p:blipFill rotWithShape="1">')],
		["cropped", FILL.replace("<a:stretch>", '<a:srcRect l="10000"/><a:stretch>')],
		["without a stretch", '<p:blipFill><a:blip r:embed="rId12"/></p:blipFill>'],
		["without an image", "<p:blipFill><a:blip/><a:stretch><a:fillRect/></a:stretch></p:blipFill>"],
		["tiled", '<p:blipFill><a:blip r:embed="rId12"/><a:tile tx="0" ty="0" sx="100000" sy="100000" flip="none" algn="tl"/></p:blipFill>']
	])("%s: is saved, undone and redone, the video and its timing kept", async (_name, fill) => {
		const files = unzipSync(videoDeck(mp4(512)))
		const name = "ppt/slides/slide1.xml"
		const source = text(files[name]).replace(FILL, fill).replace("</p:sld>", `${TIMING}</p:sld>`)

		expect(source).toContain(fill)

		const d = await driveSession(zipSync({ ...files, [name]: new TextEncoder().encode(source) }), "pptx")
		const target = { slide: d.session.deck.slides[0] as SlideRef, id: 4 }
		const saved = async (): Promise<string> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })
			expect(await danglingReferences(bytes as Uint8Array)).toEqual([])

			return text((await partsOf(bytes as Uint8Array)).get(name))
		}
		const poster = image(4, 2)
		const posted = (slide: string): void => {
			expect(slide).toMatch(/<a:blip r:embed="rId(?!12")\d+"/u)
			expect(slide).toContain('<a:videoFile r:link="rId10"/>')
			expect(slide).toContain(TIMING)
			expect(slide).not.toContain("<a:srcRect")
			expect(slide.includes('rotWithShape="1"')).toBe(fill.includes("rotWithShape"))
			expect(slide.includes("<a:tile")).toBe(fill.includes("<a:tile"))
		}

		expect(await d.command({ family: "media", kind: "setPoster", target, poster })).toMatchObject({ ok: true })
		posted(await saved())
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await saved()).toBe(source)
		expect(await d.redo()).toMatchObject({ ok: true })
		posted(await saved())
	})
})

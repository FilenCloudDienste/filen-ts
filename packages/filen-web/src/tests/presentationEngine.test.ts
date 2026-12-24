import { afterEach, describe, expect, it, vi } from "vitest"
import { crc32 } from "@filen/office/core/opc"
import type { Deck, SlideRef } from "@filen/office/core/presentation"
import { slideRef } from "@filen/office/core/presentation"
import {
	presentationWorkerPool,
	type OpenCapability,
	type OpenedPackage,
	type PresentationEvent,
	type PresentationOpenOptions,
	type PresentationSessionApi,
	type PresentationWorkerLike,
	type PresentationWorkerPool,
	type SaveResult
} from "@filen/office/dom/presentation"
import { macroPptm } from "@filen/office/testing/macroDeck"
import { savePortReader } from "@filen/shared/savePort"
import { connectPresentation } from "@/features/presentation/lib/presentationEngine"
import { officeChartText } from "@/features/office/lib/chartText"
import { servePresentationDeckWorker } from "@/features/presentation/workers/presentationScope"
import { exposeRangePort, rangePortReader, type RangePortReader } from "@/lib/media/rangePort"

// The page's connection and the worker body, in-thread over MessageChannels: a drive deck read through its range port
// in bounded blocks (never whole), its port shut with the session, the password round trip, and the session API the
// viewer's store drives.

const open: (() => void)[] = []

afterEach(() => {
	for (const close of open.splice(0)) close()
})

function deck(slides: number): Deck {
	const refs = Array.from({ length: slides }, (_unused, index) => slideRef(256 + index))

	return {
		format: "pptx",
		variant: "pptx",
		size: { cx: 12_192_000, cy: 6_858_000 },
		notesSize: { cx: 6_858_000, cy: 9_144_000 },
		firstSlideNumber: 1,
		slides: refs,
		layouts: [],
		masters: [],
		nodes: new Map(),
		sections: [],
		customShows: [],
		protection: {},
		gate: [],
		opaque: [],
		revision: 0
	} as unknown as Deck
}

// A worker whose body runs in this thread on the far end of a channel; without openers, the shipped ones.
function inThreadWorker(openers?: { pptx: OpenCapability }): () => PresentationWorkerLike {
	return () => {
		const channel = new MessageChannel()
		const stop = servePresentationDeckWorker(channel.port1, openers === undefined ? {} : { openers })
		let terminated = false

		channel.port1.start()
		channel.port2.start()

		const terminate = (): void => {
			if (terminated) return

			terminated = true
			stop()
			channel.port1.close()
			channel.port2.close()
		}

		open.push(terminate)

		return {
			postMessage: (message, transfer) => {
				channel.port2.postMessage(message, transfer as Transferable[])
			},
			addEventListener: (type: "message" | "error", listener: (event: { readonly data: unknown }) => void) => {
				if (type === "message") channel.port2.addEventListener("message", listener)
			},
			terminate
		}
	}
}

function opener(slides = 3, password?: string): OpenCapability & { reads: number[][] } {
	const reads: number[][] = []

	return {
		reads,
		async open(request) {
			if (password !== undefined && request.password !== password) return { kind: "needsPassword" }

			// The end of the central directory, as a zip reader starts.
			const tail = await request.source.read(request.source.size - 22, 22)

			reads.push([...tail.subarray(0, 4)])

			const opened: OpenedPackage = {
				format: "pptx",
				variant: "pptx",
				bytes: request.source.size,
				source: request.source,
				sourceKind: request.sourceKind,
				locks: 0
			}

			return { kind: "opened", deck: deck(slides), package: opened }
		}
	}
}

interface Heard {
	readonly list: PresentationEvent[]
	push(event: PresentationEvent): void
	next(type: PresentationEvent["type"]): Promise<PresentationEvent>
}

function events(): Heard {
	const list: PresentationEvent[] = []
	let waiting: { type: string; resolve: (event: PresentationEvent) => void }[] = []

	return {
		list,
		push(event) {
			list.push(event)

			const ready = waiting.filter(entry => entry.type === event.type)

			waiting = waiting.filter(entry => entry.type !== event.type)

			for (const entry of ready) entry.resolve(event)
		},
		next: type =>
			new Promise(resolve => {
				const found = list.find(event => event.type === type)

				if (found !== undefined) resolve(found)
				else waiting.push({ type, resolve })
			})
	}
}

interface Served {
	readonly port: MessagePort
	readonly requests: [number, number][]
	readonly lifetime: AbortController
	// While set, a read waits for it (or for its abort).
	hold: Promise<unknown> | undefined
}

function served(bytes: Uint8Array): Served {
	const channel = new MessageChannel()
	const lifetime = new AbortController()
	const requests: [number, number][] = []

	const source: Served = { port: channel.port2, requests, lifetime, hold: undefined }

	exposeRangePort(
		channel.port1,
		async (start, end, signal) => {
			requests.push([start, end])
			await source.hold
			signal.throwIfAborted()

			return bytes.slice(start, end)
		},
		lifetime,
		crc32
	)
	open.push(() => {
		lifetime.abort()
	})

	return source
}

function deckBytes(size: number): Uint8Array {
	const bytes = new Uint8Array(size)

	// An end-of-central-directory signature at the end.
	bytes.set([0x50, 0x4b, 0x05, 0x06], size - 22)

	return bytes
}

const OPTIONS = { format: "pptx", fileName: "a.pptx" } as const

describe("presentation engine connection", () => {
	it("opens with the app's chart text unless the caller brings its own", () => {
		const pool = presentationWorkerPool(inThreadWorker({ pptx: opener() }))
		const asked: PresentationOpenOptions[] = []
		const watched: PresentationWorkerPool = {
			open: (source, options, listener) => {
				asked.push(options)

				return pool.open(source, options, listener)
			},
			prewarm: () => {
				pool.prewarm()
			},
			get workers() {
				return pool.workers
			},
			dispose: () => {
				pool.dispose()
			}
		}
		const own = { series: "Datenreihe{n}", chartTitle: "Diagrammtitel", axisTitle: "Achsentitel" }

		connectPresentation(watched, { kind: "bytes", bytes: deckBytes(100) }, () => undefined, OPTIONS).dispose()
		connectPresentation(watched, { kind: "bytes", bytes: deckBytes(100) }, () => undefined, { ...OPTIONS, chartText: own }).dispose()

		expect(asked.map(options => options.chartText)).toEqual([officeChartText(), own])
		expect(asked[0]?.chartText?.series).toBe("Series{n}")
		pool.dispose()
	})

	it("opens a drive deck through the worker's block cache and shuts its port with the session", async () => {
		const read = opener(5)
		const pool = presentationWorkerPool(inThreadWorker({ pptx: read }))
		const source = served(deckBytes(3_000_000))
		const heard = events()
		const connection = connectPresentation(
			pool,
			{ kind: "range", port: source.port, size: 3_000_000, checked: false },
			event => {
				heard.push(event)
			},
			OPTIONS
		)
		const opened = await heard.next("opened")

		expect(opened.type === "opened" && opened.info.slides.length).toBe(5)
		expect(opened.type === "opened" && opened.info.source).toBe("range")
		expect(read.reads).toEqual([[0x50, 0x4b, 0x05, 0x06]])
		// One aligned block around the tail, never the whole file.
		expect(source.requests).toEqual([[2_097_152, 3_000_000]])

		// The port's close arrives as an I/O event: a timer of any length may run before it when the process was
		// descheduled (libuv runs expired timers first), so the test waits for the abort itself.
		const aborted = new Promise(resolve => {
			source.lifetime.signal.addEventListener("abort", resolve, { once: true })
		})

		connection.dispose()
		await aborted

		expect(source.lifetime.signal.aborted).toBe(true)
		pool.dispose()
	})

	it("serves the session API the store drives and refuses calls after dispose", async () => {
		const pool = presentationWorkerPool(inThreadWorker({ pptx: opener() }))
		const heard = events()
		const connection = connectPresentation(
			pool,
			{ kind: "bytes", bytes: deckBytes(100) },
			event => {
				heard.push(event)
			},
			OPTIONS
		)

		await heard.next("opened")
		// Find is served by the worker: no match in the deck answers an empty result, not a refusal.
		await expect(connection.session.find("x")).resolves.toHaveLength(0)

		connection.dispose()

		await expect(connection.session.render([])).rejects.toMatchObject({ reason: "closed" })
		pool.dispose()
	})

	it("asks for a password, refuses a wrong one and opens with the right one", async () => {
		const pool = presentationWorkerPool(inThreadWorker({ pptx: opener(2, "tika") }))
		const heard = events()
		const connection = connectPresentation(
			pool,
			{ kind: "bytes", bytes: deckBytes(100) },
			event => {
				heard.push(event)
			},
			OPTIONS
		)

		expect(await heard.next("error")).toMatchObject({ reason: "needsPassword" })
		heard.list.length = 0
		connection.unlock("nope")
		expect(await heard.next("error")).toMatchObject({ reason: "wrongPassword" })
		connection.unlock("tika")
		expect(await heard.next("opened")).toMatchObject({ type: "opened" })
		connection.dispose()
		pool.dispose()
	})
})

const MiB = 1024 * 1024

// An MP4's head over bytes that do not compress to nothing.
function clip(size: number): Uint8Array {
	const bytes = new Uint8Array(size)

	for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff

	bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0], 0)

	return bytes
}

interface OpenedDeck {
	readonly session: PresentationSessionApi
	readonly slides: readonly SlideRef[]
	readonly dispose: () => void
}

async function openedDeck(source: Served, size: number): Promise<OpenedDeck> {
	const pool = presentationWorkerPool(inThreadWorker())
	const heard = events()
	const connection = connectPresentation(
		pool,
		{ kind: "range", port: source.port, size, checked: true },
		event => {
			heard.push(event)
		},
		{ format: "pptx", fileName: "a.pptm" }
	)
	const opened = await heard.next("opened")

	if (opened.type !== "opened") throw new Error("not opened")

	open.push(() => {
		connection.dispose()
		pool.dispose()
	})

	return {
		session: connection.session,
		slides: opened.info.slides.map(slide => slide.ref),
		dispose: () => {
			connection.dispose()
		}
	}
}

// Saves as the page and the SDK worker do: every chunk uploaded, then the upload answered.
async function save(session: PresentationSessionApi): Promise<{ result: Extract<SaveResult, { kind: "written" }>; bytes: Uint8Array }> {
	const { port1, port2 } = new MessageChannel()

	open.push(() => {
		port1.close()
		port2.close()
	})

	const reader = savePortReader(port2)
	const saving = session.save({ reason: "auto", port: port1 })
	const parts: Uint8Array<ArrayBuffer>[] = []

	for (let part = await reader.read(); part !== undefined; part = await reader.read()) parts.push(new Uint8Array(part))

	reader.settled(true)

	const result = await saving

	if (result.kind !== "written") throw new Error(result.kind)

	return { result, bytes: new Uint8Array(await new Blob(parts).arrayBuffer()) }
}

// A medium's range port, as the service worker plays it.
async function played(session: PresentationSessionApi, part: string): Promise<RangePortReader> {
	const { port1, port2 } = new MessageChannel()
	const answer = await session.media(part, port1)

	open.push(() => {
		port2.close()
	})

	if ("reason" in answer) throw new Error(answer.reason)

	return rangePortReader(port2)
}

// The clip's bytes in windows ending on 1 MiB boundaries.
async function playThrough(reader: RangePortReader, size: number): Promise<Uint8Array> {
	const out = new Uint8Array(size)

	for (let at = 0; at < size; at += MiB) out.set(await reader.readRange(at, Math.min(size, at + MiB), new AbortController().signal), at)

	return out
}

function same(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, index) => byte === b[index])
}

// A deck saved with a clip of `size` bytes inserted from a drive file, which was played `plays` times before.
async function deckWithClip(size: number, plays: number): Promise<Uint8Array> {
	const plain = await macroPptm({
		modules: [{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\n' }],
		shapes: []
	})
	const { session, slides, dispose } = await openedDeck(served(plain), plain.length)
	const bytes = clip(size)
	const media = await session.registerMedia({
		kind: "range",
		port: served(bytes).port,
		size,
		checked: true,
		name: "clip.mp4",
		type: "video/mp4"
	})

	if ("reason" in media) throw new Error(media.reason)

	const slide = slides[0]

	if (slide === undefined) throw new Error("no slide")

	await session.render([slide])

	const inserted = await session.command({
		family: "media",
		kind: "insert",
		slide,
		shape: {
			id: 0,
			name: "clip.mp4",
			hidden: false,
			kind: "pic",
			xfrm: { x: 0, y: 0, cx: 914_400, cy: 914_400, rot: 0, flipH: false, flipV: false }
		},
		media: { ...media, poster: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), contentType: "image/png", width: 16, height: 9 } }
	})

	expect(inserted.ok).toBe(true)

	for (let play = 0; play < plays; play++) {
		const reader = await played(session, `inserted:${String(media.id)}`)

		expect(same(await playThrough(reader, size), bytes)).toBe(true)
	}

	const saved = await save(session)

	dispose()

	return saved.bytes
}

const CLIP_PART = "/ppt/media/media1.mp4"
const CLIP_BYTES = 6 * MiB

// The deck with its clip opened from the drive and edited, saved but not committed, while the clip's end is read from
// the old file and does not arrive.
async function savedWhilePlaying() {
	const bytes = await deckWithClip(CLIP_BYTES, 0)
	const old = served(bytes)
	const deck = await openedDeck(old, bytes.length)
	const slide = deck.slides[0]

	if (slide === undefined) throw new Error("no slide")

	await deck.session.render([slide])

	const reader = await played(deck.session, CLIP_PART)
	const hidden = await deck.session.command({ family: "slide", kind: "hide", slides: [slide], hidden: true })

	expect(hidden.ok).toBe(true)

	const gate = Promise.withResolvers<undefined>()
	const before = old.requests.length

	old.hold = gate.promise

	const signal = new AbortController().signal
	const reading = reader.readRange(5 * MiB, CLIP_BYTES, signal).then(
		read => (same(read, clip(CLIP_BYTES).subarray(5 * MiB)) ? "read" : "damaged"),
		() => "cut"
	)

	await vi.waitFor(() => {
		expect(old.requests.length).toBeGreaterThan(before)
	})
	old.hold = undefined

	const { result, bytes: file } = await save(deck.session)
	const next = served(file)
	const commit = (revision: number) =>
		deck.session.commitSaved({ file: { uuid: "v2", name: "a.pptm" }, port: next.port, size: file.length, revision })

	return { deck, old, next, reading, gate, revision: result.revision, commit }
}

function shut(source: Served): Promise<void> {
	return vi.waitFor(() => {
		expect(source.lifetime.signal.aborted).toBe(true)
	})
}

describe("a drive clip and the deck's saves", () => {
	it("plays a clip inserted from the drive twice and then saves it", async () => {
		for (const size of [300_000, 2 * MiB + 1234]) {
			const saved = await deckWithClip(size, 2)

			expect(saved.length).toBeGreaterThan(size)
		}
	})

	it("lets a read of the old file finish across the save's commit, then shuts its port", async () => {
		const { old, reading, gate, revision, commit } = await savedWhilePlaying()

		await expect(commit(revision)).resolves.toEqual({ dirty: false })
		expect(old.lifetime.signal.aborted).toBe(false)

		gate.resolve(undefined)
		expect(await reading).toBe("read")
		await shut(old)
	})

	it("shuts the old file's port when the session closes while a read of it still runs", async () => {
		const { deck, old, next, reading, gate, revision, commit } = await savedWhilePlaying()

		await commit(revision)
		deck.dispose()
		await shut(old)
		await shut(next)
		expect(await reading).toBe("cut")
		gate.resolve(undefined)
	})

	it("reads on through the old file after a refused commit, and shuts both ports with the session", async () => {
		const { deck, old, next, reading, gate, revision, commit } = await savedWhilePlaying()

		await expect(commit(revision + 1)).rejects.toMatchObject({ reason: "stale" })
		gate.resolve(undefined)
		expect(await reading).toBe("read")
		expect(old.lifetime.signal.aborted).toBe(false)
		await shut(next)

		deck.dispose()
		await shut(old)
	})
})

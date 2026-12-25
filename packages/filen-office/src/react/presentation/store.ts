import { useSyncExternalStore } from "react"
import type { FontHost } from "../../core/fonts/index"
import type { PresentationRefusal, SlideRef } from "../../core/presentation/model"
import type { DocxFontFace } from "../../dom/docx/protocol"
import { fontFaceHost } from "../../dom/fontFaceHost"
import type {
	BitmapLike,
	OpenInfo,
	PresentationEvent,
	PresentationNotice,
	PresentationOpenOptions,
	PresentationSessionApi,
	SlideRender,
	SourceSpec
} from "../../dom/presentation/protocol"
import { releaseSlidePictures } from "./paint/slide"

// The page's side of an open deck: what the worker said about it, the renders of the slides around the one shown
// (of the layout or master the Slide Master view shows, and of one slide pinned outside them) and the rail's
// thumbnails. Memory is bounded whatever the deck's size: renders are kept only inside a window around the current
// slide, thumbnails in a byte-bounded LRU whose evicted bitmaps are closed (the ones the rail shows are never evicted).
// Snapshots are immutable per change, for useSyncExternalStore.
//
// Worker time goes to what is on screen first. The open window streams in ("slides", the shown slide first); after
// it, the rest of the render window is asked for one slide at a time, nearest first, and a move of the window stops
// that run and aborts the slide in flight when the new window no longer holds it. Thumbnail batches for slides the
// rail no longer shows are aborted.

export interface PresentationConnection {
	readonly session: PresentationSessionApi
	// The password of an encrypted deck; answered by "opened" or an error event.
	unlock(password: string): void
	// Aborts one call by the promise the session returned (it rejects as aborted); absent: calls run to their end.
	abort?(call: Promise<unknown>): void
	dispose(): void
}

export type PresentationHost = (
	source: SourceSpec,
	listener: (event: PresentationEvent) => void,
	options: PresentationOpenOptions
) => PresentationConnection

export interface PresentationStoreOptions {
	readonly host: PresentationHost
	readonly source: SourceSpec
	readonly options: PresentationOpenOptions
	// Where faces the worker registered are registered again for drawing; the page's document fonts by default.
	readonly fontHost?: FontHost
	// Renders kept and requested: the current slide ± this.
	readonly renderWindow?: number
	// Thumbnail bitmaps kept, in bytes (4 per pixel); what the rail shows is kept beyond it.
	readonly thumbBytes?: number
}

export interface PresentationThumb {
	readonly bitmap: BitmapLike
	readonly revision: number
	// The width it was asked at.
	readonly width: number
	// Its slide changed since; a new one is asked for when the rail shows it.
	readonly stale: boolean
}

export type PresentationStatus = "loading" | "password" | "streaming" | "ready" | "error"

export interface PresentationDocument {
	readonly status: PresentationStatus
	readonly info: OpenInfo | undefined
	readonly slides: readonly { readonly ref: SlideRef; readonly hidden: boolean }[]
	readonly renders: ReadonlyMap<SlideRef, SlideRender>
	// The slides (the Slide Master view's layout or master too) whose last render was refused, with the reason, until
	// they are asked for again. One with a render of an earlier state keeps it.
	readonly failedRenders: ReadonlyMap<SlideRef, PresentationRefusal>
	readonly thumbs: ReadonlyMap<SlideRef, PresentationThumb>
	readonly revision: number
	readonly dirty: boolean
	// The history has a step to undo / redo (false until a change says so).
	readonly canUndo: boolean
	readonly canRedo: boolean
	// The id of the step that made the deck's state (0: none), the same again after an undo and a redo of it.
	readonly step: number
	// Net bytes dirty as the session last reported them; undefined when it has not.
	readonly dirtyBytes: number | undefined
	readonly notices: readonly PresentationNotice[]
	readonly password: { readonly wrong: boolean } | undefined
	readonly error: { readonly reason: PresentationRefusal; readonly message: string } | undefined
	readonly session: PresentationSessionApi | undefined
	// The slide index the render window is centred on.
	readonly window: number
	// The layout or master the Slide Master view shows (rendered first and kept with the window); undefined outside it.
	readonly level: SlideRef | undefined
}

export interface PresentationStore {
	getSnapshot(): PresentationDocument
	subscribe(listener: () => void): () => void
	setWindow(index: number): void
	// The layout or master the Slide Master view shows; undefined when it closes.
	setLevel(ref: SlideRef | undefined): void
	// One slide rendered and kept wherever the window is (the presenter's next slide, which a custom show or a loop may
	// take from anywhere in the deck); undefined: none.
	setPinned(ref: SlideRef | undefined): void
	// Asks once more for a slide in the snapshot's failedRenders.
	retryRender(ref: SlideRef): void
	requestThumbnails(refs: readonly SlideRef[], widthPx: number): void
	unlock(password: string): void
	// Aborts a call the page made through the snapshot's session (it rejects as aborted).
	abortCall(call: Promise<unknown>): void
	dismissNotice(notice: PresentationNotice): void
	dispose(): void
}

export const DEFAULT_RENDER_WINDOW = 10
export const DEFAULT_THUMB_BYTES = 24 * 1024 * 1024

export const IDLE_PRESENTATION: PresentationDocument = {
	status: "loading",
	info: undefined,
	slides: [],
	renders: new Map(),
	failedRenders: new Map(),
	thumbs: new Map(),
	revision: 0,
	dirty: false,
	canUndo: false,
	canRedo: false,
	step: 0,
	dirtyBytes: undefined,
	notices: [],
	password: undefined,
	error: undefined,
	session: undefined,
	window: 0,
	level: undefined
}

function documentFontHost(): FontHost | undefined {
	const doc: unknown = Reflect.get(globalThis, "document")
	const FontFaceClass: unknown = Reflect.get(globalThis, "FontFace")
	const fonts = typeof doc === "object" && doc !== null ? Reflect.get(doc, "fonts") : undefined

	if (typeof FontFaceClass !== "function" || typeof fonts !== "object" || fonts === null) return undefined

	return fontFaceHost({ FontFace: FontFaceClass as never, fonts: fonts as never })
}

interface ThumbBatch {
	readonly refs: SlideRef[]
	readonly width: number
	// The last change when it was asked.
	readonly change: number
	call?: Promise<void>
	aborted?: boolean
}

function thumbBytes(bitmap: BitmapLike): number {
	return bitmap.width * bitmap.height * 4
}

// The reason a call rejects with (a PresentationError, or an error carrying one); an aborted call's is "aborted".
function refusalReason(error: unknown): PresentationRefusal {
	const reason = typeof error === "object" && error !== null ? (error as { readonly reason?: unknown }).reason : undefined

	return typeof reason === "string" ? (reason as PresentationRefusal) : "failed"
}

function noticeKey(notice: PresentationNotice): string {
	return JSON.stringify(notice)
}

class Store implements PresentationStore {
	private readonly config: PresentationStoreOptions
	private readonly radius: number
	private readonly budget: number
	private readonly listeners = new Set<() => void>()
	private snapshot: PresentationDocument = IDLE_PRESENTATION
	private connection: PresentationConnection | undefined = undefined
	private started = false
	private disposed = false
	private disposeTimer: ReturnType<typeof setTimeout> | undefined = undefined
	// Recency order: the first entry is evicted first.
	private readonly thumbs = new Map<SlideRef, PresentationThumb>()
	private bytes = 0
	// The slides of the latest thumbnail request, never evicted: the rail would ask for them again without end.
	private shown: ReadonlySet<SlideRef> = new Set()
	// The change that last touched each slide, until a thumbnail asked for after it arrives.
	private readonly changedThumbs = new Map<SlideRef, number>()
	private readonly renders = new Map<SlideRef, SlideRender>()
	private readonly pendingRenders = new Set<SlideRef>()
	// Renders a change made stale: shown until their next render arrives (an edit never blanks the slide), each with
	// the change it waits out (a render asked for before it is still stale).
	private readonly staleRenders = new Map<SlideRef, number>()
	private changes = 0
	// Slides whose render the worker refused: not asked for again until the deck changes, the window moves or the page
	// retries (a refusal is answered at once, so asking again would spin). A change and a moved window start a new map: a
	// call takes the map it was asked under, so its late refusal never counts for what came after it.
	private failedRenders = new Map<SlideRef, PresentationRefusal>()
	// The open window's slides still to arrive by "slides" events.
	private readonly streamed = new Set<SlideRef>()
	// The run of render calls for the current window: a new window starts a new run, which ends the old one.
	private run = 0
	private inFlight: { readonly ref: SlideRef; readonly call: Promise<unknown> } | undefined = undefined
	// The batch each pending thumbnail is in.
	private readonly pendingThumbs = new Map<SlideRef, ThumbBatch>()
	// The thumbnail calls not settled yet, aborted ones included, oldest first.
	private readonly batches = new Set<ThumbBatch>()
	private batch: ThumbBatch | undefined = undefined
	// The slide kept beside the window (setPinned).
	private pinned: SlideRef | undefined = undefined
	// Deck index per slide ref, for the current slide list.
	private indices = new Map<SlideRef, number>()
	// The deck's layouts and masters (OpenInfo): what the Slide Master view renders and asks thumbnails of.
	private levels: ReadonlySet<SlideRef> = new Set()
	private fontHost: FontHost | undefined = undefined
	private readonly families = new Set<string>()
	// Renders wait for the faces sent before them, so text never paints in a fallback face first.
	private fontsReady: Promise<unknown> = Promise.resolve()

	constructor(config: PresentationStoreOptions) {
		this.config = config
		this.radius = Math.max(0, config.renderWindow ?? DEFAULT_RENDER_WINDOW)
		this.budget = Math.max(0, config.thumbBytes ?? DEFAULT_THUMB_BYTES)
		this.snapshot = { ...IDLE_PRESENTATION, window: Math.max(0, config.options.window?.from ?? 0) }
	}

	getSnapshot = (): PresentationDocument => this.snapshot

	// Opens the deck on the first subscriber; closes it shortly after the last one leaves (a remount in the same
	// commit, as StrictMode does, keeps it).
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		if (this.disposeTimer !== undefined) {
			clearTimeout(this.disposeTimer)
			this.disposeTimer = undefined
		}

		this.start()

		return () => {
			this.listeners.delete(listener)

			if (this.listeners.size === 0 && this.disposeTimer === undefined) {
				this.disposeTimer = setTimeout(() => {
					this.disposeTimer = undefined

					if (this.listeners.size === 0) this.dispose()
				}, 0)
			}
		}
	}

	private start(): void {
		if (this.started || this.disposed) return

		this.started = true

		const connection = this.config.host(this.config.source, event => this.receive(event), this.config.options)

		this.connection = connection
		this.set({ session: connection.session })
	}

	private set(change: Partial<PresentationDocument>): void {
		if (change.slides !== undefined && change.slides !== this.snapshot.slides) {
			this.indices = new Map(change.slides.map((slide, index) => [slide.ref, index]))
		}

		if (change.info !== undefined && change.info !== this.snapshot.info) this.levels = levelsOf(change.info)

		this.snapshot = { ...this.snapshot, ...change }

		for (const listener of this.listeners) listener()
	}

	private inWindow(ref: SlideRef, center = this.snapshot.window): boolean {
		if (ref === this.snapshot.level) return true

		const index = this.indices.get(ref)

		return index !== undefined && (ref === this.pinned || Math.abs(index - center) <= this.radius)
	}

	private receive(event: PresentationEvent): void {
		if (this.disposed) return

		switch (event.type) {
			case "opened":
				this.opened(event.info)
				break
			case "fonts":
				this.registerFonts(event.faces)
				break
			case "slides": {
				const fonts = this.fontsReady

				void fonts.then(() => {
					if (this.disposed) return

					for (const render of event.renders) {
						this.streamed.delete(render.ref)
						this.pendingRenders.delete(render.ref)
					}

					this.addRenders(event.renders)

					if (!event.final) return

					// A slide the stream could not render is asked for by the window like any other.
					for (const ref of this.streamed) this.pendingRenders.delete(ref)

					this.streamed.clear()

					if (this.snapshot.status === "streaming") this.set({ status: "ready" })

					this.fetchWindow()
				})

				break
			}
			case "thumbs":
				this.addThumbs(event.items)
				break
			case "changed":
				this.changed(event)
				break
			case "notice": {
				const key = noticeKey(event.notice)

				if (!this.snapshot.notices.some(notice => noticeKey(notice) === key)) {
					this.set({ notices: [...this.snapshot.notices, event.notice] })
				}

				break
			}
			case "error":
				if (event.reason === "needsPassword" || event.reason === "wrongPassword") {
					this.set({ status: "password", password: { wrong: event.reason === "wrongPassword" } })
				} else {
					this.set({ status: "error", password: undefined, error: { reason: event.reason, message: event.message } })
					this.closeConnection()
				}

				break
			case "saveProgress":
				break
		}
	}

	private opened(info: OpenInfo): void {
		const center = Math.min(this.snapshot.window, Math.max(0, info.slides.length - 1))
		const window = this.config.options.window
		const streaming = window !== undefined && window.count >= 1 && info.slides.length > 0

		if (streaming) {
			// The worker sends these by itself (the protocol's open window); asked for again, they would render twice.
			const from = Math.min(info.slides.length - 1, Math.max(0, Math.trunc(window.from)))

			for (const slide of info.slides.slice(from, from + Math.trunc(window.count))) {
				this.streamed.add(slide.ref)
				this.pendingRenders.add(slide.ref)
			}
		}

		this.set({ status: streaming ? "streaming" : "ready", info, slides: info.slides, password: undefined, window: center })

		// The rest of the window waits for the stream, so the shown slide has the worker to itself.
		if (!streaming) this.fetchWindow()
	}

	private registerFonts(faces: readonly DocxFontFace[]): void {
		this.fontHost ??= this.config.fontHost ?? documentFontHost()

		const host = this.fontHost

		if (host === undefined) return

		const loads: Promise<boolean>[] = []

		for (const face of faces) {
			this.families.add(face.face.family)
			loads.push(face.kind === "bytes" ? host.addBytes(face.face, face.bytes) : host.addLocal(face.face, face.name))
		}

		this.fontsReady = Promise.all([this.fontsReady, ...loads]).catch(() => undefined)
	}

	private addRenders(renders: readonly SlideRender[], asked?: { readonly ref: SlideRef; readonly change: number | undefined }): void {
		let changed = false

		for (const render of renders) {
			this.pendingRenders.delete(render.ref)

			if (asked?.ref === render.ref && this.staleRenders.get(render.ref) === asked.change) this.staleRenders.delete(render.ref)

			const known = this.renders.get(render.ref)

			// Outside the window: not kept (it is asked for again when the window reaches it).
			if (!this.inWindow(render.ref) || (known !== undefined && known.revision > render.revision)) continue

			this.renders.set(render.ref, render)
			changed = true
		}

		if (changed) this.set({ renders: new Map(this.renders) })
	}

	// Lets every refused slide be asked for again; the snapshot's part of it.
	private forgetFailures(): Partial<PresentationDocument> {
		this.failedRenders = new Map()

		return this.snapshot.failedRenders.size === 0 ? {} : { failedRenders: new Map() }
	}

	// The same for one slide.
	private forgetFailure(ref: SlideRef): Partial<PresentationDocument> {
		return this.failedRenders.delete(ref) ? { failedRenders: new Map(this.failedRenders) } : {}
	}

	// Not rendered (or stale) and not asked for yet, nor refused since the last change.
	private wanted(ref: SlideRef): boolean {
		return (!this.renders.has(ref) || this.staleRenders.has(ref)) && !this.pendingRenders.has(ref) && !this.failedRenders.has(ref)
	}

	// The window's slides not rendered or asked for yet: the Slide Master view's layout or master first, then the
	// current slide, then the pinned one, then by distance from the current one.
	private wantedRefs(center: number): SlideRef[] {
		const slides = this.snapshot.slides
		const out: SlideRef[] = []
		const level = this.snapshot.level
		const pinned = this.pinned

		if (level !== undefined && this.levels.has(level) && this.wanted(level)) out.push(level)

		for (let distance = 0; distance <= this.radius; distance++) {
			for (const index of distance === 0 ? [center] : [center + distance, center - distance]) {
				const ref = slides[index]?.ref

				if (ref !== undefined && this.wanted(ref)) out.push(ref)
			}

			if (distance === 0 && pinned !== undefined && this.indices.has(pinned) && this.wanted(pinned)) out.push(pinned)
		}

		return out
	}

	// Starts a run over the window: one slide per call, so a move of the window costs at most the slide in flight.
	private fetchWindow(): void {
		if (this.connection === undefined || this.snapshot.info === undefined || this.disposed) return

		void this.renderRun(++this.run)
	}

	private async renderRun(run: number): Promise<void> {
		while (run === this.run && !this.disposed) {
			const session = this.connection?.session
			const ref = this.wantedRefs(this.snapshot.window)[0]

			if (session === undefined || ref === undefined) return

			this.pendingRenders.add(ref)

			const change = this.staleRenders.get(ref)
			const failed = this.failedRenders

			// The editor's store (its open carries the prompts) asks for the empty placeholders' prompts.
			const call = this.config.options.prompts === undefined ? session.render([ref]) : session.render([ref], { prompts: true })
			const fonts = this.fontsReady

			this.inFlight = { ref, call }

			try {
				const renders = await call

				await fonts

				if (!this.disposed) this.addRenders(renders, { ref, change })
			} catch (error) {
				// Refused as it is now, its run ended or not, and still held by the page: named, and not asked for again
				// until a change, a moved window or a retry. Aborted or closed: a later window asks again.
				const reason = refusalReason(error)

				if (
					failed === this.failedRenders &&
					!this.disposed &&
					this.connection?.session === session &&
					this.inWindow(ref) &&
					reason !== "aborted"
				) {
					failed.set(ref, reason)
					this.set({ failedRenders: new Map(failed) })
				}
			} finally {
				this.pendingRenders.delete(ref)

				if (this.inFlight?.call === call) this.inFlight = undefined
			}
		}

		// A newer run passes over a slide still being rendered. With no call left in flight that run has ended, so what
		// this one's call left wanted (its slide changed meanwhile) is asked for here.
		if (this.inFlight === undefined) this.fetchWindow()
	}

	retryRender = (ref: SlideRef): void => {
		if (!this.failedRenders.has(ref)) return

		this.set(this.forgetFailure(ref))
		this.fetchWindow()
	}

	setWindow = (index: number): void => {
		const count = this.snapshot.slides.length
		const center = count === 0 ? 0 : Math.min(count - 1, Math.max(0, Math.trunc(index)))

		if (center === this.snapshot.window && this.started) {
			this.fetchWindow()

			return
		}

		let dropped = false

		for (const ref of this.renders.keys()) {
			if (!this.inWindow(ref, center)) {
				this.renders.delete(ref)
				this.staleRenders.delete(ref)
				dropped = true
			}
		}

		// The slide in flight for a window the user left is no longer worth the worker's time.
		const flying = this.inFlight

		if (flying !== undefined && !this.inWindow(flying.ref, center)) {
			this.inFlight = undefined
			this.connection?.abort?.(flying.call)
		}

		// A moved window asks again for the slides that failed.
		this.set({ window: center, ...(dropped ? { renders: new Map(this.renders) } : {}), ...this.forgetFailures() })
		this.fetchWindow()
	}

	setLevel = (ref: SlideRef | undefined): void => {
		const previous = this.snapshot.level

		if (ref === previous) return

		// The layout or master the view leaves is let go of (the slides' window keeps its own).
		const dropped = previous !== undefined && !this.indices.has(previous) && this.renders.delete(previous)

		if (previous !== undefined) this.staleRenders.delete(previous)

		this.set({
			level: ref,
			...(dropped ? { renders: new Map(this.renders) } : {}),
			...(previous === undefined ? {} : this.forgetFailure(previous))
		})
		this.fetchWindow()
	}

	setPinned = (ref: SlideRef | undefined): void => {
		const previous = this.pinned

		if (ref === previous) return

		this.pinned = ref

		// Nothing else holds the slide let go of: its render goes, and the call for it is no longer worth the worker's time.
		if (previous !== undefined && !this.inWindow(previous)) {
			const flying = this.inFlight

			if (flying?.ref === previous) {
				this.inFlight = undefined
				this.connection?.abort?.(flying.call)
			}

			this.staleRenders.delete(previous)

			if (this.renders.delete(previous) || this.failedRenders.has(previous))
				this.set({ renders: new Map(this.renders), ...this.forgetFailure(previous) })
		}

		if (ref !== undefined && this.indices.has(ref) && this.wanted(ref)) this.fetchWindow()
	}

	private changed(event: Extract<PresentationEvent, { type: "changed" }>): void {
		const info =
			this.snapshot.info === undefined || event.info === undefined ? this.snapshot.info : { ...this.snapshot.info, ...event.info }
		const slides = info?.slides ?? this.snapshot.slides
		const levels = info === this.snapshot.info ? this.levels : info === undefined ? new Set<SlideRef>() : levelsOf(info)
		const present = new Set(slides.map(slide => slide.ref))

		// The deck's layouts and masters stay (the Slide Master view's thumbnails and render).
		for (const ref of levels) present.add(ref)
		let thumbsChanged = false

		// A changed slide keeps its render until the new one arrives (asked for again below).
		const change = ++this.changes

		// A layout's or master's edit names every slide drawn on it: looked up by set.
		const touched = new Set(event.slides)

		for (const ref of event.slides) if (this.renders.has(ref) || this.pendingRenders.has(ref)) this.staleRenders.set(ref, change)
		for (const ref of touched) this.changedThumbs.set(ref, change)

		for (const [ref, thumb] of this.thumbs) {
			if (!present.has(ref)) {
				this.removeThumb(ref, thumb)
				thumbsChanged = true
			} else if (touched.has(ref) && !thumb.stale) {
				this.thumbs.set(ref, { ...thumb, stale: true })
				thumbsChanged = true
			}
		}

		for (const ref of this.renders.keys()) if (!present.has(ref)) this.renders.delete(ref)
		for (const ref of this.staleRenders.keys()) if (!present.has(ref)) this.staleRenders.delete(ref)
		for (const ref of this.changedThumbs.keys()) if (!present.has(ref)) this.changedThumbs.delete(ref)

		const center = Math.min(this.snapshot.window, Math.max(0, slides.length - 1))

		this.set({
			info,
			slides,
			revision: event.revision,
			dirty: event.dirty,
			canUndo: event.canUndo ?? this.snapshot.canUndo,
			canRedo: event.canRedo ?? this.snapshot.canRedo,
			step: event.step ?? this.snapshot.step,
			dirtyBytes: event.dirtyBytes,
			window: center,
			renders: new Map(this.renders),
			...this.forgetFailures(),
			...(thumbsChanged ? { thumbs: new Map(this.thumbs) } : {})
		})
		this.fetchWindow()
	}

	private removeThumb(ref: SlideRef, thumb: PresentationThumb): void {
		this.thumbs.delete(ref)
		this.bytes -= thumbBytes(thumb.bitmap)
		thumb.bitmap.close()
	}

	// Drops the least recently used thumbnails the rail does not show while over budget; whether any went (the
	// snapshot must then be replaced: it may not hold a closed bitmap).
	private evictThumbs(): boolean {
		let evicted = false

		for (const [ref, thumb] of this.thumbs) {
			if (this.bytes <= this.budget) break
			if (this.shown.has(ref)) continue

			this.removeThumb(ref, thumb)
			evicted = true
		}

		return evicted
	}

	private addThumbs(items: readonly { readonly slide: SlideRef; readonly revision: number; readonly bitmap: BitmapLike }[]): void {
		const present = this.indices
		// The worker answers in order, an abort included: what arrives belongs to the oldest call not settled yet.
		const asked = this.batches.values().next().value
		let changed = false

		for (const item of items) {
			// An aborted batch's late one leaves the slide pending in the batch asked since.
			if (this.pendingThumbs.get(item.slide) === asked) this.pendingThumbs.delete(item.slide)

			const known = this.thumbs.get(item.slide)

			if (
				(!present.has(item.slide) && !this.levels.has(item.slide)) ||
				(known !== undefined && known.revision > item.revision) ||
				thumbBytes(item.bitmap) > this.budget
			) {
				item.bitmap.close()
				continue
			}

			if (known !== undefined) this.removeThumb(item.slide, known)

			// Asked for before the slide's last change: shown, and asked for again.
			const change = this.changedThumbs.get(item.slide)
			const stale = change !== undefined && (asked === undefined || change > asked.change)

			if (!stale) this.changedThumbs.delete(item.slide)

			this.thumbs.set(item.slide, {
				bitmap: item.bitmap,
				revision: item.revision,
				width: asked?.width ?? item.bitmap.width,
				stale
			})
			this.bytes += thumbBytes(item.bitmap)
			changed = true
		}

		if (this.evictThumbs() || changed) this.set({ thumbs: new Map(this.thumbs) })
	}

	// `refs` are what the rail shows now, in the order they matter (the slides in view first; none: it closed). One
	// batch is in flight at a time: a request that the batch in flight does not cover, or that leaves some of its slides
	// behind, aborts it and asks again in the new order, so a fast scroll never queues thumbnails nobody sees ahead of
	// the ones in view. The worker keeps the pictures it decoded, so what an abort cut short costs little the next time.
	requestThumbnails = (refs: readonly SlideRef[], widthPx: number): void => {
		const session = this.connection?.session
		const shown = new Set(refs)

		this.shown = shown

		if (session === undefined || this.disposed || this.snapshot.info === undefined) return

		// What the last request kept over the budget goes once the rail shows other slides.
		if (this.evictThumbs()) this.set({ thumbs: new Map(this.thumbs) })

		const width = Math.max(1, Math.round(widthPx))
		const wanted: SlideRef[] = []

		for (const ref of refs) {
			const known = this.thumbs.get(ref)

			if (known !== undefined) {
				// Most recently used: evicted last.
				this.thumbs.delete(ref)
				this.thumbs.set(ref, known)

				if (!known.stale && known.width === width) continue
			}

			wanted.push(ref)
		}

		const covered = wanted.every(ref => this.pendingThumbs.get(ref)?.width === width)
		const stray = [...this.pendingThumbs.keys()].some(ref => !shown.has(ref))

		if (covered && !stray) return

		for (const batch of [...this.batches, ...(this.batch === undefined ? [] : [this.batch])]) {
			if (batch.aborted === true) continue

			batch.aborted = true
			this.releaseBatch(batch)

			if (batch.call !== undefined) this.connection?.abort?.(batch.call)
		}

		this.batch = undefined

		if (wanted.length === 0) return

		const batch: ThumbBatch = { refs: wanted, width, change: this.changes }

		for (const ref of wanted) this.pendingThumbs.set(ref, batch)

		this.batch = batch
		queueMicrotask(() => {
			if (this.batch === batch) this.flush()
		})
	}

	// Forgets the batch's slides still pending in it (they are asked for again when shown).
	private releaseBatch(batch: ThumbBatch): void {
		for (const ref of batch.refs) {
			if (this.pendingThumbs.get(ref) === batch) this.pendingThumbs.delete(ref)
		}
	}

	private flush(): void {
		const batch = this.batch
		const session = this.connection?.session

		this.batch = undefined

		if (batch === undefined || batch.refs.length === 0) return

		if (session === undefined || this.disposed) {
			this.releaseBatch(batch)

			return
		}

		const call = session.thumbnails(batch.refs, batch.width)
		const done = (): void => {
			this.batches.delete(batch)
			this.releaseBatch(batch)
		}

		batch.call = call
		this.batches.add(batch)
		call.then(done, done)
	}

	unlock = (password: string): void => {
		if (this.snapshot.status !== "password") return

		// The password stays set, so the page keeps its prompt up until the worker answers.
		this.set({ status: "loading" })
		this.connection?.unlock(password)
	}

	abortCall = (call: Promise<unknown>): void => {
		this.connection?.abort?.(call)
	}

	dismissNotice = (notice: PresentationNotice): void => {
		const key = noticeKey(notice)
		const notices = this.snapshot.notices.filter(candidate => noticeKey(candidate) !== key)

		if (notices.length !== this.snapshot.notices.length) this.set({ notices })
	}

	// Ends the session (a worker failure ends it too, before the page lets go of the store): the slides' picture URLs
	// go with it.
	private closeConnection(): void {
		const connection = this.connection

		this.connection = undefined
		connection?.dispose()

		if (connection !== undefined) releaseSlidePictures(connection.session)
	}

	dispose = (): void => {
		if (this.disposed) return

		this.disposed = true

		if (this.disposeTimer !== undefined) clearTimeout(this.disposeTimer)

		this.closeConnection()

		for (const thumb of this.thumbs.values()) thumb.bitmap.close()

		this.thumbs.clear()
		this.changedThumbs.clear()
		this.bytes = 0
		this.renders.clear()

		const host = this.fontHost

		if (host !== undefined) for (const family of this.families) host.remove(family)

		this.families.clear()
		this.snapshot = { ...this.snapshot, renders: new Map(), thumbs: new Map(), session: undefined }
		this.listeners.clear()
	}
}

// The deck's layouts and their masters, as the open info lists them.
function levelsOf(info: OpenInfo): ReadonlySet<SlideRef> {
	const out = new Set<SlideRef>()

	for (const layout of info.layouts ?? []) {
		out.add(layout.ref)
		out.add(layout.master)
	}

	for (const theme of info.design?.themes ?? []) out.add(theme.master)

	return out
}

export function createPresentationStore(options: PresentationStoreOptions): PresentationStore {
	return new Store(options)
}

export function usePresentationDocument(store: PresentationStore): PresentationDocument {
	return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

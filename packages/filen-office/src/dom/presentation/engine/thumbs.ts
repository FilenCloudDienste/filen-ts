import { sliceClock, type Slicing } from "../../../core/slicing"
import { PresentationError, type Deck, type SlideNode, type SlideRef } from "../../../core/presentation/model"
import type { SlideRender } from "../../../core/presentation/output"
import { slideShowsNumber } from "../../../core/presentation/slideNumbers"
import type { CallContext, EngineSession, ThumbsCapability } from "../engine"
import type { BitmapLike } from "../protocol"
import { presentationRealm, type RasterImage } from "../services"
import { DecodedPictures, MAX_THUMB_WIDTH, MIN_THUMB_WIDTH, ThumbnailCache, rasterizeSlide, type RasterizedSlide } from "../thumbs"
import { readPart, renderSlideFor, viewParts, type ViewParts } from "./view"

// Thumbnails for the rail and the slide sorter: each asked slide rendered, drawn on a canvas at the width asked and
// sent as a bitmap through "thumbs" events, a few at a time, in the order asked (the page asks the visible window
// first). Kept in the session's cache by slide, revision and width (64 MiB, least recently used out); a cached one
// is sent as a copy, so the cache keeps its own. A slide the residency let go of is looked up by what its node was
// when its thumbnail was kept (it is let go of only unedited), so it is parsed again only on a real miss. Runs in the background lane, yielding between slides. The slides'
// pictures are decoded once for the session (DecodedPictures), and the next slides are rendered while the pictures
// of the ones before them decode (at most AHEAD in flight).

// Thumbnails per "thumbs" event.
const BATCH = 4
// Slides per request.
const MAX_REFS = 10_000
// Slides rasterising at once (their pictures decode off the worker's thread meanwhile).
const AHEAD = 4

export type RenderSlide = (context: CallContext, ref: SlideRef) => Promise<SlideRender>

const caches = new WeakMap<EngineSession, ThumbnailCache>()
const pictureCaches = new WeakMap<EngineSession, DecodedPictures>()

// What a slide's stamp is made of, as its node was when its thumbnail was kept.
interface StampSource {
	readonly revision: number
	readonly parent: SlideRef | undefined
	// Whether it paints a slide number (its place in the deck is then part of its picture).
	readonly numbered: boolean
}

// Per session, by slide: the source of the stamp its last thumbnail was kept under.
const stampSources = new WeakMap<EngineSession, Map<SlideRef, StampSource>>()

function stampSourcesOf(session: EngineSession): Map<SlideRef, StampSource> {
	let sources = stampSources.get(session)

	if (sources === undefined) {
		const created = new Map<SlideRef, StampSource>()

		stampSources.set(session, created)
		session.onClose(() => created.clear())
		sources = created
	}

	return sources
}

// Slides an edit touched: their thumbnails are looked up from their parsed nodes only, never from what they were.
export function forgetThumbnailStamps(session: EngineSession, refs: Iterable<SlideRef>): void {
	const sources = stampSources.get(session)

	if (sources === undefined) return

	for (const ref of refs) sources.delete(ref)
}

export function sessionThumbnails(session: EngineSession): ThumbnailCache {
	let cache = caches.get(session)

	if (cache === undefined) {
		const created = new ThumbnailCache()

		caches.set(session, created)
		session.onClose(() => created.clear())
		cache = created
	}

	return cache
}

// The session's decoded pictures, shared by every slide drawn on the canvas path.
export function sessionPictures(session: EngineSession): DecodedPictures {
	let cache = pictureCaches.get(session)

	if (cache === undefined) {
		const created = new DecodedPictures()

		pictureCaches.set(session, created)
		session.onClose(() => created.clear())
		cache = created
	}

	return cache
}

// One slide's thumbnail on its way: from the cache, or rasterising.
interface Pending {
	readonly slide: SlideRef
	revision: number
	// The slide's revision with those of its layout, master and theme (thumbStamp): what its cached raster is kept under.
	readonly stamp: string
	// What the stamp was made of; undefined when an edit landed while the slide was rendered: the raster may show the
	// slide before it.
	readonly source: StampSource | undefined
	readonly cached: RasterImage | undefined
	readonly raster: Promise<RasterizedSlide | undefined> | undefined
}

function stampSourceOf(deck: Deck, node: SlideNode): StampSource {
	return { revision: node.revision, parent: node.parent, numbered: slideShowsNumber(deck, node) }
}

// A slide's revision with those of the levels it is drawn on (the levels are never let go of) and of their themes: an
// edit of its layout, master or theme changes its picture without touching the slide. A slide that paints its number
// adds it: a reorder changes its picture without touching it either.
function thumbStamp(deck: Deck, ref: SlideRef, source: StampSource, placeOf: (ref: SlideRef) => number): string {
	let stamp = String(source.revision)

	for (let parent = source.parent; parent !== undefined;) {
		const level = deck.nodes.get(parent)

		if (level === undefined) break

		stamp += `.${String(level.revision)}:${String(level.theme?.revision ?? "")}`
		parent = level.parent
	}

	if (source.numbered) stamp += `#${String(deck.firstSlideNumber + placeOf(ref))}`

	return stamp
}

// The stamp of a parsed slide as it is now.
export function thumbStampOf(deck: Deck, node: SlideNode): string {
	return thumbStamp(deck, node.ref, stampSourceOf(deck, node), ref => deck.slides.indexOf(ref))
}

// Slide, layout and master.
const MAX_LEVELS = 3

// `ref` parsed with the levels it is drawn on, all of which its stamp counts.
export async function parsedForStamp(parts: ViewParts, ref: SlideRef, slicing: Slicing): Promise<SlideNode> {
	const node = await parts.slide(ref, slicing)

	for (let at = node, depth = 0; at.parent !== undefined && depth < MAX_LEVELS; depth++) at = await parts.slide(at.parent, slicing)

	return node
}

export function thumbsCapabilityOf(
	render: RenderSlide,
	read: (session: EngineSession, part: string) => Promise<Uint8Array | null>
): ThumbsCapability {
	return {
		async thumbnails(context, refs, widthPx) {
			const realm = presentationRealm()

			if (realm === undefined) throw new PresentationError("notImplemented", "thumbnails need a canvas realm")

			const width = Math.round(widthPx)

			if (!(width >= MIN_THUMB_WIDTH && width <= MAX_THUMB_WIDTH) || refs.length > MAX_REFS)
				throw new PresentationError("tooLarge", "thumbnails")

			const { session, signal } = context
			const deck = session.deck
			// The slides, and the layouts and masters the Slide Master view lists.
			const known = new Set([...deck.slides, ...deck.layouts, ...deck.masters])
			const cache = sessionThumbnails(session)
			const sources = stampSourcesOf(session)
			const pictures = sessionPictures(session)
			// Each slide's index, made once a numbered slide needs it and again after a reorder.
			let placed: { readonly slides: readonly SlideRef[]; readonly indices: ReadonlyMap<SlideRef, number> } | undefined
			const placeOf = (slide: SlideRef): number => {
				if (placed?.slides !== deck.slides)
					placed = { slides: deck.slides, indices: new Map(deck.slides.map((ref, index) => [ref, index])) }

				return placed.indices.get(slide) ?? 0
			}
			const clock = sliceClock(context.slicing)
			const ahead: Pending[] = []
			let batch: { slide: SlideRef; revision: number; bitmap: BitmapLike }[] = []
			const flush = (): void => {
				if (batch.length === 0) return
				// The abort is already answered: nothing follows it.
				if (signal.aborted) throw new PresentationError("aborted", "thumbnails")

				session.emit({ type: "thumbs", items: batch })
				batch = []
			}
			// The oldest one in flight: cached, then copied into the batch.
			const finish = async (): Promise<void> => {
				const next = ahead.shift()

				if (next === undefined) return

				let image = next.cached

				if (image === undefined) {
					const raster = await next.raster

					if (raster === undefined) throw new PresentationError("tooLarge", "thumbnail canvas")

					cache.invalidate(next.slide, next.stamp)

					if (next.source === undefined) {
						// Sent as it is, never kept, so the next request draws the slide anew.
						sources.delete(next.slide)
						batch.push({ slide: next.slide, revision: next.revision, bitmap: raster.bitmap })
					} else {
						sources.set(next.slide, next.source)
						cache.put(ThumbnailCache.key(next.slide, next.stamp, width), raster.bitmap)
						image = raster.bitmap
					}
				}

				const copy = image === undefined ? undefined : await realm.canvas.copy(image)

				if (copy !== undefined) batch.push({ slide: next.slide, revision: next.revision, bitmap: copy })
				if (batch.length >= BATCH) flush()
			}

			try {
				for (const ref of refs) {
					if (signal.aborted) throw new PresentationError("aborted", "thumbnails")
					if (!known.has(ref)) throw new PresentationError("notFound", "slide")

					const node = deck.nodes.get(ref)
					// A slide let go of: what its node was when its thumbnail was kept.
					const kept = node === undefined ? sources.get(ref) : stampSourceOf(deck, node)
					const stamp = kept === undefined ? undefined : thumbStamp(deck, ref, kept, placeOf)
					const key = stamp === undefined ? undefined : ThumbnailCache.key(ref, stamp, width)
					const cached: RasterImage | undefined = key === undefined ? undefined : cache.get(key)

					if (cached !== undefined) {
						ahead.push({
							slide: ref,
							revision: kept?.revision ?? 0,
							stamp: stamp ?? "",
							source: kept,
							cached,
							raster: undefined
						})
					} else {
						// The deck's current ones: a save's commit replaces them.
						const parts = viewParts(deck)
						// Parsed before its render, so an edit landing in it shows against this stamp.
						const parsed = parts === undefined ? node : await parsedForStamp(parts, ref, context.slicing)
						const before = parsed === undefined ? undefined : thumbStamp(deck, ref, stampSourceOf(deck, parsed), placeOf)
						const slide = await render(context, ref)
						const rendered = deck.nodes.get(ref)
						const source = rendered === undefined ? undefined : stampSourceOf(deck, rendered)
						const drawn = source === undefined ? String(slide.revision) : thumbStamp(deck, ref, source, placeOf)

						ahead.push({
							slide: ref,
							revision: slide.revision,
							stamp: drawn,
							source: drawn === before ? source : undefined,
							cached: undefined,
							raster: rasterizeSlide(slide, {
								canvas: realm.canvas,
								size: session.deck.size,
								widthPx: width,
								read: part => read(session, part),
								pictures
							})
						})
					}

					if (ahead.length >= AHEAD) await finish()

					if (clock.due) {
						flush()
						await clock.pause()
					}
				}

				while (ahead.length > 0) {
					if (signal.aborted) throw new PresentationError("aborted", "thumbnails")

					await finish()
				}

				flush()
			} catch (error) {
				for (const item of batch) item.bitmap.close()

				batch = []

				// What is still rasterising is closed as it lands (it never reached the cache).
				for (const pending of ahead.splice(0)) {
					void pending.raster?.then(
						raster => raster?.bitmap.close(),
						() => undefined
					)
				}

				throw error
			}
		}
	}
}

export const thumbsCapability: ThumbsCapability = thumbsCapabilityOf(renderSlideFor, readPart)

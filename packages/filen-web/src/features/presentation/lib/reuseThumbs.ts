import type { SlideRef } from "@filen/office/core/presentation"
import type { BitmapLike } from "@filen/office/dom/presentation"

// The thumbnails of a deck whose slides are offered to reuse: each asked for when its tile comes near (asked together,
// a microtask's worth at once), held until closed, and handed to its own tile alone (one tile renders per arrival).

export class SlideThumbs {
	private readonly bitmaps = new Map<SlideRef, BitmapLike>()
	private readonly listeners = new Map<SlideRef, Set<() => void>>()
	private readonly asked = new Set<SlideRef>()
	private wanted: SlideRef[] = []
	private closed = false
	// Asks the deck's worker for the thumbnails (undefined: nothing could be asked).
	private readonly request: (refs: readonly SlideRef[]) => Promise<unknown> | undefined

	public constructor(request: (refs: readonly SlideRef[]) => Promise<unknown> | undefined) {
		this.request = request
	}

	public get(slide: SlideRef): BitmapLike | undefined {
		return this.bitmaps.get(slide)
	}

	public subscribe(slide: SlideRef, listener: () => void): () => void {
		let set = this.listeners.get(slide)

		if (set === undefined) {
			set = new Set()
			this.listeners.set(slide, set)
		}

		set.add(listener)

		return () => {
			set.delete(listener)

			if (set.size === 0) this.listeners.delete(slide)
		}
	}

	// A thumbnail drawn by the deck's worker (the one it replaces, and any after closing, closed).
	public put(slide: SlideRef, bitmap: BitmapLike): void {
		if (this.closed) {
			bitmap.close()

			return
		}

		this.bitmaps.get(slide)?.close()
		this.bitmaps.set(slide, bitmap)

		for (const listener of this.listeners.get(slide) ?? []) listener()
	}

	// The slide's tile came near: its thumbnail is asked for once (again after a request that failed).
	public want(slide: SlideRef): void {
		if (this.closed || this.asked.has(slide)) return

		this.asked.add(slide)
		this.wanted.push(slide)

		if (this.wanted.length === 1)
			queueMicrotask(() => {
				this.flush()
			})
	}

	public close(): void {
		this.closed = true
		this.wanted = []

		for (const bitmap of this.bitmaps.values()) bitmap.close()

		this.bitmaps.clear()
		this.listeners.clear()
	}

	private flush(): void {
		const refs = this.wanted

		this.wanted = []

		if (this.closed || refs.length === 0) return

		const forget = (): void => {
			for (const ref of refs) this.asked.delete(ref)
		}
		const asking = this.request(refs)

		if (asking === undefined) forget()
		else asking.catch(forget)
	}
}

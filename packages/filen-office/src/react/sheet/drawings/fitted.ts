import type { ImageFormat } from "../../../core/drawingml/displayList"
import { decodeDone, decodeTurn } from "./canvasPicture"

// Pictures far larger than the box they are shown in, decoded once at the box's size: the page shows a copy of that
// size, so the platform never holds the full-size decode for them. Copies are shared by part and size and kept while
// shown; unused ones stay (for scrolling back) within a byte budget, oldest first, but one let go before it was made is
// not made (a zoom or a resize passes many sizes). Everything is revoked on dispose.

// A picture is fitted when it decodes to more than this many times the pixels its box shows.
export const FIT_RATIO = 4

// Box sizes are rounded up to this many device pixels: a small zoom or resize reuses the copy.
const FIT_STEP = 64

const FITTED_BYTES = 32 * 1024 * 1024

interface FittedEntry {
	readonly key: string
	url: string | undefined
	bytes: number
	refs: number
	load: Promise<string | undefined>
}

export interface FittedCopy {
	// Undefined when none could be made (the full picture is shown then), or once released unmade.
	readonly url: Promise<string | undefined>
	// Lets the copy go; again does nothing.
	readonly release: () => void
}

export interface FittedSize {
	readonly width: number
	readonly height: number
}

// The device pixels a copy is made at for a box of `width` x `height` CSS px showing the part `crop` leaves (a:srcRect
// fractions; the copy is of the whole picture, so its shown part comes out at the box's size).
export function fittedSize(
	width: number,
	height: number,
	ratio: number,
	crop: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
): FittedSize {
	const shown = (a: number, b: number): number => Math.min(1, Math.max(0.05, 1 - Math.max(0, a) - Math.max(0, b)))
	const step = (value: number): number => Math.max(FIT_STEP, Math.ceil((value * ratio) / FIT_STEP) * FIT_STEP)

	return { width: step(width / shown(crop.left, crop.right)), height: step(height / shown(crop.top, crop.bottom)) }
}

// Whether a picture of `pixels` is worth a copy at `size` (a GIF or WebP may be animated: the copy is one frame).
export function wantsFit(pixels: number | undefined, size: FittedSize, format: ImageFormat): boolean {
	return format !== "gif" && format !== "webp" && pixels !== undefined && pixels > FIT_RATIO * size.width * size.height
}

// Draws `blob` at `size` and encodes it as PNG; undefined where the platform cannot, or once `unwanted`.
async function scaledCopy(blob: Blob, size: FittedSize, unwanted: () => boolean): Promise<Blob | undefined> {
	if (typeof createImageBitmap !== "function" || typeof document === "undefined") return undefined

	await decodeTurn()

	let bitmap: ImageBitmap

	try {
		if (unwanted()) return undefined

		bitmap = await createImageBitmap(blob, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: "high" })
	} finally {
		decodeDone()
	}

	try {
		if (unwanted()) return undefined

		const canvas = document.createElement("canvas")

		canvas.width = size.width
		canvas.height = size.height

		const context = canvas.getContext("2d")

		if (context === null) return undefined

		context.drawImage(bitmap, 0, 0, size.width, size.height)

		const encoded = await new Promise<Blob | null>(resolve => {
			canvas.toBlob(resolve, "image/png")
		})

		// The canvas's backing store goes with it.
		canvas.width = 0
		canvas.height = 0

		return encoded ?? undefined
	} finally {
		bitmap.close()
	}
}

export class FittedPictures {
	// Insertion order is recency order.
	private readonly entries = new Map<string, FittedEntry>()
	private bytes = 0
	private disposed = false

	// A copy of `partName` (its encoded picture `blob`) at `size`, held until released.
	acquire(partName: string, blob: Blob, size: FittedSize): FittedCopy {
		const key = `${partName}\u0000${String(size.width)}x${String(size.height)}`
		const entry = this.entries.get(key)

		if (entry !== undefined) {
			this.entries.delete(key)
			this.entries.set(key, entry)
			entry.refs++

			return this.lend(entry)
		}

		const created: FittedEntry = { key, url: undefined, bytes: 0, refs: 1, load: Promise.resolve(undefined) }

		this.entries.set(key, created)

		const unwanted = (): boolean => {
			if (!this.disposed && created.refs > 0) return false
			// The next to want it starts anew.
			if (this.entries.get(key) === created) this.entries.delete(key)

			return true
		}

		created.load = scaledCopy(blob, size, unwanted).then(
			copy => {
				if (this.disposed || this.entries.get(key) !== created) return undefined

				// Not remembered: the full picture shows, and a later mount may try again.
				if (copy === undefined) {
					this.entries.delete(key)

					return undefined
				}

				created.url = URL.createObjectURL(copy)
				created.bytes = copy.size
				this.bytes += copy.size
				this.trim()

				return created.url
			},
			() => {
				if (this.entries.get(key) === created) this.entries.delete(key)

				return undefined
			}
		)

		return this.lend(created)
	}

	private lend(entry: FittedEntry): FittedCopy {
		let held = true

		return {
			url: entry.load,
			release: () => {
				if (!held) return

				held = false
				entry.refs--
				this.trim()
			}
		}
	}

	private trim(): void {
		for (const entry of this.entries.values()) {
			if (this.bytes <= FITTED_BYTES) return
			if (entry.refs > 0 || entry.url === undefined) continue

			this.entries.delete(entry.key)
			this.bytes -= entry.bytes
			URL.revokeObjectURL(entry.url)
			entry.url = undefined
		}
	}

	dispose(): void {
		if (this.disposed) return

		this.disposed = true

		for (const entry of this.entries.values()) if (entry.url !== undefined) URL.revokeObjectURL(entry.url)

		this.entries.clear()
	}
}

import { unzlibSync, zlibSync } from "fflate"
import { MAX_CACHED_METAFILE_BYTES } from "../../core/metafile/cache"
import { nativeZlibDeflate } from "../../core/pdfwrite/deflate"
import type { DocxObjectData } from "./protocol"

// A viewer's prepared objects, kept past the model until the document closes. A metafile's bitmaps are in them
// uncompressed (a 24-bit DIB of a few KB in the file is MB): past MAX_CACHED_METAFILE_BYTES of them, further ones are
// kept deflated and inflated into each answer.

interface Packed {
	readonly bytes: Uint8Array
	readonly size: number
}

interface Kept {
	// Without the bytes of the images in `packed`.
	readonly data: DocxObjectData
	readonly packed: ReadonlyMap<number, Packed> | undefined
}

async function deflated(bytes: Uint8Array): Promise<Packed | undefined> {
	const native = nativeZlibDeflate()
	const out = native === undefined ? zlibSync(bytes, { level: 1 }) : await native(bytes)

	return out.byteLength < bytes.buffer.byteLength ? { bytes: out, size: bytes.byteLength } : undefined
}

export class DocxObjectCache {
	private readonly kept = new Map<number, Promise<Kept>>()
	// Bitmap bytes kept as they are, each buffer once (copies of a picture share theirs).
	private readonly counted = new WeakSet<ArrayBufferLike>()
	private bytes = 0
	private readonly packs = new WeakMap<Uint8Array, Promise<Packed | undefined>>()

	has(id: number): boolean {
		return this.kept.has(id)
	}

	// Keeps object `id`, made by `build` unless it is kept or being made already.
	async prepare(id: number, build: () => Promise<DocxObjectData>): Promise<void> {
		await this.entry(id, build)
	}

	async answer(id: number, build: () => Promise<DocxObjectData>): Promise<DocxObjectData> {
		const { data, packed } = await this.entry(id, build)

		if (packed === undefined || data.kind !== "drawing") return data

		// A fresh answer: written back, the bytes would be kept again.
		const images = data.drawing.images.map((image, index) => {
			const pack = packed.get(index)

			return pack === undefined ? image : { ...image, bytes: unzlibSync(pack.bytes, { out: new Uint8Array(pack.size) }) }
		})

		return { ...data, drawing: { ...data.drawing, images } }
	}

	private entry(id: number, build: () => Promise<DocxObjectData>): Promise<Kept> {
		let entry = this.kept.get(id)

		if (entry === undefined) {
			entry = build().then(data => this.pack(data))
			this.kept.set(id, entry)
		}

		return entry
	}

	private async pack(data: DocxObjectData): Promise<Kept> {
		if (data.kind !== "drawing") return { data, packed: undefined }

		const packed = new Map<number, Packed>()

		for (const [index, image] of data.drawing.images.entries()) {
			const bytes = image.bytes

			if (bytes === undefined || this.fits(bytes.buffer)) continue

			let pack = this.packs.get(bytes)

			if (pack === undefined) {
				pack = deflated(bytes).catch(() => undefined)
				this.packs.set(bytes, pack)
			}

			const done = await pack

			if (done !== undefined) packed.set(index, done)
		}

		if (packed.size === 0) return { data, packed: undefined }

		const images = data.drawing.images.map((image, index) => {
			if (!packed.has(index)) return image

			const { bytes: _bytes, ...rest } = image

			return rest
		})

		return { data: { ...data, drawing: { ...data.drawing, images } }, packed }
	}

	private fits(buffer: ArrayBufferLike): boolean {
		if (this.counted.has(buffer)) return true
		if (this.bytes + buffer.byteLength > MAX_CACHED_METAFILE_BYTES) return false

		this.bytes += buffer.byteLength
		this.counted.add(buffer)

		return true
	}
}

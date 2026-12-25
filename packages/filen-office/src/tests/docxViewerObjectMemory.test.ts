import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { DocxEngine } from "../dom/docx/index"
import type { DocxObjectData } from "../dom/docx/protocol"
import { buildDocx } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"
import { liveHeap } from "./liveHeap"
import { emf } from "./metafileFixtures"
import { budget } from "./timing"

// What a viewer keeps of its objects past the model: the bitmaps of metafiles are uncompressed in them, however small
// the file is.

const WIDTH = 1200
const HEIGHT = 900
const STRIDE = WIDTH * 3
const PICTURE_BYTES = STRIDE * HEIGHT
const MB = 1024 * 1024
// The budget and what the engine takes beside it (about 38), well below all the bitmaps (above 45 without the rest).
const HELD_MB = 42

// An EMF holding one 24-bit bitmap, light grey.
const METAFILE = emf()
	.record(81, writer => {
		writer.u32(0).u32(0).u32(WIDTH).u32(HEIGHT).u32(0).u32(0).u32(0).u32(0).u32(WIDTH).u32(HEIGHT)
		writer.u32(80).u32(40).u32(120).u32(PICTURE_BYTES).u32(0).u32(0x00cc0020).u32(WIDTH).u32(HEIGHT)
		// BITMAPINFOHEADER
		writer.u32(40).u32(WIDTH).u32(HEIGHT).u16(1).u16(24).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0)
		writer.raw(new Uint8Array(PICTURE_BYTES).fill(245))
	})
	.build()

// It with marks of its own.
function metafile(seed: number): Uint8Array {
	const bytes = METAFILE.slice()

	for (let at = bytes.length - PICTURE_BYTES; at < bytes.length - 64; at += 101 + seed) bytes[at] = seed

	return bytes
}

function pictured(count: number): Uint8Array {
	const extent = 'cx="4572000" cy="3429000"'
	const names = Array.from({ length: count }, (_, k) => `e${String(k)}`)

	return buildDocx({
		body: names
			.map(
				(name, k) =>
					`<w:p><w:r><w:drawing><wp:inline><wp:extent ${extent}/><wp:docPr id="${String(k + 1)}" name="${name}"/><a:graphic>` +
					'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr>' +
					`<pic:cNvPr id="0" name="x"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="r${name}"/><a:stretch>` +
					`<a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm>` +
					'<a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
			)
			.join(""),
		relationships: names.map(name => ({ id: `r${name}`, type: "image", target: `media/${name}.emf` })),
		parts: names.map((name, k) => ({ name: `word/media/${name}.emf`, contentType: "image/x-emf", data: metafile(k + 1) }))
	})
}

async function opened(bytes: Uint8Array, retain: boolean): Promise<{ engine: DocxEngine; ids: number[] }> {
	const ids: number[] = []
	const engine = new DocxEngine(
		bytesSource(bytes),
		engineServices(),
		event => {
			if (event.type !== "pages") return

			for (const page of event.pages) for (let k = 0; k < page.objectCount; k++) ids.push(page.objectInts[k * 3] ?? -1)
		},
		{ retain }
	)

	await engine.run()

	return { engine, ids }
}

function bitmapsOf(object: DocxObjectData | undefined): Uint8Array[] {
	return object?.kind === "drawing" ? object.drawing.images.flatMap(image => (image.bytes === undefined ? [] : [image.bytes])) : []
}

describe("a viewer's prepared objects", () => {
	it(
		"hold little of the metafiles' bitmaps past their budget, and answer with the same bytes",
		async () => {
			const count = 15
			const bytes = pictured(count)

			expect((count * PICTURE_BYTES) / MB).toBeGreaterThan(45)

			const before = await liveHeap()
			const { engine, ids } = await opened(bytes, false)
			const held = (await liveHeap()) - before

			expect(Reflect.get(engine, "model")).toBeUndefined()
			expect(ids).toHaveLength(count)
			expect(held / MB).toBeLessThan(HELD_MB)

			const reference = await opened(bytes, true)
			const same = async (id: number): Promise<boolean> => {
				const [shown, expected] = await Promise.all([engine.objects([id]), reference.engine.objects([id])])
				const [mine] = bitmapsOf(shown[0])
				const [theirs] = bitmapsOf(expected[0])

				return mine !== undefined && theirs !== undefined && mine.length > PICTURE_BYTES && Buffer.compare(mine, theirs) === 0
			}

			for (const id of [ids[0] ?? -1, ids[count - 1] ?? -1]) expect(await same(id)).toBe(true)

			// Asked for again, nothing more is kept.
			for (const id of ids) await engine.objects([id])

			reference.engine.close()
			expect(((await liveHeap()) - before) / MB).toBeLessThan(HELD_MB)
			engine.close()
			expect(await engine.objects([ids[0] ?? -1])).toEqual([])
		},
		budget(20_000)
	)

	it("keep the bitmaps as they are below it", async () => {
		const { engine, ids } = await opened(pictured(2), false)
		const read = async (): Promise<Uint8Array[]> => (await engine.objects(ids)).flatMap(bitmapsOf)
		const first = await read()
		const second = await read()

		expect(first).toHaveLength(2)
		expect(second.every((bytes, k) => bytes === first[k])).toBe(true)
		engine.close()
	})
})

import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { buildDocxModel } from "../core/docx/index"
import { DocxDrawings } from "../core/docx/drawing"
import { ItemInt, ItemKind } from "../core/drawingml/displayList"
import { openOdtAsDocx } from "../core/odt/index"
import { odtBytes } from "./odtFixtures"

// A StarView metafile (little-endian VersionCompat blocks): `width` x `height` in 1/100 mm, one red rectangle.
function redRectangle(width: number, height: number): Uint8Array {
	const out: number[] = []
	const u8 = (value: number): void => {
		out.push(value & 255)
	}
	const u16 = (value: number): void => {
		u8(value)
		u8(value >> 8)
	}
	const u32 = (value: number): void => {
		u16(value & 0xffff)
		u16((value >>> 16) & 0xffff)
	}
	const block = (write: () => void): number[] => {
		const saved = out.splice(0)

		write()

		const body = out.splice(0)

		out.push(...saved)

		return body
	}
	const compat = (version: number, write: () => void): void => {
		const body = block(write)

		u16(version)
		u32(body.length)
		out.push(...body)
	}
	const action = (type: number, version: number, write: () => void): void => {
		const body = block(write)

		u16(type)
		u16(version)
		u32(body.length)
		out.push(...body)
	}

	for (const c of "VCLMTF") u8(c.charCodeAt(0))

	compat(1, () => {
		u32(0)
		// Map mode: 1/100 mm, no origin, scale 1:1.
		compat(1, () => {
			u16(0)

			for (const value of [0, 0, 1, 1, 1, 1]) u32(value)

			u8(0)
		})
		u32(width)
		u32(height)
		u32(3)
	})
	// Fill colour red, line colour none, then the rectangle.
	action(133, 1, () => {
		u32(0x00ff0000)
		u8(1)
	})
	action(132, 1, () => {
		u32(0)
		u8(0)
	})
	action(103, 1, () => {
		for (const value of [0, 0, width, height]) u32(value)
	})

	return Uint8Array.from(out)
}

describe("an ODT chart's StarView replacement", () => {
	it("is drawn as the vector picture it holds, not a placeholder", async () => {
		const opened = await openOdtAsDocx(
			bytesSource(
				odtBytes({
					body: '<text:p><draw:frame text:anchor-type="as-char" svg:width="4cm" svg:height="3cm"><draw:object xlink:href="./Object 1"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame></text:p>',
					extra: [{ name: "ObjectReplacements/Object 1", data: redRectangle(4000, 3000) }],
					manifestExtra:
						'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>'
				})
			)
		)

		if (!opened.ok) throw new Error(opened.message)

		const model = await buildDocxModel(opened.package)
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the frame is a drawing")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error(`the drawing converts: ${result.reason}`)

		const list = result.list
		const kinds = Array.from({ length: list.itemCount }, (_, item) => list.kind(item))

		// The metafile's rectangle replaces the picture item; no image (and no placeholder) is left.
		expect(kinds).not.toContain(ItemKind.IMAGE)
		expect(kinds).toContain(ItemKind.PATH)

		const fill = list.paints[list.itemInt(kinds.indexOf(ItemKind.PATH), ItemInt.FILL)]

		expect(fill).toMatchObject({ kind: "solid", color: 0xff0000ff })
	})
})

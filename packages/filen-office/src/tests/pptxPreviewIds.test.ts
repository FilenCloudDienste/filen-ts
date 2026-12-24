import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { THUMBNAIL_RELATIONSHIP } from "@filen/office/core/opc"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { Changes, openDeck, partsOf, save, shapeOf, slideNode, text } from "./pptxWriteFixtures"

const PREVIEW = "docProps/thumbnail.jpeg"

describe("a preview picture whose relationship id the presentation's own repeats", () => {
	for (const first of ["presentation", "preview"]) {
		it(`stays with the presentation when a save changed the deck, the ${first} first`, async () => {
			const files = unzipSync(
				buildPptx({
					slides: [{ shapes: sp(5, "Box", undefined, xfrm(100, 200, 300, 400), body(para("Box text"))) }],
					parts: { [PREVIEW]: { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), type: "image/jpeg" } },
					packageRels: [["preview", THUMBNAIL_RELATIONSHIP, PREVIEW]]
				})
			)
			const rels = strFromU8(files["_rels/.rels"] ?? new Uint8Array())
			const elements = rels.match(/<Relationship\s[^>]*>/gu) ?? []
			const main = elements.find(element => element.includes('officeDocument"')) ?? ""
			const id = /\bId="([^"]*)"/u.exec(main)?.[1] ?? ""
			const preview = elements.find(element => element.includes(THUMBNAIL_RELATIONSHIP)) ?? ""
			const repeated = preview.replace('Id="preview"', `Id="${id}"`)

			expect(repeated).not.toBe(preview)
			files["_rels/.rels"] = strToU8(rels.replace(preview, "").replace(main, first === "preview" ? repeated + main : main + repeated))

			const deck = await openDeck(zipSync(files))
			const node = slideNode(deck, 0)

			shapeOf(node, 5).xfrm = { x: 111, y: 222, cx: 333, cy: 444, rot: 0, flipH: false, flipV: false }

			const { outcome, bytes } = await save(deck, new Changes().shape(node.part ?? "", 5, { kind: "xfrm" }).build())

			expect(outcome.kind).toBe("written")

			const after = await partsOf(bytes)

			expect(after.get("_rels/.rels")).toEqual(files["_rels/.rels"])
			expect(after.has(PREVIEW)).toBe(true)
			expect(text(after.get("ppt/slides/slide1.xml"))).toContain('x="111"')
		})
	}
})

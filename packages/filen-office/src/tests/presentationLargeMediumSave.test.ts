import { describe, expect, it } from "vitest"
import type { FileLike } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { mediaCapability } from "../dom/presentation/engine/media"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { image } from "./presentationObjectsFixtures"

// A medium larger than what a save holds in memory, inserted into a small deck: the save streams it to the upload and
// the session reads the saved file, never a copy of the package.

const MB = 1024 * 1024
const MEDIUM = 24 * MB
const LIMIT = MB
const BOX: Xfrm = { x: 1_000_000, y: 1_000_000, cx: 3_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }
const HEAD = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]

function deckOf(format: "odp" | "pptx"): Uint8Array {
	return format === "odp"
		? odpBytes({
				body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>Media</text:p></draw:text-box></draw:frame></draw:page>'
			})
		: buildPptx({
				slides: [{ shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("Media"))) }]
			})
}

describe("a small deck with a large medium inserted", () => {
	for (const format of ["odp", "pptx"] as const)
		it(`${format}: streams the medium and keeps no copy of the package`, async () => {
			let read = 0
			// What was read of the medium when the first bytes of the save reached the upload.
			let first: number | undefined
			let received = (): number => 0
			const file: FileLike = {
				size: MEDIUM,
				name: "clip.mp4",
				type: "video/mp4",
				slice: (start = 0, end = MEDIUM) => ({
					arrayBuffer: () => {
						read += end - start

						const bytes = new Uint8Array(end - start).fill(7)

						if (start === 0) bytes.set(HEAD.slice(0, end))

						return Promise.resolve(bytes.buffer)
					}
				})
			}
			const d = await driveSession(deckOf(format), format, [], {
				inMemoryLimit: LIMIT,
				sample: () => {
					if (received() > 0) first ??= read
				}
			})
			const slide = d.session.deck.slides[0] as SlideRef
			const registered = await mediaCapability.registerMedia(d.context, { kind: "file", file })

			if (registered.kind === "refused") throw new Error(registered.reason)

			expect(
				(
					await d.command({
						family: "media",
						kind: "insert",
						slide,
						shape: { id: 0, name: "clip.mp4", hidden: false, kind: "pic", xfrm: BOX },
						media: { ...registered, poster: image(16, 9), durationMs: 1000 }
					})
				).ok
			).toBe(true)

			read = 0
			received = () => d.drive.received

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(first).toBeLessThan(MEDIUM / 2)

			// The session's source is the saved file: gone from the drive, nothing of it is left to read.
			const { size } = d.session.package.source
			const bytes = d.drive.files.get(d.drive.current) as Uint8Array

			expect(size).toBeGreaterThan(MEDIUM)
			d.drive.files.delete(d.drive.current)
			await expect(d.session.package.source.read(size - 16 * MB, 1024)).rejects.toThrow("gone")
			d.drive.files.set(d.drive.current, bytes)

			// It saves on from there.
			const text = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(shape => shape.kind === "sp") as ShapeNode

			expect(
				(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide, id: text.id },
						xfrm: { ...(text.xfrm as Xfrm), x: 720_000 }
					})
				).ok
			).toBe(true)
			expect((await d.save()).result.kind).toBe("written")
		})
})

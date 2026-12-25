import { refused } from "../../../core/presentation/model"
import { handoutsRtfHead, handoutsRtfSlide, handoutsRtfTail } from "../../../core/presentation/rtfExport"
import { presentationJobsRealm, registerFaces, slideImage } from "../raster"
import type { JobDefinition } from "./registry"

// Handouts as a word processor document (RTF): a table row per slide, its number, its picture (a JPEG) and its speaker
// notes beside it, as PowerPoint's "Notes next to slides" handouts. Each slide is rendered, drawn, encoded and written
// before the next is read.

// The slide pictures' width (px): sharp at the cell's 3.1 inches on a 300 dpi print.
const PICTURE_WIDTH_PX = 960
const JPEG_QUALITY = 0.85

export const handoutsJob: JobDefinition<"handouts"> = {
	async run(request, context) {
		const realm = presentationJobsRealm()
		const session = context.session
		const canvas = realm?.canvas

		if (canvas === undefined || session.deckInfo === undefined) return refused("notImplemented", "handouts job: no canvas")

		const info = await session.deckInfo()
		const slides = info.slides.flatMap((slide, index) => (request.includeHidden || !slide.hidden ? [{ ref: slide.ref, index }] : []))

		if (slides.length === 0) return refused("notFound", "no slides to export")
		if (realm?.fonts !== undefined) await registerFaces(realm.fonts, (await session.faces?.()) ?? [])

		const image = session.image
		const read = async (part: string): Promise<Uint8Array | null> => (image === undefined ? null : ((await image(part))?.bytes ?? null))
		const aspect = info.size.cx > 0 ? info.size.cy / info.size.cx : 0.5625
		let bytes = 0
		const write = async (chunks: readonly Uint8Array[]): Promise<void> => {
			for (const chunk of chunks) {
				bytes += chunk.length
				await context.output.write(chunk)
			}
		}

		await write(handoutsRtfHead())

		for (const [done, slide] of slides.entries()) {
			if (context.signal.aborted) return refused("aborted", "handouts job")

			const [render] = await session.render([slide.ref])

			if (render === undefined) throw new Error("the slide did not render")

			const picture = await slideImage(render, {
				canvas,
				size: info.size,
				widthPx: PICTURE_WIDTH_PX,
				format: "jpeg",
				quality: JPEG_QUALITY,
				read
			})

			if (picture === undefined) throw new Error("the slide could not be drawn")
			if (done === slides.length - 1) session.release?.()

			await write(handoutsRtfSlide({ number: slide.index + 1, picture, aspect, notes: render.notes ?? [], description: "" }))
			context.progress(done + 1, slides.length)
		}

		await write(handoutsRtfTail())
		await context.output.close()

		return { kind: "done", bytes, contentType: "application/rtf" }
	}
}

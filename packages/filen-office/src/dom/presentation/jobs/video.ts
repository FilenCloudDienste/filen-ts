import type { Canvas2DLike } from "../../../core/drawingml/canvas"
import { transitionFrame, type Region, type SlideMotion, type TransitionFrame } from "../../../core/anim/transitions"
import type { ByteSink } from "../../../core/opc/index"
import { GIF_TRAILER, gifFrame, gifHeader } from "../../../core/presentation/gif"
import { refused, type SlideRef } from "../../../core/presentation/model"
import { DEFAULT_SLIDE_MS, MAX_SHOW_MS, MAX_SLIDE_MS, slideFrames, type ShowFrame } from "../../../core/presentation/showVideo"
import { paintSlideOnto, presentationJobsRealm, registerFaces, type VideoWriter } from "../raster"
import type { RasterCanvas, RasterImage } from "../services"
import type { JobContext, JobDefinition } from "./registry"

// The deck played as a video (MP4, through the realm's encoder) or an animated GIF: each visible slide drawn once on
// one of two canvases, the frames composed on a third (the transition between the slide before and this one, as the
// show draws it: the outgoing slide, the overlay, the incoming one clipped to what is revealed; pull and zoom-in put
// the outgoing slide on top), then the slide at rest. The first slide enters from black. Slide animations and sounds
// are not played: each slide is shown as it ends. Cancelling stops at the next frame; a show longer than MAX_SHOW_MS is
// refused when a slide would run past it.

const MP4_FPS = 30
const GIF_FPS = 10
// A video's frames of a slide at rest are key frames this far apart (a seek lands near).
const KEY_FRAME_MS = 2_000
// A GIF frame's delay holds at most 655.35 s.
const GIF_STILL_MS = 600_000
const MIN_HEIGHT = 120
const MAX_MP4_HEIGHT = 2160
const MAX_GIF_HEIGHT = 1080
const MAX_WIDTH = 3840
const ELLIPSE_POINTS = 64

// The frame size `heightPx` high with the deck's proportions, held to the limits; even sides for a video (4:2:0).
export function videoFrameSize(
	size: { readonly cx: number; readonly cy: number },
	heightPx: number,
	format: "mp4" | "gif"
): { width: number; height: number } {
	const aspect = size.cx > 0 && size.cy > 0 ? size.cx / size.cy : 16 / 9
	const most = format === "mp4" ? MAX_MP4_HEIGHT : MAX_GIF_HEIGHT
	let height = Math.round(Math.min(most, Math.max(MIN_HEIGHT, Number.isFinite(heightPx) ? heightPx : 720)))
	let width = Math.round(height * aspect)

	if (width > MAX_WIDTH) {
		width = MAX_WIDTH
		height = Math.max(MIN_HEIGHT, Math.round(width / aspect))
	}

	width = Math.max(2, width)

	if (format === "mp4") {
		width -= width % 2
		height -= height % 2
	}

	return { width, height }
}

function regionPath(ctx: Canvas2DLike<RasterImage>, region: Region, w: number, h: number): boolean {
	ctx.beginPath()

	switch (region.kind) {
		case "none":
			return false
		case "rects":
			for (let k = 0; k + 3 < region.rects.length; k += 4)
				ctx.rect(
					(region.rects[k] ?? 0) * w,
					(region.rects[k + 1] ?? 0) * h,
					(region.rects[k + 2] ?? 0) * w,
					(region.rects[k + 3] ?? 0) * h
				)

			return true
		case "polygon":
			for (let k = 0; k + 1 < region.points.length; k += 2) {
				const x = (region.points[k] ?? 0) * w
				const y = (region.points[k + 1] ?? 0) * h

				if (k === 0) ctx.moveTo(x, y)
				else ctx.lineTo(x, y)
			}

			ctx.closePath()

			return true
		case "ellipse":
			if (!(region.rx > 0) || !(region.ry > 0)) return false

			for (let k = 0; k < ELLIPSE_POINTS; k++) {
				const a = (2 * Math.PI * k) / ELLIPSE_POINTS
				const x = (region.cx + Math.cos(a) * region.rx) * w
				const y = (region.cy + Math.sin(a) * region.ry) * h

				if (k === 0) ctx.moveTo(x, y)
				else ctx.lineTo(x, y)
			}

			ctx.closePath()

			return true
		case "cells": {
			const cw = 1 / region.cols
			const ch = 1 / region.rows

			for (let k = 0; k < region.count; k++) {
				const cell = region.order[k] ?? 0

				ctx.rect((cell % region.cols) * cw * w, Math.floor(cell / region.cols) * ch * h, cw * w, ch * h)
			}

			return region.count > 0
		}
	}
}

// A slide moved as the show's CSS transform moves it (translate, rotate, scale about its centre), faded, and clipped
// to `reveal` in its own coordinates.
function drawSlide(
	ctx: Canvas2DLike<RasterImage>,
	image: RasterImage,
	motion: SlideMotion,
	size: { readonly w: number; readonly h: number },
	reveal?: Region
): void {
	const opacity = Math.min(1, Math.max(0, motion.opacity))

	if (opacity === 0 || motion.scale === 0) return

	const { w, h } = size
	const angle = (motion.rotation * Math.PI) / 180
	const a = Math.cos(angle) * motion.scale
	const b = Math.sin(angle) * motion.scale
	const ox = w / 2
	const oy = h / 2

	ctx.save()
	ctx.globalAlpha = opacity
	ctx.setTransform(a, b, -b, a, ox + motion.dx * w - (a * ox - b * oy), oy + motion.dy * h - (b * ox + a * oy))

	if (reveal !== undefined) {
		if (!regionPath(ctx, reveal, w, h)) {
			ctx.restore()

			return
		}

		ctx.clip()
	}

	ctx.drawImage(image, 0, 0, w, h)
	ctx.restore()
}

// One transition frame: on black, the outgoing slide (none for the first), the overlay and the incoming slide, in the
// show's stacking order.
export function composeTransition(
	ctx: Canvas2DLike<RasterImage>,
	outgoing: RasterImage | undefined,
	incoming: RasterImage,
	frame: TransitionFrame,
	size: { readonly w: number; readonly h: number }
): void {
	ctx.setTransform(1, 0, 0, 1, 0, 0)
	ctx.globalAlpha = 1
	ctx.fillStyle = "#000000"
	ctx.fillRect(0, 0, size.w, size.h)

	const overlay = (): void => {
		if (!(frame.black > 0)) return

		ctx.globalAlpha = Math.min(1, frame.black)
		ctx.fillStyle = frame.overlay
		ctx.fillRect(0, 0, size.w, size.h)
		ctx.globalAlpha = 1
	}

	if (frame.outgoingOnTop) {
		drawSlide(ctx, incoming, frame.incoming, size, frame.reveal)
		overlay()

		if (outgoing !== undefined) drawSlide(ctx, outgoing, frame.outgoing, size)

		return
	}

	if (outgoing !== undefined) drawSlide(ctx, outgoing, frame.outgoing, size)

	overlay()
	drawSlide(ctx, incoming, frame.incoming, size, frame.reveal)
}

function joined(chunks: readonly Uint8Array[]): Uint8Array {
	let length = 0

	for (const chunk of chunks) length += chunk.length

	const out = new Uint8Array(length)
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

interface FrameOut {
	emit(frame: ShowFrame, key: boolean): Promise<void>
	finish(): Promise<void>
	cancel(): Promise<void>
}

function videoOut(writer: VideoWriter): FrameOut {
	return {
		emit: (frame, key) => writer.add(frame.startMs / 1000, (frame.endMs - frame.startMs) / 1000, key),
		finish: () => writer.finish(),
		cancel: () => writer.cancel()
	}
}

function gifOut(ctx: Canvas2DLike<RasterImage>, width: number, height: number, sink: ByteSink): FrameOut {
	let started = false

	return {
		async emit(frame) {
			if (!started) {
				started = true
				await sink.write(gifHeader(width, height))
			}

			// Delays from rounded times, so they add up to the show's length.
			const delay = Math.round(frame.endMs / 10) - Math.round(frame.startMs / 10)

			await sink.write(joined(gifFrame(ctx.getImageData(0, 0, width, height).data, width, height, delay)))
		},
		async finish() {
			await sink.write(GIF_TRAILER)
			await sink.close()
		},
		cancel: () => Promise.resolve()
	}
}

export const videoJob: JobDefinition<"video"> = {
	async run(request, context: JobContext) {
		const realm = presentationJobsRealm()
		const session = context.session
		const canvases = realm?.canvas

		if (canvases === undefined || session.deckInfo === undefined || session.slideTiming === undefined)
			return refused("notImplemented", "video job: no canvas")

		const mp4 = request.format === "mp4"

		if (mp4 && realm?.video === undefined) return refused("unsupported", "video job: no video encoder")

		const info = await session.deckInfo()
		const slides: SlideRef[] = info.slides.filter(slide => !slide.hidden).map(slide => slide.ref)

		if (slides.length === 0) return refused("notFound", "no slides to export")

		const { width, height } = videoFrameSize(info.size, request.heightPx, request.format)
		const first = canvases.canvas(width, height)
		const second = canvases.canvas(width, height)
		const composite = canvases.canvas(width, height)
		const ctx = composite?.getContext("2d") ?? null

		if (first === undefined || second === undefined || composite === undefined || ctx === null)
			return refused("unsupported", "video job: no canvas of that size")

		if (realm?.fonts !== undefined) await registerFaces(realm.fonts, (await session.faces?.()) ?? [])

		let bytes = 0
		const counting: ByteSink = {
			write: chunk => {
				bytes += chunk.length

				return context.output.write(chunk)
			},
			close: () => context.output.close()
		}
		let out: FrameOut
		let contentType = "image/gif"

		if (mp4) {
			const opened = await realm?.video?.open({ canvas: composite, width, height, frameRate: MP4_FPS, sink: counting })

			if (opened === undefined) return refused("unsupported", "video job: this video cannot be encoded")

			out = videoOut(opened.writer)
			contentType = opened.contentType
		} else out = gifOut(ctx, width, height, counting)

		const defaultMs = Math.min(
			MAX_SLIDE_MS,
			Math.max(500, Number.isFinite(request.defaultSlideMs) ? request.defaultSlideMs : DEFAULT_SLIDE_MS)
		)
		const image = session.image
		const read = async (part: string): Promise<Uint8Array | null> => (image === undefined ? null : ((await image(part))?.bytes ?? null))
		const size = { w: width, h: height }
		let outgoing: RasterCanvas | undefined
		let incoming = first
		let at = 0

		try {
			for (const [index, ref] of slides.entries()) {
				if (context.signal.aborted) {
					await out.cancel()

					return refused("aborted", "video job")
				}

				const [render] = await session.render([ref])

				if (render === undefined) throw new Error("the slide did not render")
				if (!(await paintSlideOnto(render, { canvas: incoming, width, height }, { canvas: canvases, size: info.size, read })))
					throw new Error("the slide could not be drawn")

				const timing = await session.slideTiming(ref)

				if (index === slides.length - 1) session.release?.()

				const frames = slideFrames(timing, {
					startMs: at,
					fps: mp4 ? MP4_FPS : GIF_FPS,
					defaultMs,
					maxStillMs: mp4 ? KEY_FRAME_MS : GIF_STILL_MS
				})
				const last = frames.at(-1)

				if (last !== undefined && last.endMs > MAX_SHOW_MS) {
					await out.cancel()

					return refused("tooLarge", "video job: the show is too long")
				}

				let still = false

				for (const frame of frames) {
					if (context.signal.aborted) {
						await out.cancel()

						return refused("aborted", "video job")
					}

					if (frame.progress !== undefined && timing.transition !== undefined) {
						const transition = timing.transition

						composeTransition(
							ctx,
							outgoing,
							incoming,
							transitionFrame(transition.kind, transition.options, frame.progress),
							size
						)
					} else if (!still) {
						still = true
						ctx.setTransform(1, 0, 0, 1, 0, 0)
						ctx.globalAlpha = 1
						ctx.drawImage(incoming, 0, 0, width, height)
					}

					await out.emit(frame, frame.progress === undefined)
					at = frame.endMs
				}

				outgoing = incoming
				incoming = incoming === first ? second : first
				context.progress(index + 1, slides.length)
			}

			await out.finish()
		} catch (error) {
			await out.cancel()

			throw error
		}

		if (context.signal.aborted) return refused("aborted", "video job")

		return { kind: "done", bytes, contentType }
	}
}

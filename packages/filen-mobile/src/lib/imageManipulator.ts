import * as ImageManipulator from "expo-image-manipulator"
import { Semaphore } from "@filen/shared"

// A decode without a target width holds the full-resolution bitmap (about 200 MB at 48 MP) from manipulate()
// until release(), so bulk callers share this bound. Never nested: a caller must not hold it already.
const fullSizeRenders = new Semaphore(2)

// Decode `uri` (already in expo's encoded file:// form), optionally resize to `resizeWidth`, and
// save a new file. Every expo-image-manipulator decode goes through here so the two rules below
// can't be forgotten by a new caller.
//
// A full-size render may wait for others first. `shouldSkip` is asked once its turn came, before anything
// is decoded; true resolves null.
export async function renderAndSave(
	uri: string,
	save: SaveOptions,
	resizeWidth?: number,
	shouldSkip?: undefined
): Promise<ImageManipulator.ImageResult>
export async function renderAndSave(
	uri: string,
	save: SaveOptions,
	resizeWidth: number | undefined,
	shouldSkip: (() => boolean) | undefined
): Promise<ImageManipulator.ImageResult | null>
export async function renderAndSave(
	uri: string,
	save: SaveOptions,
	resizeWidth?: number,
	shouldSkip?: () => boolean
): Promise<ImageManipulator.ImageResult | null> {
	if (resizeWidth !== undefined) {
		return await render(uri, save, resizeWidth)
	}

	return await fullSizeRenders.withPermit(async () => (shouldSkip?.() === true ? null : await render(uri, save)))
}

type SaveOptions = { format: ImageManipulator.SaveFormat; compress?: number }

async function render(uri: string, save: SaveOptions, resizeWidth?: number): Promise<ImageManipulator.ImageResult> {
	// Hold the Context in a local binding across the awaits: it cancels its native coroutine on
	// sharedObjectDidRelease, so a Context that became Hermes-GC-eligible mid-render would reject
	// with JobCancellationException.
	//
	// With a target width the source is also DECODED no wider than it (expo-image-manipulator 58): the
	// full-size bitmap is never materialised just to be scaled down. resize() still runs, since the
	// decode only bounds the width from above.
	const context =
		resizeWidth === undefined
			? ImageManipulator.ImageManipulator.manipulate(uri)
			: ImageManipulator.ImageManipulator.manipulate(uri, {
					maxWidth: resizeWidth
				}).resize({
					width: resizeWidth
				})

	// The Context and the rendered ImageRef wrap decoded native bitmaps Hermes GC does not track;
	// bulk callers (camera upload, thumbnails) decode many images back-to-back, so both are
	// released on every exit path or native memory piles up until the OS kills the app.
	let rendered: ImageManipulator.ImageRef | null = null

	try {
		rendered = await context.renderAsync()

		return await rendered.saveAsync({
			...save,
			base64: false
		})
	} finally {
		rendered?.release()
		context.release()
	}
}

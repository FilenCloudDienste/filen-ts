import { FontManager, glyphWidthScale, type FontAssets, type FontHost, type FontRequest } from "../../../core/fonts/index"
import { fontFaceHost } from "../../../dom/fontFaceHost"

// The faces cell text is drawn in on screen: a family a file names resolved as the document engines resolve theirs
// (core/fonts/manager.ts), so Calibri draws in the bundled, metric-compatible Carlito, Cambria in Caladea, Arial in
// Arimo, and so on, wherever the original is not installed, as the PDF export embeds them. A family is resolved on
// first use: until its face is loaded the text is drawn in the named font or the theme's stack, then the grid
// repaints. A family without a substitute draws in its installed copy, else in the theme's stack: no bundled face is
// guessed for it from its name alone. Faces stay loaded for the page: one set serves every workbook opened in it.

// A resolved face as a canvas font names it: its quoted alias, the factor its size is drawn at, and its weight (a
// family name may imply one: Segoe UI Semibold 600).
export interface FaceChoice {
	readonly family: string
	readonly scale: number
	readonly weight: number
}

// The four styles of a family: regular, bold, italic, bold italic.
function styleIndex(bold: boolean, italic: boolean): number {
	return (bold ? 1 : 0) | (italic ? 2 : 0)
}

export class SheetFaces {
	private readonly manager: FontManager
	// Family as named -> per style: a face, null (none, or not yet loaded), undefined (not asked for).
	private readonly chosen = new Map<string, (FaceChoice | null | undefined)[]>()
	private pending: FontRequest[] = []
	private flushing = false
	private readonly listeners = new Set<() => void>()

	constructor(host: FontHost, assets: FontAssets) {
		this.manager = new FontManager(host, assets)
	}

	// The face `family` draws in, or null while none is loaded for it (or none stands in for it): synchronous, so
	// painting calls it per run.
	choice(family: string, bold: boolean, italic: boolean): FaceChoice | null {
		let styles = this.chosen.get(family)

		if (styles === undefined) {
			styles = [undefined, undefined, undefined, undefined]
			this.chosen.set(family, styles)
		}

		const index = styleIndex(bold, italic)
		const known = styles[index]

		if (known !== undefined) return known

		styles[index] = null
		// Asked for outside the Latin slots, which the manager guesses no bundled face for from the name alone; a
		// substitute or an installed copy resolves the same in every slot.
		this.pending.push({ family, bold, italic, slot: "cs" })
		this.schedule()

		return null
	}

	// For a workbook attached: the manager's installed-font probes are budgeted per workbook, not per page, and the
	// families that found no face are asked for again (one left unprobed under the last budget may be installed).
	renew(): void {
		this.manager.renewProbes()

		for (const styles of this.chosen.values()) {
			for (let index = 0; index < styles.length; index++) if (styles[index] === null) styles[index] = undefined
		}
	}

	// Calls `listener` whenever faces asked for have loaded; returns the removal.
	onLoaded(listener: () => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	private schedule(): void {
		if (this.flushing) return

		this.flushing = true
		queueMicrotask(() => {
			void this.flush()
		})
	}

	// Loads every face asked for since the last flush at once, then tells the listeners when any is drawn now.
	private async flush(): Promise<void> {
		const batch = this.pending

		this.pending = []

		try {
			await this.manager.prepare(batch)
		} catch {
			// What failed to load resolves to the platform's generic family below.
		}

		let changed = false

		for (const request of batch) {
			const font = this.manager.resolve(request)
			const styles = this.chosen.get(request.family)

			// A condensed original's normal-width stand-in (Arial Narrow's Arimo) would draw and measure wider than the
			// original lays out: the family is drawn as named.
			if (styles === undefined || font.family === null || glyphWidthScale(font) !== 1) continue

			styles[styleIndex(request.bold, request.italic)] = {
				family: `"${font.family}"`,
				scale: font.scale > 0 ? font.scale : 1,
				weight: font.weight
			}
			changed = true
		}

		this.flushing = false

		if (this.pending.length > 0) this.schedule()
		if (changed) for (const listener of this.listeners) listener()
	}
}

let shared: SheetFaces | null = null

// The page's cell faces, made the first time with `assets` (where the app serves the bundled fonts); null where the
// page has no CSS Font Loading API.
export function sheetFaces(assets: FontAssets): SheetFaces | null {
	if (shared !== null) return shared

	const doc: unknown = Reflect.get(globalThis, "document")
	const FontFaceClass: unknown = Reflect.get(globalThis, "FontFace")
	const fonts = typeof doc === "object" && doc !== null ? Reflect.get(doc, "fonts") : undefined

	if (typeof FontFaceClass !== "function" || typeof fonts !== "object" || fonts === null) return null

	shared = new SheetFaces(fontFaceHost({ FontFace: FontFaceClass as never, fonts: fonts as never }), assets)

	return shared
}

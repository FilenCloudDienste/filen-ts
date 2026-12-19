import { fitBox, handoutPage, type HandoutPage, type HandoutsPerPage, type SlideRef } from "@filen/office/core/presentation"
import { EMU_PER_PX } from "@filen/office/core/drawingml"
import type { PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { paintSlide, type PaintedSlide } from "@filen/office/react/presentation"
import { createPrintRoot, type PrintRoot } from "@/lib/print/printRoot"
import "@/features/presentation/print/presentationPrint.css"

// Print: the chosen slides painted by the slide compositor (vector drawings and real text, as on screen) into the
// shared print root (lib/print/printRoot.ts), then the browser's print dialog. Full-page slides go one per sheet of the
// slide's size; notes pages one per slide on a sheet of the deck's notes size, the slide where its notes page places it;
// handouts 1, 2, 3, 4, 6 or 9 slides per sheet of the notes size, framed, over the deck's handout master, as the PDF
// export lays them out (core/presentation/pages.ts). Slides are rendered a few at a time and painted one per frame, so no main-thread task
// runs long; the root goes away once the dialog closes.

// Renders asked for at once.
const BATCH = 4
// The frame around a slide (handouts, Frame slides): the PDF export's.
const FRAME = "#808080"

export type PrintLayout =
	| { readonly kind: "slides" }
	| { readonly kind: "notes" }
	| { readonly kind: "handouts"; readonly perPage: HandoutsPerPage }

export interface PrintDeckOptions {
	readonly session: PresentationSessionApi
	readonly slides: readonly SlideRef[]
	// EMU.
	readonly size: { readonly cx: number; readonly cy: number }
	readonly notesSize: { readonly cx: number; readonly cy: number }
	readonly layout: PrintLayout
	readonly grayscale?: boolean
	// A thin frame around each slide (handouts always have one).
	readonly frame?: boolean
	readonly signal: AbortSignal
	readonly onProgress?: (done: number, total: number) => void
}

function nextFrame(): Promise<void> {
	return new Promise(resolve => {
		requestAnimationFrame(() => {
			resolve()
		})
	})
}

function px(value: number): string {
	return `${String(value)}px`
}

function sheet(root: PrintRoot, width: number, height: number, grayscale: boolean): HTMLDivElement {
	const page = root.addPage({ width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), unit: "px" })

	if (grayscale) page.style.filter = "grayscale(1)"

	return page
}

function frameOver(holder: HTMLElement): void {
	const line = document.createElement("div")

	line.style.cssText = `position:absolute;inset:0;border:1px solid ${FRAME};box-sizing:border-box;pointer-events:none`
	holder.append(line)
}

// A painted slide fitted into `box` (page px): a holder at the box, the slide scaled into it.
function placed(slide: PaintedSlide, render: SlideRender, box: { x: number; y: number; width: number; height: number }, frame: boolean) {
	const holder = document.createElement("div")
	const scaler = document.createElement("div")
	const scale = render.background.width > 0 ? box.width / render.background.width : 1

	holder.style.cssText = `position:absolute;left:${px(box.x)};top:${px(box.y)};width:${px(box.width)};height:${px(box.height)};overflow:hidden`
	scaler.style.cssText = `transform-origin:0 0;transform:scale(${String(scale)})`
	scaler.append(slide.root)
	holder.append(scaler)

	if (frame) frameOver(holder)

	return holder
}

// The ruled lines beside a slide of the 3-per-page handout.
function rules(page: HTMLElement, geometry: HandoutPage, index: number): void {
	const ruled = geometry.rules[index]

	if (ruled === undefined) return

	for (const y of ruled.ys) {
		const line = document.createElement("div")

		line.style.cssText = `position:absolute;left:${px(ruled.x)};top:${px(y)};width:${px(ruled.width)};height:0;border-top:1px solid ${FRAME}`
		page.append(line)
	}
}

// Inserts `holder` into a notes page's root after its first `after` layers (the notes slide's own order).
function insertAfterLayers(root: Element, holder: Element, after: number): void {
	for (const child of root.children) {
		const index = Number(child.getAttribute("data-fo-layer") ?? Number.NaN)

		if (index >= after) {
			root.insertBefore(holder, child)

			return
		}
	}

	root.append(holder)
}

// Prints the slides; resolves once the print dialog closed (rejects with the abort's reason when cancelled first).
export async function printDeck(options: PrintDeckOptions): Promise<void> {
	const { session, slides, signal, layout } = options
	const grayscale = options.grayscale === true
	const frame = options.frame === true
	const root = createPrintRoot()
	const painted: PaintedSlide[] = []
	const context = { document, session, signal }
	let done = 0
	const progressed = async (): Promise<void> => {
		done++
		options.onProgress?.(done, slides.length)
		await nextFrame()
	}

	try {
		if (layout.kind === "slides") {
			const width = options.size.cx / EMU_PER_PX
			const height = options.size.cy / EMU_PER_PX

			for (let at = 0; at < slides.length; at += BATCH) {
				const renders = await session.render(slides.slice(at, at + BATCH))

				for (const render of renders) {
					signal.throwIfAborted()

					const slide = paintSlide(render, context)
					const page = sheet(root, width, height, grayscale)

					page.append(slide.root)

					if (frame) frameOver(page)

					painted.push(slide)
					await progressed()
				}
			}
		} else if (layout.kind === "notes") {
			for (const ref of slides) {
				const [notes, renders] = await Promise.all([session.notesPage(ref), session.render([ref])])

				signal.throwIfAborted()

				const page = paintSlide(notes.page.render, { ...context, page: { width: notes.width, height: notes.height } })
				const render = renders[0]

				painted.push(page)

				if (render !== undefined && notes.slideBox !== undefined) {
					const slide = paintSlide(render, context)
					const box = fitBox(render.background.width, render.background.height, notes.slideBox)

					painted.push(slide)
					insertAfterLayers(page.root, placed(slide, render, box, frame), notes.slideAfter)
				}

				sheet(root, notes.width, notes.height, grayscale).append(page.root)
				await progressed()
			}
		} else {
			const geometry = handoutPage(layout.perPage, options.size, options.notesSize)

			for (let at = 0; at < slides.length; at += layout.perPage) {
				const [renders, master] = await Promise.all([
					session.render(slides.slice(at, at + layout.perPage)),
					session.handoutMaster(at / layout.perPage + 1)
				])
				const page = sheet(root, geometry.width, geometry.height, grayscale)

				page.style.background = "#fff"

				if (master !== null) {
					signal.throwIfAborted()

					const art = paintSlide(master.page.render, { ...context, page: { width: geometry.width, height: geometry.height } })

					painted.push(art)
					page.append(art.root)
				}

				for (let k = 0; k < renders.length; k++) {
					signal.throwIfAborted()

					const render = renders[k]
					const box = geometry.slides[k]

					if (render === undefined || box === undefined) continue

					const slide = paintSlide(render, context)

					painted.push(slide)
					page.append(placed(slide, render, box, true))
					rules(page, geometry, k)
					await progressed()
				}
			}
		}

		// The slides paint their pictures in after they are shown: the print waits for them to settle.
		await root.print({ settle: true, signal })
	} finally {
		root.dispose()

		for (const slide of painted) slide.release()
	}
}

import type { LayerState } from "../../../core/anim/model"
import type { DocxLinkTarget } from "../../../core/docx/layout/pageData"
import type { Action } from "../../../core/presentation/model"
import { clickLayers, type SlideLayer, type SlideMediaInfo, type SlideRender } from "../../../core/presentation/output"
import type { PresentationSessionApi, ShowLayer } from "../../../dom/presentation/protocol"
import { EMPTY_DRAWING, layerCss, type LayerCss, type LayerNode } from "./layers"
import type { PaintedSlide, SlidePainter } from "../SlideView"
import { linkBoxes, matrixCss } from "./links"
import { textClipPath } from "../paint/slide"

// One slide on the stage as DOM: a box at slide px (the stage scales it) holding the worker's layer bitmaps, each on a
// canvas at its bounds, nested in layer elements at the slide's origin (transform-origin 0 0) that carry the sampled
// transform, opacity, visibility and filter clip of their layer, so a frame changes only compositor properties. Click
// targets (actions, animation triggers, text links, media boxes) sit in the layer element of the shape they belong
// to and move, fade and hide with it.

// Media in the show (show/media.ts implements it; the player takes it as a prop).
export interface ShowMediaEvents {
	ended(): void
	bookmark(name: string): void
}

export interface ShowMediaHandle {
	// From the timegraph (LayerState.media) when it changes.
	command(command: NonNullable<LayerState["media"]>): void
	// A click on the media shape no trigger took.
	click(): void
	// Playing (or asked to play and still loading).
	playing?(): boolean
	// The show's media keys (PowerPoint's Alt chords) on this medium.
	control?(control: ShowMediaControl): void
	release(): void
}

// Seeks by `ms` within the part that plays, changes the volume by `by` (0..1), toggles mute, or goes to the next (1)
// or previous (-1) bookmark.
export type ShowMediaControl =
	| { readonly kind: "seekBy"; readonly ms: number }
	| { readonly kind: "volumeBy"; readonly by: number }
	| { readonly kind: "mute" }
	| { readonly kind: "bookmark"; readonly direction: 1 | -1 }

export interface ShowMediaMount {
	// Once per medium of a slide on stage, `box` an element over its layer (clickLayers' for one in a group), slide px
	// scaled by the stage.
	mount(box: HTMLElement, layer: SlideLayer, session: PresentationSessionApi | undefined, events: ShowMediaEvents): ShowMediaHandle
	// A slide's transition sound (an embedded WAV, `loop`: until the next sound), played as the slide enters.
	sound?(session: PresentationSessionApi, sound: { readonly part: string; readonly loop: boolean }): ShowSoundHandle
}

export interface ShowSoundHandle {
	stop(): void
	// Its slide was left: one that plays goes on, one not started yet stays silent (unless it loops).
	leave?(): void
}

// What the click targets do (the player wires them).
export interface StageTargets {
	// `opacity`: the hotspot's layer as shown, its animated opacity and its ancestors' multiplied in.
	readonly action: (action: Action, layer: SlideLayer, event: MouseEvent, opacity: number) => void
	readonly trigger: (shape: number) => void
	readonly link: (link: DocxLinkTarget, layer: SlideLayer, event: MouseEvent) => void
	readonly media?: ShowMediaMount
	readonly session: PresentationSessionApi | undefined
	readonly mediaEvents: (shape: number) => ShowMediaEvents
	readonly labels: {
		readonly action: (action: Action, layer: SlideLayer) => string
		readonly trigger: (layer: SlideLayer) => string
		readonly link: (link: DocxLinkTarget) => string
		// A medium's (its keyboard hotspot); absent: its description, else its kind.
		readonly media?: (layer: SlideLayer) => string
	}
}

export interface StageSlide {
	readonly element: HTMLDivElement
	// Per timegraph layer, its elements.
	readonly layers: readonly (readonly HTMLElement[])[]
	// Bitmap bytes held (width x height x 4 per canvas).
	readonly bytes: number
	// Takes the slide's layers drawn at another size into the canvases they are on (everything else on the slide stays);
	// false, with nothing taken, when they are not the same layers.
	redraw(layers: readonly ShowLayer[]): boolean
	// The media of the slide by shape id (mounted with the targets).
	readonly media: ReadonlyMap<number, ShowMediaHandle>
	// The box each medium's element is in, by shape id.
	readonly mediaBoxes: ReadonlyMap<number, HTMLElement>
	// The medium a focused element presses (a medium's keyboard hotspot, or an element in its box).
	mediaAt(element: Element | null): ShowMediaHandle | undefined
	// Takes a medium off the slide (its box with it): the slide no longer moves, releases or removes it.
	take(shape: number): { readonly handle: ShowMediaHandle; readonly box: HTMLElement } | undefined
	// Places the click targets of a render (again: the previous ones are removed).
	targets(render: SlideRender, owner: (layer: SlideLayer) => number, triggers: ReadonlySet<number>, targets: StageTargets): void
	// The layers whose colours or text style animate, painted again as DOM (the SVG compositor's) for the frames that
	// change them; `base` the point size the layer's text is drawn at (a font-size frame scales by sampled / base).
	paintDom(
		render: SlideRender,
		owner: (layer: SlideLayer) => number,
		layers: ReadonlySet<number>,
		painter: SlidePainter,
		session: PresentationSessionApi | undefined
	): void
	// Applies sampled states (by timegraph layer); layers without one are as drawn.
	apply(states: readonly LayerState[], boxes: Float64Array): void
	release(): void
}

// 1 px, not 0: WebKit drops the opacity of a composited element with no area (its children's included).
const LAYER_STYLE = "position:absolute;left:0;top:0;width:1px;height:1px;transform-origin:0 0"
const AS_DRAWN = layerCss(undefined, { x: 0, y: 0, w: 0, h: 0 })

// A press on a hotspot leaves focus where it is (the stage, whose keys go on with the show): a focused button would
// take Enter and Space as its own click.
function keepFocus(event: MouseEvent): void {
	event.preventDefault()
}

// Before `node` leaves the stage, or the page's slide: focus inside it (a hotspot reached with Tab, a play control) moves
// to the stage or slide that owns the keys, else it would fall to the body, where no key reaches the show or the deck.
export function yieldFocus(node: Element): void {
	const active = node.ownerDocument.activeElement

	if (active === null || !node.contains(active)) return

	node.parentElement?.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true })
}

// The opacity `node` shows at on the stage: its own and every ancestor's up to `stage`, multiplied, as the sampled
// states set them (setCss: an animation's fade or transparency only lowers a layer's opacity, the hotspot in it still
// takes clicks); a hidden one, or a value that is not a number, shows nothing.
function shownOpacity(node: HTMLElement, stage: HTMLElement): number {
	let opacity = 1

	for (let at: HTMLElement | null = node; at !== null; at = at.parentElement) {
		if (at.style.visibility === "hidden") return 0

		const own = at.style.opacity === "" ? 1 : Number(at.style.opacity)

		opacity *= Number.isFinite(own) ? Math.min(1, Math.max(0, own)) : 0

		if (at === stage) break
	}

	return opacity
}

function hotspot(document: Document): HTMLButtonElement {
	const button = document.createElement("button")

	button.type = "button"
	button.className = "fo-slide-hotspot"
	button.addEventListener("mousedown", keepFocus)

	return button
}

function layerElement(document: Document, layer: number): HTMLDivElement {
	const element = document.createElement("div")

	element.className = "fo-show-layer"
	element.style.cssText = LAYER_STYLE
	element.dataset["foShowLayer"] = String(layer)

	return element
}

// Draws a transferred bitmap on a canvas at its bounds (slide px).
function canvasOf(document: Document, layer: ShowLayer): HTMLCanvasElement {
	const canvas = document.createElement("canvas")

	canvas.className = "fo-show-bitmap"
	canvas.dataset["foShowShape"] = String(layer.shape)

	if (layer.untinted === true) canvas.dataset["foShowUntinted"] = ""

	// The slide's text alternative (show/player.tsx) speaks for its drawings.
	canvas.setAttribute("aria-hidden", "true")
	canvas.style.position = "absolute"
	drawLayer(canvas, layer)

	return canvas
}

function drawLayer(canvas: HTMLCanvasElement, layer: ShowLayer): void {
	canvas.width = layer.bitmap.width
	canvas.height = layer.bitmap.height
	canvas.style.left = `${String(layer.x)}px`
	canvas.style.top = `${String(layer.y)}px`
	canvas.style.width = `${String(layer.width)}px`
	canvas.style.height = `${String(layer.height)}px`

	// Drawn once and closed (a "bitmaprenderer" canvas that takes the bitmap over is sometimes never painted by WebKit
	// when it first shows after being hidden).
	canvas.getContext("2d")?.drawImage(layer.bitmap as unknown as ImageBitmap, 0, 0)
	layer.bitmap.close()
}

// The glyphs' coverage filled with the colour, over them (a dim sets all of the run's text to one colour).
function drawTint(tinted: HTMLCanvasElement, glyphs: HTMLCanvasElement, color: number): void {
	const context = tinted.getContext("2d")

	if (context === null) return

	context.globalCompositeOperation = "copy"
	context.drawImage(glyphs, 0, 0)
	context.globalCompositeOperation = "source-in"
	context.fillStyle = cssColor(color)
	context.fillRect(0, 0, tinted.width, tinted.height)
}

function sameRange(a: ShowLayer["range"], b: ShowLayer["range"]): boolean {
	return a?.target === b?.target && a?.range[0] === b?.range[0] && a?.range[1] === b?.range[1]
}

function setCss(element: HTMLElement, previous: LayerCss | undefined, next: LayerCss): void {
	if (previous?.transform !== next.transform) element.style.transform = next.transform
	if (previous?.opacity !== next.opacity) element.style.opacity = next.opacity
	if (previous?.visibility !== next.visibility) element.style.visibility = next.visibility === "visible" ? "" : "hidden"
	if (previous?.clipPath !== next.clipPath) element.style.clipPath = next.clipPath
}

function cssColor(rgba: number): string {
	return `#${(rgba >>> 0).toString(16).padStart(8, "0")}`
}

// Shows a layer's DOM paint in place of its bitmaps while a state changes its colours or text style, with the
// sampled values as the custom properties presentation.css applies (fills, strokes, text colour, weight, style,
// underline, and a font size as each run scaled about its baseline start).
function domState(
	dom: { readonly element: HTMLElement; readonly base: number; key: string },
	state: LayerState | undefined,
	host: HTMLElement | undefined
): void {
	const values = state?.dom
	const size = state?.fontSize
	const scale =
		size === undefined || (size.points !== 0 && dom.base <= 0)
			? undefined
			: Math.max(0, size.scale + (size.points === 0 ? 0 : size.points / dom.base))
	const on = values !== undefined || scale !== undefined
	const key = on ? JSON.stringify([values, scale]) : ""

	if (key === dom.key) return

	dom.key = key

	const style = dom.element.style
	const data = dom.element.dataset
	const set = (name: string, flag: string, value: string | undefined): void => {
		if (value === undefined) {
			style.removeProperty(name)
			delete data[flag]
		} else {
			style.setProperty(name, value)
			data[flag] = ""
		}
	}

	style.display = on ? "" : "none"

	// The layer's bitmaps step aside while its DOM paint (the shape's whole text) shows, its nested paragraph ranges'
	// and by-letter runs' too (tinted ones included).
	for (const canvas of host?.querySelectorAll<HTMLCanvasElement>("canvas.fo-show-bitmap, canvas.fo-show-tint") ?? [])
		canvas.style.visibility = on ? "hidden" : ""

	set("--fo-show-fill", "foFill", values?.fill === undefined ? undefined : cssColor(values.fill))
	set("--fo-show-stroke", "foStroke", values?.stroke === undefined ? undefined : cssColor(values.stroke))
	set("--fo-show-color", "foColor", values?.textColor === undefined ? undefined : cssColor(values.textColor))
	set("--fo-show-weight", "foWeight", values?.fontWeight === undefined ? undefined : String(values.fontWeight))
	set("--fo-show-italic", "foItalic", values?.fontStyle === "italic" ? "italic" : undefined)
	set("--fo-show-underline", "foUnderline", values?.underline === true ? "underline" : undefined)
	set("--fo-show-font-scale", "foFontScale", scale === undefined ? undefined : String(scale))
}

// The slide box of drawn `layers` nested as `tree`, for a timegraph of `layerCount` layers.
export function buildStageSlide(
	document: Document,
	slide: { readonly w: number; readonly h: number },
	layers: readonly ShowLayer[],
	tree: LayerNode,
	layerCount: number
): StageSlide {
	const element = document.createElement("div")
	const byLayer: HTMLElement[][] = Array.from({ length: layerCount }, () => [])
	const canvases: HTMLCanvasElement[] = []
	// Per drawn layer, what it is of and its canvas.
	const drawn: { readonly shape: number; readonly range: ShowLayer["range"]; readonly canvas: HTMLCanvasElement }[] = []
	let bytes = 0

	element.className = "fo-show-slide-box"
	element.dataset["foShowSlide"] = ""
	element.style.cssText = `position:absolute;left:0;top:0;width:${String(slide.w)}px;height:${String(slide.h)}px;overflow:hidden;background:#fff`

	const build = (node: LayerNode, host: HTMLElement): void => {
		for (const child of node.children) {
			if (typeof child === "number") {
				const layer = layers[child]

				if (layer === undefined) continue

				// Counted before the canvas takes the bitmap over (a transferred bitmap reads 0 by 0).
				bytes += layer.bitmap.width * layer.bitmap.height * 4

				const canvas = canvasOf(document, layer)

				canvases.push(canvas)
				drawn[child] = { shape: layer.shape, range: layer.range, canvas }
				host.appendChild(canvas)

				continue
			}

			const made = layerElement(document, child.layer)

			byLayer[child.layer]?.push(made)
			host.appendChild(made)
			build(child, made)
		}
	}

	build(tree, element)

	const applied = new Map<HTMLElement, LayerCss>()
	// Per layer, its state in the frame apply() is on (cleared as it ends).
	const sampled: (LayerState | undefined)[] = Array.from({ length: layerCount }, () => undefined)
	// Per layer without a DOM paint (a paragraph, or a by-letter or by-word run) whose text colour animates: the bitmaps
	// of its glyphs (ShowLayer.untinted has the rest) with a tinted copy over each, and the colour on them ("" as drawn).
	const tints = new Map<number, { key: string; readonly pairs: [HTMLCanvasElement, HTMLCanvasElement | undefined][] }>()
	const tint = (index: number, color: number | undefined): void => {
		const key = color === undefined ? "" : String(color)
		let held = tints.get(index)

		if ((held?.key ?? "") === key) return

		const host = byLayer[index]?.[0]

		if (host === undefined) return

		if (held === undefined) {
			held = { key: "", pairs: [] }

			for (const child of host.children)
				if (
					child instanceof HTMLCanvasElement &&
					child.classList.contains("fo-show-bitmap") &&
					child.dataset["foShowUntinted"] === undefined
				)
					held.pairs.push([child, undefined])

			tints.set(index, held)
		}

		held.key = key

		for (const pair of held.pairs) {
			const [glyphs, copy] = pair

			if (color === undefined) {
				glyphs.style.visibility = ""

				if (copy !== undefined) copy.style.display = "none"

				continue
			}

			let tinted = copy

			if (tinted === undefined) {
				tinted = document.createElement("canvas")
				tinted.className = "fo-show-tint"
				tinted.setAttribute("aria-hidden", "true")
				tinted.width = glyphs.width
				tinted.height = glyphs.height
				tinted.style.cssText = glyphs.style.cssText
				glyphs.after(tinted)
				canvases.push(tinted)
				pair[1] = tinted
			}

			drawTint(tinted, glyphs, color)
			tinted.style.display = ""
			tinted.style.visibility = ""
			glyphs.style.visibility = "hidden"
		}
	}
	// Per layer with colour or text-style animation: its DOM paint, the point size of its text, what is set on it.
	const doms = new Map<number, { readonly painted: PaintedSlide; readonly element: HTMLElement; readonly base: number; key: string }>()
	let placed: HTMLElement[] = []
	let media = new Map<number, ShowMediaHandle>()
	let mediaBoxes = new Map<number, HTMLElement>()
	// Each medium's keyboard hotspot, by shape id.
	let mediaKeys = new Map<number, HTMLElement>()

	const removeTargets = (): void => {
		for (const target of placed) {
			yieldFocus(target)
			target.remove()
		}

		for (const handle of media.values()) handle.release()

		placed = []
		media = new Map()
		mediaBoxes = new Map()
		mediaKeys = new Map()
	}

	return {
		element,
		layers: byLayer,
		get bytes() {
			return bytes
		},
		redraw(next) {
			if (
				next.length !== drawn.length ||
				!next.every((layer, k) => layer.shape === drawn[k]?.shape && sameRange(layer.range, drawn[k]?.range))
			)
				return false

			bytes = 0

			next.forEach((layer, k) => {
				bytes += layer.bitmap.width * layer.bitmap.height * 4

				const canvas = drawn[k]?.canvas

				if (canvas !== undefined) drawLayer(canvas, layer)
			})

			for (const { key, pairs } of tints.values())
				for (const [glyphs, copy] of pairs) {
					if (copy === undefined) continue

					copy.width = glyphs.width
					copy.height = glyphs.height

					for (const side of ["left", "top", "width", "height"] as const) copy.style[side] = glyphs.style[side]

					if (key !== "") drawTint(copy, glyphs, Number(key))
				}

			return true
		},
		get media() {
			return media
		},
		get mediaBoxes() {
			return mediaBoxes
		},
		mediaAt(focused) {
			if (focused === null) return undefined

			for (const [shape, box] of mediaBoxes) if (mediaKeys.get(shape) === focused || box.contains(focused)) return media.get(shape)

			return undefined
		},
		take(shape) {
			const handle = media.get(shape)
			const box = mediaBoxes.get(shape)

			if (handle === undefined || box === undefined) return undefined

			// Its hotspot stays with the slide: it presses nothing once the medium plays on elsewhere.
			const key = mediaKeys.get(shape)

			if (key !== undefined) {
				yieldFocus(key)
				key.remove()
			}

			media.delete(shape)
			mediaBoxes.delete(shape)
			mediaKeys.delete(shape)
			placed = placed.filter(target => target !== box && target !== key)

			return { handle, box }
		},
		targets(render, owner, triggers, targets) {
			removeTargets()

			const hostOf = (layer: SlideLayer): HTMLElement => byLayer[owner(layer)]?.[0] ?? element
			const hotspots: HTMLElement[] = []
			// The hotspots placed so far lie under what `host` takes next: one of an element around it that comes after it
			// moves before it. Media boxes stay where they are.
			const lower = (host: HTMLElement): void => {
				for (let at = host; at !== element && at.parentElement !== null; at = at.parentElement)
					for (const under of hotspots)
						if (
							under.parentElement === at.parentElement &&
							(at.compareDocumentPosition(under) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
						)
							at.before(under)
			}
			const place = (host: HTMLElement, target: HTMLElement): void => {
				lower(host)
				host.appendChild(target)
				hotspots.push(target)
				placed.push(target)
			}

			// A medium of `layer`'s box in `host`; `outer` the top-level shape it is or is in.
			const mount = (host: HTMLElement, layer: SlideLayer, medium: SlideMediaInfo, outer: number): void => {
				const id = layer.shape.id

				if (targets.media === undefined || media.has(id)) return

				const box = document.createElement("div")

				box.className = "fo-show-media"
				box.style.cssText = `${LAYER_STYLE};width:${String(layer.drawing.width)}px;height:${String(layer.drawing.height)}px;transform:${matrixCss(layer.matrix)}`
				lower(host)
				// Placed before the mount, which may style it and find its poster beside it.
				host.appendChild(box)

				const handle = targets.media.mount(box, layer, targets.session, targets.mediaEvents(id))
				// A click on a medium never advances the slide: it is the medium's trigger, else plays or pauses it.
				const press = (event: MouseEvent): void => {
					event.stopPropagation()

					if (triggers.has(id) || triggers.has(outer)) targets.trigger(triggers.has(id) ? id : outer)
					else handle.click()
				}
				// The keyboard's way to the medium: a hotspot over its box that pointers pass through (the box keeps
				// the pointer, with the native controls it shows on hover). The box itself holds the element and
				// its controls, so it is no button.
				const key = hotspot(document)

				key.dataset["foMedia"] = String(id)
				key.style.width = `${String(layer.drawing.width)}px`
				key.style.height = `${String(layer.drawing.height)}px`
				key.style.transform = matrixCss(layer.matrix)
				key.style.pointerEvents = "none"
				key.setAttribute("aria-label", targets.labels.media?.(layer) ?? layer.alt ?? medium.kind)
				key.addEventListener("click", press)
				box.addEventListener("click", press)
				host.appendChild(key)
				placed.push(box, key)
				media.set(id, handle)
				mediaBoxes.set(id, box)
				mediaKeys.set(id, key)
			}

			// The slide's shapes whose click has its place: a shape's trigger is placed once however many layers draw it, and
			// never on one with an action, which the click is then.
			const clicked = new Set<number>()
			// The alternative text of each, which one of its layers may hold alone.
			const alts = new Map<number, string>()

			for (const layer of render.layers)
				if (layer.shape.slide === render.ref)
					for (const target of clickLayers(layer)) {
						if (target.actions?.click !== undefined) clicked.add(target.shape.id)
						if (target.alt !== undefined && !alts.has(target.shape.id)) alts.set(target.shape.id, target.alt)
					}

			for (const layer of render.layers) {
				const host = hostOf(layer)
				const shape = layer.box?.id ?? layer.shape.id
				const own = layer.shape.slide === render.ref

				for (const target of clickLayers(layer)) {
					// A member the timing names but no layer draws on its own moves with its group.
					const at = owner(target)
					const over = (at < 0 ? element : byLayer[at]?.[0]) ?? hostOf({ ...target, shape: { ...target.shape, id: shape } })

					if (own && target.media !== undefined) {
						mount(over, target, target.media, shape)

						continue
					}

					const action = target.actions?.click

					if (action === undefined) {
						if (!own || !(triggers.has(target.shape.id) || triggers.has(shape)) || clicked.has(target.shape.id)) continue
						// (Effects the shape casts, under its own layers.)
						if (target.effectsOnly === true) continue

						clicked.add(target.shape.id)
					}

					const button = hotspot(document)

					button.style.width = `${String(target.drawing.width)}px`
					button.style.height = `${String(target.drawing.height)}px`
					button.style.transform = matrixCss(target.matrix)

					if (action !== undefined) {
						button.dataset["foAction"] = action.kind
						button.setAttribute("aria-label", targets.labels.action(action, target))
						button.addEventListener("click", event => {
							event.stopPropagation()
							targets.action(action, target, event, shownOpacity(button, element))
						})
					} else {
						const id = triggers.has(target.shape.id) ? target.shape.id : shape
						const alt = alts.get(target.shape.id)

						button.dataset["foTrigger"] = String(id)
						button.setAttribute("aria-label", targets.labels.trigger(alt === undefined ? target : { ...target, alt }))
						button.addEventListener("click", event => {
							event.stopPropagation()
							targets.trigger(id)
						})
					}

					place(over, button)
				}

				const links = linkBoxes(layer)

				if (links.length > 0 && layer.text !== undefined) {
					const frame = document.createElement("div")
					const text = layer.text

					frame.className = "fo-show-links"
					frame.style.cssText = `${LAYER_STYLE};transform:${matrixCss(layer.textMatrix ?? layer.matrix)}`

					// A link of text the layer's text clip hides takes no click.
					if (layer.textClip !== undefined) frame.style.clipPath = textClipPath(layer.textClip)

					for (const box of links) {
						const target = text.links[box.link]

						if (target === undefined) continue

						const button = hotspot(document)

						button.dataset["foLink"] = String(box.link)
						button.style.left = `${String(box.x)}px`
						button.style.top = `${String(box.y)}px`
						button.style.width = `${String(box.width)}px`
						button.style.height = `${String(box.height)}px`
						button.setAttribute("aria-label", targets.labels.link(target))
						button.addEventListener("click", event => {
							event.stopPropagation()
							targets.link(target, layer, event)
						})
						frame.appendChild(button)
					}

					place(host, frame)
				}
			}
		},
		paintDom(render, owner, layers, painter, session) {
			for (const held of doms.values()) {
				held.painted.release()
				held.element.remove()
			}

			doms.clear()

			for (const index of layers) {
				const host = byLayer[index]?.[0]
				const own = render.layers.filter(layer => owner(layer) === index)

				if (host === undefined || own.length === 0) continue

				// The slide's box with nothing in it: the text keeps its place, and the paint lets the slide show through.
				const painted = painter(
					{
						...render,
						background: { ...EMPTY_DRAWING, width: render.background.width, height: render.background.height },
						layers: own
					},
					{ document, session, signal: { aborted: false } }
				)

				const root = painted.root

				// The stage's own realm: the show never runs in another window.
				if (root instanceof HTMLElement || root instanceof SVGElement) root.style.background = "transparent"

				const element = document.createElement("div")
				const font = own.find(layer => layer.text !== undefined)?.text?.styles[0]?.font ?? ""
				const px = Number(/(\d+(?:\.\d+)?)px/u.exec(font)?.[1] ?? Number.NaN)

				element.className = "fo-show-dom"
				element.setAttribute("aria-hidden", "true")
				element.style.cssText = `${LAYER_STYLE};display:none`
				element.appendChild(painted.root)
				host.appendChild(element)
				doms.set(index, { painted, element, base: px > 0 ? px * 0.75 : 0, key: "" })
			}
		},
		apply(states, boxes) {
			// The frame's states indexed by layer (the first of a layer's), so each lookup below is O(1).
			for (const state of states) if (state.layer >= 0 && state.layer < layerCount) sampled[state.layer] ??= state

			for (const [index, dom] of doms) domState(dom, sampled[index], byLayer[index]?.[0])

			for (const state of states)
				if (state.dom?.textColor !== undefined && !doms.has(state.layer)) tint(state.layer, state.dom.textColor)

			for (const index of tints.keys()) if (sampled[index]?.dom?.textColor === undefined) tint(index, undefined)

			for (const state of states) {
				const css = layerCss(state, {
					x: boxes[state.layer * 4] ?? 0,
					y: boxes[state.layer * 4 + 1] ?? 0,
					w: boxes[state.layer * 4 + 2] ?? 0,
					h: boxes[state.layer * 4 + 3] ?? 0
				})

				for (const target of byLayer[state.layer] ?? []) {
					setCss(target, applied.get(target), css)
					applied.set(target, css)
				}
			}

			// Layers no behaviour addresses at this time are as drawn.
			for (let layer = 0; layer < layerCount; layer++) {
				if (sampled[layer] !== undefined) continue

				for (const target of byLayer[layer] ?? []) {
					const previous = applied.get(target)

					if (previous === undefined) continue

					setCss(target, previous, AS_DRAWN)
					applied.delete(target)
				}
			}

			for (const state of states) if (state.layer >= 0 && state.layer < layerCount) sampled[state.layer] = undefined
		},
		release() {
			removeTargets()

			for (const held of doms.values()) held.painted.release()

			doms.clear()

			// Frees the bitmaps' backing stores at once (an element removed is collected later).
			for (const canvas of canvases) {
				canvas.width = 0
				canvas.height = 0
			}

			yieldFocus(element)
			element.remove()
		}
	}
}

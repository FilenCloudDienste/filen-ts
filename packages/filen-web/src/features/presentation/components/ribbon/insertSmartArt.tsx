import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { NetworkIcon } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@filen/shared"
import {
	smartArtToShapesOp,
	smartArtToTextOp,
	textToSmartArtOp,
	type DeckOp,
	type InsertedImage,
	type ShapeNode,
	type ShapeRef,
	type SlideRef,
	type SmartArtDefRef,
	type SmartArtOp,
	type Xfrm
} from "@filen/office/core/presentation"
import {
	SMARTART_LAYOUTS,
	type SmartArtCategory,
	type SmartArtInfo,
	type SmartArtLayoutEntry,
	type SmartArtNodeInfo
} from "@filen/office/core/smartart"
import type { BitmapLike, OpenInfo, PresentationSessionApi } from "@filen/office/dom/presentation"
import { selectedShapes, slideShapes, useShapeSelection, type SlideShape } from "@filen/office/react/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { RibbonButton } from "@/features/office/components/ribbon/ribbonControls"
import { keepFocus } from "@/features/office/lib/officeControls"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { fileSource } from "@/features/preview/lib/docxImages"
import { preparePresentationPicture } from "@/features/presentation/components/ribbon/insertObjects"
import { pictureRefusalText } from "@/features/presentation/components/ribbon/pictureRefusal.logic"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"

// Insert ▸ SmartArt: a gallery of our own layouts (core/smartart's registry) by category, each previewed by the worker
// as it scrolls into view; the chosen one goes on the slide in view as one insert op, centred, with the layout's
// sample outline (or three empty nodes), selected, with the text pane open. The worker writes SmartArt into
// PowerPoint packages only, so another format's deck shows the button off with the reason; the viewer has none.
// The SmartArt editing state the Design and Format tabs and the text pane share lives here too (the pane's store and
// the outline's rules), so the group files and the pane import it from one place.

const TILE_PX = 120
const TILE_RATIO = 3 / 4

export const SMARTART_CATEGORY_KEYS: Readonly<Record<SmartArtCategory | "all", PreviewKey>> = {
	all: "previewPptxSmartArtCategoryAll",
	list: "previewPptxSmartArtCategoryList",
	process: "previewPptxSmartArtCategoryProcess",
	cycle: "previewPptxSmartArtCategoryCycle",
	hierarchy: "previewPptxSmartArtCategoryHierarchy",
	relationship: "previewPptxSmartArtCategoryRelationship",
	matrix: "previewPptxSmartArtCategoryMatrix",
	pyramid: "previewPptxSmartArtCategoryPyramid",
	picture: "previewPptxSmartArtCategoryPicture"
}

const CATEGORY_ORDER: readonly SmartArtCategory[] = [
	"list",
	"process",
	"cycle",
	"hierarchy",
	"relationship",
	"matrix",
	"pyramid",
	"picture"
]

// Whether the deck's format can hold a SmartArt graphic the editor makes (the worker refuses it elsewhere).
export function canInsertSmartArt(info: Pick<OpenInfo, "format">): boolean {
	return info.format === "pptx"
}

// The texts an insert op starts the diagram with: the layout's sample outline (a leading tab per level below the
// first), or three empty top-level nodes.
export function insertTexts(entry: Pick<SmartArtLayoutEntry, "sample">): string[] {
	if (entry.sample.length === 0) return ["", "", ""]

	return entry.sample.map(node => "\t".repeat(Math.max(0, node.level - 1)) + node.text)
}

// The insert op: the frame centred on a slide of `size` (two thirds of its width, four fifths of its height, as
// PowerPoint's default graphic), id 0 so the worker allocates one.
export function insertSmartArtOp(
	slide: SlideRef,
	size: { readonly cx: number; readonly cy: number },
	entry: SmartArtLayoutEntry,
	name: string
): SmartArtOp {
	const cx = Math.round((size.cx * 2) / 3)
	const cy = Math.round((size.cy * 4) / 5)
	const shape: ShapeNode = {
		id: 0,
		name,
		hidden: false,
		kind: "frame",
		xfrm: { x: Math.round((size.cx - cx) / 2), y: Math.round((size.cy - cy) / 2), cx, cy, rot: 0, flipH: false, flipV: false }
	}

	return {
		family: "smartart",
		kind: "insert",
		slide,
		shape,
		layout: { uniqueId: entry.uniqueId, source: "gallery" },
		texts: insertTexts(entry)
	}
}

// ---- the SmartArt pane's store (shared with the Design and Format tabs and the text pane) ------------------------

export interface SmartArtPaneState {
	readonly open: boolean
	// The diagram `info` is of, and the render revision it was read at.
	readonly target: ShapeRef | undefined
	readonly revision: number
	readonly status: "idle" | "loading" | "ready" | "failed"
	readonly info: SmartArtInfo | undefined
	// The node chosen in the pane (a dgm:pt modelId), for the Design tab.
	readonly node: string | undefined
	// While the outline may not list the chosen node yet: "making" until the command that makes it answered, then the
	// render `revision` was of (or as an existing node was chosen), until an outline of a later one is read: that one
	// lists the node, or it is gone.
	readonly chosenAt: number | "making" | undefined
	// A field to focus once the outline lists it, with the caret there.
	readonly focus: { readonly node: string; readonly caret: number | "end" } | undefined
}

export interface SmartArtPaneStore {
	readonly getSnapshot: () => SmartArtPaneState
	readonly subscribe: (listener: () => void) => () => void
	readonly setOpen: (open: boolean) => void
	// Reads the diagram's outline for this render of its slide, once per (diagram, revision).
	readonly request: (session: Pick<PresentationSessionApi, "smartArtInfo">, target: ShapeRef, revision: number) => void
	readonly setNode: (node: string | undefined) => void
	readonly focusNode: (node: string, caret: number | "end") => void
	readonly focused: () => void
	// A node chosen before the command that makes it answered, and that answer (applied or refused): an outline read in
	// between is of an earlier command's render, and says nothing of the node.
	readonly making: (node: string) => void
	readonly made: (node: string) => void
	// The focused field (`owner`, its node) registers the op that sends what it holds unsent, how it sends it, and what
	// it does when a command carrying that op answers (`ok` false: refused or failed, the text counts as unsent again);
	// leaving, it releases it (`flush`: sending what is unsent, for a field that goes away).
	readonly setDraft: (
		owner: string,
		take: () => SmartArtOp | undefined,
		send: (op: SmartArtOp) => void,
		settled?: (op: SmartArtOp, ok: boolean) => void
	) => void
	readonly releaseDraft: (owner: string, flush: boolean) => void
	// The unsent text as an op (now counted as sent), for a command that sends it first, and what to call once that
	// command answers (`ok` false when it did not apply).
	readonly takeDraft: () => { readonly op: SmartArtOp; readonly settled: (ok: boolean) => void } | undefined
	readonly reset: () => void
}

const INITIAL: SmartArtPaneState = {
	open: false,
	target: undefined,
	revision: -1,
	status: "idle",
	info: undefined,
	node: undefined,
	chosenAt: undefined,
	focus: undefined
}

export function sameShape(a: ShapeRef | undefined, b: ShapeRef | undefined): boolean {
	if (a === undefined || b === undefined) return false

	return a.slide === b.slide && a.id === b.id
}

export function createSmartArtPane(): SmartArtPaneStore {
	let state = INITIAL
	// The session `state` was read from (another deck's refs may repeat).
	let source: unknown
	let draft:
		| {
				readonly owner: string
				readonly take: () => SmartArtOp | undefined
				readonly send: (op: SmartArtOp) => void
				readonly settled: ((op: SmartArtOp, ok: boolean) => void) | undefined
		  }
		| undefined
	const unmade = new Set<string>()
	const chosenAt = (node: string | undefined): SmartArtPaneState["chosenAt"] =>
		node !== undefined && unmade.has(node) ? "making" : state.revision
	const listeners = new Set<() => void>()
	const commit = (next: SmartArtPaneState): void => {
		state = next

		for (const listener of listeners) listener()
	}

	return {
		getSnapshot: () => state,
		subscribe: listener => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		setOpen: open => {
			if (state.open !== open) commit({ ...state, open })
		},
		request: (session, target, revision) => {
			const same = sameShape(state.target, target) && source === session

			if (same && state.revision === revision && state.status !== "idle") return

			source = session

			// Another diagram starts over; a new render of the same one keeps its outline until the answer arrives.
			commit(
				same
					? { ...state, revision, status: "loading" }
					: { ...state, target, revision, status: "loading", info: undefined, node: undefined, focus: undefined }
			)

			const current = (): boolean => source === session && sameShape(state.target, target) && state.revision === revision
			let asked: Promise<SmartArtInfo>

			try {
				asked = session.smartArtInfo(target)
			} catch {
				commit({ ...state, status: "failed" })

				return
			}

			void asked.then(
				info => {
					if (!current()) return

					const kept = state.chosenAt === "making" || state.chosenAt === revision

					commit({ ...state, status: "ready", info, chosenAt: kept ? state.chosenAt : undefined })
				},
				() => {
					if (current()) commit({ ...state, status: "failed" })
				}
			)
		},
		setNode: node => {
			if (state.node !== node) commit({ ...state, node, chosenAt: chosenAt(node) })
		},
		focusNode: (node, caret) => {
			commit({ ...state, node, chosenAt: state.node === node ? state.chosenAt : chosenAt(node), focus: { node, caret } })
		},
		focused: () => {
			if (state.focus !== undefined) commit({ ...state, focus: undefined })
		},
		making: node => {
			unmade.add(node)
		},
		made: node => {
			if (unmade.delete(node) && state.node === node) commit({ ...state, chosenAt: state.revision })
		},
		setDraft: (owner, take, send, settled) => {
			draft = { owner, take, send, settled }
		},
		releaseDraft: (owner, flush) => {
			if (draft?.owner !== owner) return

			const left = draft

			draft = undefined

			const op = flush ? left.take() : undefined

			if (op !== undefined) left.send(op)
		},
		takeDraft: () => {
			const settled = draft?.settled
			const op = draft?.take()

			if (op === undefined) return undefined

			return {
				op,
				settled: ok => {
					settled?.(op, ok)
				}
			}
		},
		reset: () => {
			draft = undefined
			source = undefined
			unmade.clear()
			commit(INITIAL)
		}
	}
}

// The editor's one pane (one presentation editor is open at a time).
export const smartArtPane = createSmartArtPane()

export function useSmartArtPane(): SmartArtPaneState {
	return useSyncExternalStore(smartArtPane.subscribe, smartArtPane.getSnapshot, smartArtPane.getSnapshot)
}

// ---- the outline -------------------------------------------------------------------------------------------------

// The sibling before or after `index` in the depth-first outline (-1: none).
function siblingOf(nodes: readonly SmartArtNodeInfo[], index: number, step: -1 | 1): number {
	const level = nodes[index]?.level

	if (level === undefined) return -1

	for (let at = index + step; at >= 0 && at < nodes.length; at += step) {
		const other = nodes[at]?.level ?? 0

		if (other === level) return at
		if (other < level) return -1
	}

	return -1
}

export interface NodeMoves {
	readonly promote: boolean
	readonly demote: boolean
	readonly up: boolean
	readonly down: boolean
}

// What the node at `index` can do: promote below the top level, demote and move up after a sibling, move down
// before one (as the worker's outline edits allow).
export function nodeMoves(nodes: readonly SmartArtNodeInfo[], index: number): NodeMoves {
	const node = nodes[index]

	if (node === undefined) return { promote: false, demote: false, up: false, down: false }

	const previous = siblingOf(nodes, index, -1) >= 0

	return { promote: node.level > 1, demote: previous, up: previous, down: siblingOf(nodes, index, 1) >= 0 }
}

// The node the Design tab acts on: the one chosen in the pane, else the last (-1: the diagram has none).
export function activeNodeIndex(info: SmartArtInfo | undefined, node: string | undefined): number {
	if (info === undefined) return -1

	const chosen = node === undefined ? -1 : info.nodes.findIndex(each => each.id === node)

	return chosen >= 0 ? chosen : info.nodes.length - 1
}

// A new node's modelId as PowerPoint writes one ({GUID}, upper case), so the next op can name it.
export function newNodeId(): string {
	return `{${crypto.randomUUID().toUpperCase()}}`
}

// A new node beside, over or under the node at `index`; an empty diagram's first node goes under its root (only
// "after" and "below" can make one). Undefined when the position is impossible.
export function addNodeOp(
	target: ShapeRef,
	info: SmartArtInfo,
	index: number,
	position: "before" | "after" | "above" | "below",
	id: string,
	text?: string
): SmartArtOp | undefined {
	const node = info.nodes[index]
	const extra = text === undefined || text === "" ? {} : { text }

	if (node === undefined) {
		return position === "after" || position === "below"
			? { family: "smartart", kind: "addNode", target, relativeTo: info.root, position: "below", id, ...extra }
			: undefined
	}

	return { family: "smartart", kind: "addNode", target, relativeTo: node.id, position, id, ...extra }
}

// One command for `op` and the pane's unsent text before it (one undo step); `op` as a function is made knowing that
// text. True when it applied.
export async function runSmartArtOp(
	editor: Pick<PresentationRibbonEditor, "command">,
	op: DeckOp | ((draft: SmartArtOp | undefined) => DeckOp),
	focus?: { readonly node: string; readonly caret: number | "end" }
): Promise<boolean> {
	const draft = smartArtPane.takeDraft()
	const made = typeof op === "function" ? op(draft?.op) : op
	const sent: DeckOp = draft === undefined ? made : { family: "batch", kind: "batch", ops: [draft.op, made] }
	let ok = false

	try {
		ok = (await editor.command(sent)).ok
	} finally {
		// Refused whole (or failed): the pane's text it carried is unsent again.
		draft?.settled(ok)
	}

	if (ok && focus !== undefined) smartArtPane.focusNode(focus.node, focus.caret)

	return ok
}

const EMPTY_SELECTION: PresentationRibbonEditor["selection"] = {
	getSnapshot: () => ({ slide: undefined, ids: [] }),
	subscribe: () => () => undefined,
	show: () => undefined,
	set: () => undefined,
	toggle: () => undefined,
	clear: () => undefined,
	selectNew: () => () => undefined,
	reconcile: () => undefined,
	crop: () => undefined,
	endCrop: () => undefined
}

export interface SmartArtDiagram {
	readonly target: ShapeRef | undefined
	readonly shape: SlideShape | undefined
	readonly pane: SmartArtPaneState
	// The outline of `target` (undefined while it is read, or when it cannot be).
	readonly info: SmartArtInfo | undefined
}

// The SmartArt frame selected alone on the slide in view, and its outline (read for each new render of the slide).
export function useSmartArtDiagram(editor: PresentationRibbonEditor | undefined): SmartArtDiagram {
	const selection = useShapeSelection(editor?.selection ?? EMPTY_SELECTION)
	const pane = useSmartArtPane()
	const render = editor?.render
	const shapes = selectedShapes(render, selection)
	const only = shapes.length === 1 ? shapes[0] : undefined
	const shape = only?.role === "smartart" ? only : undefined
	const slide = render?.ref
	const id = shape?.id
	const revision = render?.revision ?? -1
	const session = editor?.session

	useEffect(() => {
		if (session !== undefined && slide !== undefined && id !== undefined) smartArtPane.request(session, { slide, id }, revision)
	}, [session, slide, id, revision])

	const target = slide === undefined || id === undefined ? undefined : { slide, id }

	return { target, shape, pane, info: sameShape(pane.target, target) ? pane.info : undefined }
}

// ---- pictures in placeholders --------------------------------------------------------------------------------------

export type SmartArtPicturePlaceholder = NonNullable<SmartArtInfo["pictures"]>[number]

const SMARTART_PICTURE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg,.webp"
const CROP_UNITS = 100_000

// The srcRect that fills a placeholder of w × h with an image of width × height, cut evenly from the sides it
// overflows (as PowerPoint fills a picture placeholder); undefined when the shapes match.
export function coverCrop(
	image: { readonly width: number; readonly height: number },
	box: { readonly w: number; readonly h: number }
): { l: number; t: number; r: number; b: number } | undefined {
	if (!(image.width > 0 && image.height > 0 && box.w > 0 && box.h > 0)) return undefined

	const imageRatio = image.width / image.height
	const boxRatio = box.w / box.h

	if (Math.abs(imageRatio - boxRatio) < 1e-3) return undefined

	const cut = (1 - Math.min(imageRatio, boxRatio) / Math.max(imageRatio, boxRatio)) / 2
	const edge = Math.round(cut * CROP_UNITS)

	return imageRatio > boxRatio ? { l: edge, t: 0, r: edge, b: 0 } : { l: 0, t: edge, r: 0, b: edge }
}

export function setPictureOp(target: ShapeRef, placeholder: SmartArtPicturePlaceholder, image: InsertedImage): DeckOp {
	const crop = coverCrop(image, placeholder)

	return {
		family: "smartart",
		kind: "setPicture",
		target,
		node: placeholder.node,
		placeholder: placeholder.placeholder,
		image,
		...(crop === undefined ? {} : { crop })
	}
}

// A picture from this device into a placeholder: the file chosen, made what a slide holds (the presentation's
// picture pipeline), then one setPicture op. A refused picture is said in a toast.
export function useSmartArtPicture(editor: PresentationRibbonEditor | undefined): {
	readonly pick: (target: ShapeRef, placeholder: SmartArtPicturePlaceholder) => void
} {
	const { t } = useTranslation("preview")
	const running = useRef(new Set<AbortController>())

	useEffect(() => {
		const all = running.current

		return () => {
			for (const controller of all) controller.abort()
		}
	}, [])

	return {
		pick: (target, placeholder) => {
			const input = document.createElement("input")

			input.type = "file"
			input.accept = SMARTART_PICTURE_ACCEPT
			input.addEventListener(
				"change",
				() => {
					const file = input.files?.[0]

					if (file === undefined || editor === undefined) return

					const controller = new AbortController()

					running.current.add(controller)
					void preparePresentationPicture(fileSource(file), controller.signal)
						.then(prepared => {
							if (!prepared.ok) {
								toast.error(pictureRefusalText(prepared.refusal, t))

								return
							}

							return editor.command(setPictureOp(target, placeholder, prepared.image))
						})
						.catch((error: unknown) => {
							if (controller.signal.aborted) return

							log.warn("pptx", "picture not put in the SmartArt placeholder", { error })
							toast.error(pictureRefusalText("failed", t))
						})
						.finally(() => {
							running.current.delete(controller)
						})
				},
				{ once: true }
			)
			input.click()
		}
	}
}

// ---- previews ----------------------------------------------------------------------------------------------------

export interface SmartArtPreviewRequest {
	readonly layout: SmartArtDefRef
	readonly style?: SmartArtDefRef
	readonly colors?: SmartArtDefRef
	readonly widthPx: number
}

function previewKey(request: SmartArtPreviewRequest): string {
	const ref = (def: SmartArtDefRef | undefined): string => (def === undefined ? "" : `${def.source}:${def.uniqueId}`)

	return [ref(request.layout), ref(request.style), ref(request.colors), String(request.widthPx)].join("\u0000")
}

// The previews a dialog or menu shows, each asked of the worker once while it is open; every bitmap is closed when it
// closes (one answered after that is closed on arrival).
export class SmartArtPreviews {
	private readonly bitmaps = new Map<string, Promise<BitmapLike | undefined>>()
	private open = true
	private readonly session: Pick<PresentationSessionApi, "smartArtPreview">

	constructor(session: Pick<PresentationSessionApi, "smartArtPreview">) {
		this.session = session
	}

	get(request: SmartArtPreviewRequest): Promise<BitmapLike | undefined> {
		const key = previewKey(request)
		const known = this.bitmaps.get(key)

		if (known !== undefined) return known

		const asked = this.session
			.smartArtPreview(request.layout, {
				widthPx: request.widthPx,
				...(request.style === undefined ? {} : { style: request.style }),
				...(request.colors === undefined ? {} : { colors: request.colors })
			})
			.then(
				bitmap => {
					if (this.open) return bitmap

					bitmap.close()

					return undefined
				},
				() => undefined
			)

		this.bitmaps.set(key, asked)

		return asked
	}

	get size(): number {
		return this.bitmaps.size
	}

	reopen(): void {
		this.open = true
	}

	close(): void {
		this.open = false

		for (const asked of this.bitmaps.values()) void asked.then(bitmap => bitmap?.close())

		this.bitmaps.clear()
	}
}

// One preview cache for the component's life.
export function useSmartArtPreviews(session: Pick<PresentationSessionApi, "smartArtPreview">): SmartArtPreviews {
	const [previews] = useState(() => new SmartArtPreviews(session))

	useEffect(() => {
		previews.reopen()

		return () => {
			previews.close()
		}
	}, [previews])

	return previews
}

function devicePixels(): number {
	const ratio: unknown = Reflect.get(globalThis, "devicePixelRatio")

	return typeof ratio === "number" && ratio > 0 ? Math.min(ratio, 2) : 1
}

// A preview drawn once it scrolls into view (asked of the worker then, not before).
export function SmartArtPreviewCanvas({
	previews,
	request,
	width,
	className
}: {
	previews: SmartArtPreviews
	request: Omit<SmartArtPreviewRequest, "widthPx">
	// CSS px.
	width: number
	className?: string
}) {
	const ref = useRef<HTMLCanvasElement | null>(null)
	const widthPx = Math.round(width * devicePixels())
	const key = previewKey({ ...request, widthPx })
	// The request as of the last render (the effect runs again when its key changes).
	const latest = useLatestRef({ ...request, widthPx })

	useEffect(() => {
		const canvas = ref.current

		if (canvas === null) return

		let live = true
		const draw = (): void => {
			void previews.get(latest.current).then(bitmap => {
				const context = live && bitmap !== undefined ? canvas.getContext("2d") : null

				if (context === null || bitmap === undefined) return

				canvas.width = bitmap.width
				canvas.height = bitmap.height
				context.drawImage(bitmap, 0, 0)
			})
		}

		if (typeof IntersectionObserver === "undefined") {
			draw()

			return () => {
				live = false
			}
		}

		const observer = new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting)) {
				observer.disconnect()
				draw()
			}
		})

		observer.observe(canvas)

		return () => {
			live = false
			observer.disconnect()
		}
	}, [previews, key, latest])

	return (
		<canvas
			ref={ref}
			aria-hidden="true"
			className={cn("block rounded-md bg-white", className)}
			style={{ width, height: Math.round(width * TILE_RATIO), objectFit: "contain" }}
		/>
	)
}

// ---- conversions -------------------------------------------------------------------------------------------------

// Where a shape of the slide is among its siblings (back to front), as the worker holds the slide: a conversion puts
// what it makes there. Undefined for a shape inside a group, or one the slide no longer has.
async function slideIndex(session: Pick<PresentationSessionApi, "outline">, target: ShapeRef): Promise<number | undefined> {
	const outline = await session.outline(target.slide)
	const index = outline.shapes.findIndex(shape => shape.id === target.id)

	return index < 0 ? undefined : index
}

function defaultName(kind: string, id: number): string {
	return `${kind} ${String(Math.max(1, id - 1))}`
}

// The outline with the pane's unsent text of a node in it.
function draftedNodes(nodes: SmartArtInfo["nodes"], target: ShapeRef, draft: SmartArtOp | undefined): SmartArtInfo["nodes"] {
	if (draft?.kind !== "setNodeText" || !sameShape(draft.target, target)) return nodes

	return nodes.map(node => (node.id === draft.node ? { ...node, text: draft.text } : node))
}

// Convert to Text or to Shapes (SmartArt Design ▸ Convert): the diagram replaced in its place, one undo step; the
// pane's unsent text goes first. The outline is read again (after the pane's text a blur sent), not taken from the
// pane, which keeps an older one while a re-read is pending. The shapes are laid out by the worker from the diagram it
// holds, so the unsent text is sent (a step of its own) and answered before they are read. True when it applied.
export async function convertSmartArt(
	editor: Pick<PresentationRibbonEditor, "command" | "session">,
	target: ShapeRef,
	box: Xfrm,
	to: "text" | "shapes"
): Promise<boolean> {
	try {
		if (to === "text") {
			const [index, info] = await Promise.all([slideIndex(editor.session, target), editor.session.smartArtInfo(target)])

			if (index === undefined) return false

			return await runSmartArtOp(editor, draft =>
				smartArtToTextOp(
					target.slide,
					target.id,
					index,
					box,
					draftedNodes(info.nodes, target, draft),
					defaultName("TextBox", target.id)
				)
			)
		}

		const index = await slideIndex(editor.session, target)

		if (index === undefined) return false

		const draft = smartArtPane.takeDraft()

		if (draft !== undefined) {
			let sent = false

			try {
				sent = (await editor.command(draft.op)).ok
			} finally {
				draft.settled(sent)
			}

			if (!sent) return false
		}

		const op = smartArtToShapesOp(
			target.slide,
			target.id,
			index,
			await editor.session.smartArtShapes(target, { group: defaultName("Group", target.id), shape: "Shape" })
		)

		return await runSmartArtOp(editor, op)
	} catch (error) {
		log.warn("pptx", "SmartArt graphic not converted", { error, to })

		return false
	}
}

// Convert to SmartArt (Home ▸ Paragraph): the text shape replaced in its place by a diagram of `layout` whose nodes are
// its paragraphs, one undo step. True when it applied.
async function convertTextToSmartArt(
	editor: Pick<PresentationRibbonEditor, "command" | "session" | "text">,
	from: ShapeRef,
	box: Xfrm,
	layout: SmartArtLayoutEntry,
	name: string
): Promise<boolean> {
	try {
		// The open body's typing first: the nodes are its text as sent.
		await editor.text?.flush()

		const [index, seed] = await Promise.all([slideIndex(editor.session, from), editor.session.textSeed(from)])

		if (index === undefined) return false

		const op = textToSmartArtOp(from.slide, from.id, index, box, seed.body, { uniqueId: layout.uniqueId, source: "gallery" }, name)

		return (await editor.command(op)).ok
	} catch (error) {
		log.warn("pptx", "text not converted to a SmartArt graphic", { error })

		return false
	}
}

// ---- the gallery -------------------------------------------------------------------------------------------------

function SmartArtGalleryDialog({
	editor,
	slide,
	before,
	convert,
	onClose
}: {
	editor: PresentationRibbonEditor
	slide: SlideRef
	// The slide's top-level shapes before the insert (the new graphic is selected once the next render has it).
	before: readonly number[]
	// Convert to SmartArt: the text shape the chosen layout replaces (its id and box), instead of an insert.
	convert?: { readonly id: number; readonly box: Xfrm }
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const previews = useSmartArtPreviews(editor.session)
	const [category, setCategory] = useState<SmartArtCategory | "all">("all")
	const shown = SMARTART_LAYOUTS.filter(entry => category === "all" || entry.category === category)
	const [chosen, setChosen] = useState<string | undefined>(SMARTART_LAYOUTS[0]?.uniqueId)
	const entry = shown.find(each => each.uniqueId === chosen)
	const gridId = useId()
	const categories: { value: SmartArtCategory | "all"; label: string }[] = [
		{ value: "all", label: t(SMARTART_CATEGORY_KEYS.all) },
		...CATEGORY_ORDER.filter(each => SMARTART_LAYOUTS.some(layout => layout.category === each)).map(each => ({
			value: each,
			label: t(SMARTART_CATEGORY_KEYS[each])
		}))
	]
	const insert = (layout: SmartArtLayoutEntry): void => {
		onClose()

		if (convert !== undefined) {
			void convertTextToSmartArt(editor, { slide, id: convert.id }, convert.box, layout, t("previewPptxSmartArtDefaultName")).then(
				ok => {
					if (ok) smartArtPane.setOpen(true)
					else toast.error(t("previewPptxSmartArtConvertFailed"))
				}
			)

			return
		}

		const withdraw = editor.selection.selectNew(slide, before)

		void editor.command(insertSmartArtOp(slide, editor.info.size, layout, t("previewPptxSmartArtDefaultName"))).then(result => {
			if (result.ok) smartArtPane.setOpen(true)
			else withdraw()
		})
	}

	return (
		<FormDialog
			open
			pending={false}
			wide
			title={t(convert === undefined ? "previewPptxSmartArtGalleryTitle" : "previewPptxSmartArtConvertTitle")}
			description={t(convert === undefined ? "previewPptxSmartArtGalleryDescription" : "previewPptxSmartArtConvertDescription")}
			submitLabel={t(convert === undefined ? "previewPptxSmartArtGalleryInsert" : "previewPptxSmartArtConvertSubmit")}
			cancelLabel={t("previewPptxSmartArtCancel")}
			canSubmit={entry !== undefined}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (entry !== undefined) insert(entry)
			}}
		>
			<DocxChoiceField
				label={t("previewPptxSmartArtGalleryCategory")}
				value={category}
				items={categories}
				onChange={next => {
					setCategory(next)

					const first = SMARTART_LAYOUTS.find(each => next === "all" || each.category === next)

					if (!SMARTART_LAYOUTS.some(each => each.uniqueId === chosen && (next === "all" || each.category === next)))
						setChosen(first?.uniqueId)
				}}
			/>
			{shown.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("previewPptxSmartArtGalleryEmpty")}</p>
			) : (
				<div
					id={gridId}
					role="group"
					aria-label={t("previewPptxSmartArtGalleryLayouts")}
					className="grid max-h-[50dvh] grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2 overflow-y-auto p-0.5"
				>
					{shown.map(layout => {
						const name = t(layout.nameKey as PreviewKey)

						return (
							<button
								key={layout.uniqueId}
								type="button"
								aria-pressed={layout.uniqueId === chosen}
								className={cn(
									"flex min-w-0 flex-col items-center gap-1 rounded-xl border border-border p-1.5 text-xs outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30",
									layout.uniqueId === chosen && "border-primary bg-accent"
								)}
								onClick={() => {
									setChosen(layout.uniqueId)
								}}
								onDoubleClick={() => {
									insert(layout)
								}}
							>
								<SmartArtPreviewCanvas
									previews={previews}
									request={{ layout: { uniqueId: layout.uniqueId, source: "gallery" } }}
									width={TILE_PX}
								/>
								<span className="w-full truncate text-center leading-4">{name}</span>
							</button>
						)
					})}
				</div>
			)}
		</FormDialog>
	)
}

function InsertSmartArtControl({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()
	const dialog = useRibbonDialog(editor)
	const slide = editor.render?.ref ?? scope?.editor.currentRef
	const render = editor.render ?? (slide === undefined ? undefined : scope?.editor.document.renders.get(slide))

	if (!canInsertSmartArt(editor.info)) {
		const reason = t("previewPptxSmartArtUnavailableFormat")

		return (
			<Tooltip>
				<TooltipTrigger
					render={
						<Button
							variant="ghost"
							size="sm"
							disabled
							focusableWhenDisabled
							aria-label={`${t("previewPptxSmartArtInsert")}: ${reason}`}
							className="shrink-0 gap-1 px-2"
							onMouseDown={keepFocus}
						>
							<NetworkIcon />
							<span className="text-xs">{t("previewPptxSmartArtGroup")}</span>
						</Button>
					}
				/>
				<TooltipContent>{reason}</TooltipContent>
			</Tooltip>
		)
	}

	return (
		<>
			<RibbonButton
				label={t("previewPptxSmartArtInsert")}
				text={t("previewPptxSmartArtGroup")}
				icon={<NetworkIcon />}
				disabled={slide === undefined || SMARTART_LAYOUTS.length === 0}
				onClick={() => {
					if (slide === undefined) return

					const before = slideShapes(render).map(shape => shape.id)

					dialog.open((live, close) => (
						<SmartArtGalleryDialog
							editor={live}
							slide={slide}
							before={before}
							onClose={close}
						/>
					))
				}}
			/>
			{dialog.view}
		</>
	)
}

// The one shape selected on the slide itself that a Convert to SmartArt takes (one that holds text), else undefined.
export function convertibleTextShape(
	editor: Pick<PresentationRibbonEditor, "info" | "render">,
	selection: { readonly slide: SlideRef | undefined; readonly ids: readonly number[] }
): SlideShape | undefined {
	if (!canInsertSmartArt(editor.info) || selection.slide === undefined) return undefined

	const shapes = selectedShapes(editor.render, selection)
	const only = shapes.length === 1 ? shapes[0] : undefined

	return only !== undefined &&
		only.parent === undefined &&
		only.lock === undefined &&
		(only.role === "shape" || only.role === "placeholder") &&
		only.body !== undefined &&
		only.line !== true
		? only
		: undefined
}

// Home ▸ Paragraph ▸ Convert to SmartArt: the gallery, whose chosen layout replaces the selected text shape by a
// diagram of its paragraphs. Off unless one text shape of the slide is selected in a PowerPoint deck.
export function ConvertToSmartArtButton({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const dialog = useRibbonDialog(editor)
	const selection = useShapeSelection(editor.selection)
	const shape = convertibleTextShape(editor, selection)
	const slide = selection.slide

	return (
		<>
			<RibbonButton
				label={t("previewPptxSmartArtConvertToSmartArt")}
				icon={<NetworkIcon />}
				disabled={shape === undefined || slide === undefined || SMARTART_LAYOUTS.length === 0}
				onClick={() => {
					if (shape === undefined || slide === undefined) return

					const convert = { id: shape.id, box: shape.xfrm }

					dialog.open((live, close) => (
						<SmartArtGalleryDialog
							editor={live}
							slide={slide}
							before={[]}
							convert={convert}
							onClose={close}
						/>
					))
				}}
			/>
			{dialog.view}
		</>
	)
}

export const insertSmartArtGroups: PresentationGroups = context => {
	const editor = context.editor

	if (editor === undefined || !context.editable) return []

	return [
		{
			id: "smartart",
			label: context.t("previewPptxSmartArtGroup", { ns: "preview" }),
			icon: NetworkIcon,
			width: 92,
			priority: 2,
			single: true,
			content: <InsertSmartArtControl editor={editor} />
		}
	]
}

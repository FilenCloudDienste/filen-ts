import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react"
import type { DocxDrawingContext, DocxEditorCommand } from "@filen/office/core/docx/edit"
import { drawingPageBoxes, type PagedEditor } from "@filen/office/core/docx/paged"
import {
	CropDrag,
	DRAWING_HANDLES,
	DrawingDrag,
	handlePoints,
	type DocxObjectPress,
	type DocxPageOverlay,
	type DrawingHandle,
	type PageBox
} from "@filen/office/react/docx/editor"
import type { DocxObjectControlProps } from "@/features/preview/components/docxFormControls"
import { drawingCrop, useDrawingCrop } from "@/features/preview/components/docxDrawingCrop"

export interface DocxObjectHandlesProps {
	// The page drawn over, in its own coordinates (DocxEditor `overlays`).
	page: DocxPageOverlay
	editor: PagedEditor
	press: DocxObjectPress | null
	readOnly: boolean
	execute: (command: DocxEditorCommand) => void
}

// ---- handles ---------------------------------------------------------------------------------------------

const HANDLE_PREFIX = "handle:"

function pressHandle(part: string | undefined): DrawingHandle | undefined {
	const name = part?.startsWith(HANDLE_PREFIX) === true ? part.slice(HANDLE_PREFIX.length) : undefined

	return DRAWING_HANDLES.find(handle => handle === name)
}

// A drag under way: the box shown meanwhile, the whole picture's while cropping.
interface Preview {
	readonly box: PageBox
	readonly picture?: PageBox
}

type Drag = DrawingDrag | CropDrag

// Follows one pointer from its press to its release: the drag's box meanwhile, its command after (Escape or a
// cancelled pointer runs none).
function follow(
	drag: Drag,
	start: { clientX: number; clientY: number; pointerId: number },
	zoom: number,
	onMove: (preview: Preview) => void,
	onEnd: (command: DocxEditorCommand | undefined) => void
): void {
	const move = (event: PointerEvent): void => {
		if (event.pointerId !== start.pointerId) {
			return
		}

		const dx = (event.clientX - start.clientX) / zoom
		const dy = (event.clientY - start.clientY) / zoom

		onMove(drag instanceof CropDrag ? { box: drag.move(dx, dy), picture: drag.picture } : { box: drag.move(dx, dy, event.shiftKey) })
	}
	const finish = (command: DocxEditorCommand | undefined): void => {
		window.removeEventListener("pointermove", move)
		window.removeEventListener("pointerup", up)
		window.removeEventListener("pointercancel", cancel)
		window.removeEventListener("keydown", key, true)
		window.removeEventListener("pointerdown", down, true)
		onEnd(command)
	}
	const up = (event: PointerEvent): void => {
		if (event.pointerId === start.pointerId) {
			finish(drag.end())
		}
	}
	const cancel = (event: PointerEvent): void => {
		if (event.pointerId === start.pointerId) {
			finish(undefined)
		}
	}
	const key = (event: KeyboardEvent): void => {
		if (event.key === "Escape" && !isImeKeydown(event)) {
			event.preventDefault()
			event.stopPropagation()
			finish(undefined)
		}
	}
	// A new press while this one is followed: its release was missed.
	const down = (): void => {
		finish(undefined)
	}

	window.addEventListener("pointerdown", down, true)
	window.addEventListener("pointermove", move)
	window.addEventListener("pointerup", up)
	window.addEventListener("pointercancel", cancel)
	window.addEventListener("keydown", key, true)
}

// The boxes a page frames, by the drawings' positions in the story they are in.
interface Frames {
	readonly story: number
	readonly boxes: ReadonlyMap<number, PageBox>
}

const NO_FRAMES: Frames = { story: -1, boxes: new Map() }

function sameFrames(a: Frames, b: Frames): boolean {
	return (
		a === b ||
		(a.story === b.story &&
			a.boxes.size === b.boxes.size &&
			[...a.boxes].every(([pos, box]) => {
				const other = b.boxes.get(pos)

				return (
					other !== undefined &&
					box.x === other.x &&
					box.y === other.y &&
					box.width === other.width &&
					box.height === other.height
				)
			}))
	)
}

// Whether the drawing at `pos`, which page `page` shows, is framed there: one shown on several pages (in a header, in
// a table's repeated row) is framed where it was pressed, else where its position is.
function framedOn(editor: PagedEditor, page: number, pos: number, pressed: number | undefined): boolean {
	const elsewhere = (other: number): boolean =>
		editor.pageInfo(other)?.resident === true && drawingPageBoxes(editor, [pos], other).has(pos)

	if (pressed === page) {
		return true
	}

	if (pressed !== undefined && elsewhere(pressed)) {
		return false
	}

	const home = editor.geometry.pageOf(pos)

	return home === undefined || home === page || !elsewhere(home)
}

// The frames page `page` shows of the drawings at `positions`, where the page as laid out has them. One layout has not
// placed yet keeps its box from before (`previous`), or the one its press found.
function framesOn(
	editor: PagedEditor,
	page: number,
	positions: readonly number[],
	press: DocxObjectPress | null,
	previous: Frames
): Frames {
	const story = editor.activeStory
	const hit = press?.hit.kind === "drawing" && press.hit.story === story ? press.hit : undefined
	const found = drawingPageBoxes(editor, positions, page)
	const boxes = new Map<number, PageBox>()

	for (const pos of positions) {
		const pressed = hit?.pos === pos ? press?.page : undefined
		const box = found.get(pos)?.box

		if (box !== undefined) {
			if (framedOn(editor, page, pos, pressed)) {
				boxes.set(pos, box)
			}

			continue
		}

		const kept = (previous.story === story ? previous.boxes.get(pos) : undefined) ?? (pressed === page ? hit?.box : undefined)

		if (kept !== undefined && !editor.settled && !drawingPageBoxes(editor, [pos]).has(pos)) {
			boxes.set(pos, kept)
		}
	}

	return boxes.size === 0 ? NO_FRAMES : { story, boxes }
}

// framesOn() following the editor's layout; `positions` null: nothing is selected, nothing is followed.
function useFrames(editor: PagedEditor, page: number, positions: readonly number[] | null, press: DocxObjectPress | null): Frames {
	// The frames last read: the same object while they are equal.
	const last = useRef(NO_FRAMES)

	return useSyncExternalStore(
		listener => (positions === null ? () => undefined : editor.subscribe(listener)),
		() => {
			const next = positions === null ? NO_FRAMES : framesOn(editor, page, positions, press, last.current)

			if (!sameFrames(last.current, next)) {
				last.current = next
			}

			return last.current
		}
	)
}

interface DragTarget {
	readonly drawing: DocxDrawingContext
	readonly box: PageBox
	readonly handle: DrawingHandle | undefined
	readonly crop: boolean
}

interface DragOutput {
	readonly zoom: number
	readonly execute: (command: DocxEditorCommand) => void
	readonly setPreview: (preview: Preview | null) => void
}

// Drags `target` from the press `start`, when it can be dragged so.
function startDrag(target: DragTarget, start: { clientX: number; clientY: number; pointerId: number }, output: DragOutput): void {
	const drag = target.crop
		? new CropDrag(target.drawing, target.box, target.handle)
		: new DrawingDrag(target.drawing, target.box, target.handle)

	if (!drag.active) {
		return
	}

	follow(drag, start, output.zoom, output.setPreview, command => {
		output.setPreview(null)

		if (command !== undefined) {
			output.execute(command)
		}
	})
}

// The selected picture's frame on this page with its resize handles (or, in crop mode, its crop handles over
// the whole picture shaded): a press on a picture selects it; a handle, or a selected floating picture's body,
// drags; the drag shows as the frame moving and ends with one command. Pages only: Mobile view has no handles.
export function DocxObjectHandles({ page, editor, press, readOnly, execute }: DocxObjectHandlesProps) {
	const drawing = useSyncExternalStore(
		listener => editor.subscribe(listener),
		() => editor.snapshot().context.drawing
	)
	// Several drawings selected (shift and a press on each): a frame around each, no handles.
	const several = useSyncExternalStore(
		listener => editor.subscribe(listener),
		() => editor.snapshot().context.drawings
	)
	const crop = useDrawingCrop(execute)
	const [preview, setPreview] = useState<Preview | null>(null)
	const { boxes } = useFrames(editor, page.index, several ?? (drawing === null ? null : [drawing.pos]), press)
	const shown = several !== null || drawing === null ? undefined : boxes.get(drawing.pos)
	// The press last acted on: each is acted on once, whatever else the effect below sees change.
	const handledRef = useRef<DocxObjectPress | null>(null)
	const output: DragOutput = { zoom: page.zoom, execute, setPreview }

	// The press selects the picture; a press on a handle, or on the body of the picture already selected, drags.
	useEffect(() => {
		if (press === handledRef.current || press?.hit.kind !== "drawing" || press.page !== page.index) {
			return
		}

		handledRef.current = press

		const hit = press.hit
		const body = editor.body.session.story.story.index

		if (hit.story !== editor.activeStory) {
			if (hit.story !== body) {
				return
			}

			editor.exitStory()
		}

		const context = editor.snapshot().context

		// Shift and a press adds the drawing to those selected, or takes it out.
		if (press.shiftKey && (context.drawing !== null || context.drawings !== null)) {
			editor.select({ pos: hit.pos, affinity: 1, page: page.index, line: 0, atom: true }, true)

			return
		}

		const selection = editor.selection()
		const selected = selection.node && selection.from === hit.pos

		if (!selected) {
			editor.select({ pos: hit.pos, affinity: 1, page: page.index, line: 0, atom: true })
		}

		const current = editor.snapshot().context.drawing
		const handle = pressHandle(hit.part)

		if (readOnly || current?.pos !== hit.pos || hit.box === undefined || (!selected && handle === undefined)) {
			return
		}

		startDrag({ drawing: current, box: hit.box, handle, crop: drawingCrop(execute) === hit.pos }, press, {
			zoom: page.zoom,
			execute,
			setPreview
		})
	}, [press, page.index, page.zoom, editor, readOnly, execute])

	if (several !== null) {
		return boxes.size === 0 ? null : (
			<div
				data-docx-object-handles
				style={{ "--fo-object-frame": "var(--primary)" } as CSSProperties}
			>
				{[...boxes].map(([pos, box]) => (
					<div
						key={pos}
						data-fo-object-frame
						style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
					/>
				))}
			</div>
		)
	}

	if (shown === undefined || drawing === null) {
		return null
	}

	const cropMode = crop === drawing.pos && drawing.croppable && !readOnly
	const box = preview?.box ?? shown
	const picture = cropMode ? (preview?.picture ?? new CropDrag(drawing, shown, undefined).picture) : undefined
	const handles = !readOnly && (cropMode || drawing.resizable) ? handlePoints(box) : []
	const style = {
		"--fo-object-frame": "var(--primary)",
		"--fo-handle-stroke": "var(--primary)",
		"--fo-handle-fill": "var(--background)",
		"--fo-handle-size": `${String(8 / page.zoom)}px`,
		"--fo-crop-handle-size": `${String(12 / page.zoom)}px`,
		"--fo-crop-handle-fill": "var(--foreground)",
		"--fo-crop-shade": "color-mix(in oklab, var(--foreground) 18%, transparent)"
	} as CSSProperties
	const handleDown = (handle: DrawingHandle | undefined) => (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) {
			return
		}

		event.preventDefault()
		event.stopPropagation()
		startDrag({ drawing, box: shown, handle, crop: cropMode }, event, output)
	}

	return (
		<div
			data-docx-object-handles
			style={style}
		>
			{picture === undefined ? null : (
				<div
					data-fo-crop-picture
					style={{ left: picture.x, top: picture.y, width: picture.width, height: picture.height }}
					onPointerDown={handleDown(undefined)}
				/>
			)}
			<div
				data-fo-object-frame
				style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
			/>
			{handles.map(point => (
				<div
					key={point.handle}
					{...(cropMode ? { "data-fo-crop-handle": point.handle } : { "data-fo-handle": point.handle })}
					style={{ left: point.x, top: point.y }}
					onPointerDown={handleDown(point.handle)}
				/>
			))}
		</div>
	)
}

// A press on a picture in Mobile view selects it (the Picture group then shows, without resizing or cropping).
export function DocxDrawingPress({ editor, surface, press, onPressDone }: DocxObjectControlProps) {
	useEffect(() => {
		if (press?.hit.kind !== "drawing" || surface !== "reflow") {
			return
		}

		if (press.hit.story === editor.activeStory) {
			editor.select({ pos: press.hit.pos, affinity: 1, page: -1, line: 0, atom: true })
		}

		onPressDone()
	}, [press, surface, editor, onPressDone])

	return null
}

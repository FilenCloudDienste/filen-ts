import { useEffect, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { editPointsOp, shapeOutline, type ShapeOutline, type SlideRef } from "@filen/office/core/presentation"
import {
	MotionPathLayer,
	slideShapes,
	writeEditablePath,
	type MotionPathLabels,
	type MotionPathView,
	type SlideShape
} from "@filen/office/react/presentation"
import { formats } from "@/features/presentation/components/ribbon/formatShapeDialog"
import { claimSlideDrawing } from "@/features/presentation/components/ribbon/slideDrawing"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"

// Edit Points on a shape's outline: the shape's resolved outline (read from the session once per slide revision) as
// one path on the slide's path layer, each drag or key one op that writes it back as a custom outline with its box
// fitted (one undo step). Ends with Escape, a press away from the outline, another slide or the shape gone.

export interface ShapePointsState {
	readonly slide?: SlideRef
	readonly id?: number
	// Where the paths are measured from (slide EMU): the shape's centre when Edit Points began, kept while its box
	// changes, so an edit's path comes back as it was sent.
	readonly origin?: { readonly x: number; readonly y: number }
	readonly point?: number | undefined
}

function createShapePoints() {
	let state: ShapePointsState = {}
	const listeners = new Set<() => void>()
	const set = (next: ShapePointsState): void => {
		state = next

		for (const listener of listeners) listener()
	}
	const reset = (): void => {
		if (state.id !== undefined) set({})
	}

	return {
		subscribe: (listener: () => void): (() => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: (): ShapePointsState => state,
		edit: (slide: SlideRef, shape: Pick<SlideShape, "id" | "xfrm">): void => {
			claimSlideDrawing(reset)
			set({ slide, id: shape.id, origin: { x: shape.xfrm.x + shape.xfrm.cx / 2, y: shape.xfrm.y + shape.xfrm.cy / 2 } })
		},
		point: (point: number | undefined): void => {
			if (state.point !== point) set({ ...state, point })
		},
		reset
	}
}

export const shapePoints = createShapePoints()

export function useShapePoints(): ShapePointsState {
	return useSyncExternalStore(shapePoints.subscribe, shapePoints.getSnapshot, shapePoints.getSnapshot)
}

// Whether Edit Points applies to a shape: one Shape Format takes that draws an outline of its own on the slide (not a
// line, which its ends edit, nor a group member, whose box is in its group's space), and that the file lets move and
// resize (every point edit refits the box). Whether its outline is one editable path is known once it is read.
export function editsPoints(shape: SlideShape): boolean {
	return (
		formats(shape) &&
		shape.line !== true &&
		shape.parent === undefined &&
		shape.locks?.noResize !== true &&
		shape.locks?.noMove !== true
	)
}

// The outline as read at one slide revision, with the box it was read for.
interface ReadOutline {
	readonly key: string
	readonly view: MotionPathView
	readonly box: SlideShape["xfrm"]
	readonly outline: ShapeOutline
}

export function PresentationShapePoints({ editor, scale }: { editor: PresentationRibbonEditor; scale: number }) {
	const { t } = useTranslation("preview")
	const state = useShapePoints()
	const render = editor.render
	const slide = render?.ref
	const size = editor.info.size
	const shape =
		state.id === undefined || state.slide !== slide ? undefined : slideShapes(render).find(candidate => candidate.id === state.id)
	const key =
		shape === undefined || render === undefined ? undefined : `${String(render.ref)}:${String(shape.id)}:${String(render.revision)}`
	const origin = state.origin
	const [read, setRead] = useState<ReadOutline | undefined>(undefined)

	// Another slide, or the shape gone: Edit Points ends.
	useEffect(() => {
		if (state.id !== undefined && (state.slide !== slide || shape === undefined)) shapePoints.reset()
	}, [state.id, state.slide, slide, shape])

	// The outline read again for each revision of the slide (an edit's answer brings one); the last one read is shown
	// until then, with the box it was read for.
	useEffect(() => {
		if (key === undefined || shape === undefined || slide === undefined || origin === undefined) return

		let live = true
		const box = shape.xfrm
		const target = { slide, id: shape.id }

		void editor.session.shapeGeometry(target).then(
			geometry => {
				if (!live) return

				const outline = geometry === null ? undefined : shapeOutline(geometry, box, size, origin)

				// Nothing to edit (several paths or subpaths, or an outline the deck's format keeps as written): Edit
				// Points ends, and says so.
				if (outline === undefined) {
					shapePoints.reset()
					toast(t("previewPptxShapeEditPointsUnavailable"))

					return
				}

				setRead({
					key,
					box,
					outline,
					view: {
						node: target.id,
						effect: target.id,
						shape: target.id,
						...writeEditablePath(outline.path),
						center: origin,
						outline: true
					}
				})
			},
			() => {
				if (!live) return

				shapePoints.reset()
				toast(t("previewPptxShapeEditPointsUnavailable"))
			}
		)

		return () => {
			live = false
		}
	}, [key, editor.session, origin, shape, size, slide, t])

	if (
		render === undefined ||
		slide === undefined ||
		shape === undefined ||
		origin === undefined ||
		read === undefined ||
		// One read for an earlier Edit Points (another shape, or this one begun again).
		read.view.node !== shape.id ||
		read.view.center !== origin ||
		!editor.info.editable
	)
		return null

	const labels: MotionPathLabels = {
		drawing: t("previewPptxShapeEditingPoints"),
		editing: t("previewPptxShapeEditingPoints"),
		point: (index, count) => t("previewPptxMotionPointOf", { index, count })
	}

	return (
		<MotionPathLayer
			size={size}
			scale={scale}
			paths={[read.view]}
			selected={[]}
			editable
			pickable={false}
			editing={read.view.node}
			{...(state.point === undefined ? {} : { point: state.point })}
			labels={labels}
			onSelect={() => undefined}
			onDrawn={() => undefined}
			onEdit={(id, path) => {
				const op = editPointsOp(slide, id, read.box, read.outline, path, size, origin)

				// The layer keeps showing its edit until this answers.
				return op === undefined ? undefined : editor.command(op)
			}}
			onPoint={point => {
				shapePoints.point(point)
			}}
			onEditEnd={() => {
				shapePoints.reset()
			}}
		/>
	)
}

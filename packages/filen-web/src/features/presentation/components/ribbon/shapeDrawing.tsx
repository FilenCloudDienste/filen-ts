import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { insertFreeformOp, type InsertDeck } from "@filen/office/core/presentation"
import { MotionPathLayer, type EditablePath, type MotionPathLabels } from "@filen/office/react/presentation"
import { insertObject } from "@/features/presentation/components/ribbon/insertObjects"
import { shapeDrawing, useShapeDrawing } from "@/features/presentation/components/ribbon/shapeDrawingStore"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"

// The Shapes gallery's Curve, Freeform and Scribble tools on the slide: the motion-path drawing layer with no paths,
// its drawing measured from the slide's centre, the path drawn inserted as one freeform shape (one op, one undo step)
// and selected, the slide's shape layer focused so that keys act on it. The tool stays in shapeDrawingStore until the
// drawing ends, is cancelled or the slide changes.

// A path the layer drew relative to the slide's centre, as slide fractions from its top left.
export function fromCentre(path: EditablePath): EditablePath {
	const shift = (values: Float64Array): Float64Array => values.map(value => value + 0.5)

	return { ...path, xs: shift(path.xs), ys: shift(path.ys), controls: shift(path.controls) }
}

export function PresentationShapeDrawing({ editor, scale }: { editor: PresentationRibbonEditor; scale: number }) {
	const { t } = useTranslation("preview")
	const state = useShapeDrawing()
	const slide = editor.render?.ref
	const size = editor.info.size

	// Another slide in view: the tool ends.
	useEffect(() => {
		if (state.tool !== undefined && state.slide !== slide) shapeDrawing.reset()
	}, [state.tool, state.slide, slide])

	const tool = state.tool

	if (tool === undefined || slide === undefined || state.slide !== slide || !editor.info.editable) return null

	const deck: InsertDeck = { size, format: editor.info.format }
	const drawing = t("previewPptxShapeDrawing")
	const labels: MotionPathLabels = { drawing, editing: drawing, point: () => "" }

	return (
		<MotionPathLayer
			size={size}
			scale={scale}
			paths={[]}
			selected={[]}
			editable
			pickable={false}
			tool={tool}
			origin={{ x: size.cx / 2, y: size.cy / 2 }}
			labels={labels}
			onSelect={() => undefined}
			onDrawn={path => {
				shapeDrawing.reset()

				if (path === undefined) return

				document.querySelector<HTMLElement>("[data-fo-shape-edit]")?.focus({ preventScroll: true })

				const drawn = fromCentre(path)

				void insertObject(editor, (at, id) => insertFreeformOp(deck, at, tool, drawn, id))
			}}
			onEdit={() => undefined}
			onPoint={() => undefined}
			onEditEnd={() => undefined}
		/>
	)
}

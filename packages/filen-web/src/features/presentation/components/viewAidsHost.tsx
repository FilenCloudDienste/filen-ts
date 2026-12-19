import type { ComponentProps } from "react"
import { useTranslation } from "react-i18next"
import type { SlideGuide } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import { SlideViewAids } from "@filen/office/react/presentation"
import { GridGuidesDialog } from "@/features/presentation/components/gridGuidesDialog"
import { PresentationShapeLayer } from "@/features/presentation/components/ribbon/arrange"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import {
	setGridDialogOpen,
	setViewAidsShown,
	useGridDialogOpen,
	useViewAidsShown,
	type ShownViewAids
} from "@/features/presentation/components/viewAids"
import { lengthReadout, viewAidsOf, viewAidsOp } from "@/features/presentation/components/viewAids.logic"
import type { PresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { lengthUnit } from "@/features/preview/components/docxEditor.logic"

// The slide canvas's drawing aids as View > Show has them: the gridlines and drawing guides over the slide, the
// guides drags snap to, and the Grid and Guides dialog. Guides move in a PowerPoint deck that can be edited, each
// drag one undoable change saved with the deck. Whether the gridlines and guides are shown is this session's only:
// the file's p:cSldViewPr@showGuides is kept as it was.

function savesAids(editor: PresentationEditor): boolean {
	return editor.editable && editor.document.info?.format === "pptx"
}

export function PresentationViewAidsLayer({
	editor,
	info,
	shown,
	scale
}: {
	editor: PresentationEditor
	info: OpenInfo
	shown: ShownViewAids
	scale: number
}) {
	const { t, i18n } = useTranslation("preview")
	const unit = lengthUnit(navigator.language)
	const aids = viewAidsOf(info)

	if (!shown.gridlines && shown.guides.length === 0) return null

	return (
		<SlideViewAids
			size={info.size}
			scale={scale}
			{...(shown.gridlines ? { grid: aids.grid } : {})}
			guides={shown.guides}
			{...(savesAids(editor)
				? {
						onGuidesChange: (guides: readonly SlideGuide[]) => {
							void editor.run(viewAidsOp({ ...aids, guides }))
						}
					}
				: {})}
			labels={{
				vertical: t("previewPptxGuideVertical"),
				horizontal: t("previewPptxGuideHorizontal"),
				position: fromCentre => lengthReadout(fromCentre, unit, i18n.language)
			}}
		/>
	)
}

export function GridGuidesHost({ editor }: { editor: PresentationEditor }) {
	const store = editor.store
	const open = useGridDialogOpen(store)
	const shown = useViewAidsShown(store)
	const info = editor.document.info

	if (info === undefined) return null

	const aids = viewAidsOf(info)
	const guidesShown = shown.guides ?? aids.showGuides

	return (
		<GridGuidesDialog
			open={open}
			saved={savesAids(editor)}
			aids={aids}
			gridlines={shown.gridlines}
			guides={guidesShown}
			unit={lengthUnit(navigator.language)}
			onApply={choice => {
				setViewAidsShown(store, { gridlines: choice.gridlines, guides: choice.guides })

				if (choice.grid !== undefined) void editor.run(viewAidsOp({ ...aids, grid: choice.grid }))
			}}
			onClose={() => {
				setGridDialogOpen(store, false)
			}}
		/>
	)
}

// The gridlines and guides under the slide's selection layer, both children of the canvas overlay: shapes win a press,
// and the selection layer hands one that hits no shape to a guide under it, so neither wraps its layer in an element
// of its own.
export function GuidedShapeLayer({
	editor,
	slideEditor,
	info,
	shown,
	scale,
	onEnterText
}: {
	editor: PresentationEditor
	slideEditor: PresentationRibbonEditor
	info: OpenInfo | undefined
	shown: ShownViewAids
	scale: number
	onEnterText: NonNullable<ComponentProps<typeof PresentationShapeLayer>["onEnterText"]>
}) {
	return (
		<>
			{info === undefined ? null : (
				<PresentationViewAidsLayer
					editor={editor}
					info={info}
					shown={shown}
					scale={scale}
				/>
			)}
			<PresentationShapeLayer
				editor={slideEditor}
				scale={scale}
				guides={shown.guides}
				onEnterText={onEnterText}
			/>
		</>
	)
}

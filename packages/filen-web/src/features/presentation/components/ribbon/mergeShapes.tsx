import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Grid2x2Icon, SquaresExcludeIcon, SquaresIntersectIcon, SquaresSubtractIcon, SquaresUniteIcon, type LucideIcon } from "lucide-react"
import {
	MAX_MERGE_SHAPES,
	MERGE_KINDS,
	mergeShapesOp,
	type MergeKind,
	type MergeSource,
	type OutlineShape,
	type SlideRef,
	type SlideRender
} from "@filen/office/core/presentation"
import { slideShapes, useShapeSelection, type ShapeSelectionState, type SlideShape } from "@filen/office/react/presentation"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { editsPoints } from "@/features/presentation/components/ribbon/shapePoints"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import type { PreviewKey } from "@/lib/i18n"

// Merge Shapes (Shape Format): the selected shapes' outlines, read from the session, combined into the first selected
// shape (its formatting kept, the others deleted) as one step. The shapes are those Edit Points takes: outlines of
// their own on the slide that the file lets move and resize.

const KINDS: Readonly<Record<MergeKind, { readonly label: PreviewKey; readonly icon: LucideIcon }>> = {
	union: { label: "previewPptxShapeMergeUnion", icon: SquaresUniteIcon },
	combine: { label: "previewPptxShapeMergeCombine", icon: SquaresExcludeIcon },
	fragment: { label: "previewPptxShapeMergeFragment", icon: Grid2x2Icon },
	intersect: { label: "previewPptxShapeMergeIntersect", icon: SquaresIntersectIcon },
	subtract: { label: "previewPptxShapeMergeSubtract", icon: SquaresSubtractIcon }
}

// The selected shapes in the order they were selected (the first is the one the others act on), or undefined when the
// selection is not two or more shapes a merge takes.
export function mergeTargets(render: SlideRender | undefined, state: ShapeSelectionState): SlideShape[] | undefined {
	if (render === undefined || state.slide !== render.ref || state.ids.length < 2 || state.ids.length > MAX_MERGE_SHAPES) return undefined

	const byId = new Map(slideShapes(render).map(shape => [shape.id, shape]))
	const out: SlideShape[] = []

	for (const id of state.ids) {
		const shape = byId.get(id)

		if (shape === undefined || !editsPoints(shape)) return undefined

		out.push(shape)
	}

	return out
}

function eachId(shapes: readonly OutlineShape[], into: number[]): number[] {
	for (const shape of shapes) {
		into.push(shape.id)

		if (shape.children !== undefined) eachId(shape.children, into)
	}

	return into
}

async function runMerge(
	editor: PresentationRibbonEditor,
	slide: SlideRef,
	shapes: readonly SlideShape[],
	kind: MergeKind,
	say: (key: PreviewKey) => void
): Promise<void> {
	const first = shapes[0]

	if (first === undefined) return

	const geometries = await Promise.all(shapes.map(shape => editor.session.shapeGeometry({ slide, id: shape.id })))
	const sources: MergeSource[] = []

	for (const [k, shape] of shapes.entries()) {
		const geometry = geometries[k]

		if (geometry === null || geometry === undefined) {
			say("previewPptxShapeMergeUnavailable")

			return
		}

		sources.push({ id: shape.id, box: shape.xfrm, geometry })
	}

	// Fragment's copies are given ids no shape of the slide holds (hidden ones and group members included).
	const taken = kind === "fragment" ? eachId((await editor.session.outline(slide)).shapes, []) : undefined
	const op = mergeShapesOp(slide, sources, kind, { ...(taken === undefined ? {} : { taken }), text: first.body !== undefined })

	if (op === undefined || op === "empty") {
		say(op === "empty" ? "previewPptxShapeMergeEmpty" : "previewPptxShapeMergeUnavailable")

		return
	}

	const result = await editor.command(op)

	if (result.ok) editor.selection.set([first.id])
}

export function MergeShapesControl({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const state = useShapeSelection(editor.selection)
	const slide = editor.render?.ref
	const shapes = mergeTargets(editor.render, state)

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t("previewPptxShapeMerge")}
				icon={<SquaresUniteIcon />}
				disabled={slide === undefined || shapes === undefined}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{MERGE_KINDS.map(kind => {
					const { label, icon: Icon } = KINDS[kind]

					return (
						<DropdownMenuItem
							key={kind}
							disabled={shapes === undefined}
							onClick={() => {
								focus.kept()

								if (slide === undefined || shapes === undefined) return

								void runMerge(editor, slide, shapes, kind, key => {
									toast(t(key))
								}).catch(() => {
									toast(t("previewPptxShapeMergeUnavailable"))
								})
							}}
						>
							<Icon />
							{t(label)}
						</DropdownMenuItem>
					)
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

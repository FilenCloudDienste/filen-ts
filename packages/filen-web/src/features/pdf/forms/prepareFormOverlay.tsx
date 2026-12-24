import { useEffect, useId, useState, type PointerEvent } from "react"
import { useTranslation } from "react-i18next"
import { PDF_FIELD_SIZES } from "@filen/office/core/pdfedit"
import {
	hitAnnotation,
	hitHandle,
	PdfSelectionFrame,
	PdfToolDraftOverlay,
	RECT_TOOL_IDLE,
	rectStyle,
	rectToolDraft,
	rectToolPointer,
	selectPointer,
	type RectToolState,
	type SelectDrag,
	type ToolPointer
} from "@filen/office/react/pdfedit/tools"
import { pageLayerStyle, pageSpace } from "@/features/pdf/annotations/pageSpace.logic"
import {
	designWidgets,
	formHoldsXfa,
	leaveFieldProperties,
	partialName,
	prepareFormStore,
	selectedWidget,
	widgetInfo
} from "@/features/pdf/forms/prepareForm.logic"
import { moveField, placeField } from "@/features/pdf/forms/prepareFormActions"
import type { PdfToolOverlayProps } from "@/features/pdf/tools/registry"
import { usePdfToolState } from "@/features/pdf/tools/toolState"
import "@filen/office/css/pdfedit.css"

// What Prepare form draws over a page: every field's widget outlined with its name, the selected one framed with
// handles. With a field kind chosen, a drag (or a click, at the kind's usual size) on the page places one; a press on a
// widget selects it, a drag moves or resizes it (one step when the pointer lifts). Works on the editor's pages only:
// until the editor has the document, the page shows nothing to press.

// How far a press may miss a widget or handle, in CSS pixels.
const HIT_SLOP_PX = 6

export function PrepareFormOverlay(props: PdfToolOverlayProps) {
	const { t } = useTranslation("preview")
	const store = prepareFormStore(props.context.swap)
	const state = usePdfToolState(store)
	const [drag, setDrag] = useState<SelectDrag | null>(null)
	const [draw, setDraw] = useState<RectToolState>(RECT_TOOL_IDLE)
	const hintId = useId()
	const space = pageSpace(props.viewport, 0)
	const tolerance = HIT_SLOP_PX / Math.max(0.01, space.scale)
	const widgets = designWidgets(props.widgets)
	const xfa = formHoldsXfa(props.context.snapshot)
	const infos = widgets.map(widget => widgetInfo(space, widget, xfa))
	const selection = state.selected?.page === props.page ? state.selected : null
	const selectedInfo = selection === null ? null : (infos.find(info => info.id === selection.id) ?? null)
	const [, , width, height] = space.box
	const ready = props.editing && props.widgets !== null

	// The page's box and its selected widget, for the keys on the page surface.
	useEffect(() => {
		store.boxes.set(props.page, [0, 0, width, height])

		return () => {
			store.boxes.delete(props.page)
		}
	}, [store, props.page, width, height])

	useEffect(() => {
		if (selectedInfo === null) store.shown.delete(props.page)
		else store.shown.set(props.page, selectedInfo)
	}, [store, props.page, selectedInfo])

	if (!ready) {
		return (
			<div
				className="absolute inset-0"
				aria-busy="true"
			/>
		)
	}

	const pointer = (event: PointerEvent<HTMLDivElement>, type: ToolPointer["type"]): ToolPointer => {
		const box = event.currentTarget.getBoundingClientRect()

		return {
			type,
			page: props.page,
			box: space.box,
			point: space.toPage(event.clientX - box.left, event.clientY - box.top),
			shift: event.shiftKey
		}
	}

	const selectStep = (event: ToolPointer): void => {
		const step = selectPointer({ selected: selectedInfo, drag }, event, { annotations: infos, tolerance })
		const commit = step.commit

		setDrag(step.state.drag)

		if (commit?.kind === "select") store.set({ ...store.get(), selected: commit.ref })
		else if (commit !== undefined && commit.kind !== "delete" && step.state.selected !== null)
			moveField(props.context, commit.ref.page, commit.ref.id, step.state.selected.rect)
	}

	const drawStep = (event: ToolPointer): void => {
		const kind = state.kind

		if (kind === null) return

		const next = rectToolPointer(draw, event, PDF_FIELD_SIZES[kind])

		setDraw(next.state)

		if (next.commit !== undefined)
			placeField(props.context, store, props.page, kind, next.commit.rect, selectedWidget(widgets, state.selected))
	}

	const step = (event: PointerEvent<HTMLDivElement>, type: ToolPointer["type"]): void => {
		const at = pointer(event, type)

		if (type === "down") {
			const onField =
				hitAnnotation(infos, at.point, tolerance) !== null ||
				(selectedInfo !== null && hitHandle(selectedInfo.rect, at.point, tolerance) !== null)

			if (state.kind !== null && !onField) drawStep(at)
			else selectStep(at)

			return
		}

		if (draw.drag !== null) drawStep(at)
		else if (drag !== null) selectStep(at)
	}

	const placing = rectToolDraft(draw)
	const frame = selectedInfo === null ? null : drag?.moved === true ? drag.rect : selectedInfo.rect

	return (
		<div
			role="group"
			aria-label={t("previewPdfFormDesignSurface", { page: props.page + 1 })}
			aria-describedby={hintId}
			className={state.kind === null ? "absolute inset-0 touch-none" : "absolute inset-0 cursor-crosshair touch-none"}
			onPointerDown={event => {
				if (event.button !== 0) return

				leaveFieldProperties(event.currentTarget.ownerDocument)
				event.currentTarget.setPointerCapture(event.pointerId)
				step(event, "down")
			}}
			onPointerMove={event => {
				if (draw.drag !== null || drag !== null) step(event, "move")
			}}
			onPointerUp={event => {
				if (draw.drag !== null || drag !== null) step(event, "up")
			}}
			onPointerCancel={event => {
				step(event, "cancel")
			}}
		>
			<div
				className="absolute origin-center"
				style={pageLayerStyle(space)}
			>
				{widgets.map((widget, index) => {
					const info = infos[index]

					return info === undefined ? null : (
						<div
							key={widget.id}
							role="button"
							tabIndex={0}
							aria-label={t("previewPdfFormDesignFieldButton", { name: widget.field })}
							aria-pressed={widget.id === selection?.id}
							className="absolute flex items-start overflow-hidden rounded-xs border border-dashed border-primary/70 bg-primary/10 outline-none focus-visible:ring-2 focus-visible:ring-primary"
							style={{ ...rectStyle(info.rect, space.box), cursor: info.locked ? "pointer" : "move" }}
							onKeyDown={event => {
								if ((event.key !== "Enter" && event.key !== " ") || event.repeat) return

								event.preventDefault()
								event.stopPropagation()
								store.set({ kind: null, selected: { page: props.page, id: widget.id } })
							}}
						>
							<span className="truncate bg-background/80 px-0.5 text-[10px] leading-3 text-foreground">
								{partialName(widget.field)}
							</span>
						</div>
					)
				})}
				{placing === null ? null : (
					<PdfToolDraftOverlay
						draft={{ kind: "rect", rect: placing.rect }}
						box={space.box}
					/>
				)}
				{frame === null || selectedInfo === null ? null : (
					<PdfSelectionFrame
						rect={frame}
						box={space.box}
						handles={!selectedInfo.locked && props.context.editable}
					/>
				)}
			</div>
			<span
				id={hintId}
				hidden
			>
				{t("previewPdfFormDesignSurfaceHint")}
			</span>
		</div>
	)
}

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { SHEET_MAX_COLS, type SheetCommand, type SheetShapePreset, type SheetSlicerSource } from "@filen/office/core/sheet"
import type {
	SheetCellPointer,
	SheetGridExtension,
	SheetGridHandle,
	SheetGridModel,
	SheetGridState,
	SheetKeyBindings,
	SheetShortcut
} from "@filen/office/react/sheet"
import {
	SheetObjects,
	objectAt,
	objectInView,
	type DrawingMacroArea,
	type SheetDrawingObject,
	type SheetObjectSource
} from "@filen/office/react/sheet/drawings"
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu"
import { DriveFilePickerDialog } from "@/features/drive/components/driveFilePickerDialog"
import type { DriveItem } from "@/features/drive/lib/item"
import { ObjectAltTextDialog } from "@/features/office/components/objectAltTextDialog"
import { BROWSER_PICTURE_CODECS, driveSource, fileSource } from "@/features/preview/lib/docxImages"
import { isPictureFile, preparePicture, type PictureSource } from "@/features/preview/lib/docxImages.logic"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { focusLost } from "@/features/spreadsheet/lib/focusLost"
import { clearImageRequest, useImageRequest } from "@/features/spreadsheet/objects/insertRequests"
import { IconsDialog } from "@/features/spreadsheet/objects/iconsDialog"
import { registerIconsOpen, registerShapeInsert } from "@/features/spreadsheet/objects/shapeRequests"
import { ShapeTextDialog } from "@/features/spreadsheet/objects/shapeTextDialog"
import { InsertSlicerDialog } from "@/features/spreadsheet/slicers/insertSlicerDialog"
import { SheetSlicerView, SheetTimelineView } from "@/features/spreadsheet/slicers/sheetSlicers"
import { registerSlicerInsert, type SlicerInsertKind } from "@/features/spreadsheet/slicers/slicerRequests"
import { objectLabel, objectsEditable, pictureRefusalKey } from "@/features/spreadsheet/objects/objects.logic"
import { selectObject, useObjectSelection } from "@/features/spreadsheet/objects/objectSelection"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"

// Pictures, shapes, text boxes and chart frames over the grid: drawn on their anchors, selected by a click (a click
// on a cell gives the selection back to the cells), moved and resized by dragging, nudged by the arrows and resized
// by Shift with them (from the trailing or bottom edge; Alt for 1 px steps), deleted, given alternative text and a
// group taken apart from the grid's menu, and pictures inserted at the active cell from this device or the drive (the
// grid's menu, the toolbar's Insert menu through insertRequests). Ctrl+Alt+5 selects the first object in view from the
// cells (Excel's key for floating shapes); Tab then cycles them. Chart frames are drawn by `renderChart`, slicers and timelines by
// their views (sheetSlicers.tsx).

// What the file chooser offers: pictures a workbook shows, and WebP (converted).
const PICTURE_ACCEPT = "image/*,.svg,.emf,.wmf,.tif,.tiff,.webp"

export interface SheetObjectsOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	handle: SheetHandle
	canEdit: boolean
	// A text file: it holds no objects.
	text: boolean
	// An OpenDocument spreadsheet: it keeps no added shapes and no edited shape text.
	ods: boolean
	// Draws a chart frame at its size in px and the zoom (the charts feature); a placeholder without it.
	renderChart?: ((object: SheetDrawingObject, width: number, height: number, scale: number) => ReactNode) | undefined
	// A chart frame double-clicked: its editor opens.
	onEditObject?: ((object: SheetDrawingObject) => void) | undefined
	// The grid's keys as the user has them bound: undo and redo act on them with an object selected too.
	bindings?: SheetKeyBindings | undefined
	// While the workbook's macros may run: a click on an object carrying a macro.
	onMacroClick?:
		| ((
				object: SheetDrawingObject,
				element: HTMLElement,
				macro: string,
				area: DrawingMacroArea | undefined,
				drawn: { readonly width: number; readonly height: number } | undefined
		  ) => void)
		| undefined
}

interface TakeDeps {
	// Controllers of the pictures and batches under way (aborted when the view closes).
	readonly running: Set<AbortController>
	readonly model: SheetGridModel
	readonly run: (command: SheetCommand) => Promise<boolean>
	readonly say: (key: PreviewKey, kind: "info" | "error") => void
}

// One picture through the shared pipeline (size, header, WebP to PNG, an SVG's PNG), then into the sheet at the
// active cell; the new picture is selected. True when it went in. `outer` aborts it (the picker closed, its batch ended).
async function takePicture(source: PictureSource, outer: AbortSignal | undefined, deps: TakeDeps, alt = ""): Promise<boolean> {
	if (outer?.aborted === true) {
		return false
	}

	const controller = new AbortController()
	const abort = (): void => {
		controller.abort()
	}

	outer?.addEventListener("abort", abort, { once: true })
	deps.running.add(controller)

	try {
		const prepared = await preparePicture(source, BROWSER_PICTURE_CODECS, controller.signal)

		if (!prepared.ok) {
			deps.say(pictureRefusalKey(prepared.refusal), "error")

			return false
		}

		const { sheet, selection } = deps.model.getSnapshot()
		const inserted = await deps.run({
			type: "drawing.insertImage",
			sheet,
			placement: { from: { row: selection.active.row, col: selection.active.col, rowOff: 0, colOff: 0 } },
			bytes: prepared.value.bytes,
			...(prepared.value.fallback === undefined ? {} : { fallback: prepared.value.fallback }),
			name: "",
			alt
		})

		if (!inserted) {
			return false
		}

		if (prepared.value.animated === true) {
			deps.say("previewSheetObjectAnimated", "info")
		}

		const added = deps.model.layout(sheet)?.extensions?.drawings?.objects.at(-1)

		if (added !== undefined) {
			selectObject(deps.model, { sheet, key: added.key })
		}

		return true
	} catch (error) {
		if (!controller.signal.aborted) {
			log.warn("preview", "spreadsheet picture not inserted", { error })
			deps.say("previewSheetObjectFailed", "error")
		}

		return false
	} finally {
		outer?.removeEventListener("abort", abort)
		deps.running.delete(controller)
	}
}

// Files picked together, one after another until the view closes; a refused one does not stop the rest.
async function takeFiles(
	files: readonly File[],
	running: Set<AbortController>,
	take: (source: PictureSource, outer: AbortSignal) => Promise<boolean>
): Promise<void> {
	const batch = new AbortController()

	running.add(batch)

	try {
		for (const file of files) {
			if (batch.signal.aborted) {
				return
			}

			await take(fileSource(file), batch.signal)
		}
	} finally {
		running.delete(batch)
	}
}

export function useSheetObjects({
	grid,
	gridRef,
	handle,
	canEdit,
	text,
	ods,
	renderChart,
	onEditObject,
	bindings,
	onMacroClick
}: SheetObjectsOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const model = grid.model
	const selection = useObjectSelection(model)
	const request = useImageRequest(model)
	const fileInputRef = useRef<HTMLInputElement | null>(null)
	const runningRef = useRef(new Set<AbortController>())
	const [driveOpen, setDriveOpen] = useState(false)
	const [altFor, setAltFor] = useState<SheetDrawingObject | null>(null)
	const [iconsOpen, setIconsOpen] = useState(false)
	// The shape whose text is being edited, with the text it held.
	const [textFor, setTextFor] = useState<{ readonly object: SheetDrawingObject; readonly text: string } | null>(null)
	// Insert ▸ Slicer or Timeline: the field picker for the table or pivot table at the cell it was asked at.
	const [slicerFor, setSlicerFor] = useState<{
		readonly kind: SlicerInsertKind
		readonly source: SheetSlicerSource
		readonly sheet: number
		readonly row: number
		readonly col: number
	} | null>(null)
	const drawings = text ? undefined : grid.layout?.extensions?.drawings
	const selected = selection !== null && selection.sheet === grid.sheet ? selection.key : null
	const selectedObject = selected === null ? undefined : drawings?.objects.find(object => object.key === selected)
	const session = handle.session
	const [source] = useState<SheetObjectSource>(() => ({
		render: (sheet, key, stamp, since) =>
			session.query("drawing.render", { sheet, key, stamp, ...(since === undefined ? {} : { since }) }),
		media: partName => session.query("drawing.media", { partName })
	}))

	// Another sheet, or the object gone (deleted, undone): the cells have the selection again, and the keys if the object
	// had them.
	useLayoutEffect(() => {
		if (selection === null || (selection.sheet === grid.sheet && (grid.layout === null || selectedObject !== undefined))) {
			return
		}

		selectObject(model, null)

		if (focusLost()) {
			gridRef.current?.focus()
		}
	}, [model, gridRef, selection, grid.sheet, grid.layout, selectedObject])

	useEffect(() => {
		const running = runningRef.current

		return () => {
			for (const controller of running) {
				controller.abort()
			}
		}
	}, [])

	const run = async (command: SheetCommand): Promise<boolean> => {
		void model.intent()

		const result = await model.command(command)

		return result.ok
	}

	const take = (source: PictureSource, outer?: AbortSignal, alt?: string): Promise<boolean> =>
		takePicture(
			source,
			outer,
			{
				running: runningRef.current,
				model,
				run,
				say: (key, kind) => {
					if (kind === "info") {
						toast.info(t(key))
					} else {
						toast.error(t(key))
					}
				}
			},
			alt
		)

	// A sheet whose protection locks its objects takes no edits of them (the session refuses them alike).
	const editable = canEdit && !text && objectsEditable(grid.layout)
	const insertable = editable
	const shapesEditable = editable && !ods

	// A shape's text dialog, opened with the text it holds (none for an object whose text is not edited here).
	const editText = async (object: SheetDrawingObject): Promise<void> => {
		const held = await session.query("drawing.shapeText", { sheet: grid.sheet, key: object.key, stamp: object.stamp }).catch(() => null)

		if (held !== null) setTextFor({ object, text: held })
	}

	// The toolbar's Shapes menu, Text box and WordArt: at the active cell, selected; a text box or WordArt opens for its
	// text (WordArt holding placeholder text, as Excel inserts it).
	const insertShape = async (preset: SheetShapePreset): Promise<void> => {
		const { sheet, selection: cells } = model.getSnapshot()
		const text = preset.startsWith("wordArt:") ? t("previewSheetWordArtText") : ""
		const inserted = await run({
			type: "drawing.insertShape",
			sheet,
			placement: { from: { row: cells.active.row, col: cells.active.col, rowOff: 0, colOff: 0 } },
			preset,
			text
		})
		const added = inserted ? model.layout(sheet)?.extensions?.drawings?.objects.at(-1) : undefined

		if (added === undefined) return

		selectObject(model, { sheet, key: added.key })

		if (preset === "textBox" || text !== "") setTextFor({ object: added, text })
	}

	const onShapeRequest = useEffectEvent((preset: SheetShapePreset) => {
		if (shapesEditable) void insertShape(preset)
		else if (insertable) toast.info(t("previewSheetShapeOds"))
	})

	useEffect(
		() =>
			registerShapeInsert(model, preset => {
				onShapeRequest(preset)
			}),
		[model]
	)

	// What the active cell is in: a slicer filters a table's or pivot table's fields, a timeline a pivot table's dates.
	const openSlicerInsert = async (kind: SlicerInsertKind): Promise<void> => {
		const { sheet, selection: cells } = model.getSnapshot()
		const { row, col } = cells.active
		const source = await session.query("slicer.source", { sheet, row, col }).catch(() => null)

		if (source === null || (kind === "timeline" && (source.kind !== "pivot" || source.dateFields.length === 0))) {
			toast.info(t(kind === "slicer" ? "previewSheetSlicerNoSource" : "previewSheetTimelineNoSource"))

			return
		}

		setSlicerFor({ kind, source, sheet, row, col })
	}

	const insertSlicers = async (fields: readonly string[]): Promise<void> => {
		if (slicerFor === null) {
			return
		}

		const { kind, source, sheet, row, col } = slicerFor
		// Beside what it filters, its top row: right of it, left when the grid ends first (a frame spans about four
		// default columns, the n-th slicer one more).
		const right = source.range.endCol + 2
		const spread = (kind === "slicer" ? fields.length : 1) + 4
		const from = {
			row: source.range.startRow,
			col: right + spread <= SHEET_MAX_COLS ? right : Math.max(0, source.range.startCol - 1 - spread),
			rowOff: 0,
			colOff: 0
		}

		setSlicerFor(null)

		const inserted = await run(
			kind === "slicer"
				? { type: "slicer.insert", sheet, row, col, fields, from }
				: { type: "timeline.insert", sheet, row, col, field: fields[0] ?? "", from }
		)
		const added = inserted ? model.layout(sheet)?.extensions?.drawings?.objects.at(-1) : undefined

		if (added !== undefined) {
			selectObject(model, { sheet, key: added.key })
		}
	}

	const onSlicerRequest = useEffectEvent((kind: SlicerInsertKind) => {
		if (insertable && ods) {
			toast.info(t("previewSheetSlicerOds"))
		} else if (insertable) {
			void openSlicerInsert(kind)
		}
	})

	useEffect(
		() =>
			registerSlicerInsert(model, kind => {
				onSlicerRequest(kind)
			}),
		[model]
	)

	const onIconsRequest = useEffectEvent(() => {
		if (insertable) setIconsOpen(true)
	})

	useEffect(
		() =>
			registerIconsOpen(model, () => {
				onIconsRequest()
			}),
		[model]
	)

	// The toolbar's Insert menu asks: the chooser opens in the commit of the click that asked (a user activation); the
	// drive's picker shows while its request stands.
	const driveRequest = request?.source === "drive" ? request : null

	useLayoutEffect(() => {
		if (request === null || (request.source === "drive" && insertable)) {
			return
		}

		clearImageRequest(model, request.nonce)

		if (insertable) {
			fileInputRef.current?.click()
		}
	}, [model, request, insertable])

	const closeDrive = (): void => {
		setDriveOpen(false)

		if (driveRequest !== null) {
			clearImageRequest(model, driveRequest.nonce)
		}
	}

	const onSelect = (object: SheetDrawingObject | null): void => {
		selectObject(model, object === null ? null : { sheet: grid.sheet, key: object.key })
	}

	const remove = (object: SheetDrawingObject): void => {
		void run({ type: "drawing.delete", sheet: grid.sheet, objects: [{ key: object.key, stamp: object.stamp }] }).then(done => {
			if (done) {
				selectObject(model, null)
				gridRef.current?.focus()
			}
		})
	}

	// A group taken apart: its first member is selected.
	const ungroup = (object: SheetDrawingObject): void => {
		void run({ type: "drawing.ungroup", sheet: grid.sheet, key: object.key, stamp: object.stamp }).then(done => {
			if (done) {
				selectObject(model, { sheet: grid.sheet, key: object.key })
			}
		})
	}

	const gridExtension: SheetGridExtension = {
		id: "objects",
		pointer: (event: SheetCellPointer) => {
			if (event.kind !== "down") {
				return undefined
			}

			// A tap on an object selects it (on a touch screen objects let the finger through until selected); any other
			// press on a cell selects cells again.
			const key = event.pointerType === "touch" ? objectAt(document, event.clientX, event.clientY) : null

			selectObject(model, key === null ? null : { sheet: grid.sheet, key })

			return key === null ? undefined : true
		}
	}

	// Ctrl+Alt+5: the first object in view (else the sheet's first, scrolled to) takes the keys.
	const shortcut = (pressed: SheetShortcut): boolean => {
		if (pressed !== "selectObject") {
			return false
		}

		const found = objectInView(gridRef.current, model, grid.sheet, drawings)

		if (found === null) {
			return false
		}

		const { anchor } = found.object

		if (!found.onScreen && anchor.mode !== "absolute") {
			gridRef.current?.reveal({ row: anchor.from.row, col: anchor.from.col })
		}

		selectObject(model, { sheet: grid.sheet, key: found.object.key })

		return true
	}

	const takeDriveFile = async (item: DriveItem, signal: AbortSignal): Promise<void> => {
		if (await take(driveSource(item), signal)) {
			closeDrive()
		}
	}

	return {
		id: "objects",
		grid: gridExtension,
		shortcut,
		...(selectedObject !== undefined && {
			ribbon: {
				object: {
					chart: selectedObject.kind === "chart" || selectedObject.kind === "chartex",
					altText: editable
						? () => {
								setAltFor(selectedObject)
							}
						: undefined,
					remove: editable
						? () => {
								remove(selectedObject)
							}
						: undefined
				}
			}
		}),
		overlay:
			drawings === undefined ? undefined : (
				<SheetObjects
					grid={model}
					handle={gridRef}
					sheet={grid.sheet}
					drawings={drawings}
					source={source}
					selected={selected}
					canEdit={editable}
					onSelect={onSelect}
					onMove={(object, anchor) =>
						run({ type: "drawing.move", sheet: grid.sheet, key: object.key, stamp: object.stamp, anchor })
					}
					onDelete={remove}
					onActivate={object => {
						// A chart opens its editor, a shape its text; any other object its alternative text.
						if (object.kind === "chart" || object.kind === "chartex") {
							onEditObject?.(object)
						} else if (shapesEditable && object.kind === "shape") {
							void editText(object)
						} else if (editable) {
							setAltFor(object)
						}
					}}
					renderGraphic={(object, width, height, scale) => {
						if ((object.kind === "slicer" || object.kind === "timeline") && object.control !== undefined) {
							const View = object.kind === "slicer" ? SheetSlicerView : SheetTimelineView

							return (
								<View
									handle={handle}
									sheet={grid.sheet}
									name={object.control}
									version={grid.state.version}
									width={width}
									height={height}
									scale={scale}
									usable={canEdit && !text}
									run={run}
								/>
							)
						}

						return renderChart?.(object, width, height, scale)
					}}
					{...(bindings === undefined ? {} : { bindings })}
					{...(onMacroClick === undefined ? {} : { onMacroClick })}
					label={object => objectLabel(object, key => t(key))}
				/>
			),
		menuItems: (
			<>
				{selectedObject === undefined ? null : (
					<>
						{selectedObject.kind === "shape" && !ods ? (
							<ContextMenuItem
								disabled={!editable}
								onClick={() => {
									void editText(selectedObject)
								}}
							>
								{t("previewSheetShapeEditText")}
							</ContextMenuItem>
						) : null}
						<ContextMenuItem
							disabled={!editable}
							onClick={() => {
								setAltFor(selectedObject)
							}}
						>
							{t("previewSheetObjectAltText")}
						</ContextMenuItem>
						{selectedObject.kind === "group" && !ods ? (
							<ContextMenuItem
								disabled={!editable}
								onClick={() => {
									ungroup(selectedObject)
								}}
							>
								{t("previewSheetObjectUngroup")}
							</ContextMenuItem>
						) : null}
						<ContextMenuItem
							disabled={!editable}
							onClick={() => {
								remove(selectedObject)
							}}
						>
							{t("previewSheetObjectDelete")}
						</ContextMenuItem>
					</>
				)}
				{insertable ? (
					<ContextMenuSub>
						<ContextMenuSubTrigger>{t("previewSheetObjectInsertImage")}</ContextMenuSubTrigger>
						<ContextMenuSubContent>
							<ContextMenuItem
								onClick={() => {
									fileInputRef.current?.click()
								}}
							>
								{t("previewSheetObjectImageFromFile")}
							</ContextMenuItem>
							<ContextMenuItem
								onClick={() => {
									setDriveOpen(true)
								}}
							>
								{t("previewSheetObjectImageFromDrive")}
							</ContextMenuItem>
						</ContextMenuSubContent>
					</ContextMenuSub>
				) : null}
			</>
		),
		dialogs: text ? undefined : (
			<>
				<input
					ref={fileInputRef}
					type="file"
					accept={PICTURE_ACCEPT}
					multiple
					hidden
					data-sheet-picture-input
					onChange={event => {
						const files = [...(event.target.files ?? [])]

						event.target.value = ""
						void takeFiles(files, runningRef.current, take)
					}}
				/>
				{driveOpen || driveRequest !== null ? (
					<DriveFilePickerDialog
						title={t("previewSheetObjectDriveTitle")}
						description={t("previewSheetObjectDriveDescription")}
						accept={isPictureFile}
						onPick={takeDriveFile}
						onClose={closeDrive}
					/>
				) : null}
				{iconsOpen ? (
					<IconsDialog
						onClose={() => {
							setIconsOpen(false)
						}}
						onPick={(svg, name) => {
							setIconsOpen(false)
							void take(fileSource(new File([svg], `${name}.svg`, { type: "image/svg+xml" })), undefined, name)
						}}
					/>
				) : null}
				{slicerFor === null ? null : (
					<InsertSlicerDialog
						kind={slicerFor.kind}
						source={slicerFor.source}
						onClose={() => {
							setSlicerFor(null)
						}}
						onInsert={fields => {
							void insertSlicers(fields)
						}}
					/>
				)}
				{textFor === null ? null : (
					<ShapeTextDialog
						initial={textFor.text}
						onClose={() => {
							setTextFor(null)
						}}
						onApply={value => {
							const { object } = textFor
							// A text box just inserted is named by what the layout lists now.
							const current =
								model.layout(grid.sheet)?.extensions?.drawings?.objects.find(entry => entry.key === object.key) ?? object

							setTextFor(null)
							void run({ type: "drawing.text", sheet: grid.sheet, key: current.key, stamp: current.stamp, text: value })
						}}
					/>
				)}
				{altFor === null ? null : (
					<ObjectAltTextDialog
						title={t("previewSheetObjectAltTextTitle")}
						description={t("previewSheetObjectAltTextDescription")}
						label={t("previewSheetObjectAltTextLabel")}
						submitLabel={t("previewSheetObjectAltTextApply")}
						cancelLabel={t("common:cancel")}
						initial={altFor.alt}
						maxLength={4000}
						accepts={value => value.length <= 4000}
						onClose={() => {
							setAltFor(null)
						}}
						onSubmit={value => {
							void run({ type: "drawing.alt", sheet: grid.sheet, key: altFor.key, stamp: altFor.stamp, alt: value.trim() })
							setAltFor(null)
						}}
					/>
				)}
			</>
		)
	}
}

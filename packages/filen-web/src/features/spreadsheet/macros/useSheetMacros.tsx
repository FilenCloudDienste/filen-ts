import { useEffect, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import { basicTriggerTarget } from "@filen/office/core/macros/basic/odf"
import type { SheetFileKind, SheetFormControl, SheetRefusal } from "@filen/office/core/sheet"
import type { SheetGridHandle, SheetGridModel } from "@filen/office/react/sheet"
import type { ChartRender } from "@filen/office/react/sheet/charts"
import { EMU_PER_PX, type DrawingMacroArea, type DrawingRender, type SheetDrawingObject } from "@filen/office/react/sheet/drawings"
import { setMacroChromeInert } from "@/features/office/macros/chromeInert"
import type { MacroTriggerReference } from "@/features/office/macros/runController"
import { useMacroDocument } from "@/features/office/macros/useMacroDocument"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { usePreviewCacheScope } from "@/features/preview/lib/accessMode"
import { getPreviewBytes } from "@/features/preview/lib/previewCache"
import { SheetMacroHost, sheetMacroAdapter } from "@/features/spreadsheet/macros/sheetMacroHost"
import { SheetMacroNote } from "@/features/spreadsheet/macros/sheetMacroNote"
import { SheetMacroRun } from "@/features/spreadsheet/macros/sheetMacroRun"
import { drawnLooks, parseMacroReference, triggerShape, type ClientBox } from "@/features/spreadsheet/macros/sheetMacros.logic"
import { useLatestRef } from "@/lib/useLatestRef"

// The workbook's macros in the view, on the macro document every editor shares (useMacroDocument): the banner, View
// code, the consent dialog, the Run list, the first trigger's confirm, the run overlay over the cells and the post-run
// prompt. Shapes and form buttons carrying a macro run it on a click only while macros are enabled for the file; until
// then a click is an ordinary one. Only a workbook whose reader found macros is ever inspected. An OpenDocument
// spreadsheet's shapes and push buttons carry their LibreOffice Basic click and action bindings the same way (their
// target as the macro), which run only when the inspection lists them as triggers.

export interface SheetMacrosOptions {
	readonly handle: SheetHandle
	readonly model: SheetGridModel
	readonly kind: SheetFileKind
	// The file as opened (the preview cache's buffer: read, never transferred).
	readonly fileBytes: Uint8Array | undefined
	readonly fileName: string
	// The drive file's uuid consent may be remembered under; null for none (a public link's file, an archive's entry).
	readonly fileUuid: string | null
	readonly refusalText: (refusal: SheetRefusal) => string
	// The view's root: all of it but the cells' area (marked data-macro-run-host, which the run overlay covers) is made
	// inert for a run.
	readonly container: RefObject<HTMLElement | null>
	readonly gridRef: RefObject<SheetGridHandle | null>
	// The save the user asks for, resolved with whether it stored the file once it ended (one in flight goes first).
	readonly requestSave: (() => Promise<boolean>) | undefined
	readonly dirty: boolean
	// The user may not edit the view (a public link's file, an archive's entry, a nested viewer, a file shared read-only,
	// one renamed to another format, an unnamed one): macros are shown, never run, as no edit of theirs may reach the
	// cells either.
	readonly readOnly: boolean
}

export interface SheetMacros {
	readonly banner: ReactNode
	// The run overlay and the post-run prompt, positioned in the cells' area.
	readonly layer: ReactNode
	readonly dialogs: ReactNode
	// Autosave waits for a run and its prompt.
	readonly paused: boolean
	// Read by the save paths at the moment they run.
	readonly run: SheetMacroRun
	// While macros are enabled: a click on a shape carrying a macro runs it (`macro`; `area` the group member it is a
	// member's, undefined for the shape's own).
	readonly shapeClick:
		| ((
				object: SheetDrawingObject,
				element: HTMLElement,
				macro: string,
				area: DrawingMacroArea | undefined,
				drawn: { readonly width: number; readonly height: number } | undefined
		  ) => void)
		| undefined
	// While macros are enabled: a form button carrying a macro runs it when activated.
	readonly controlPress: ((control: SheetFormControl, element: HTMLElement) => void) | undefined
}

// The cells' box a trigger must overlap: the grid's scroller.
function cellsBox(element: HTMLElement): DOMRect {
	const scroller = element.closest(".fo-sheet")?.querySelector(".fo-sheet-scroller") ?? null

	return (scroller ?? element).getBoundingClientRect()
}

// A group member's box on screen: its fractions of the group's box.
function memberBox(box: ClientBox, member: DrawingMacroArea | undefined): ClientBox {
	return member === undefined
		? box
		: {
				left: box.left + member.x * box.width,
				top: box.top + member.y * box.height,
				width: member.width * box.width,
				height: member.height * box.height
			}
}

// A typed view of a buffer the page owns, without copying it.
function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) : bytes.slice()
}

// The kinds whose session holds a password-protected file's decrypted package when it carries macros, and hands it for
// the inspection: an .xls or .xlt is decrypted by its own reader, which keeps none.
function decryptsPackage(kind: SheetFileKind): boolean {
	return kind !== "xls" && kind !== "xlt"
}

// A name nothing in a project can have: a trigger whose macro is in another file, or takes arguments.
const NOT_IN_FILE: MacroTriggerReference = Object.freeze({ procedure: "" })

// The kinds whose macros are LibreOffice Basic.
function isOpenDocument(kind: SheetFileKind): boolean {
	return kind === "ods" || kind === "ots"
}

export function useSheetMacros(options: SheetMacrosOptions): SheetMacros {
	const { handle, model, kind } = options
	const facts = handle.info.macros
	const latest = useLatestRef(options)
	const [run] = useState(() => new SheetMacroRun())
	const cacheScope = usePreviewCacheScope()
	const [adapter] = useState(() =>
		facts === undefined || options.readOnly
			? undefined
			: sheetMacroAdapter({
					host: new SheetMacroHost({ model, refusalText: refusal => latest.current.refusalText(refusal) }),
					model,
					fileName: () => latest.current.fileName,
					workbookCodeName: handle.info.codeName,
					digitPx: handle.digitPx,
					pauseAutosave: () => {
						run.pause()
					},
					resumeAutosave: () => {
						run.resume()
					},
					setChromeInert: inert => {
						run.setRunning(inert)
						setMacroChromeInert(latest.current.container.current, inert)
					},
					focusDocument: () => {
						latest.current.gridRef.current?.focus()
					},
					save: () => run.save(() => latest.current.requestSave?.() ?? Promise.resolve(false), latest.current.dirty)
				})
	)
	const macroDocument = useMacroDocument({
		projectHost: isOpenDocument(kind) ? "basic" : "excel",
		fileName: options.fileName,
		fileUuid: options.fileUuid,
		adapter,
		// The bytes the project is read from: a password-protected workbook's decrypted package (the session's own copy,
		// handed over), else the file's version now as the preview holds it (a save seeds it), else the file as opened
		// (each copied as sent). Nothing for a workbook without macros.
		read: async () => {
			if (facts === undefined) {
				return null
			}

			if (handle.info.encrypted !== undefined && decryptsPackage(kind)) {
				const project = await handle.session.query("macroProject", {})

				return project === null ? null : { input: owned(project.bytes), transfer: true }
			}

			const uuid = latest.current.fileUuid
			const bytes = (uuid === null ? undefined : getPreviewBytes(cacheScope, uuid)) ?? latest.current.fileBytes

			return bytes === undefined ? null : { input: owned(bytes) }
		}
	})
	const snapshot = useSyncExternalStore(run.subscribe, run.getSnapshot)
	useEffect(
		() => () => {
			run.dispose()
		},
		[run]
	)

	const enabled = macroDocument.enabled
	const fileName = options.fileName
	const projectName = macroDocument.projectName
	const reference = (macro: string | null | undefined): MacroTriggerReference =>
		(isOpenDocument(kind) ? basicTriggerTarget(macro ?? "") : parseMacroReference(macro ?? "", fileName, projectName)) ?? NOT_IN_FILE

	return {
		banner: macroDocument.present ? macroDocument.banner : facts === undefined ? null : <SheetMacroNote />,
		layer: macroDocument.layer({ prompt: "absolute right-3 bottom-3 z-40 w-[calc(100%-1.5rem)] max-w-md" }),
		dialogs: macroDocument.dialogs,
		paused: snapshot.paused,
		run,
		// The shape as it shows now: its box on screen and what its display list draws (a group member's: its own part of
		// the group's box and only the items it draws).
		shapeClick: enabled
			? (object, element, macro, member, drawn) => {
					// The element takes at least a pixel, so it can be pressed; the check sees the shape's own size (none when
					// it is not laid out), never more than the element shows.
					const rect = element.getBoundingClientRect()
					const box = memberBox(
						{
							left: rect.left,
							top: rect.top,
							width: Math.min(rect.width, drawn?.width ?? 0),
							height: Math.min(rect.height, drawn?.height ?? 0)
						},
						member
					)
					const area = cellsBox(element)
					// A chart frame shows what its chart draws (its chart area may have no fill), at the size it is laid out.
					const rendered: Promise<DrawingRender | ChartRender | null> =
						(object.kind === "chart" || object.kind === "chartex") && member === undefined
							? object.chartPart === undefined
								? Promise.resolve(null)
								: handle.session.query("chart.render", {
										part: object.chartPart,
										width: (drawn?.width ?? 0) * EMU_PER_PX,
										height: (drawn?.height ?? 0) * EMU_PER_PX
									})
							: handle.session.query("drawing.render", {
									sheet: model.getSnapshot().sheet,
									key: object.key,
									stamp: object.stamp
								})

					void rendered
						.catch(() => null)
						.then(render =>
							macroDocument.trigger(
								reference(macro),
								triggerShape(box, area, object.hidden, drawnLooks(render, member?.source)),
								object.name
							)
						)
				}
			: undefined,
		// A form button draws its own face, so it always shows: only its box can hide it.
		controlPress: enabled
			? (control, element) => {
					void macroDocument.trigger(
						reference(control.macro),
						triggerShape(element.getBoundingClientRect(), cellsBox(element), false, {
							fillAlpha: 1,
							lineAlpha: 1,
							visibleText: control.text.trim() !== "",
							picture: false
						}),
						control.text
					)
				}
			: undefined
	}
}

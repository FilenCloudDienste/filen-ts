import { useEffect, useEffectEvent, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { matchPdfFont } from "@filen/office/core/pdfedit/fontMatch"
import { PdfEngineError, TEXT_EDIT_UNSAFE, type PdfTile } from "@filen/office/dom/pdfedit"
import { fitTextEdit, type TextFitOutcome } from "@filen/office/dom/pdfedit/textEdit/fit"
import { newTextFrame, type TextEditTarget } from "@filen/office/dom/pdfedit/textEdit/target"
import { placementPosition, useKeyboardPlacement, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { toolPageTakesFocus } from "@/features/pdf/lib/toolKeys"
import { PdfTextEditor } from "@/features/pdf/textEdit/pdfTextEditor"
import { PdfTextEditNotice, type PdfTextEditNoticeKind } from "@/features/pdf/textEdit/pdfTextEditNotice"
import {
	changedSpan,
	displayToSurface,
	displayTransform,
	surfaceToDisplay,
	type TextEditorSource
} from "@/features/pdf/textEdit/textEdit.logic"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import { PdfNoticeLine } from "@/features/pdf/tools/noticeLine"
import { withPdfSession, type PdfToolContext, type PdfToolOverlayProps, type PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { pdfToolState, usePdfToolState } from "@/features/pdf/tools/toolState"
import { log } from "@/lib/log"

// Tools › Edit text and Add text. A click on a page (or Enter on the focused page, a marker moved with the arrows, then
// Enter) asks the editor what text is there (a block, laid out in lines);
// the in-place editor opens over it, prefilled, with the font it will be set in, over the page drawn without that text
// (text Done would refuse to replace is refused before the editor opens). Done replaces only the words that
// changed (their glyphs removed, the new words laid out in the matched font and grafted over the page), with the rest
// of their line or block when they no longer fit where they stood, as one undo step; a change that would also remove
// nearby text, or cover it, is refused whole and said so. Add text places an empty editor where the page is clicked. Text drawn as
// shapes, in a Type 3 font, vertical or curved can't be edited (a notice). A document with accessibility tags is told
// once that its tags may be incomplete.

// New text's size and colour when added.
const ADD_SIZE = 12
const ADD_COLOR = 0x000000
const ADD_FONT = matchPdfFont({ name: "", bold: false, italic: false, serif: false, mono: false })
// New text's first box (points), and the marker Edit text is placed with from the keyboard.
const ADD_BOX = { width: ADD_SIZE * 8, height: ADD_SIZE }
const EDIT_MARKER = { width: 8, height: 8 }

interface OpenEditor {
	readonly page: number
	readonly source: TextEditorSource
	// What the editor replaces; null: new text at `source.frame`.
	readonly target: TextEditTarget | null
	readonly pageWidth: number
	readonly pageHeight: number
	readonly busy: boolean
	// The page under the target without its text, drawn under the editor; null: none (new text, or not drawn).
	readonly patch: TextPatch | null
	readonly draft: TextDraft
}

// The text typed so far, written as it is typed (no render follows it): one object for as long as the editor is open.
interface TextDraft {
	text: string
}

interface TextPatch {
	readonly bitmap: ImageBitmap
	// Device px of the page at `scale` it shows; `asked`: the scale it was asked for (the view's then).
	readonly tile: PdfTile
	readonly scale: number
	readonly asked: number
}

// Quiet time after the last zoom step before the patch is drawn again at the new scale.
const PATCH_SETTLE_MS = 200

const editorState = pdfToolState<OpenEditor | null>(null)
// Goes up as a text tool ends: an answer asked for before then comes too late.
let ended = 0
// The tagged notice is said once while the tool is chosen.
let taggedTold = false

interface ApplyWords {
	readonly failed: string
	readonly tagged: string
}

function notifyTextNotice(context: PdfToolContext, kind: PdfTextEditNoticeKind): void {
	context.notify(
		<PdfTextEditNotice
			kind={kind}
			onDismiss={() => {
				context.notify(null)
			}}
		/>
	)
}

type TextEditRefusal = Exclude<TextFitOutcome, "applied" | "unchanged">

// Done was refused: nothing changed.
class TextEditRefusedError extends Error {
	readonly outcome: TextEditRefusal

	constructor(outcome: TextEditRefusal) {
		super(outcome)
		this.outcome = outcome
	}
}

function isUnsafe(error: unknown): boolean {
	return error instanceof PdfEngineError && error.failure === "notAllowed" && error.message === TEXT_EDIT_UNSAFE
}

// Device px per point the page is drawn at: the view's CSS scale on this screen.
function patchScale(scale: number): number {
	return scale * (window.devicePixelRatio > 0 ? window.devicePixelRatio : 1)
}

// The page under `target` without its text, as Done leaves it (the engine draws it and keeps nothing): "unsafe" when
// Done would be refused, null when it was not drawn (a gesture or a save holds the document).
async function previewPatch(
	session: PdfEditSessionModel,
	page: number,
	target: TextEditTarget,
	asked: number
): Promise<TextPatch | "unsafe" | null> {
	const preview = await session.engine.call("textPreview", { page, chars: target.chars, rect: target.bounds, scale: asked })

	if (preview.status === "unsafe") return "unsafe"
	if (preview.status === "busy") return null

	const { bitmap } = preview

	if (!(bitmap instanceof ImageBitmap)) {
		bitmap.close()

		return null
	}

	return { bitmap, tile: preview.tile, scale: preview.scale, asked }
}

function keepDraft(editor: OpenEditor, text: string): void {
	editor.draft.text = text
}

// The open editor as a page's overlay finds it when it mounts. The editor outlives its page's view, which goes when the
// page is scrolled far off: the text typed before then, and the patch when its bitmap went with the canvas.
function resumedEditor(): { readonly draft: TextDraft; readonly text: string; readonly spent: TextPatch | null } | null {
	const editor = editorState.get()

	return editor === null
		? null
		: { draft: editor.draft, text: editor.draft.text, spent: editor.patch?.bitmap.width === 0 ? editor.patch : null }
}

// The patch drawn again at the view's settled scale; kept as it is (CSS-scaled) when that fails or the editor moved on.
async function refreshPatch(context: PdfToolContext, editor: OpenEditor, target: TextEditTarget, asked: number): Promise<void> {
	const patch = await withPdfSession(context, session => previewPatch(session, editor.page, target, asked), "read").catch(
		(error: unknown) => {
			log.warn("pdf", "text edit preview failed", { error })

			return null
		}
	)

	if (patch === null || patch === "unsafe") return

	const current = editorState.get()

	if (current?.target !== target || current.busy) {
		patch.bitmap.close()

		return
	}

	editorState.set({ ...current, patch })
}

// The patch, drawn by a `bitmaprenderer` canvas that takes the bitmap over; sized in display space × `scale`, so a zoom
// stretches it until it is drawn again.
function TextPatchCanvas({ patch, scale }: { patch: TextPatch; scale: number }) {
	const { bitmap, tile } = patch
	const width = tile[2] - tile[0]
	const height = tile[3] - tile[1]
	const ratio = scale / patch.scale

	useEffect(
		() => () => {
			bitmap.close()
		},
		[bitmap]
	)

	return (
		<canvas
			aria-hidden="true"
			data-slot="pdf-text-patch"
			className="pointer-events-none absolute"
			width={width}
			height={height}
			style={{ left: tile[0] * ratio, top: tile[1] * ratio, width: width * ratio, height: height * ratio }}
			ref={canvas => {
				// Drawn already (a ref attached again): the bitmap is the canvas's and reads 0×0.
				if (canvas === null || bitmap.width === 0) return

				canvas.getContext("bitmaprenderer")?.transferFromImageBitmap(bitmap)
			}}
		/>
	)
}

// Closes the editor once the edit was made (or nothing changed); a refused or failed one leaves it open with the typed
// text, unless it was closed or replaced meanwhile.
async function apply(context: PdfToolContext, editor: OpenEditor, text: string, words: ApplyWords): Promise<void> {
	const applying = { ...editor, busy: true }

	editorState.set(applying)
	// A retry after a refusal starts without its notice, so a retry that succeeds never leaves "it wasn't applied".
	context.notify(null)

	try {
		const tagged = await withPdfSession(context, async session => {
			const target = editor.target

			if (target === null) {
				const overlay = await session.engine.call("textPrepare", {
					source: { ...editor.source, pageWidth: editor.pageWidth, pageHeight: editor.pageHeight },
					text,
					style: {}
				})

				if (overlay !== null) {
					await session.dispatch("textEdit.add", { page: editor.page, overlay: overlay.bytes })

					if (overlay.missing) session.onMissingGlyphs?.()
				}
			} else {
				const change = changedSpan(target.text, text)

				if (change === null) return false

				const outcome = await fitTextEdit(
					target,
					change,
					(source, words) => session.engine.call("textPrepare", { source, text: words, style: {} }),
					async ({ chars }, overlay) => {
						try {
							await session.dispatch("textEdit.replace", { page: editor.page, chars, overlay: overlay?.bytes ?? null })

							if (overlay?.missing === true) session.onMissingGlyphs?.()

							return true
						} catch (error) {
							if (isUnsafe(error)) return false

							throw error
						}
					}
				)

				if (outcome === "unchanged") return false
				if (outcome !== "applied") throw new TextEditRefusedError(outcome)
			}

			return session.getSnapshot().state.tagged
		})

		if (tagged && !taggedTold) {
			taggedTold = true
			context.notify(
				<PdfNoticeLine
					onDismiss={() => {
						context.notify(null)
					}}
				>
					{words.tagged}
				</PdfNoticeLine>
			)
		}
	} catch (error) {
		if (error instanceof TextEditRefusedError) notifyTextNotice(context, error.outcome)
		else if (isUnsafe(error)) notifyTextNotice(context, "unsafe")
		else {
			log.warn("pdf", "text edit failed", { error })
			toast.error(words.failed)
		}

		if (editorState.get() === applying) editorState.set({ ...editor, busy: false })

		return
	}

	if (editorState.get() === applying) editorState.set(null)
}

// The surface box (CSS px over the page) of a display-space rect (points, origin top left), at any view turn.
function surfaceBox(viewport: PdfToolOverlayProps["viewport"], rect: readonly [number, number, number, number]): CSSProperties {
	const corners = [
		displayToSurface(viewport, rect[0], rect[1]),
		displayToSurface(viewport, rect[2], rect[1]),
		displayToSurface(viewport, rect[0], rect[3]),
		displayToSurface(viewport, rect[2], rect[3])
	]
	const xs = corners.map(corner => corner[0])
	const ys = corners.map(corner => corner[1])
	const left = Math.min(...xs)
	const top = Math.min(...ys)

	return { position: "absolute", left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top }
}

function TextOverlay({ context, page, viewport, editing, mode }: PdfToolOverlayProps & { readonly mode: "edit" | "add" }) {
	const { t } = useTranslation("preview")
	const editor = usePdfToolState(editorState)
	const mine = editor?.page === page ? editor : null
	const hintId = useId()
	const asked = patchScale(viewport.scale)
	const [resumed] = useState(resumedEditor)
	const spent = resumed?.spent ?? null
	const patch = mine === null || mine.patch === spent ? null : mine.patch
	// The scale a spent patch was last asked for again at.
	const renewed = useRef<number | null>(null)

	// A zoom stretches the patch; once the scale settles it is drawn again at it. So is one whose bitmap is spent, asked
	// for once a scale (the engine may be busy).
	useEffect(() => {
		const target = mine?.target ?? null

		if (mine === null || target === null || mine.patch === null || mine.busy) return
		if (mine.patch === spent ? renewed.current === asked : mine.patch.asked === asked) return

		const timer = window.setTimeout(() => {
			renewed.current = asked
			void refreshPatch(context, mine, target, asked)
		}, PATCH_SETTLE_MS)

		return () => {
			window.clearTimeout(timer)
		}
	}, [context, mine, asked, spent])

	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = viewport.viewBox
	const pageWidth = x1 - x0
	const pageHeight = y1 - y0
	const pageSize = { width: pageWidth, height: pageHeight }

	// An empty editor for new text whose first line starts at `point` (display space).
	const openAdd = (point: readonly [number, number]): void => {
		editorState.set({
			page,
			source: {
				text: "",
				frame: newTextFrame([point[0], point[1]], ADD_SIZE),
				bounds: [point[0], point[1], point[0] + ADD_BOX.width, point[1] + ADD_BOX.height],
				angle: 0,
				size: ADD_SIZE,
				color: ADD_COLOR,
				font: ADD_FONT
			},
			target: null,
			pageWidth,
			pageHeight,
			busy: false,
			patch: null,
			draft: { text: "" }
		})
	}

	// The editor over the text at `point` (display space) with the page drawn without that text under it, or the notice
	// saying why there is none (text Done would refuse to replace is refused here).
	const editAt = (point: readonly [number, number]): void => {
		const asked = patchScale(viewport.scale)
		const during = ended

		void withPdfSession(
			context,
			async session => {
				const hit = await session.engine.call("textHit", { page, point: [point[0], point[1]] })

				if (hit.kind !== "target") return { hit, patch: null }

				// Without a patch the editor still opens, over the page as it is.
				const patch = await previewPatch(session, page, hit.target, asked).catch((error: unknown) => {
					log.warn("pdf", "text edit preview failed", { error })

					return null
				})

				return { hit, patch }
			},
			"read"
		).then(
			({ hit, patch }) => {
				if (during !== ended) {
					if (patch !== null && patch !== "unsafe") patch.bitmap.close()

					return
				}

				if (hit.kind === "refused") notifyTextNotice(context, "cantEdit")
				else if (hit.kind === "none") notifyTextNotice(context, "noText")
				else if (patch === "unsafe") notifyTextNotice(context, "unsafe")
				else {
					context.notify(null)
					editorState.set({
						page,
						source: hit.target,
						target: hit.target,
						pageWidth,
						pageHeight,
						busy: false,
						patch,
						draft: { text: hit.target.text }
					})
				}
			},
			(error: unknown) => {
				log.error("pdf", "text hit-test failed", { error })

				if (during === ended) toast.error(t("previewPdfTextEditHitFailed"))
			}
		)
	}

	// Keyboard placement (the shared one: Enter on the focused page, arrows move, Enter places, Escape cancels): Add
	// text opens its editor where the box was placed, Edit text edits the text under the marker's centre.
	const placement = useKeyboardPlacement({
		page: pageSize,
		size: mode === "add" ? ADD_BOX : EDIT_MARKER,
		onCommit: rect => {
			const top = pageHeight - rect.y - rect.height

			if (mode === "add") openAdd([rect.x, top])
			else editAt([rect.x + rect.width / 2, top + rect.height / 2])
		}
	})

	useAnnouncement(
		context.swap,
		placement.rect === null ? null : t("previewPdfPlacementPosition", placementPosition(placement.rect, pageSize))
	)

	const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
		if (!editing || event.button !== 0 || editor?.busy === true) return

		// A click beside an open editor closes it, unchanged.
		if (editor !== null) {
			editorState.set(null)

			return
		}

		const box = event.currentTarget.getBoundingClientRect()
		const point = surfaceToDisplay(viewport, event.clientX - box.left, event.clientY - box.top)

		event.preventDefault()

		if (mode === "add") openAdd(point)
		else editAt(point)
	}

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		if (event.target !== event.currentTarget || !editing || editor !== null) return
		if (placement.onKeyDown(event)) return

		if (event.key === "Enter" && !event.nativeEvent.isComposing) {
			event.preventDefault()
			placement.start()
		}
	}

	const marker = placement.rect
	const indicator =
		marker === null
			? null
			: surfaceBox(viewport, [marker.x, pageHeight - marker.y - marker.height, marker.x + marker.width, pageHeight - marker.y])

	return (
		<div
			data-slot="pdf-text-tool"
			data-mode={mode}
			role="application"
			tabIndex={0}
			aria-label={t(mode === "add" ? "previewPdfTextAddOnPage" : "previewPdfTextEditOnPage", { page: page + 1 })}
			aria-describedby={hintId}
			className="pointer-events-auto absolute inset-0 cursor-text outline-none focus-visible:ring-2 focus-visible:ring-primary"
			onPointerDown={onPointerDown}
			onKeyDown={onKeyDown}
		>
			<span
				id={hintId}
				hidden
			>
				{t(mode === "add" ? "previewPdfAnnotPlacementHint" : "previewPdfTextEditPlaceHint")}
			</span>
			{indicator === null ? null : (
				<div
					aria-hidden="true"
					className="fo-pdf-tool-placement pointer-events-none"
					style={indicator}
				/>
			)}
			{mine === null ? null : (
				<div
					ref={toolPageTakesFocus}
					className="absolute top-0 left-0"
					style={{ transform: displayTransform(viewport), transformOrigin: "0 0" }}
					onPointerDown={event => {
						// Typing and selecting in the editor never reach the page under it.
						event.stopPropagation()
					}}
				>
					{patch === null ? null : (
						<TextPatchCanvas
							patch={patch}
							scale={viewport.scale}
						/>
					)}
					<PdfTextEditor
						key={`${String(mine.source.frame.origin[0])}:${String(mine.source.frame.origin[1])}`}
						source={mine.source}
						scale={viewport.scale}
						busy={mine.busy}
						// Over its patch, or over blank page for new text, the editor shows the page through.
						clear={patch !== null || mine.target === null}
						draft={resumed?.draft === mine.draft ? resumed.text : undefined}
						onInput={text => {
							keepDraft(mine, text)
						}}
						onDone={text => {
							if (text === mine.source.text) editorState.set(null)
							else void apply(context, mine, text, { failed: t("previewPdfChangeFailed"), tagged: t("previewPdfTagged") })
						}}
						onCancel={() => {
							editorState.set(null)
						}}
					/>
				</div>
			)}
		</div>
	)
}

// Mounted while a text tool is chosen: choosing it starts the editor (the tools work on its document); the open editor
// and the tool's notices go with it.
export function TextToolPanel({ context }: PdfToolPanelProps) {
	const start = useEffectEvent(() => {
		context.edit(() => Promise.resolve(), undefined, "read")
	})
	const end = useEffectEvent(() => {
		ended++
		editorState.set(null)
		taggedTold = false
		context.notify(null)
	})

	useEffect(() => {
		start()

		return () => {
			end()
		}
	}, [])

	return null
}

export function EditTextOverlay(props: PdfToolOverlayProps) {
	return (
		<TextOverlay
			{...props}
			mode="edit"
		/>
	)
}

export function AddTextOverlay(props: PdfToolOverlayProps) {
	return (
		<TextOverlay
			{...props}
			mode="add"
		/>
	)
}

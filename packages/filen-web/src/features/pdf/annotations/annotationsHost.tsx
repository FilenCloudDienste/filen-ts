import { useEffect, useEffectEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { DownloadIcon, FilePlusIcon, Trash2Icon } from "lucide-react"
import type { PdfAttachmentInfo } from "@filen/office/core/pdfedit/annotations"
import { formatBytes } from "@filen/shared"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DriveFilePickerDialog } from "@/features/drive/components/driveFilePickerDialog"
import { useCommentAuthor } from "@/features/office/components/commentAuthor"
import { applied, placeDrivePicture, placePicture, postComment } from "@/features/pdf/annotations/annotationActions"
import { annotationStoreOf, editingSession, type PdfStampPlacement } from "@/features/pdf/annotations/annotationStore"
import { attachToDocument, downloadAttachmentTold, placeAttachment, removeAttachment } from "@/features/pdf/annotations/attachments"
import { pickFile } from "@/features/pdf/pages/pagesSurface.logic"
import { PdfCommentsPanel } from "@/features/pdf/comments/pdfCommentsPanel"
import type { PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { isStampPicture, STAMP_FILE_ACCEPT } from "@/features/pdf/annotations/stampImage"
import { log } from "@/lib/log"

// What the annotation tools keep beside the pages, mounted once while the editor may be used (the selection tool's
// panel): the store's binding to the editor session, the author's name (asked the first time an annotation or comment
// is made), the Comments panel, the stamp picture's pickers, the file attachment's file chooser, the attachments dialog
// (download, add, remove), and dropping the selection on a press elsewhere.

// Presses there keep the selection.
const KEEPS_SELECTION =
	"[data-annotation], [data-pdf-annotation-popover], [data-comments-pane], [role='menu'], [role='listbox'], [role='dialog']"

export function PdfAnnotationsHost({ context, phone }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const store = annotationStoreOf(context.swap)
	const state = useSyncExternalStore(store.subscribe, store.getState)
	const phase = useSyncExternalStore(context.swap.subscribe, context.swap.getSnapshot)
	const session = phase.kind === "editing" ? phase.session : null
	// No editor will read the threads or the attachments: it did not start, or was poisoned.
	const unreadable = phase.kind === "failed" || phase.kind === "poisoned" || phase.kind === "reopenFailed"
	// Back on the viewer (Discard, or the editor closed): no editor is there or starting (opening Comments or Attachments
	// starts one, leaving this phase in the same call).
	const viewing = phase.kind === "view"
	const author = useCommentAuthor()
	const ask = useEffectEvent(() => author.ask())
	const fileInput = useRef<HTMLInputElement | null>(null)
	const attachInput = useRef<HTMLInputElement | null>(null)

	useEffect(() => {
		store.bind(session)
	}, [store, session])

	// What was open on the editor closes with it, instead of waiting for a read nothing will make.
	useEffect(() => {
		if (!viewing) return

		const open = store.getState()

		if (open.commentsOpen) store.openComments(false)
		if (open.attachmentsOpen) store.openAttachments(false)
	}, [store, viewing])

	useEffect(() => {
		store.setAuthorAsk(() => ask())

		return () => {
			store.setAuthorAsk(null)
			// A picture still being prepared is placed nowhere once the viewer closed.
			store.wantImage(null)
		}
	}, [store])

	useEffect(() => {
		const onDown = (event: PointerEvent): void => {
			const target = event.target instanceof Element ? event.target : null

			if (target?.closest(KEEPS_SELECTION) == null) store.select(null)
		}

		window.addEventListener("pointerdown", onDown, true)

		return () => {
			window.removeEventListener("pointerdown", onDown, true)
		}
	}, [store])

	// Space let go wherever focus is and whatever tool is active by then; or the window losing focus, which sends no key
	// up.
	useEffect(() => {
		const release = (event: KeyboardEvent): void => {
			if (event.code === "Space") store.setHand(false)
		}
		const blur = (): void => {
			store.setHand(false)
		}

		window.addEventListener("keyup", release)
		window.addEventListener("blur", blur)

		return () => {
			window.removeEventListener("keyup", release)
			window.removeEventListener("blur", blur)
		}
	}, [store])

	const wanted = state.imageWanted

	// A place clicked for a picture from this device: the file chooser opens in the commit of that click.
	useLayoutEffect(() => {
		if (wanted?.source === "device") fileInput.current?.click()
	}, [wanted])

	const attachWanted = state.attachWanted

	// A place clicked for a file attachment: the file chooser opens in the commit of that click.
	useLayoutEffect(() => {
		if (attachWanted !== null) attachInput.current?.click()
	}, [attachWanted])

	const pictureFailed = (target: PdfStampPlacement, error: unknown): void => {
		log.warn("pdf", "stamp picture not read", { error })

		// No longer wanted: nothing to tell, and a newer place keeps waiting for its picture.
		if (store.getState().imageWanted !== target) return

		store.wantImage(null)
		toast.error(t("previewPdfAnnotImageFailed"))
	}

	const selected = state.selected
	const composing = state.composing
	const attachmentWords = { failed: t("previewPdfAnnotAttachmentFailed"), missing: t("previewPdfAnnotAttachmentMissing") }
	const attachments = state.attachments
	// A save may replace the engine, whose reads are refused from then on; the next session reads again.
	const saving = phase.kind === "editing" && phase.saving
	const attachmentsFailed = attachments === null && (unreadable || (state.attachmentsStatus === "failed" && !saving))
	// Attachments change only where the file may be edited and the document allows it (the engine refuses otherwise).
	const tools = context.snapshot?.state.tools ?? null
	const canAttach = context.editable && (tools?.content ?? null) === null
	// One written directly in its page can only be downloaded.
	const canRemove = (source: PdfAttachmentInfo["source"]): boolean =>
		context.editable &&
		(source.kind === "document" || source.inline === undefined) &&
		(tools?.[source.kind === "document" ? "content" : "annotate"] ?? null) === null

	return (
		<>
			<PdfCommentsPanel
				threads={state.threads ?? []}
				loaded={state.threads !== null}
				failed={state.threadsStatus === "failed" || (state.threads === null && unreadable)}
				editable={context.editable}
				phone={phone}
				open={state.commentsOpen}
				onClose={() => {
					store.openComments(false)
				}}
				{...(selected === null ? {} : { selected: { page: selected.page, id: selected.id } })}
				onSelect={ref => {
					store.selectRef(ref)
				}}
				onReply={(root, text, name) =>
					applied(context, live => live.dispatch("annotations.reply", { ...root, text, author: name }))
				}
				onEdit={(ref, text) =>
					applied(context, live =>
						store.mayBeTextBox(ref)
							? live.dispatchText("annotations.text", { ...ref, text })
							: live.dispatch("annotations.text", { ...ref, text })
					)
				}
				onDelete={ref => applied(context, live => live.dispatch("annotations.delete", ref))}
				onSetState={(root, value, name) =>
					applied(context, live => live.dispatch("annotations.state", { ...root, state: value, author: name }))
				}
				{...(context.editable
					? {
							onNew: () => {
								context.activate("annotations.note")
							}
						}
					: {})}
				composing={composing !== null}
				onPost={(text, name) => (composing === null ? Promise.resolve(null) : postComment(context, store, composing, text, name))}
				onComposeEnd={() => {
					store.compose(null)
				}}
			/>
			{author.dialog}
			<input
				ref={fileInput}
				type="file"
				hidden
				accept={STAMP_FILE_ACCEPT}
				onChange={event => {
					const file = event.currentTarget.files?.[0]
					const target = store.getState().imageWanted

					event.currentTarget.value = ""

					if (file === undefined || target === null) {
						store.wantImage(null)

						return
					}

					void file
						.arrayBuffer()
						.then(buffer => placePicture(context, store, target, new Uint8Array(buffer), file.name))
						.catch((error: unknown) => {
							pictureFailed(target, error)
						})
				}}
			/>
			<input
				ref={attachInput}
				type="file"
				hidden
				onChange={event => {
					const file = event.currentTarget.files?.[0]
					const target = store.getState().attachWanted

					event.currentTarget.value = ""

					if (file === undefined || target === null) {
						store.wantAttachment(null)

						return
					}

					void placeAttachment(context, store, target, file)
				}}
			/>
			{wanted?.source === "filen" ? (
				<DriveFilePickerDialog
					title={t("previewPdfAnnotImageFromFilen")}
					description={t("previewPdfAnnotImageFromFilenBody")}
					accept={isStampPicture}
					onPick={(item, signal) =>
						placeDrivePicture(context, store, wanted, item, signal).catch((error: unknown) => {
							if (!signal.aborted) pictureFailed(wanted, error)
						})
					}
					onClose={() => {
						store.wantImage(null)
					}}
				/>
			) : null}
			<Dialog
				open={state.attachmentsOpen}
				onOpenChange={open => {
					store.openAttachments(open)
				}}
			>
				<DialogContent data-preview-surface>
					<DialogHeader>
						<DialogTitle>{t("previewPdfAnnotAttachments")}</DialogTitle>
						<DialogDescription>{t("previewPdfAnnotAttachmentsBody")}</DialogDescription>
					</DialogHeader>
					{attachments === null ? (
						<p
							role="status"
							className="text-sm text-muted-foreground"
						>
							{t(attachmentsFailed ? "previewPdfAnnotAttachmentsFailed" : "previewPdfAnnotAttachmentsLoading")}
						</p>
					) : attachments.length === 0 ? (
						<p className="text-sm text-muted-foreground">{t("previewPdfAnnotAttachmentsEmpty")}</p>
					) : (
						<ul className="flex flex-col gap-1">
							{attachments.map(entry => (
								<li
									key={
										entry.source.kind === "document"
											? `d:${entry.source.key}`
											: `a:${String(entry.source.ref.page)}:${String(entry.source.ref.id)}:${String(entry.source.inline)}`
									}
									className="flex items-center gap-2 text-sm"
								>
									<span className="min-w-0 flex-1 truncate">{entry.name}</span>
									{entry.size === null ? null : (
										<span className="shrink-0 text-xs text-muted-foreground">{formatBytes(entry.size)}</span>
									)}
									<TooltipIconButton
										label={t("previewPdfAnnotAttachmentDownload", { name: entry.name })}
										onClick={() => {
											const live = editingSession(context.swap)

											if (live !== null) void downloadAttachmentTold(live, entry.source, attachmentWords)
										}}
									>
										<DownloadIcon />
									</TooltipIconButton>
									{canRemove(entry.source) ? (
										<TooltipIconButton
											label={t("previewPdfAnnotAttachmentRemove", { name: entry.name })}
											onClick={() => {
												removeAttachment(context, entry.source)
											}}
										>
											<Trash2Icon />
										</TooltipIconButton>
									) : null}
								</li>
							))}
						</ul>
					)}
					{canAttach ? (
						<DialogFooter>
							<Button
								variant="outline"
								onClick={() => {
									pickFile("", file => {
										void attachToDocument(context, file)
									})
								}}
							>
								<FilePlusIcon />
								{t("previewPdfAnnotAttachmentAdd")}
							</Button>
						</DialogFooter>
					) : null}
				</DialogContent>
			</Dialog>
		</>
	)
}

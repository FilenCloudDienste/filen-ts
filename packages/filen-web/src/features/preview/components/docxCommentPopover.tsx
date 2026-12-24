import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import type { DocxAuthorGate } from "@/features/preview/components/docxAuthorGate.logic"
import type { DocxObjectControlProps } from "@/features/preview/components/docxFormControls"
import { reviewView, threadAt, type ReviewView } from "@/features/preview/components/docxReview.logic"
import { useInputForm } from "@/features/preview/components/docxEditor.logic"
import { holdCommentAnchor, restoreCommentAnchor } from "@/features/preview/components/docxReviewAnchor.logic"
import { composeDraft, draftWritten, NEW_COMMENT_PROPS, reviewDrafts } from "@/features/preview/components/docxReviewDrafts.logic"
import { CommentField, CommentThreadCard } from "@/features/preview/components/docxReviewLayer"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

export interface DocxCommentPopoverProps extends DocxObjectControlProps {
	withAuthor: DocxAuthorGate
}

// A point of the container (px from its top left), or out of it: what is there was scrolled out of view.
interface Point {
	readonly x: number
	readonly y: number
}

// A thread by its first comment's id, opened by a press at a point.
interface PressedThread extends Point {
	readonly id: string
}

// Where the selection ends on screen: its page's place and the caret box on the pages; the browser's selection
// in the reflowed view.
function selectionPoint(props: DocxCommentPopoverProps): Point | undefined {
	const { editor, container, surface, zoom } = props

	if (container === null) {
		return undefined
	}

	if (surface === "reflow") {
		const selection = window.getSelection()
		const rect = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0).getBoundingClientRect() : undefined

		return rect === undefined || (rect.width === 0 && rect.height === 0) ? undefined : { x: rect.right, y: rect.bottom }
	}

	const end = editor.ends().end
	const page = end === undefined ? null : container.querySelector(`[data-fo-page="${String(end.page)}"]`)

	if (end === undefined || page === null) {
		return undefined
	}

	const rect = page.getBoundingClientRect()

	return { x: rect.left + end.x * zoom, y: rect.top + (end.top + end.height) * zoom }
}

// Whether `event` happened in a dialog opened over the popover (the one asking for the author's name), not in one
// the document itself is shown in.
function inDialogAbove(event: Event, container: HTMLElement | null): boolean {
	const dialog = event.target instanceof Element ? event.target.closest("[data-slot=dialog-content], [data-slot=dialog-overlay]") : null

	return dialog !== null && !dialog.contains(container)
}

function inPopover(event: Event): boolean {
	return event.target instanceof Element && event.target.closest("[data-slot=popover-content]") !== null
}

function withinContainer(offset: number): string {
	return `clamp(0px, ${String(offset)}px, calc(100% - 1px))`
}

function CommentPopover({
	at,
	label,
	container,
	keep,
	onClose,
	children
}: {
	at: Point
	label: string
	container: HTMLElement | null
	// Asked when it would close by itself: true leaves it open for all but Escape pressed in it.
	keep?: () => boolean
	onClose: () => void
	children: ReactNode
}) {
	return (
		<Popover
			open
			onOpenChange={(open, details) => {
				// What was typed stays while a dialog over it is used.
				if (open || inDialogAbove(details.event, container)) {
					return
				}

				if (keep?.() === true && !(details.reason === "escape-key" && inPopover(details.event))) {
					details.cancel()

					return
				}

				onClose()
			}}
		>
			<PopoverTrigger
				aria-hidden="true"
				tabIndex={-1}
				className="pointer-events-none absolute size-px opacity-0"
				// At the container's edge for a point out of view, also once the container got smaller.
				style={{ left: withinContainer(at.x), top: withinContainer(at.y) }}
			/>
			<PopoverContent
				align="start"
				aria-label={label}
				className="max-h-96 w-72 gap-3 overflow-y-auto rounded-2xl p-3 text-xs"
				data-docx-review=""
				{...(keep === undefined ? {} : NEW_COMMENT_PROPS)}
			>
				{children}
			</PopoverContent>
		</Popover>
	)
}

// The thread as the document has it now: a change of a comment alone changes no prop.
function ThreadPopover({
	view,
	pressed,
	container,
	readOnly,
	execute,
	withAuthor,
	onClose
}: Pick<DocxCommentPopoverProps, "container" | "readOnly" | "execute" | "withAuthor"> & {
	view: ReviewView
	pressed: PressedThread
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const threads = useSyncExternalStore(
		listener => view.comments.subscribe(listener),
		() => view.comments.threads()
	)
	const authors = useSyncExternalStore(view.subscribe, view.authors)
	const thread = threads.find(candidate => candidate.id === pressed.id)

	if (thread === undefined) {
		return null
	}

	return (
		<CommentPopover
			at={pressed}
			label={t("previewDocxCommentThread", { author: thread.comment.author ?? t("previewDocxUnknownAuthor") })}
			container={container}
			onClose={onClose}
		>
			<CommentThreadCard
				thread={thread}
				authors={authors}
				readOnly={readOnly}
				expanded
				execute={execute}
				withAuthor={withAuthor}
			/>
		</CommentPopover>
	)
}

// A comment thread in a popover at its anchor, where the margin has no room for balloons (narrow windows, Mobile
// view): a press on a comment marker (a tap on commented text in Mobile view) opens its thread, and a new comment
// is composed here at the selection. Shown or not, it holds what a new comment is for, being there on either surface.
export function DocxCommentPopover(props: DocxCommentPopoverProps) {
	const { editor, container, surface, readOnly, execute, withAuthor, press, onPressDone, inputRequest, onInputDone } = props
	const { t } = useTranslation("preview")
	const view = reviewView(editor)
	const drafts = reviewDrafts(editor)
	const [pressed, setPressed] = useState<PressedThread | null>(null)
	const [taken, setTaken] = useState<DocxObjectPress | null>(null)
	// Balloons beside the pages take presses and new comments themselves.
	const aside = useSyncExternalStore(view.subscribe, view.aside)
	const taking = surface === "reflow" || !aside
	const at = (clientX: number, clientY: number): Point => {
		const rect = container?.getBoundingClientRect()

		return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) }
	}

	const gone = useSyncExternalStore(
		listener => view.comments.subscribe(listener),
		() => pressed !== null && view.comments.threadOf(pressed.id) !== pressed.id
	)

	// The text and the draft of a new comment, wherever it is composed: held from the request on, before the caret can
	// move or an edit be made, until it is done with.
	const addingNonce = inputRequest?.type === "comment.add" ? inputRequest.nonce : null
	// A comment with text in it stays as it does in the margin, until it is posted, dropped by its own controls or
	// another new comment is started.
	const written = (): boolean => addingNonce !== null && draftWritten(drafts, composeDraft(addingNonce))

	// Taken while rendering, told done after.
	if (press !== null && taking && taken !== press) {
		// Threads the markup hides open none.
		const id = press.hit.part ?? threadAt(view.comments, press.hit.story, press.hit.pos, view.filter())
		const thread = id === undefined ? undefined : view.shownThread(id)

		setTaken(press)

		if (thread !== undefined) {
			const point = at(press.clientX, press.clientY)

			// Not over a comment being written, nor after it.
			setPressed(previous => (written() ? previous : { id: thread, ...point }))
		}
	} else if (gone) {
		// Forgotten with its thread: undoing the deletion opens nothing.
		setPressed(null)
	}

	useEffect(() => {
		if (taken !== null) {
			onPressDone()
		}
	}, [taken, onPressDone])

	useLayoutEffect(() => {
		if (addingNonce === null) {
			return
		}

		const release = holdCommentAnchor(editor)

		return () => {
			release()
			drafts.delete(composeDraft(addingNonce))
		}
	}, [editor, drafts, addingNonce])

	// A new comment is composed here at the selection, the request held while it is.
	const composing = useInputForm<Point>(
		inputRequest,
		request => request.type === "comment.add" && taking,
		request => {
			// One already composed in the margin is kept wherever the caret is now.
			if ((readOnly || !editor.canExecute("comment.add")) && !drafts.has(composeDraft(request.nonce))) {
				return null
			}

			const rect = container?.getBoundingClientRect()
			const point = selectionPoint(props) ?? { x: (rect?.left ?? 0) + (rect?.width ?? 0) / 2, y: (rect?.top ?? 0) + 48 }

			return at(point.x, point.y)
		}
	)
	const composingNonce = composing.request?.nonce ?? null

	useEffect(() => {
		// Asked where no comment can be added: done at once.
		if (composingNonce !== null && composing.form === null) {
			onInputDone(composingNonce)
		}
	}, [composingNonce, composing.form, onInputDone])

	if (composing.form !== null) {
		const close = (): void => {
			if (composingNonce !== null) {
				onInputDone(composingNonce)
			}
		}

		return (
			<CommentPopover
				at={composing.form}
				label={t("previewDocxCommentPlaceholder")}
				container={container}
				keep={written}
				onClose={close}
			>
				<CommentField
					// A field for each new comment: what was typed for the one before is not for this selection.
					key={composingNonce}
					initial=""
					placeholder={t("previewDocxCommentPlaceholder")}
					submitLabel={t("previewDocxCommentPost")}
					autoFocus
					// Typed in the margin while it had room, or here before it has again.
					drafts={drafts}
					draftKey={composeDraft(composingNonce ?? 0)}
					onCancel={close}
					// The field stays (with what was typed) until there is a name to comment with.
					onSubmit={text => {
						withAuthor(() => {
							// No comment can be added any more: the field stays, with what was typed.
							if (readOnly || !restoreCommentAnchor(editor)) {
								return
							}

							close()
							execute({ type: "comment.add", text })
						})
					}}
				/>
			</CommentPopover>
		)
	}

	if (pressed === null) {
		return null
	}

	return (
		<ThreadPopover
			// Another thread gets a popover of its own: the press opening it dismisses only the one before.
			key={pressed.id}
			view={view}
			pressed={pressed}
			container={container}
			readOnly={readOnly}
			execute={execute}
			withAuthor={withAuthor}
			onClose={() => {
				setPressed(previous => (previous?.id === pressed.id ? null : previous))
			}}
		/>
	)
}

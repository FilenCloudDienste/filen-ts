import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { outlineEditBody, outlineLines, type SlideRef } from "@filen/office/core/presentation"
import { PresentationCallError, type CommandResult, type OutlinePlaceholder, type OutlineSlideText } from "@filen/office/dom/presentation"
import type { PresentationDocument, PresentationStore } from "@filen/office/react/presentation"
import type { PresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { OUTLINE_MARK, outlineFieldLines, outlineFieldText, outlineIndent } from "@/features/presentation/lib/outlineView"
import type { TextDraft } from "@/features/presentation/lib/textDrafts"
import { cn } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"

// The Outline view: every slide's title and body text as one outline beside the slide, as PowerPoint's and Impress's.
// A field per title and body placeholder, a line per paragraph; in a body, Tab and Shift+Tab change the levels of the
// lines selected, and Shift+Enter breaks a line inside its paragraph. A field's edit goes in as one step when it is
// left (Enter in a title goes on to the body), the view closes, or a save, an undo or a redo starts. Focusing a slide's
// text shows that slide. The slides' text is read once as the view opens and again after each change, only the slides
// changed since being read anew; a change while a read runs aborts it for the next. A slide that cannot be read has no
// place in it.

// The slides' outline as last read, by deck index, kept with the revisions it was read at; "failed" when no read has
// answered and the last one failed.
function useOutlineText(deck: PresentationDocument, store: PresentationStore): readonly OutlineSlideText[] | "failed" | undefined {
	const session = deck.session
	const revision = deck.revision
	const [slides, setSlides] = useState<readonly OutlineSlideText[] | "failed" | undefined>(undefined)
	// Each slide's full answer (an `unchanged` answer reuses it).
	const held = useRef(new Map<SlideRef, OutlineSlideText>())

	useEffect(() => {
		if (session === undefined) return undefined

		let live = true
		const known = new Map<SlideRef, number>()

		for (const [ref, slide] of held.current) known.set(ref, slide.revision)

		const call = session.outlineText(known)

		call.then(
			answer => {
				if (!live) return

				const next = new Map<SlideRef, OutlineSlideText>()
				const out: OutlineSlideText[] = []

				for (const slide of answer) {
					const full = slide.unchanged === true ? held.current.get(slide.ref) : slide

					if (full === undefined || full.unreadable === true) continue

					const placed = full.index === slide.index ? full : { ...full, index: slide.index }

					next.set(slide.ref, placed)
					out.push(placed)
				}

				held.current = next
				setSlides(out)
			},
			(error: unknown) => {
				if (!live || (error instanceof PresentationCallError && (error.reason === "aborted" || error.reason === "closed"))) return

				log.warn("presentation", "the outline's text could not be read", { error })
				// What was read stays shown; the next change reads again.
				setSlides(previous => previous ?? "failed")
			}
		)

		return () => {
			live = false
			store.abortCall(call)
		}
	}, [session, revision, store])

	return slides
}

export function PresentationOutline({
	deck,
	editor,
	current,
	phone
}: {
	deck: PresentationDocument
	editor: PresentationEditor
	current: number
	phone: boolean
}) {
	const { t } = useTranslation("preview")
	const slides = useOutlineText(deck, editor.store)
	const hidden = new Set(deck.slides.filter(slide => slide.hidden).map(slide => slide.ref))

	return (
		<div
			data-office-pane
			data-preview-surface
			data-fo-outline-view
			className={cn(
				"min-h-0 shrink-0 overflow-y-auto bg-background",
				phone ? "w-full flex-1" : "h-full w-[22rem] border-r border-border"
			)}
		>
			{slides === undefined || slides === "failed" ? (
				<p className="p-4 text-sm text-muted-foreground">
					{t(slides === undefined ? "previewPptxOutlineLoading" : "previewPptxOutlineFailed")}
				</p>
			) : (
				<ol
					aria-label={t("previewPptxOutlineLabel")}
					className="flex flex-col py-2"
				>
					{slides.map(slide => (
						<OutlineSlide
							key={slide.ref}
							slide={slide}
							count={deck.slides.length}
							hidden={hidden.has(slide.ref)}
							current={slide.index === current}
							editor={editor}
						/>
					))}
				</ol>
			)}
		</div>
	)
}

function OutlineSlide({
	slide,
	count,
	hidden,
	current,
	editor
}: {
	slide: OutlineSlideText
	count: number
	hidden: boolean
	current: boolean
	editor: PresentationEditor
}) {
	const { t } = useTranslation("preview")
	const number = slide.index + 1
	const show = (): void => {
		if (!current) editor.go(slide.index)
	}
	const titleText = slide.title === undefined ? "" : outlineFieldText(outlineLines(slide.title.body), false)
	const bodyText = slide.body === undefined ? "" : outlineFieldText(outlineLines(slide.body.body), true)

	return (
		<li
			data-fo-outline-slide={slide.index}
			aria-current={current ? "true" : undefined}
			className={cn(
				"flex gap-2 border-l-2 py-1.5 pr-3 pl-1 [contain-intrinsic-size:auto_3.5rem] [content-visibility:auto]",
				current ? "border-primary bg-muted/60" : "border-transparent"
			)}
		>
			<button
				type="button"
				className={cn(
					"mt-1 w-7 shrink-0 self-start text-right text-xs text-muted-foreground tabular-nums",
					hidden ? "line-through opacity-60" : undefined
				)}
				aria-label={t(hidden ? "previewPptxSlideHiddenLabel" : "previewPptxSlideLabel", { current: number, total: count })}
				onClick={show}
			>
				{number}
			</button>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				{slide.title === undefined ? (
					<p className="px-1 py-0.5 text-sm text-muted-foreground italic">{t("previewPptxOutlineNoTitle")}</p>
				) : (
					<OutlineField
						key={slide.title.id}
						kind="title"
						value={titleText}
						placeholder={slide.title}
						slide={slide.ref}
						label={t("previewPptxOutlineTitleLabel", { slide: number })}
						editor={editor}
						onFocus={show}
					/>
				)}
				{slide.body === undefined ? null : (
					<OutlineField
						key={slide.body.id}
						kind="body"
						value={bodyText}
						placeholder={slide.body}
						slide={slide.ref}
						label={t("previewPptxOutlineBodyLabel", { slide: number })}
						editor={editor}
						onFocus={show}
					/>
				)}
			</div>
		</li>
	)
}

// Enter in a title goes on to the slide's body, else to the next slide's title.
function focusAfterTitle(field: HTMLTextAreaElement): void {
	const row = field.closest("[data-fo-outline-slide]")
	const next =
		row?.querySelector<HTMLTextAreaElement>("textarea[data-fo-outline-field='body']") ??
		row?.nextElementSibling?.querySelector<HTMLTextAreaElement>("textarea[data-fo-outline-field='title']") ??
		null

	next?.focus()
}

function OutlineField({
	kind,
	value,
	placeholder,
	slide,
	label,
	editor,
	onFocus
}: {
	kind: "title" | "body"
	value: string
	placeholder: OutlinePlaceholder
	slide: SlideRef
	label: string
	editor: PresentationEditor
	onFocus: () => void
}) {
	const levels = kind === "body"
	const readOnly = !editor.editable || placeholder.locked
	const field = useRef<HTMLTextAreaElement>(null)
	// The text last sent or read: what the field holds with nothing typed since.
	const committed = useRef(value)
	const draft = useRef<TextDraft | undefined>(undefined)
	// Commands with this field's text that have not answered yet, and the last one's answer.
	const sending = useRef(0)
	const sent = useRef<Promise<CommandResult> | undefined>(undefined)
	// The text of the last reading.
	const read = useRef(value)
	// Text typed since, and text on its way, is unsaved.
	const report = (text: string): void => {
		draft.current?.setPending(sending.current > 0 || text !== committed.current)
	}
	// Sends the field's text when it changed; the command's answer, or undefined when nothing was sent.
	const commit = (text: string): Promise<CommandResult> | undefined => {
		if (readOnly) return undefined
		if (text === committed.current) {
			report(text)

			return undefined
		}

		// Back at the text last read while the deck was sent another since: the text read goes in again.
		const body =
			outlineEditBody(placeholder.body, outlineFieldLines(text, levels), { levels }) ??
			(committed.current === value ? undefined : (placeholder.body ?? { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }))

		committed.current = text

		if (body === undefined) {
			report(text)

			return undefined
		}

		sending.current++

		// Refused or not: a refusal is told, and the text is not sent again.
		sent.current = editor.command({ family: "text", kind: "setText", target: { slide, id: placeholder.id }, body }).then(answer => {
			sending.current--
			report(field.current?.value ?? committed.current)

			return answer
		})

		return sent.current
	}
	const latest = useLatestRef({ commit, drafts: editor.drafts })

	// A text read anew (an edit elsewhere, an undo, this field's own edit back) replaces the field's unless it is
	// focused with text typed since. A text read anew may be the same as before (an undo of this field's text before
	// that was read back), so each reading of the placeholder counts.
	useEffect(() => {
		const element = field.current
		const same = read.current === value

		read.current = value

		// Read before this field's text on its way went in: the reading after it follows.
		if (same && sending.current > 0) return

		if (element !== null && element.value !== value && (element.value === committed.current || element !== document.activeElement)) {
			element.value = value
		}

		committed.current = value
		draft.current?.setPending(sending.current > 0 || (element !== null && element.value !== value))
	}, [value, placeholder])

	// Text typed and not yet sent goes in before a save, and as the field leaves (no blur when a focused element is
	// removed).
	useEffect(() => {
		const element = field.current

		if (element === null) return undefined

		const flush = (): Promise<CommandResult> | undefined => latest.current.commit(element.value)
		const held = latest.current.drafts.hold(flush)

		draft.current = held

		return () => {
			draft.current = undefined

			// Unsaved until its command answers.
			void (flush() ?? sent.current ?? Promise.resolve()).then(held.release)
		}
	}, [latest])
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		// An input method's keys (its confirming Enter, Tab between candidates) are its own.
		if (isImeKeydown(event.nativeEvent) || readOnly || event.altKey || event.ctrlKey || event.metaKey) return

		const field = event.currentTarget

		if (event.key === "Enter" && event.shiftKey) {
			event.preventDefault()
			field.setRangeText(OUTLINE_MARK, field.selectionStart, field.selectionEnd, "end")
			report(field.value)

			return
		}

		if (event.key === "Enter" && kind === "title") {
			event.preventDefault()
			focusAfterTitle(field)

			return
		}

		if (event.key === "Tab" && levels) {
			const indented = outlineIndent(field.value, field.selectionStart, field.selectionEnd, event.shiftKey ? -1 : 1)

			// Tab leaves a field it changes nothing in (a line at the deepest level, Shift+Tab at the top).
			if (indented === undefined) return

			event.preventDefault()
			field.value = indented.value
			field.setSelectionRange(indented.start, indented.end)
			report(field.value)
		}
	}

	return (
		<textarea
			ref={field}
			data-fo-outline-field={kind}
			aria-label={label}
			defaultValue={value}
			readOnly={readOnly}
			rows={Math.max(1, value.split("\n").length)}
			spellCheck
			className={cn(
				"field-sizing-content w-full resize-none rounded-sm border-0 bg-transparent px-1 py-0.5 leading-5 [tab-size:1.5rem] outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
				kind === "title" ? "text-sm font-semibold" : "text-sm text-foreground/90"
			)}
			onFocus={onFocus}
			// Not onChange: React skips it when the text is back at what it last saw, and it sees none of the keys' changes.
			onInput={event => {
				report(event.currentTarget.value)
			}}
			onBlur={event => {
				void commit(event.currentTarget.value)
			}}
			onKeyDown={onKeyDown}
		/>
	)
}

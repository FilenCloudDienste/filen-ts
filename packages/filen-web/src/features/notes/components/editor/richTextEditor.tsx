import "quill/dist/quill.snow.css"

import { useEffect, useRef, useState, type Dispatch, type RefObject, type ReactNode, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import Quill, { Range } from "quill"
import {
	BoldIcon,
	ItalicIcon,
	UnderlineIcon,
	HeadingIcon,
	CodeIcon,
	QuoteIcon,
	ListIcon,
	ListOrderedIcon,
	ListChecksIcon,
	LinkIcon,
	UnlinkIcon
} from "lucide-react"
import { typedRichTextLinkUrl } from "@filen/shared/linkPolicy"
import { formatQuillLink, RICH_TEXT_QUILL_FORMATS } from "@filen/shared/dom"
import type { NoteEditorController } from "@/features/notes/hooks/useNoteEditor"
import { useLatestRef } from "@/lib/useLatestRef"
import { SelectionTransformRoot } from "@/features/assistant/transform/selectionTransform"
import { quillTransformHost } from "@/features/notes/components/editor/richTextTransformHost"
import { usePublishNoteDocument } from "@/features/notes/hooks/usePublishNoteDocument"
import type { Note } from "@filen/sdk-rs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
	EMPTY_RICH_FORMATS,
	reflectRichFormats,
	shouldPropagateRichChange,
	seedRichEditor,
	applyRichReadOnly,
	serializeRichEditor,
	sameRichFormats,
	cycleHeaderValue,
	nextListValue,
	nextToggleValue,
	type RichActiveFormats
} from "@/features/notes/components/editor/richTextEditor.logic"

// Reflect the live selection's formats into React state (mobile's postFormatUpdates, sans the bridge).
// Keeps the last non-null range for toolbar actions that fire after the editor loses focus (the link
// popover), and — like mobile — does NOT clear the toolbar when there is no selection (returns early),
// so a blur does not flicker every active mark off. Keeps the previous object when nothing changed so
// plain typing does not re-render the toolbar on every keystroke.
function pullFormats(quill: Quill, lastRange: RefObject<Range | null>, setFormats: Dispatch<SetStateAction<RichActiveFormats>>): void {
	const range = quill.getSelection()

	if (!range) {
		return
	}

	lastRange.current = range

	const next = reflectRichFormats(quill.getFormat(range))

	setFormats(prev => (sameRichFormats(prev, next) ? prev : next))
}

// Links the selection, or changes the link the caret is in. Any other caret has no text to format, so the address
// itself is inserted there: linked, or as plain text in a code block, which holds no links. Quill also reports a link
// for the caret right behind it, where an added link leaves the caret, so the character after the caret decides.
function applyLink(quill: Quill, href: string): void {
	const range = quill.getSelection(true)
	const formats = quill.getFormat(range)
	const link = formats["link"]

	if (range.length > 0 || (typeof link === "string" && quill.getFormat(range.index, 1)["link"] === link)) {
		formatQuillLink(quill, href)

		return
	}

	quill.insertText(range.index, href, formats["code-block"] ? {} : { link: href }, "user")
	// Quill keeps the caret in front of an insertion made at it.
	quill.setSelection(range.index + href.length, 0, "silent")
}

// A single toolbar control: an icon button reflecting active state, with a tooltip carrying its label.
// onMouseDown is prevented so clicking it never blurs the editor and drops the selection the format
// applies to (the standard custom-toolbar technique). No destructuring defaults: the React Compiler
// bails on a props pattern that carries one.
function ToolbarButton({
	label,
	active,
	disabled,
	onPress,
	children
}: {
	label: string
	active?: boolean
	disabled?: boolean
	onPress: () => void
	children: ReactNode
}) {
	const pressed = active === true

	return (
		<TooltipIconButton
			label={label}
			variant={pressed ? "secondary" : "ghost"}
			disabled={disabled === true}
			pressed={pressed}
			onMouseDown={event => {
				event.preventDefault()
			}}
			onClick={onPress}
		>
			{children}
		</TooltipIconButton>
	)
}

// Quill rich-text editor (mobile parity — sanitized, XSS-safe), driving the Quill
// instance directly (no WebView bridge). A custom React toolbar calls quill.format(...) and reflects
// active formats from the selection. The CALLER keys this on controller.remountKey so the seed freezes
// at mount and only a real reseed remounts it (the EDITOR INVARIANT).
export function RichTextEditor({ note, controller }: { note: Note; controller: NoteEditorController }) {
	const { t } = useTranslation("notes")
	const editorRef = useRef<HTMLDivElement | null>(null)
	const quillRef = useRef<Quill | null>(null)
	// The mount-frozen seed + placeholder + initial read-only, read once in the mount effect so it never
	// depends on a re-rendered prop (re-pasting the seed would revert typed text — richText/dom.tsx:333).
	const seedRef = useRef(controller.seed)
	const readOnlyRef = useRef(controller.readOnly)
	// The outbox enqueue callback, held in a ref so the text-change listener always calls the freshest
	// identity without re-subscribing (mount-once listener).
	const onChangeRef = useLatestRef(controller.onChange)
	// Last non-null selection, for toolbar actions that run after a focus shift (the link popover).
	const lastRangeRef = useRef<Range | null>(null)
	const [formats, setFormats] = useState<RichActiveFormats>(EMPTY_RICH_FORMATS)
	const [linkOpen, setLinkOpen] = useState(false)
	const [linkUrl, setLinkUrl] = useState("")
	const linkHref = typedRichTextLinkUrl(linkUrl)
	const linkInvalid = linkHref === null && linkUrl.trim() !== ""
	// The assistant's selection transform: its host follows the Quill instance (attached at construction).
	const [transform] = useState(quillTransformHost)

	usePublishNoteDocument(note, transform.host)

	// Re-apply read-only when the prop flips (the editor only mounts writable today, but
	// this keeps a mid-session flip from ever accepting edits that would wedge sync).
	useEffect(() => {
		const quill = quillRef.current

		if (quill) {
			applyRichReadOnly(quill, controller.readOnly)
		}
	}, [controller.readOnly])

	// Mount-once construction + seed. Guarded so neither React's dev double-invoke nor a `t` change
	// (placeholder only) ever builds a second Quill into the same node — reseeding is the remount key's job.
	useEffect(() => {
		const el = editorRef.current

		if (!el || quillRef.current) {
			return
		}

		// Only the formats the sanitizer keeps, so what the editor shows is what the note keeps. `image` is not
		// registered, so the default uploader inserts nothing for pasted or dropped image files.
		const quill = new Quill(el, {
			formats: [...RICH_TEXT_QUILL_FORMATS],
			modules: {
				toolbar: false
			},
			placeholder: t("noteRichPlaceholder"),
			theme: "snow",
			readOnly: readOnlyRef.current
		})

		quillRef.current = quill
		transform.attach(quill)

		// Propagate only Quill-source "user" edits (typing/paste/dictation/autocomplete). The
		// silent seed paste below never reaches onChange.
		quill.on("text-change", (_delta, _oldContent, source) => {
			pullFormats(quill, lastRangeRef, setFormats)

			if (shouldPropagateRichChange(source)) {
				onChangeRef.current(serializeRichEditor(quill.root))
			}
		})

		quill.on("selection-change", () => {
			pullFormats(quill, lastRangeRef, setFormats)
		})

		// Sanitize-before-seed, pasted "silent" so it never propagates (richText/dom.tsx). Never focus a
		// read-only editor — web does not autofocus at all, so there is no caret placement to guard.
		seedRichEditor(quill, seedRef.current)
		// Quill records silent changes for undo too, so undoing the seed would empty the note and save that.
		quill.history.clear()
	}, [t, onChangeRef, transform])

	// Restore the editor selection (lost to a focus shift for the popover), run the format, reflect it.
	function runFormat(action: (quill: Quill) => void): void {
		const quill = quillRef.current

		if (!quill) {
			return
		}

		const range = quill.getSelection() ?? lastRangeRef.current

		if (range) {
			quill.setSelection(range, "silent")
		}

		action(quill)
		pullFormats(quill, lastRangeRef, setFormats)
	}

	function submitLink(): void {
		if (linkInvalid) {
			return
		}

		setLinkOpen(false)
		setLinkUrl("")

		if (linkHref === null) {
			return
		}

		runFormat(quill => {
			applyLink(quill, linkHref)
		})
	}

	return (
		<div className="notes-rich-editor flex min-h-0 flex-1 flex-col">
			<div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border/50 px-3 py-1.5">
				<ToolbarButton
					label={t("noteRichBold")}
					active={formats.bold}
					onPress={() => {
						runFormat(quill => quill.format("bold", nextToggleValue(formats.bold), "user"))
					}}
				>
					<BoldIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichItalic")}
					active={formats.italic}
					onPress={() => {
						runFormat(quill => quill.format("italic", nextToggleValue(formats.italic), "user"))
					}}
				>
					<ItalicIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichUnderline")}
					active={formats.underline}
					onPress={() => {
						runFormat(quill => quill.format("underline", nextToggleValue(formats.underline), "user"))
					}}
				>
					<UnderlineIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichHeading")}
					active={formats.header !== null}
					onPress={() => {
						runFormat(quill => quill.format("header", cycleHeaderValue(formats.header), "user"))
					}}
				>
					<HeadingIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichCode")}
					active={formats.codeBlock}
					onPress={() => {
						runFormat(quill => quill.format("code-block", nextToggleValue(formats.codeBlock), "user"))
					}}
				>
					<CodeIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichQuote")}
					active={formats.blockquote}
					onPress={() => {
						runFormat(quill => quill.format("blockquote", nextToggleValue(formats.blockquote), "user"))
					}}
				>
					<QuoteIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichOrderedList")}
					active={formats.list === "ordered"}
					onPress={() => {
						runFormat(quill => quill.format("list", nextListValue(formats.list, "ordered"), "user"))
					}}
				>
					<ListOrderedIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichBulletList")}
					active={formats.list === "bullet"}
					onPress={() => {
						runFormat(quill => quill.format("list", nextListValue(formats.list, "bullet"), "user"))
					}}
				>
					<ListIcon />
				</ToolbarButton>
				<ToolbarButton
					label={t("noteRichCheckList")}
					active={formats.list === "checked" || formats.list === "unchecked"}
					onPress={() => {
						runFormat(quill => quill.format("list", nextListValue(formats.list, "checklist"), "user"))
					}}
				>
					<ListChecksIcon />
				</ToolbarButton>
				<Popover
					open={linkOpen}
					onOpenChange={setLinkOpen}
				>
					<Tooltip>
						<TooltipTrigger
							render={
								<PopoverTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("noteRichLink")}
											onMouseDown={() => {
												// Keep the selection the link will apply to; the popover input is about to take focus.
												const quill = quillRef.current
												const range = quill?.getSelection()

												if (range) {
													lastRangeRef.current = range
												}
											}}
										>
											<LinkIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("noteRichLink")}</TooltipContent>
					</Tooltip>
					<PopoverContent className="w-72 p-2">
						<form
							className="flex items-center gap-2"
							onSubmit={event => {
								event.preventDefault()
								submitLink()
							}}
						>
							<Input
								type="text"
								inputMode="url"
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								value={linkUrl}
								autoFocus
								aria-invalid={linkInvalid}
								aria-label={t("noteRichLinkUrl")}
								placeholder={t("noteRichLinkUrl")}
								onChange={event => {
									setLinkUrl(event.target.value)
								}}
							/>
							<Button
								type="submit"
								size="sm"
							>
								{t("noteRichLinkAdd")}
							</Button>
						</form>
					</PopoverContent>
				</Popover>
				<ToolbarButton
					label={t("noteRichUnlink")}
					disabled={formats.link === null}
					onPress={() => {
						runFormat(quill => {
							formatQuillLink(quill, false)
						})
					}}
				>
					<UnlinkIcon />
				</ToolbarButton>
			</div>
			<SelectionTransformRoot
				host={transform.host}
				readOnly={controller.readOnly}
				className="min-h-0 flex-1 scrollbar-gutter-stable overflow-auto"
			>
				<div ref={editorRef} />
			</SelectionTransformRoot>
		</div>
	)
}

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { ImageIcon, ImagePlusIcon, XIcon } from "lucide-react"
import { cn } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import type { DeckOp, ShapeRef, SmartArtOp } from "@filen/office/core/presentation"
import type { CommandResult } from "@filen/office/dom/presentation"
import type { SmartArtInfo, SmartArtNodeInfo } from "@filen/office/core/smartart"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"
import {
	addNodeOp,
	newNodeId,
	nodeMoves,
	runSmartArtOp,
	smartArtPane,
	useSmartArtDiagram,
	useSmartArtPicture,
	type SmartArtPicturePlaceholder
} from "@/features/presentation/components/ribbon/insertSmartArt"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"

// The SmartArt text pane beside the slide: the selected diagram's nodes as an outline (indented by level), one field
// per node. Text is sent as one setNodeText when a field is left or typing pauses, never per key; Enter adds a node
// after (splitting the text at the caret), Tab and Shift+Tab demote and promote, Alt+Shift+Up/Down move, Backspace in
// an empty node removes it. The pane and the SmartArt Design tab share one small store (smartArtPane): whether the
// pane is open, the diagram's outline as the worker last answered it (asked again for each new render of the slide,
// never polled), the node chosen here (the Design tab's commands act on it), and the text typed but not sent yet,
// which a Design command sends first in the same undo step. The store lives beside the ribbon's group files
// (ribbon/insertSmartArt.tsx), which import nothing from here.

// Slide px per EMU (96 dpi).
const EMU_PER_PX = 9525

// Typing that pauses this long is sent.
const IDLE_MS = 700
// Indent per level, and the deepest level indented further (phone widths keep room for the text).
const INDENT_PX = 14
const MAX_INDENT_LEVELS = 6

// ---- the pane ----------------------------------------------------------------------------------------------------

const EMPTY_NODE: SmartArtNodeInfo = { id: "", level: 1, type: "node", text: "" }

interface FieldProps {
	readonly editor: PresentationRibbonEditor
	readonly target: ShapeRef
	readonly info: SmartArtInfo
	readonly index: number
	readonly keysId: string
	readonly register: (id: string, field: HTMLTextAreaElement | null) => void
	readonly onEscape: () => void
	// The node's picture placeholder, when the layout has one for it, and what picks a picture for it.
	readonly picture: SmartArtPicturePlaceholder | undefined
	readonly onPicture: (placeholder: SmartArtPicturePlaceholder) => void
}

function NodeField({ editor, target, info, index, keysId, register, onEscape, picture, onPicture }: FieldProps) {
	const { t } = useTranslation("preview")
	const node = info.nodes[index] ?? EMPTY_NODE
	const [value, setValue] = useState(node.text)
	const [seen, setSeen] = useState(node.text)
	const [focused, setFocused] = useState(false)
	// The text last sent for this node (a later answer shows it).
	const sentRef = useRef(node.text)
	const valueRef = useRef(node.text)
	const idleRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	// What was sent before the Design tab took this field's unsent text (restored when its command is refused).
	const tookFromRef = useRef(node.text)
	// Commands carrying this field's text that have not answered yet: an outline arriving meanwhile may be older than
	// them, so it is never taken as the node's text.
	const unresolvedRef = useRef(0)
	// The focus as of the last focus or blur (read when a command answers, after the render that set `focused`).
	const focusedRef = useRef(false)

	// A new answer shows the node's text, unless it is being typed in.
	if (seen !== node.text) {
		setSeen(node.text)

		if (!focused) setValue(node.text)
	}

	// A field holding nothing unsent takes a text it did not send (an undo while it keeps the focus, or another edit of
	// the node) as both shown and sent; typing not sent yet, and text sent in a command not answered yet, is kept.
	const text = node.text

	useEffect(() => {
		if (unresolvedRef.current > 0 || valueRef.current !== sentRef.current || text === sentRef.current) return

		sentRef.current = text
		valueRef.current = text
		setValue(text)
	}, [text])

	const pending = (): Extract<SmartArtOp, { readonly kind: "setNodeText" }> | undefined => {
		const text = valueRef.current

		if (text === sentRef.current) return undefined

		sentRef.current = text

		return { family: "smartart", kind: "setNodeText", target, node: node.id, text }
	}
	const stopIdle = (): void => {
		if (idleRef.current !== undefined) clearTimeout(idleRef.current)

		idleRef.current = undefined
	}
	// A command counted in unresolvedRef answered: true when it applied (a failed one counts as refused).
	const answered = (command: Promise<CommandResult>): Promise<boolean> =>
		command
			.then(
				result => result.ok,
				() => false
			)
			.finally(() => {
				unresolvedRef.current -= 1
			})
	const send = (): void => {
		stopIdle()

		const op = pending()

		if (op === undefined) return

		unresolvedRef.current += 1
		void answered(editor.command(op)).then(ok => {
			// Refused (the shell says why): the field shows the node's text again.
			if (!ok && valueRef.current === op.text) {
				sentRef.current = node.text
				valueRef.current = node.text
				setValue(node.text)
			}
		})
	}
	// A refused command that carried `held` (what the field held when it went): the field shows `shown` again and
	// counts `sent` as sent, so a later send retries the rest; typing since then is kept as it is. A field left while
	// the command was out (its blur found nothing unsent) sends it at once, as that blur would have.
	const restore = (held: string, shown: string, sent: string): void => {
		if (valueRef.current !== held) return

		sentRef.current = sent
		valueRef.current = shown
		setValue(shown)

		if (!focusedRef.current) send()
	}
	// Ops from a key: the unsent text first, in the same undo step. `shown` and `sent` are the field's text and sent
	// text before the key (restored when the command is refused).
	const run = (
		op: SmartArtOp | undefined,
		focus: { readonly node: string; readonly caret: number | "end" } | undefined,
		shown: string = valueRef.current,
		sent: string = sentRef.current
	): void => {
		stopIdle()

		if (op === undefined) return

		const held = valueRef.current
		const draft = pending()
		const ops: DeckOp = draft === undefined ? op : { family: "batch", kind: "batch", ops: [draft, op] }

		unresolvedRef.current += 1
		void answered(editor.command(ops)).then(ok => {
			if (!ok) {
				restore(held, shown, sent)

				return
			}

			if (focus !== undefined) smartArtPane.focusNode(focus.node, focus.caret)
		})
	}

	// Unmounted while focused with typed text unsent (the selection moved on): it is sent.
	useEffect(() => {
		const id = node.id

		return () => {
			smartArtPane.releaseDraft(id, true)
		}
	}, [node.id])

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		// An input method's keys (its confirming Enter, Tab between candidates, Escape) are its own.
		if (isImeKeydown(event.nativeEvent)) return

		const field = event.currentTarget
		const moves = nodeMoves(info.nodes, index)
		const caret = field.selectionStart

		if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			const whole = field.value
			const before = whole.slice(0, field.selectionStart)
			const after = whole.slice(field.selectionEnd)
			const id = newNodeId()
			const op = addNodeOp(target, info, index, "after", id, after)

			if (op === undefined) return

			valueRef.current = before
			setValue(before)
			run(op, { node: id, caret: 0 }, whole)

			return
		}

		if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			if (event.shiftKey ? moves.promote : moves.demote)
				run({ family: "smartart", kind: event.shiftKey ? "promote" : "demote", target, node: node.id }, { node: node.id, caret })

			return
		}

		if (event.key === "Backspace" && field.value === "" && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			const previous = info.nodes[index - 1]
			const next = info.nodes[index + 1]
			const sent = sentRef.current

			// The node goes: its emptied text is never sent.
			sentRef.current = ""
			run(
				{ family: "smartart", kind: "removeNode", target, node: node.id },
				previous !== undefined ? { node: previous.id, caret: "end" } : next !== undefined ? { node: next.id, caret: 0 } : undefined,
				"",
				sent
			)

			return
		}

		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			const up = event.key === "ArrowUp"

			if (up ? moves.up : moves.down)
				run(
					{ family: "smartart", kind: "moveNode", target, node: node.id, direction: up ? "up" : "down" },
					{ node: node.id, caret }
				)

			return
		}

		if (event.key === "Escape") {
			event.preventDefault()
			send()
			onEscape()
		}
	}

	return (
		<li
			className="flex min-w-0 items-start gap-1.5"
			style={{ paddingInlineStart: Math.min(node.level - 1, MAX_INDENT_LEVELS) * INDENT_PX }}
		>
			<span
				aria-hidden="true"
				className="mt-3 size-1.5 shrink-0 rounded-full bg-muted-foreground"
			/>
			<textarea
				ref={field => {
					register(node.id, field)
				}}
				value={value}
				rows={value.split("\n").length}
				maxLength={10_000}
				spellCheck
				aria-label={t(node.type === "asst" ? "previewPptxSmartArtAssistantLabel" : "previewPptxSmartArtNodeLabel", {
					number: index + 1,
					level: node.level
				})}
				aria-describedby={keysId}
				placeholder={t("previewPptxSmartArtNodePlaceholder")}
				className={cn(
					FIELD_CONTROL_CLASS,
					"[field-sizing:content] min-w-0 flex-1 resize-none px-2 py-1 text-sm leading-5 placeholder:text-muted-foreground"
				)}
				onFocus={() => {
					focusedRef.current = true
					setFocused(true)
					smartArtPane.setNode(node.id)
					smartArtPane.setDraft(
						node.id,
						() => {
							const before = sentRef.current
							const op = pending()

							if (op !== undefined) {
								tookFromRef.current = before
								unresolvedRef.current += 1
							}

							return op
						},
						op => {
							void answered(editor.command(op))
						},
						(op, ok) => {
							unresolvedRef.current -= 1

							if (!ok && op.kind === "setNodeText") restore(op.text, op.text, tookFromRef.current)
						}
					)
				}}
				onBlur={() => {
					focusedRef.current = false
					setFocused(false)
					smartArtPane.releaseDraft(node.id, false)
					send()
				}}
				onChange={event => {
					const text = event.target.value

					valueRef.current = text
					setValue(text)
					stopIdle()
					idleRef.current = setTimeout(send, IDLE_MS)
				}}
				onKeyDown={onKeyDown}
			/>
			{picture === undefined ? null : (
				<TooltipIconButton
					className="mt-0.5 shrink-0"
					label={t(picture.filled ? "previewPptxSmartArtPictureChangeFor" : "previewPptxSmartArtPictureInsertFor", {
						number: index + 1
					})}
					onClick={() => {
						onPicture(picture)
					}}
				>
					{picture.filled ? <ImageIcon /> : <ImagePlusIcon />}
				</TooltipIconButton>
			)}
		</li>
	)
}

export function SmartArtTextPane({
	editor,
	editable,
	phone
}: {
	editor: PresentationRibbonEditor | undefined
	editable: boolean
	phone: boolean
}) {
	const { t } = useTranslation("preview")
	const { target, info, pane } = useSmartArtDiagram(editor)
	const pictures = useSmartArtPicture(editor)
	const fields = useRef(new Map<string, HTMLTextAreaElement>())
	const closeRef = useRef<HTMLButtonElement | null>(null)
	const keysId = useId()
	const headingId = useId()
	const focus = pane.focus

	useEffect(() => {
		if (focus === undefined) return

		const field = fields.current.get(focus.node)

		if (field === undefined) return

		field.focus({ preventScroll: false })

		const at = focus.caret === "end" ? field.value.length : Math.min(focus.caret, field.value.length)

		field.setSelectionRange(at, at)
		smartArtPane.focused()
	}, [focus, info])

	if (editor === undefined || !editable || !pane.open || target === undefined) return null

	const register = (id: string, field: HTMLTextAreaElement | null): void => {
		if (field === null) fields.current.delete(id)
		else fields.current.set(id, field)
	}

	return (
		<aside
			data-preview-surface
			data-office-pane
			aria-labelledby={headingId}
			className={cn(
				"flex min-h-0 shrink-0 flex-col bg-background",
				phone ? "max-h-[40dvh] w-full border-t border-border" : "w-60 border-r border-border lg:w-72"
			)}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-1 pr-1 pl-3">
				<h2
					id={headingId}
					className="truncate text-sm font-medium"
				>
					<span className="sr-only">{t("previewPptxSmartArtTextPaneLabel")}: </span>
					{t("previewPptxSmartArtTextPaneTitle")}
				</h2>
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								ref={closeRef}
								variant="ghost"
								size="icon-sm"
								aria-label={t("previewPptxSmartArtTextPaneClose")}
								onClick={() => {
									smartArtPane.setOpen(false)
								}}
							>
								<XIcon />
							</Button>
						}
					/>
					<TooltipContent>{t("previewPptxSmartArtTextPaneClose")}</TooltipContent>
				</Tooltip>
			</div>
			<p
				id={keysId}
				className="sr-only"
			>
				{t("previewPptxSmartArtTextPaneKeys")}
			</p>
			{info === undefined ? (
				<p
					role="status"
					className="p-3 text-sm text-muted-foreground"
				>
					{t(pane.status === "failed" ? "previewPptxSmartArtTextPaneFailed" : "previewPptxSmartArtTextPaneLoading")}
				</p>
			) : info.nodes.length === 0 ? (
				<div className="flex flex-col items-start gap-2 p-3">
					<p className="text-sm text-muted-foreground">{t("previewPptxSmartArtTextPaneEmpty")}</p>
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							const id = newNodeId()
							const op = addNodeOp(target, info, -1, "below", id)

							if (op !== undefined) void runSmartArtOp(editor, op, { node: id, caret: 0 })
						}}
					>
						{t("previewPptxSmartArtTextPaneAddFirst")}
					</Button>
				</div>
			) : (
				<ul className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col gap-1 overflow-y-auto p-2">
					{info.nodes.map((node, index) => (
						<NodeField
							key={node.id}
							editor={editor}
							target={target}
							info={info}
							index={index}
							keysId={keysId}
							register={register}
							onEscape={() => {
								closeRef.current?.focus()
							}}
							picture={info.pictures?.find(each => each.node === node.id)}
							onPicture={placeholder => {
								pictures.pick(target, placeholder)
							}}
						/>
					))}
				</ul>
			)}
		</aside>
	)
}

const PROMPT_COLOR = "rgba(255, 255, 255, 0.9)"
const PROMPT_HALO = "0 0 1px rgb(0, 0, 0), 0 0 2px rgb(0, 0, 0), 0 0 3px rgba(0, 0, 0, 0.6)"

// The selected diagram's text prompts on the slide (SlideView's overlay slot, editor only): "[Text]" where each empty
// node's text goes, as the worker last laid it out. A page overlay, so the show, thumbnails and exports never draw it,
// and nothing of it is written.
export function SmartArtPrompts({ editor, scale }: { editor: PresentationRibbonEditor; scale: number }) {
	const { t } = useTranslation("preview")
	const { target, info } = useSmartArtDiagram(editor)
	const pictures = useSmartArtPicture(editor)
	const layer =
		target === undefined ? undefined : editor.render?.layers.find(each => each.role === "smartart" && each.box?.id === target.id)
	const prompts = info?.prompts ?? []
	const empty = (info?.pictures ?? []).filter(each => !each.filled)

	if (layer === undefined || target === undefined || (prompts.length === 0 && empty.length === 0)) return null

	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = layer.matrix

	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute top-0 left-0 origin-top-left"
			style={{
				transform: `matrix(${String(a * scale)}, ${String(b * scale)}, ${String(c * scale)}, ${String(d * scale)}, ${String(e * scale)}, ${String(f * scale)})`
			}}
		>
			{prompts.map((box, index) => (
				<span
					key={index}
					data-smartart-prompt=""
					className="absolute flex items-center justify-center overflow-hidden text-center"
					style={{
						// Light text in a dark halo reads on any node fill (WCAG AA against the halo); the node's own
						// text colour is the file's, unknown here.
						color: PROMPT_COLOR,
						textShadow: PROMPT_HALO,
						left: box.x / EMU_PER_PX,
						top: box.y / EMU_PER_PX,
						width: box.w / EMU_PER_PX,
						height: box.h / EMU_PER_PX,
						fontSize: Math.max(6, Math.min(24, box.h / EMU_PER_PX / 3))
					}}
				>
					{t("previewPptxSmartArtNodePlaceholder")}
				</span>
			))}
			{/* A click in an empty picture placeholder picks a picture (the text pane offers the same, focusable). */}
			{empty.map(placeholder => (
				<button
					key={`${placeholder.node}:${placeholder.placeholder}`}
					type="button"
					tabIndex={-1}
					data-smartart-picture=""
					className="pointer-events-auto absolute flex cursor-pointer flex-col items-center justify-center gap-1 overflow-hidden text-center"
					style={{
						color: PROMPT_COLOR,
						textShadow: PROMPT_HALO,
						left: placeholder.x / EMU_PER_PX,
						top: placeholder.y / EMU_PER_PX,
						width: placeholder.w / EMU_PER_PX,
						height: placeholder.h / EMU_PER_PX,
						fontSize: Math.max(6, Math.min(20, placeholder.h / EMU_PER_PX / 6))
					}}
					onPointerDown={event => {
						// The slide's own selection gesture never sees this click.
						event.stopPropagation()
					}}
					onClick={event => {
						event.stopPropagation()
						pictures.pick(target, placeholder)
					}}
				>
					<ImagePlusIcon
						aria-hidden="true"
						className="size-[1.6em] drop-shadow"
					/>
					{t("previewPptxSmartArtPicturePrompt")}
				</button>
			))}
		</div>
	)
}

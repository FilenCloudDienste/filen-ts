import { useEffect, useId, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react"
import { flushSync } from "react-dom"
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
	sameShape,
	smartArtPane,
	useSmartArtDiagram,
	useSmartArtPicture,
	type SmartArtPicturePlaceholder
} from "@/features/presentation/components/ribbon/insertSmartArt"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { commandFailure, usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import type { TextDraft, TextDrafts } from "@/features/presentation/lib/textDrafts"
import { useLatestRef } from "@/lib/useLatestRef"

// The SmartArt text pane beside the slide: the selected diagram's nodes as an outline (indented by level), one field
// per node. Text is sent as one setNodeText when a field is left or typing pauses, never per key; Enter adds a node
// after (splitting the text at the caret), Tab and Shift+Tab demote and promote, Alt+Shift+Up/Down move, Backspace in
// an empty node removes it. The pane and the SmartArt Design tab share one small store (smartArtPane): whether the
// pane is open, the diagram's outline as the worker last answered it (asked again for each new render of the slide,
// never polled), the node chosen here (the Design tab's commands act on it), and the text typed but not sent yet,
// which a Design command sends first in the same undo step. Unsent text also counts among the deck's drafts (unsaved,
// and sent before a save). A node made by Enter is shown and focused at once, before the worker's outline lists it, so
// typing goes on in it: its id is the pane's, so its own commands follow the one that makes it. The store lives beside
// the ribbon's group files (ribbon/insertSmartArt.tsx), which import nothing from here.

// Slide px per EMU (96 dpi).
const EMU_PER_PX = 9525

// Typing that pauses this long is sent.
const IDLE_MS = 700
// Indent per level, and the deepest level indented further (phone widths keep room for the text).
const INDENT_PX = 14
const MAX_INDENT_LEVELS = 6

// ---- the pane ----------------------------------------------------------------------------------------------------

const EMPTY_NODE: SmartArtNodeInfo = { id: "", level: 1, type: "node", text: "" }

// A node Enter made that no outline lists yet.
interface AddedNode {
	readonly target: ShapeRef
	// The node it was split from, which it comes after.
	readonly from: string
	readonly id: string
	readonly text: string
	// The render the pane's outline was read for as the command applied: one read for another render lists the node, or
	// the node is gone again.
	readonly applied: number | undefined
}

// A node whose removal was sent, which the outline may still list.
interface RemovedNode {
	readonly target: ShapeRef
	readonly id: string
	// As an added node's.
	readonly applied: number | undefined
}

// The outline with the added nodes in it, each after the node it was split from (and that node's subtree), as the worker
// puts it.
function withAdded(nodes: readonly SmartArtNodeInfo[], added: readonly AddedNode[]): readonly SmartArtNodeInfo[] {
	const out = [...nodes]

	for (const { from, id, text } of added) {
		const at = out.findIndex(node => node.id === from)
		const level = out[at]?.level

		if (level === undefined) continue

		let end = at + 1

		while ((out[end]?.level ?? 0) > level) end++

		out.splice(end, 0, { id, level, type: "node", text })
	}

	return out
}

// A node's text split by Enter: the field's whole text and what it had sent, and the two parts.
interface Split {
	readonly whole: string
	readonly sent: string
	readonly before: string
	readonly after: string
}

// What a node's field does when the Enter that made its node, or one made from it, is refused.
interface FieldHandle {
	readonly node: string
	// Gives up its text, sending nothing any more (its node was never made); `caret`: where, when it has the focus.
	readonly leave: () => { readonly text: string; readonly caret: number | undefined }
	// Takes `text` back behind its own (`split`: the field's own Enter, undone whole when nothing was typed since);
	// answers where it went.
	readonly join: (text: string, split: Split | undefined) => number
	// Focuses the field with the caret there, else sends its text.
	readonly resume: (caret: number | undefined) => void
}

interface PaneSplits {
	readonly fields: RefObject<Map<string, FieldHandle>>
	readonly add: (from: string, id: string, text: string) => void
	readonly applied: (id: string) => void
	// `into`: the node its text went to (one made from it comes after that now).
	readonly refused: (id: string, into: string) => void
	// Whether a node is on its way out; `removing` as its removal is sent, `removed` once that answered (`ok`: applied).
	readonly leaving: (id: string) => boolean
	readonly removing: (id: string) => void
	readonly removed: (id: string, ok: boolean) => void
	// The fields' list, and how many went with it (the pane closed, the diagram deselected) before their commands answered.
	readonly list: RefObject<HTMLUListElement | null>
	readonly setOut: Dispatch<SetStateAction<number>>
}

interface FieldProps {
	readonly editor: PresentationRibbonEditor
	readonly target: ShapeRef
	// The outline shown, and the worker's as last read (another object per reading), which lists no added node.
	readonly info: SmartArtInfo
	readonly listed: SmartArtInfo
	readonly index: number
	readonly keysId: string
	readonly register: (id: string, field: HTMLTextAreaElement | null) => void
	readonly splits: PaneSplits
	// The deck's unsent text (undefined outside an editor).
	readonly drafts: TextDrafts | undefined
	readonly onEscape: () => void
	// The node's picture placeholder, when the layout has one for it, and what picks a picture for it.
	readonly picture: SmartArtPicturePlaceholder | undefined
	readonly onPicture: (placeholder: SmartArtPicturePlaceholder) => void
}

function NodeField({ editor, target, info, listed, index, keysId, register, splits, drafts, onEscape, picture, onPicture }: FieldProps) {
	const { t } = useTranslation("preview")
	const node = info.nodes[index] ?? EMPTY_NODE
	const [value, setValue] = useState(node.text)
	// The text last sent for this node (a later answer shows it).
	const sentRef = useRef(node.text)
	const valueRef = useRef(node.text)
	const idleRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	// What was sent before the Design tab took this field's unsent text (restored when its command is refused).
	const tookFromRef = useRef(node.text)
	// Commands carrying this field's text that have not answered yet: an outline arriving meanwhile may be older than
	// them, so it is never taken as the node's text.
	const unresolvedRef = useRef(0)
	// The render the pane's outline was asked for when the last of them applied: the one read for it may be older still.
	const appliedRef = useRef<number | undefined>(undefined)
	const listedRef = useLatestRef(listed)
	// The focus as of the last focus or blur.
	const focusedRef = useRef(false)
	const elementRef = useRef<HTMLTextAreaElement | null>(null)
	// Its place among the deck's drafts and the pane's fields, kept while the field is mounted or has a command out.
	const heldRef = useRef<{ readonly draft: TextDraft | undefined; readonly release: () => void } | undefined>(undefined)
	const goneRef = useRef(false)
	// Its node was never made: nothing is sent for it any more.
	const leftRef = useRef(false)

	// A field holding nothing unsent takes the text the worker last read (an undo, or another edit of the node) as both
	// shown and sent; typing not sent yet, and text newer than the reading, is kept.
	const adopt = (): void => {
		const { status, revision } = smartArtPane.getSnapshot()

		if (status !== "ready" || revision === appliedRef.current) return
		if (unresolvedRef.current > 0 || valueRef.current !== sentRef.current) return

		const text = listedRef.current.nodes.find(each => each.id === node.id)?.text

		if (text === undefined || text === sentRef.current) return

		sentRef.current = text
		valueRef.current = text
		setValue(text)
	}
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
	// Text not sent, and text on its way, is unsaved.
	const report = (): void => {
		const unsaved = unresolvedRef.current > 0 || valueRef.current !== sentRef.current

		heldRef.current?.draft?.setPending(unsaved)

		if (!unsaved && goneRef.current) {
			heldRef.current?.release()
			heldRef.current = undefined
		}
	}
	// A command counted in unresolvedRef answered: `done` hears whether it applied.
	const answered = (ok: boolean, done: ((ok: boolean) => void) | undefined): void => {
		unresolvedRef.current -= 1

		if (ok) appliedRef.current = smartArtPane.getSnapshot().revision

		done?.(ok)
		adopt()
		report()
	}
	// The command's answer once it is dealt with (a failed one counts as refused); never rejects.
	const settle = (command: Promise<CommandResult>, done?: (ok: boolean) => void): Promise<CommandResult> =>
		command.catch(commandFailure).then(result => {
			answered(result.ok, done)

			return result
		})
	// The answer of the command that sent the text; undefined when nothing was to send.
	const send = (): Promise<CommandResult> | undefined => {
		stopIdle()

		const op = pending()

		if (op === undefined) return undefined

		unresolvedRef.current += 1

		return settle(editor.command(op), ok => {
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
		if (leftRef.current || valueRef.current !== held) return

		sentRef.current = sent
		valueRef.current = shown
		setValue(shown)

		if (!focusedRef.current) void send()
	}
	// An op from a key: the unsent text first, in the same undo step.
	const carry = (op: SmartArtOp, done: (ok: boolean) => void): void => {
		stopIdle()

		const draft = pending()
		const ops: DeckOp = draft === undefined ? op : { family: "batch", kind: "batch", ops: [draft, op] }

		unresolvedRef.current += 1
		void settle(editor.command(ops), done)
		report()
	}
	// An op on this node that keeps the focus in its field: put back when the outline's change lost it, where the caret
	// is by then.
	const run = (op: SmartArtOp): void => {
		const held = valueRef.current
		const sent = sentRef.current

		carry(op, ok => {
			if (!ok) restore(held, held, sent)
			else if (!goneRef.current && document.activeElement === document.body)
				smartArtPane.focusNode(node.id, elementRef.current?.selectionStart ?? "end")
		})
	}
	// A refused Enter: the new node's text, with what was typed in it, goes back behind this node's (or behind that of the
	// node this one went back to). Rendered before the focus moves: the caret goes into the joined text.
	const unsplit = (id: string, split: Split): void => {
		const own = !leftRef.current

		if (own && valueRef.current === split.before) sentRef.current = split.sent

		const added = splits.fields.current.get(id)?.leave() ?? { text: split.after, caret: undefined }
		const into = splits.fields.current.get(node.id)

		if (into === undefined) return

		splits.fields.current.set(id, into)

		const at = flushSync(() => {
			splits.refused(id, into.node)

			return into.join(added.text, own ? split : undefined)
		})

		into.resume(added.caret === undefined ? undefined : at + added.caret)
	}

	const latest = useLatestRef({
		adopt,
		send,
		report,
		leave: (): { readonly text: string; readonly caret: number | undefined } => {
			stopIdle()
			leftRef.current = true
			sentRef.current = valueRef.current
			report()

			return { text: valueRef.current, caret: focusedRef.current ? elementRef.current?.selectionStart : undefined }
		},
		join: (text: string, split: Split | undefined): number => {
			const held = valueRef.current
			const joined = held === split?.before && text === split.after ? split.whole : held + text

			valueRef.current = joined
			setValue(joined)
			report()

			return held.length
		},
		resume: (caret: number | undefined): void => {
			if (caret !== undefined && !goneRef.current) smartArtPane.focusNode(node.id, caret)
			else if (!focusedRef.current) void send()
		}
	})
	const { fields, list, setOut } = splits

	// Each reading counts: one with the same text as before may follow an undo of what was sent since.
	useEffect(() => {
		latest.current.adopt()
	}, [listed, latest])

	// Unmounted with typed text unsent (the selection moved on, the pane closed): it is sent, and is unsaved until answered.
	useEffect(() => {
		const id = node.id
		const all = fields.current
		const handle: FieldHandle = {
			node: id,
			leave: () => latest.current.leave(),
			join: (text, split) => latest.current.join(text, split),
			resume: caret => {
				latest.current.resume(caret)
			}
		}
		const flush = (): Promise<CommandResult> | undefined => latest.current.send()
		const settled = (): void => {
			latest.current.report()
		}
		const listGone = (): boolean => list.current === null
		const draft = drafts?.hold(flush)
		let counted = false

		all.set(id, handle)
		goneRef.current = false
		heldRef.current = {
			draft,
			release: () => {
				draft?.release()

				if (all.get(id) === handle) all.delete(id)
				if (counted) setOut(count => count - 1)
			}
		}

		return () => {
			goneRef.current = true
			focusedRef.current = false
			smartArtPane.releaseDraft(id, true)
			void flush()
			settled()

			if (heldRef.current !== undefined && listGone()) {
				counted = true
				setOut(count => count + 1)
			}
		}
	}, [node.id, drafts, fields, list, setOut, latest])

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		// An input method's keys (its confirming Enter, Tab between candidates, Escape) are its own.
		if (isImeKeydown(event.nativeEvent)) return

		const field = event.currentTarget
		const moves = nodeMoves(info.nodes, index)

		if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			const whole = field.value
			const before = whole.slice(0, field.selectionStart)
			const after = whole.slice(field.selectionEnd)
			const id = newNodeId()
			const op = addNodeOp(target, info, index, "after", id, after)

			if (op === undefined) return

			const split: Split = { whole, sent: sentRef.current, before, after }

			valueRef.current = before
			setValue(before)
			smartArtPane.making(id)
			carry(op, ok => {
				smartArtPane.made(id)

				if (ok) splits.applied(id)
				else unsplit(id, split)
			})
			splits.add(node.id, id, after)
			smartArtPane.focusNode(id, 0)

			return
		}

		if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			if (event.shiftKey ? moves.promote : moves.demote)
				run({ family: "smartart", kind: event.shiftKey ? "promote" : "demote", target, node: node.id })

			return
		}

		if (event.key === "Backspace" && field.value === "" && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			if (splits.leaving(node.id)) return

			const stays = (each: SmartArtNodeInfo): boolean => !splits.leaving(each.id)
			const previous = info.nodes.slice(0, index).findLast(stays)
			const next = info.nodes.slice(index + 1).find(stays)
			const sent = sentRef.current

			// The node goes: its emptied text is never sent.
			sentRef.current = ""
			splits.removing(node.id)
			carry({ family: "smartart", kind: "removeNode", target, node: node.id }, ok => {
				splits.removed(node.id, ok)

				if (!ok) restore("", "", sent)
			})

			// At once: what is typed next is not this node's.
			if (previous !== undefined) smartArtPane.focusNode(previous.id, "end")
			else if (next !== undefined) smartArtPane.focusNode(next.id, 0)

			return
		}

		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()

			const up = event.key === "ArrowUp"

			if (up ? moves.up : moves.down)
				run({ family: "smartart", kind: "moveNode", target, node: node.id, direction: up ? "up" : "down" })

			return
		}

		if (event.key === "Escape") {
			event.preventDefault()
			void send()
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
					elementRef.current = field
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
							void settle(editor.command(op))
						},
						(op, ok) => {
							answered(ok, applied => {
								if (!applied && op.kind === "setNodeText") restore(op.text, op.text, tookFromRef.current)
							})
						}
					)
				}}
				onBlur={() => {
					focusedRef.current = false
					smartArtPane.releaseDraft(node.id, false)
					void send()
				}}
				onChange={event => {
					const text = event.target.value

					valueRef.current = text
					setValue(text)
					report()
					stopIdle()
					idleRef.current = setTimeout(() => {
						void send()
					}, IDLE_MS)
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
	if (editor === undefined || !editable) return null

	return (
		<TextPane
			editor={editor}
			phone={phone}
		/>
	)
}

function TextPane({ editor, phone }: { editor: PresentationRibbonEditor; phone: boolean }) {
	const { t } = useTranslation("preview")
	const { target, info: listed, pane } = useSmartArtDiagram(editor)
	const pictures = useSmartArtPicture(editor)
	const drafts = usePresentationEditor()?.editor.drafts
	const [added, setAdded] = useState<readonly AddedNode[]>([])
	const [removed, setRemoved] = useState<readonly RemovedNode[]>([])
	const [out, setOut] = useState(0)
	const handles = useRef(new Map<string, FieldHandle>())
	const fields = useRef(new Map<string, HTMLTextAreaElement>())
	const listRef = useRef<HTMLUListElement | null>(null)
	const closeRef = useRef<HTMLButtonElement | null>(null)
	const keysId = useId()
	const headingId = useId()
	const focus = pane.focus
	// Whether no outline was read since the command that made or removed `node` applied.
	const unread = (node: AddedNode | RemovedNode): boolean =>
		sameShape(node.target, target) && (node.applied === undefined || pane.status !== "ready" || pane.revision === node.applied)
	// An added node goes once an outline lists it, or one read after it was made does not (undone, or removed again).
	const waiting = listed === undefined ? [] : added.filter(each => !listed.nodes.some(node => node.id === each.id) && unread(each))
	// A removed one that a later outline lists is back (undone).
	const leaving = listed === undefined ? [] : removed.filter(unread)

	if (waiting.length !== added.length) setAdded(waiting)
	if (leaving.length !== removed.length) setRemoved(leaving)

	// Shown again before the fields that went have their answers: the outline is older than what they sent, and a refused
	// Enter gives them their text back. A second field per node waits for that.
	const info =
		listed === undefined || out > 0 ? undefined : waiting.length === 0 ? listed : { ...listed, nodes: withAdded(listed.nodes, waiting) }

	useEffect(() => {
		if (focus === undefined) return

		const field = fields.current.get(focus.node)

		if (field === undefined) return

		// A field that has the focus keeps its caret: it was typed in since the command went.
		if (field !== document.activeElement) {
			field.focus({ preventScroll: false })

			const at = focus.caret === "end" ? field.value.length : Math.min(focus.caret, field.value.length)

			field.setSelectionRange(at, at)
		}

		smartArtPane.focused()
	}, [focus, listed, added, out])

	if (!pane.open || target === undefined) return null

	const register = (id: string, field: HTMLTextAreaElement | null): void => {
		if (field === null) fields.current.delete(id)
		else fields.current.set(id, field)
	}
	const splits: PaneSplits = {
		fields: handles,
		add: (from, id, text) => {
			setAdded(previous => [...previous, { target, from, id, text, applied: undefined }])
		},
		applied: id => {
			const applied = smartArtPane.getSnapshot().revision

			setAdded(previous => previous.map(each => (each.id === id ? { ...each, applied } : each)))
		},
		leaving: id => leaving.some(each => each.id === id),
		removing: id => {
			setRemoved(previous => [...previous, { target, id, applied: undefined }])
		},
		removed: (id, ok) => {
			const applied = smartArtPane.getSnapshot().revision

			setRemoved(previous =>
				ok ? previous.map(each => (each.id === id ? { ...each, applied } : each)) : previous.filter(each => each.id !== id)
			)
		},
		list: listRef,
		setOut,
		refused: (id, into) => {
			setAdded(previous => previous.filter(each => each.id !== id).map(each => (each.from === id ? { ...each, from: into } : each)))

			// The Design tab's commands act on the chosen node.
			if (smartArtPane.getSnapshot().node === id) smartArtPane.setNode(into)
		}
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
				<ul
					ref={listRef}
					className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col gap-1 overflow-y-auto p-2"
				>
					{info.nodes.map((node, index) => (
						<NodeField
							key={node.id}
							editor={editor}
							target={target}
							info={info}
							listed={listed ?? info}
							index={index}
							keysId={keysId}
							register={register}
							splits={splits}
							drafts={drafts}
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
	// A deck that is only viewed has nothing to fill in, and the worker is not asked for its diagram.
	if (usePresentationEditor()?.editor.editable === false) return null

	return (
		<Prompts
			editor={editor}
			scale={scale}
		/>
	)
}

function Prompts({ editor, scale }: { editor: PresentationRibbonEditor; scale: number }) {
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

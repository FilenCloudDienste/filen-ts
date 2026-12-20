import { useEffect, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { useVirtualList } from "@/lib/virtualList"
import { focusWhenMounted } from "@/lib/focusWhenMounted"
import { BookmarkPlusIcon, ChevronDownIcon, ChevronRightIcon, XIcon } from "lucide-react"
import { outlinePath, resolveDestination, type PdfDestination, type PdfOutlineItem } from "@filen/office/dom/pdf"
import { PDF_OUTLINE_TITLE_MAX, type PdfCommandArgs, type PdfOutlineCommands } from "@filen/office/dom/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { scheduleIdle } from "@filen/shared/dom/scheduleIdle"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { InputDialog } from "@/components/dialogs/inputDialog"
import { cn } from "@filen/shared"
import { useBindings } from "@/lib/keymap/registry"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { isPdfDeleteKey } from "@/features/pdf/tools/toolKeys.logic"
import {
	carryOutlineState,
	currentSection,
	hasChildren,
	outlineAddPlace,
	outlineKeyMove,
	outlineMove,
	outlinePositions,
	rowsToResolve,
	visibleRows,
	type OutlineDirection,
	type OutlineEdit,
	type OutlineKey
} from "@/features/preview/lib/pdfOutline.logic"

// The document's outline as a tree beside the pages (the viewer's left pane, the editor's rail tab): the bookmarks as
// rows, collapsible, the arrow keys moving through them and Enter going to one; the section the current page is in is
// marked. In the editor, bookmarks are added (going to the page shown), renamed (F2), pointed at the page shown, moved
// and deleted (the editor's delete key) from a button and the rows' context menu. A row's destination is resolved (which on a ranged file can read the page tree) only once it is on screen
// or near it, in idle time, and kept with the document.

const ROW_HEIGHT = 28
const OVERSCAN = 8
const KEYS = new Set<string>(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"])
const MAC = isMacPlatform()

// Each document's resolved rows, per outline read from it: item index to its 1-based page, null for one leading
// nowhere. Keyed by both, as a host can pair a new document (a relaid e-book) with the old one's outline for a moment.
const resolvedByDocument = new WeakMap<PdfDomDocument, WeakMap<readonly PdfOutlineItem[], Map<number, number | null>>>()

function resolvedOf(document: PdfDomDocument, outline: readonly PdfOutlineItem[]): Map<number, number | null> {
	let byOutline = resolvedByDocument.get(document)

	if (byOutline === undefined) {
		byOutline = new WeakMap()
		resolvedByDocument.set(document, byOutline)
	}

	let resolved = byOutline.get(outline)

	if (resolved === undefined) {
		resolved = new Map()
		byOutline.set(outline, resolved)
	}

	return resolved
}

// The cache as of the last destination resolved: a new object each time, so what render reads from the cache through
// it is read again then rather than kept from an earlier render.
interface Resolution {
	readonly resolved: Map<number, number | null>
}

// The section the page is in, as far as the destinations resolved so far tell.
function sectionAt(resolution: Resolution, page: number): number | null {
	return currentSection(resolution.resolved, page)
}

// Resolves the items `wanted` names in idle time, one per slot, into `resolved`, calling `onResolved` after each.
// Returns the stop.
function resolveInIdle(
	document: PdfDomDocument,
	outline: readonly PdfOutlineItem[],
	wanted: number[],
	resolved: Map<number, number | null>,
	onResolved: () => void
): () => void {
	let live = true
	let cancel = (): void => undefined
	const step = (): void => {
		const index = wanted.shift()

		if (!live || index === undefined) return

		const dest = outline[index]?.dest ?? null
		const done = dest === null ? Promise.resolve(null) : resolveDestination(document, dest)

		void done.then(to => {
			resolved.set(index, to?.page ?? null)

			if (!live) return

			onResolved()
			cancel = scheduleIdle(step)
		})
	}

	cancel = scheduleIdle(step)

	return () => {
		live = false
		cancel()
	}
}

// Runs a bookmark command on the editor (starting it on first use).
export interface PdfOutlineEditor {
	readonly run: <K extends keyof PdfOutlineCommands>(command: K, args: PdfCommandArgs[K]) => void
}

const NO_COLLAPSED: ReadonlySet<number> = new Set()

// The focused and the collapsed items of the outline they were taken in, and the last edit sent from the pane, which
// the next outline read is followed through (an edited outline's indexes are others).
interface TreeState {
	readonly outline: readonly PdfOutlineItem[]
	readonly focused: number
	readonly collapsed: ReadonlySet<number>
	readonly edit: OutlineEdit | null
}

export interface PdfOutlinePaneProps {
	readonly document: PdfDomDocument
	readonly outline: readonly PdfOutlineItem[]
	// The page shown, 1-based.
	readonly page: number
	readonly onGo: (to: PdfDestination) => void
	// The pane's own close button (the viewer's pane; the editor's tab has none).
	readonly onClose?: () => void
	// Bookmark editing, where the document may be changed.
	readonly editor?: PdfOutlineEditor
	readonly className?: string
}

export function PdfOutlinePane({ document, outline, page, onGo, onClose, editor, className }: PdfOutlinePaneProps) {
	const { t } = useTranslation("preview")
	const bindings = useBindings()
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const [stored, setTree] = useState<TreeState>(() => ({ outline, focused: 0, collapsed: NO_COLLAPSED, edit: null }))
	let tree = stored

	// A new outline (an edit, an undo, a relaid book): the state carried over once, as it is read.
	if (stored.outline !== outline) {
		tree = { outline, ...carryOutlineState(stored.outline, outline, stored.focused, stored.collapsed, stored.edit), edit: null }
		setTree(tree)
	}

	const { focused, collapsed } = tree
	const setFocused = (index: number): void => {
		setTree(current => ({ ...current, focused: index }))
	}
	const sent = (edit: OutlineEdit): void => {
		setTree(current => ({ ...current, edit }))
	}
	// The Add or Rename dialog open.
	const [prompt, setPrompt] = useState<{ readonly kind: "add" } | { readonly kind: "rename"; readonly index: number } | null>(null)
	const resolved = resolvedOf(document, outline)
	// Taken again as destinations resolve (the cache is outside React state).
	const [seen, setSeen] = useState<Resolution>(() => ({ resolved }))
	const resolution = seen.resolved === resolved ? seen : { resolved }
	const rows = visibleRows(outline, collapsed)
	const list = useVirtualList({
		count: rows.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		// The rows on screen are resolved off the range.
		scrollState: true
	})
	const first = list.range?.startIndex ?? 0
	const last = list.range?.endIndex ?? -1
	const current = sectionAt(resolution, page)
	const positions = outlinePositions(outline)
	const virtualRows = list.virtualItems
	// The roving tab stop is the focused row while it is rendered; scrolled away, the tree itself takes Tab and hands
	// focus to the first row on screen.
	const focusedRendered = virtualRows.some(row => rows[row.index] === focused)

	// The rows on screen and the margin, resolved in idle time a few at a time; never the rest.
	useEffect(() => {
		const wanted = rowsToResolve(rows, first, last, resolved)

		if (wanted.length === 0) return

		return resolveInIdle(document, outline, wanted, resolved, () => {
			setSeen({ resolved })
		})
	}, [document, outline, rows, first, last, resolved])

	// Rows are keyed by index, so after an edit the row element holding the keyboard focus can show another item: the
	// focus goes to the row of the item followed (the one moved or added, the row after one deleted).
	useEffect(() => {
		const active = globalThis.document.activeElement

		if (!(active instanceof HTMLElement) || scrollElement === null || !scrollElement.contains(active)) return

		const item = active.dataset["item"]

		if (item === undefined || item === String(focused)) return

		list.handle.scrollToIndex(Math.max(0, rows.indexOf(focused)))
		focusWhenMounted(list.handle, () => scrollElement.querySelector<HTMLElement>(`[data-item="${String(focused)}"]`), 3)
	}, [outline, focused, rows, scrollElement, list.handle])

	const go = (index: number): void => {
		const dest = outline[index]?.dest ?? null

		if (dest === null) return

		void resolveDestination(document, dest).then(to => {
			if (to !== null) onGo(to)
		})
	}

	const toggle = (index: number): void => {
		const next = new Set(collapsed)

		if (!next.delete(index)) next.add(index)

		setTree(current => ({ ...current, collapsed: next }))
	}

	const focusedItem = outline[focused]

	const move = (direction: OutlineDirection): void => {
		const args = outlineMove(outline, focused, direction)

		if (editor === undefined || args === null) return

		sent({ kind: "move", path: args.path, title: args.was, parent: args.parent, index: args.index })
		editor.run("outline.move", args)
	}

	const remove = (): void => {
		if (editor !== undefined && focusedItem !== undefined) {
			const path = outlinePath(outline, focused)

			sent({ kind: "delete", path })
			editor.run("outline.delete", { path, was: focusedItem.title })
		}
	}

	const submitPrompt = (title: string): void => {
		if (editor !== undefined && prompt !== null) {
			if (prompt.kind === "add") {
				const place = outlineAddPlace(outline, outline.length === 0 ? null : focused)

				sent({ kind: "add", title, ...place })
				editor.run("outline.add", { ...place, title, page: page - 1 })
			} else {
				const item = outline[prompt.index]

				if (item !== undefined) editor.run("outline.rename", { path: outlinePath(outline, prompt.index), was: item.title, title })
			}
		}

		setPrompt(null)
	}

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		if (editor !== undefined && focusedItem !== undefined) {
			if (event.key === "F2") {
				event.preventDefault()
				setPrompt({ kind: "rename", index: focused })

				return
			}

			if (isPdfDeleteKey(event, bindings, MAC)) {
				event.preventDefault()
				remove()

				return
			}
		}

		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault()
			go(focused)

			return
		}

		if (!KEYS.has(event.key)) return

		const move = outlineKeyMove(outline, rows, collapsed, focused, event.key as OutlineKey)

		event.preventDefault()

		if (move === null) return

		if (move.kind === "focus") {
			setFocused(move.index)
			list.handle.scrollToIndex(Math.max(0, rows.indexOf(move.index)))
			// Focus follows the key once the row is rendered: one scrolled in from outside the window mounts a frame or
			// a few later.
			focusWhenMounted(list.handle, () => scrollElement?.querySelector<HTMLElement>(`[data-item="${String(move.index)}"]`), 3)
		} else toggle(move.index)
	}

	return (
		<div className={cn("flex min-h-0 flex-col", className)}>
			{onClose === undefined ? null : (
				<div className="flex h-9 shrink-0 items-center justify-between border-b border-border pr-1 pl-3">
					<span className="text-sm font-medium">{t("previewPdfOutlinePane")}</span>
					<TooltipIconButton
						label={t("previewPdfOutlinePaneClose")}
						onClick={onClose}
					>
						<XIcon />
					</TooltipIconButton>
				</div>
			)}
			{editor === undefined ? null : (
				<div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border pr-1 pl-3">
					<span className="min-w-0 truncate text-xs text-muted-foreground">
						{outline.length === 0 ? t("previewPdfOutlineEmpty") : null}
					</span>
					<TooltipIconButton
						label={t("previewPdfOutlineAdd")}
						onClick={() => {
							setPrompt({ kind: "add" })
						}}
					>
						<BookmarkPlusIcon />
					</TooltipIconButton>
				</div>
			)}
			<ContextMenu disabled={editor === undefined || focusedItem === undefined}>
				<ContextMenuTrigger className="flex min-h-0 flex-1 flex-col select-auto">
					<div
						ref={setScrollElement}
						role="tree"
						aria-label={t("previewPdfOutlinePane")}
						tabIndex={focusedRendered ? -1 : 0}
						className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto py-1 outline-none"
						onKeyDown={onKeyDown}
						onFocus={event => {
							if (event.target !== event.currentTarget) return

							const first = virtualRows.map(row => rows[row.index]).find(index => index !== undefined)

							if (first !== undefined) {
								setFocused(first)
								event.currentTarget.querySelector<HTMLElement>(`[data-item="${String(first)}"]`)?.focus()
							}
						}}
					>
						<div
							className="relative w-full"
							style={{ height: list.totalSize }}
						>
							{virtualRows.map(row => {
								const index = rows[row.index]
								const item = index === undefined ? undefined : outline[index]

								if (index === undefined || item === undefined) return null

								const parent = hasChildren(outline, index)
								const open = parent && !collapsed.has(index)

								return (
									<div
										key={index}
										role="treeitem"
										data-item={index}
										aria-level={item.depth + 1}
										aria-posinset={positions[index]?.posInSet}
										aria-setsize={positions[index]?.setSize}
										aria-expanded={parent ? open : undefined}
										aria-current={current === index ? "location" : undefined}
										aria-disabled={item.dest === null ? true : undefined}
										tabIndex={focused === index ? 0 : -1}
										className={cn(
											"absolute top-0 left-0 flex w-full cursor-default items-center gap-1 rounded-sm pr-2 text-sm focus-ring-row",
											current === index ? "bg-accent font-medium text-accent-foreground" : "hover:bg-accent/50",
											item.dest === null ? "text-muted-foreground" : undefined
										)}
										style={{
											height: ROW_HEIGHT,
											transform: `translateY(${String(row.start)}px)`,
											paddingInlineStart: `${String(0.25 + item.depth * 0.75)}rem`
										}}
										onFocus={() => {
											setFocused(index)
										}}
										onContextMenu={() => {
											setFocused(index)
										}}
										onClick={() => {
											setFocused(index)
											go(index)
										}}
									>
										{parent ? (
											<span
												aria-hidden="true"
												className="flex size-4 shrink-0 items-center justify-center"
												onClick={event => {
													event.stopPropagation()
													toggle(index)
												}}
											>
												{open ? (
													<ChevronDownIcon className="size-3.5" />
												) : (
													<ChevronRightIcon className="size-3.5" />
												)}
											</span>
										) : (
											<span className="size-4 shrink-0" />
										)}
										<span className="min-w-0 truncate">{item.title}</span>
									</div>
								)
							})}
						</div>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem
						onClick={() => {
							setPrompt({ kind: "rename", index: focused })
						}}
					>
						{t("previewPdfOutlineRename")}
					</ContextMenuItem>
					<ContextMenuItem
						onClick={() => {
							if (editor !== undefined && focusedItem !== undefined) {
								editor.run("outline.setPage", {
									path: outlinePath(outline, focused),
									was: focusedItem.title,
									page: page - 1
								})
							}
						}}
					>
						{t("previewPdfOutlineSetPage")}
					</ContextMenuItem>
					<ContextMenuSeparator />
					{(
						[
							["up", "previewPdfOutlineMoveUp"],
							["down", "previewPdfOutlineMoveDown"],
							["in", "previewPdfOutlineIndent"],
							["out", "previewPdfOutlineOutdent"]
						] as const
					).map(([direction, label]) => (
						<ContextMenuItem
							key={direction}
							disabled={outlineMove(outline, focused, direction) === null}
							onClick={() => {
								move(direction)
							}}
						>
							{t(label)}
						</ContextMenuItem>
					))}
					<ContextMenuSeparator />
					<ContextMenuItem
						variant="destructive"
						onClick={remove}
					>
						{t("previewPdfOutlineDelete")}
					</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
			{editor === undefined ? null : (
				<InputDialog
					open={prompt !== null}
					pending={false}
					title={prompt?.kind === "rename" ? t("previewPdfOutlineRenameTitle") : t("previewPdfOutlineAdd")}
					body={prompt?.kind === "rename" ? t("previewPdfOutlineRenameBody") : t("previewPdfOutlineAddBody", { page })}
					label={t("previewPdfOutlineName")}
					initialValue={prompt?.kind === "rename" ? (outline[prompt.index]?.title ?? "") : ""}
					maxLength={PDF_OUTLINE_TITLE_MAX}
					submitLabel={prompt?.kind === "rename" ? t("previewPdfOutlineRename") : t("previewPdfOutlineAddSubmit")}
					validate={value => value.trim().length > 0}
					onOpenChange={open => {
						if (!open) setPrompt(null)
					}}
					onSubmit={submitPrompt}
				/>
			)}
		</div>
	)
}

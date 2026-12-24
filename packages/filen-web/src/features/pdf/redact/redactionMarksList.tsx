import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useVirtualList } from "@/lib/virtualList"
import { focusWhenMounted } from "@/lib/focusWhenMounted"
import { XIcon } from "lucide-react"
import type { RedactionMark } from "@filen/office/core/pdfedit/redactVerify"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { EXPLAINED_DISABLED_CLASS } from "@/components/ui/tooltipIconButton"
import { markLabel } from "@/features/pdf/redact/redaction.logic"

// "Marked for redaction (n)": every pending mark in document order, each removable with ✕ (nothing is redacted until
// Apply redactions…), and the button opening the Apply redactions dialog. A removed mark hands focus to the mark now
// in its place (or the one before it, or the list's heading when none is left).

export interface RedactionMarksListProps {
	marks: readonly RedactionMark[]
	onSelect?: ((mark: RedactionMark) => void) | undefined
	onRemove: (mark: RedactionMark) => void
	onApply: () => void
	disabled?: boolean | undefined
	// Takes the height of its content, the rows a few lines at most, instead of all the height it is given.
	compact?: boolean | undefined
}

// The mark removed from its ✕ and where it was: focus moves on once the list no longer has it.
type RemovedMark = { readonly id: number; readonly index: number } | null

// The list's hold on the removed mark, kept by RedactionMarksList (which focuses the heading once the last one is gone).
interface Removal {
	peek: () => RemovedMark
	note: (mark: RemovedMark) => void
}

export function RedactionMarksList({ marks, onSelect, onRemove, onApply, disabled, compact }: RedactionMarksListProps) {
	const { t } = useTranslation("preview")
	const id = useId()
	const headingRef = useRef<HTMLHeadingElement | null>(null)
	const removed = useRef<RemovedMark>(null)
	const removal: Removal = {
		peek: () => removed.current,
		note: mark => {
			removed.current = mark
		}
	}

	// The last mark gone: the list unmounts, so the heading takes focus. A removal with marks left is the list's own.
	useEffect(() => {
		if (removed.current !== null && marks.length === 0) {
			removed.current = null
			headingRef.current?.focus()
		}
	}, [marks])

	return (
		<section
			aria-labelledby={`${id}-title`}
			className={`flex flex-col gap-2 p-3 ${compact === true ? "shrink-0" : "h-full min-h-0"}`}
		>
			<h2
				ref={headingRef}
				id={`${id}-title`}
				tabIndex={-1}
				className="text-sm font-semibold outline-none"
			>
				{t("previewPdfRedactMarked", { count: marks.length })}
			</h2>
			{marks.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("previewPdfRedactMarkedEmpty")}</p>
			) : (
				<MarkRows
					marks={marks}
					onSelect={onSelect}
					onRemove={onRemove}
					disabled={disabled}
					compact={compact === true}
					removal={removal}
				/>
			)}
			<Button
				disabled={marks.length === 0 || disabled === true}
				onClick={onApply}
			>
				{t("previewPdfRedactApply")}
			</Button>
		</section>
	)
}

// A row's two lines (20px and 16px) in its py-1.
const MARK_ROW_HEIGHT = 44
const OVERSCAN = 8

// Applying a search's findings marks each of them, thousands in a long document: the list is a window over fixed-height
// rows. Its own component, so a scroll step re-renders only this.
function MarkRows({
	marks,
	onSelect,
	onRemove,
	disabled,
	compact,
	removal
}: {
	marks: readonly RedactionMark[]
	onSelect: ((mark: RedactionMark) => void) | undefined
	onRemove: (mark: RedactionMark) => void
	disabled: boolean | undefined
	compact: boolean
	removal: Removal
}) {
	const { t } = useTranslation("preview")
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const list = useVirtualList({
		count: marks.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => MARK_ROW_HEIGHT,
		overscan: OVERSCAN,
		getItemKey: index => {
			const id = marks[index]?.id ?? 0

			// A mark written directly in its page has no object number (0).
			return id === 0 ? -1 - index : id
		}
	})

	// The ✕ of the mark now at `index`, once the virtualizer has its row mounted.
	function removeButton(index: number): HTMLElement | null {
		return scrollElement?.querySelector<HTMLElement>(`li[data-index="${String(index)}"] [data-mark-remove]`) ?? null
	}

	useEffect(() => {
		const gone = removal.peek()

		if (gone === null || marks.length === 0 || marks.some(mark => mark.id === gone.id)) {
			return
		}

		const index = Math.min(gone.index, marks.length - 1)

		removal.note(null)

		if (removeButton(index) === null) {
			list.handle.scrollToIndex(index)
		}

		// A row scrolled in from outside the window mounts on a later frame; a few are plenty.
		focusWhenMounted(list.handle, () => removeButton(index), 3)
	})

	return (
		<div
			ref={setScrollElement}
			className={`scrollbar-gutter-stable overflow-y-auto ${compact ? "max-h-[min(9rem,20dvh)] shrink-0" : "min-h-0 flex-1"}`}
		>
			<ul
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const mark = marks[row.index]

					if (mark === undefined) {
						return null
					}

					const index = row.index
					const label = markLabel(mark)
					const name = t(label.key, label.params)
					const removeLabel = t("previewPdfRedactRemoveMark", { index: index + 1, mark: name, page: mark.page + 1 })

					return (
						<li
							key={row.key}
							data-index={index}
							aria-posinset={index + 1}
							aria-setsize={marks.length}
							className="absolute top-0 left-0 flex w-full items-center gap-2 rounded-xl py-1 pr-1 pl-2 hover:bg-muted"
							style={{ height: MARK_ROW_HEIGHT, transform: `translateY(${String(row.start)}px)` }}
						>
							<button
								type="button"
								className="flex min-w-0 flex-1 flex-col items-start text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
								disabled={onSelect === undefined}
								onClick={() => {
									onSelect?.(mark)
								}}
							>
								<span className="max-w-full truncate">{name}</span>
								<span className="text-xs text-muted-foreground">{t("previewPdfPageNumber", { page: mark.page + 1 })}</span>
							</button>
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											data-mark-remove=""
											aria-label={removeLabel}
											className={EXPLAINED_DISABLED_CLASS}
											disabled={disabled === true || mark.id === 0}
											focusableWhenDisabled={mark.id === 0}
											onClick={() => {
												removal.note({ id: mark.id, index })
												onRemove(mark)
											}}
										>
											<XIcon aria-hidden />
										</Button>
									}
								/>
								<TooltipContent>{removeLabel}</TooltipContent>
							</Tooltip>
						</li>
					)
				})}
			</ul>
		</div>
	)
}

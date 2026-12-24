import { useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetLocale } from "@filen/office/core/sheet"
import { cn } from "@filen/shared"
import { shownRefersTo, type NameBase, type NameRow } from "@/features/spreadsheet/names/names.logic"
import { useVirtualList } from "@/lib/virtualList"

const ROW_HEIGHT = 32
const OVERSCAN = 8
const NO_ROWS: readonly NameRow[] = []

export interface NameListProps {
	// null while the names are being read.
	rows: readonly NameRow[] | null
	selectedKey: string | null
	locale: SheetLocale
	base: NameBase
	canEdit: boolean
	onSelect: (row: NameRow) => void
	onEdit: (row: NameRow) => void
	onDelete: (row: NameRow) => void
}

// The Name Manager's names as a window over fixed-height rows: a workbook of thousands of names draws (and localizes
// the formula of) only the rows in view.
export function NameList({ rows, selectedKey, locale, base, canEdit, onSelect, onEdit, onDelete }: NameListProps) {
	const { t } = useTranslation("preview")
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const shown = rows ?? NO_ROWS
	const list = useVirtualList({
		count: shown.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		getItemKey: index => shown[index]?.key ?? index
	})

	return (
		<div
			ref={setScrollElement}
			role="listbox"
			aria-label={t("previewSheetNamesManagerTitle")}
			className="max-h-72 overflow-y-auto"
		>
			{rows !== null && rows.length === 0 ? (
				<p className="px-3 py-6 text-center text-sm text-muted-foreground">{t("previewSheetNamesEmpty")}</p>
			) : (
				<div
					className="relative w-full"
					style={{ height: list.totalSize }}
				>
					{list.virtualItems.map(item => {
						const row = shown[item.index]

						if (row === undefined) return null

						const selected = row.key === selectedKey

						return (
							<div
								key={item.key}
								role="option"
								tabIndex={0}
								aria-selected={selected}
								className={cn(
									"absolute top-0 left-0 grid w-full cursor-default grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] items-center gap-2 px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
									selected ? "bg-accent text-accent-foreground" : "hover:bg-muted"
								)}
								style={{ height: ROW_HEIGHT, transform: `translateY(${String(item.start)}px)` }}
								onClick={() => {
									onSelect(row)
								}}
								onDoubleClick={() => {
									if (canEdit) onEdit(row)
								}}
								onKeyDown={event => {
									if (event.key === "Enter" && canEdit) onEdit(row)
									else if (event.key === "Delete" && canEdit) onDelete(row)
									else if (event.key === " ") onSelect(row)
									else return

									event.preventDefault()
								}}
							>
								<span className="truncate">{row.name}</span>
								<span className="truncate font-mono text-xs leading-5">{shownRefersTo(row.entry, locale, base)}</span>
								<span className="truncate">{row.scope ?? t("previewSheetNamesScopeWorkbook")}</span>
							</div>
						)
					})}
				</div>
			)}
		</div>
	)
}

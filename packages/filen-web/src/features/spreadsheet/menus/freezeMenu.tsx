import { useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDownIcon, SnowflakeIcon } from "lucide-react"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { FREEZE_ITEMS, freezeEnabled } from "@/features/spreadsheet/menus/structureCommands"
import type { FreezeCell, FreezeTarget } from "@/features/spreadsheet/menus/structure.logic"

// The toolbar's freeze menu: panes at the active cell, the top row, the first column, or none.
export function FreezeMenu({
	grid,
	disabled,
	onFreeze,
	origin
}: {
	grid: GridFields<"selection" | "layout">
	disabled: boolean
	// Freezes as the grid's view stands (SheetBody's freeze).
	onFreeze: (target: FreezeTarget) => void
	// The first row and column the grid shows, read as the menu opens.
	origin: () => FreezeCell
}) {
	const { t } = useTranslation("preview")
	const [shown, setShown] = useState<FreezeCell>({ row: 0, col: 0 })

	return (
		<DropdownMenu
			onOpenChange={open => {
				if (open) {
					setShown(origin())
				}
			}}
		>
			<Tooltip>
				<TooltipTrigger
					render={
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="sm"
									disabled={disabled}
									aria-label={t("previewSheetFreeze")}
									className="shrink-0 gap-0.5 px-1.5"
								>
									<SnowflakeIcon />
									<ChevronDownIcon className="size-3" />
								</Button>
							}
						/>
					}
				/>
				<TooltipContent>{t("previewSheetFreeze")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent data-preview-surface>
				{FREEZE_ITEMS.map(item => (
					<DropdownMenuItem
						key={item.target}
						disabled={!freezeEnabled(grid, item.target, shown)}
						onClick={() => {
							onFreeze(item.target)
						}}
					>
						{t(item.key)}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

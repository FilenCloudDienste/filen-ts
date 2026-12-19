import { useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { ChevronRightIcon } from "lucide-react"
import { iconSetIndex, type SheetCellIcon, type SheetRgb } from "@filen/office/core/sheet"
import { drawIcon, iconShape } from "@filen/office/react/sheet"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { anyOffered, hexColor, type LookPick, type OfferedLooks } from "@/features/spreadsheet/data/cellLooks.logic"

// The colours and icons a column's cells show, drawn as the menus and the Sort dialog offer them: a fill as a swatch,
// a font colour as a letter in it, an icon as the grid draws it.

const ICON_SIZE = 16

export function IconGlyph({ icon }: { icon: SheetCellIcon }) {
	const ref = useRef<HTMLCanvasElement>(null)

	useEffect(() => {
		const canvas = ref.current
		const shape = icon.iconId < 0 ? null : iconShape(iconSetIndex(icon.iconSet), icon.iconId)
		const context = canvas?.getContext("2d") ?? null

		if (canvas === null || context === null) return

		const ratio = window.devicePixelRatio || 1

		canvas.width = ICON_SIZE * ratio
		canvas.height = ICON_SIZE * ratio
		context.setTransform(ratio, 0, 0, ratio, 0, 0)
		context.clearRect(0, 0, ICON_SIZE, ICON_SIZE)

		if (shape !== null) drawIcon(context, shape, 0, 0, ICON_SIZE)
	}, [icon.iconSet, icon.iconId])

	return (
		<canvas
			ref={ref}
			aria-hidden
			className="size-4 shrink-0"
		/>
	)
}

// A look's swatch and its name.
export function LookLabel({ look }: { look: LookPick }) {
	const { t } = useTranslation("preview")

	if (look.kind === "icon") {
		return (
			<span className="flex min-w-0 items-center gap-2">
				<IconGlyph icon={look} />
				<span className="truncate">
					{look.iconId < 0 ? t("previewSheetLooksNoIcon") : t("previewSheetLooksIcon", { number: look.iconId + 1 })}
				</span>
			</span>
		)
	}

	const color: SheetRgb | null = look.color

	return (
		<span className="flex min-w-0 items-center gap-2">
			{look.kind === "cellColor" ? (
				<span
					aria-hidden
					className="size-4 shrink-0 rounded-sm border border-border"
					style={color === null ? undefined : { backgroundColor: hexColor(color) }}
				/>
			) : (
				<span
					aria-hidden
					className="w-4 shrink-0 text-center font-semibold"
					style={color === null ? undefined : { color: hexColor(color) }}
				>
					A
				</span>
			)}
			<span className="truncate">
				{color === null
					? t(look.kind === "cellColor" ? "previewSheetLooksNoFill" : "previewSheetLooksAutomatic")
					: hexColor(color).toUpperCase()}
			</span>
		</span>
	)
}

// Sort by color or Filter by color: the column's cell colours, font colours and icons, one picked.
export function LooksMenu({
	label,
	looks,
	disabled,
	side,
	onPick
}: {
	label: string
	looks: OfferedLooks
	disabled: boolean
	side: "left" | "right"
	onPick: (look: LookPick) => void
}) {
	const { t } = useTranslation("preview")
	const groups = [
		{ key: "previewSheetLooksCellColor", picks: looks.fills.map(color => ({ kind: "cellColor", color }) as const) },
		{ key: "previewSheetLooksFontColor", picks: looks.fonts.map(color => ({ kind: "fontColor", color }) as const) },
		{
			key: "previewSheetLooksCellIcon",
			picks: looks.icons.map(icon => ({ kind: "icon", iconSet: icon.iconSet, iconId: icon.iconId }) as const)
		}
	] as const

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				disabled={disabled || !anyOffered(looks)}
				render={
					<button
						type="button"
						className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-sm hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
					>
						<span className="flex-1">{label}</span>
						<ChevronRightIcon className="size-4 rtl:rotate-180" />
					</button>
				}
			/>
			<DropdownMenuContent
				data-preview-surface
				side={side}
				align="start"
				className="max-h-96 overflow-y-auto"
			>
				{groups.map(group =>
					group.picks.length === 0 ? null : (
						<DropdownMenuGroup key={group.key}>
							<DropdownMenuLabel>{t(group.key)}</DropdownMenuLabel>
							{group.picks.map((pick, index) => (
								<DropdownMenuItem
									key={index}
									onClick={() => {
										onPick(pick)
									}}
								>
									<LookLabel look={pick} />
								</DropdownMenuItem>
							))}
						</DropdownMenuGroup>
					)
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

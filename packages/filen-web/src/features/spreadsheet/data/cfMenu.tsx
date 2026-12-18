import { useTranslation } from "react-i18next"
import { HighlighterIcon } from "lucide-react"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger
} from "@/components/ui/dropdown-menu"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import {
	CF_BAR_COLORS,
	CF_HIGHLIGHT_ITEMS,
	CF_ICON_GROUPS,
	CF_SCALES,
	CF_TOP_ITEMS,
	cssRgb,
	dataBarPreset,
	iconPreset,
	scalePreset,
	type CfMenuAction
} from "@/features/spreadsheet/data/cf.logic"

// The ribbon's Conditional formatting menu, as Excel's: highlight and top/bottom rules (each a quick dialog), data
// bar, colour scale and icon set presets applied to the selection, a new rule, clearing and the rules manager.

export function ConditionalFormattingMenu({ run }: { run: ((action: CfMenuAction) => void) | undefined }) {
	const { t } = useTranslation("preview")
	const disabled = run === undefined
	const send = (action: CfMenuAction) => () => {
		run?.(action)
	}

	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={t("previewSheetCf")}
				icon={<HighlighterIcon />}
				text={t("previewSheetCf")}
				disabled={disabled}
			/>
			<DropdownMenuContent data-preview-surface>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfHighlight")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						{CF_HIGHLIGHT_ITEMS.map(item => (
							<DropdownMenuItem
								key={item.quick}
								onClick={send({ kind: "quick", quick: item.quick })}
							>
								{t(item.key)}
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfTopBottom")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						{CF_TOP_ITEMS.map(item => (
							<DropdownMenuItem
								key={item.quick}
								onClick={send({ kind: "quick", quick: item.quick })}
							>
								{t(item.key)}
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuSeparator />
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfDataBars")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						{([true, false] as const).map(gradient => (
							<DropdownMenuGroup key={String(gradient)}>
								<DropdownMenuLabel>
									{t(gradient ? "previewSheetCfGradientFill" : "previewSheetCfSolidFill")}
								</DropdownMenuLabel>
								{CF_BAR_COLORS.map(color => (
									<DropdownMenuItem
										key={color.key}
										onClick={send({ kind: "apply", rule: dataBarPreset(color.rgb, gradient) })}
									>
										<span
											aria-hidden="true"
											className="h-3 w-6 rounded-sm ring-1 ring-border"
											style={{
												background: gradient
													? `linear-gradient(to right, ${cssRgb(color.rgb)}, #ffffff)`
													: cssRgb(color.rgb)
											}}
										/>
										{t("previewSheetCfDataBarPreset", { color: t(color.key) })}
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfColorScales")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						{CF_SCALES.map(scale => (
							<DropdownMenuItem
								key={scale.key}
								onClick={send({ kind: "apply", rule: scalePreset(scale.colors) })}
							>
								<span
									aria-hidden="true"
									className="h-3 w-6 rounded-sm ring-1 ring-border"
									style={{ background: `linear-gradient(to right, ${scale.colors.map(cssRgb).join(", ")})` }}
								/>
								{t(scale.key)}
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfIconSets")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						{CF_ICON_GROUPS.map(group => (
							<DropdownMenuGroup key={group.key}>
								<DropdownMenuLabel>{t(group.key)}</DropdownMenuLabel>
								{group.sets.map(entry => (
									<DropdownMenuItem
										key={entry.set}
										onClick={send({ kind: "apply", rule: iconPreset(entry.set) })}
									>
										{t(entry.key)}
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuSeparator />
				<DropdownMenuItem onClick={send({ kind: "newRule" })}>{t("previewSheetCfNewRule")}</DropdownMenuItem>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewSheetCfClear")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-preview-surface>
						<DropdownMenuItem onClick={send({ kind: "clear", sheet: false })}>
							{t("previewSheetCfClearSelection")}
						</DropdownMenuItem>
						<DropdownMenuItem onClick={send({ kind: "clear", sheet: true })}>{t("previewSheetCfClearSheet")}</DropdownMenuItem>
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuItem onClick={send({ kind: "manage" })}>{t("previewSheetCfManage")}</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

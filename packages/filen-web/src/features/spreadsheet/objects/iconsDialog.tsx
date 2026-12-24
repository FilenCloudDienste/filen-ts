import { useState, type MouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { icons } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { iconLabel, iconSvg, matchingIcons, MAX_LISTED_ICONS } from "@/features/spreadsheet/objects/icons.logic"

// Insert ▸ Icons: the bundled icon set, searched by name; the icon picked goes in as a picture (an SVG drawn in black,
// with its PNG for readers without SVG). Only the first icons a search matches are drawn.

const NAMES = Object.keys(icons) as (keyof typeof icons)[]

export function IconsDialog({ onClose, onPick }: { onClose: () => void; onPick: (svg: string, name: string) => void }) {
	const { t } = useTranslation("preview")
	const [query, setQuery] = useState("")
	const matches = matchingIcons(NAMES, query)

	const pick = (event: MouseEvent<HTMLButtonElement>, name: string): void => {
		const drawn = event.currentTarget.querySelector("svg")

		if (drawn !== null) onPick(iconSvg(drawn), iconLabel(name))
	}

	return (
		<Dialog
			open
			onOpenChange={open => {
				if (!open) onClose()
			}}
		>
			<DialogContent className="max-h-[calc(100dvh-2rem)] sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>{t("previewSheetIconsTitle")}</DialogTitle>
					<DialogDescription>{t("previewSheetIconsDescription")}</DialogDescription>
				</DialogHeader>
				<Input
					autoFocus
					type="search"
					aria-label={t("previewSheetIconsSearch")}
					placeholder={t("previewSheetIconsSearch")}
					value={query}
					onChange={event => {
						setQuery(event.target.value)
					}}
				/>
				<div
					role="list"
					className="grid max-h-80 grid-cols-8 gap-1 overflow-y-auto"
				>
					{matches.slice(0, MAX_LISTED_ICONS).map(name => {
						const Icon = icons[name]
						const label = iconLabel(name)

						return (
							<div
								key={name}
								role="listitem"
							>
								<button
									type="button"
									title={label}
									aria-label={label}
									className="flex aspect-square w-full items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
									onClick={event => {
										pick(event, name)
									}}
								>
									<Icon className="size-6" />
								</button>
							</div>
						)
					})}
				</div>
				{matches.length === 0 ? <p className="text-muted-foreground">{t("previewSheetIconsNone")}</p> : null}
				{matches.length > MAX_LISTED_ICONS ? <p className="text-muted-foreground">{t("previewSheetIconsMore")}</p> : null}
			</DialogContent>
		</Dialog>
	)
}

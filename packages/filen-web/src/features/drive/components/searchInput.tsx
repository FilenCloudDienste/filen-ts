import { useRef } from "react"
import { useTranslation } from "react-i18next"
import { SearchIcon, XIcon } from "lucide-react"
import { isImeKeydown } from "@filen/shared/keymap"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { Kbd } from "@/lib/keymap/kbd"
import { hasCommandModifier } from "@/lib/rowKeys"
import { KEEP_SELECTION_PROPS } from "@/features/drive/lib/clickAway.logic"
import { Input } from "@/components/ui/input"
import { cn } from "@filen/shared"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"

export interface SearchInputProps {
	// The registered action that focuses this box (mod+f by default), shown as its hint.
	action: string
	// Placeholder and accessible name.
	label: string
	value: string
	onChange: (value: string) => void
	onClear: () => void
	// ArrowDown in the box: the list it filters takes focus, on its cursor item.
	onFocusList?: (() => void) | undefined
}

export function SearchInput({ action, label, value, onChange, onClear, onFocusList }: SearchInputProps) {
	const { t } = useTranslation("drive")
	const inputRef = useRef<HTMLInputElement>(null)

	// drive.search is defined in features/drive/lib/keymap.ts. Every browser intercepts mod+f for its own find-in-page, which the
	// listing takes over. Stands down under any open dialog or menu (the preview overlay, the startup
	// reminders and the narrow-viewport sidebar drawer included): focus would land on this input behind that
	// surface's focus trap, and the key stays that layer's.
	useAction(
		action,
		keyboardEvent => {
			keyboardEvent.preventDefault()
			inputRef.current?.focus()
		},
		OUTSIDE_OVERLAYS
	)

	return (
		// min-w-0: the input's own intrinsic width is this wrapper's flex floor otherwise, and the controls
		// row beside it cannot shrink at all — on a narrow card the box would be pushed past the content
		// card's edge instead of narrowing. A container: below 12rem the shortcut hint drops and its padding
		// with it, or the two chips' padding alone outgrows the width a phone-width row gives the box.
		<div
			className="@container/search relative w-full max-w-xs min-w-0"
			{...KEEP_SELECTION_PROPS}
		>
			<SearchIcon
				aria-hidden="true"
				className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
			/>
			<Input
				ref={inputRef}
				type="search"
				aria-label={label}
				placeholder={label}
				value={value}
				onChange={event => {
					onChange(event.target.value)
				}}
				onKeyDown={event => {
					// Input-local, not a registered action — the listbox's own Escape (drive.clearSelection)
					// must stay untouched; this only ever fires while the search box itself has focus.
					// An input method's Escape cancels its composition, not the search.
					if (event.key === "Escape" && !isImeKeydown(event.nativeEvent)) {
						event.preventDefault()
						onClear()
					}

					// A one-line box has nowhere for ArrowDown to go, so it goes to the results, as a search field
					// over a list does.
					if (
						onFocusList !== undefined &&
						event.key === "ArrowDown" &&
						!event.shiftKey &&
						!hasCommandModifier(event) &&
						!isImeKeydown(event.nativeEvent)
					) {
						event.preventDefault()
						onFocusList()
					}
				}}
				// The engine's own cancel glyph would sit beside the clear button below. The right padding clears
				// whichever sits at the end: the shortcut hint while empty (two key chips), else that button. The
				// placeholder names the directory and can be long, so it ellipsizes before the hint.
				className={cn(
					"pl-8 text-ellipsis [&::-webkit-search-cancel-button]:appearance-none",
					value.length > 0 ? "pr-8" : "pr-8 @[12rem]/search:pr-16"
				)}
			/>
			{/* Flex, not a block: a block would seat the Kbd badge on a text line's baseline, off-center. */}
			<div
				className={cn(
					"absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center",
					value.length === 0 && "hidden @[12rem]/search:flex"
				)}
			>
				{value.length > 0 ? (
					<TooltipIconButton
						size="icon-xs"
						label={t("driveSearchClear")}
						onClick={onClear}
					>
						<XIcon />
					</TooltipIconButton>
				) : (
					<Kbd action={action} />
				)}
			</div>
		</div>
	)
}

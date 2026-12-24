import { MoreHorizontalIcon } from "lucide-react"
import { DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip"
import { RowTooltipContent } from "@/components/lazyTooltip"
import { stopRowPropagation } from "@/lib/domEvents"
import { REVEAL_CLASS } from "@/components/rowReveal"

export interface RowMenuTriggerProps {
	label: string
	reveal: keyof typeof REVEAL_CLASS
	tabIndex?: number
	// The menu has nothing to offer: the trigger opens nothing, but keeps its place and its focus.
	disabled?: boolean
}

// Hover-revealed ⋯ trigger for a list row or grid tile; render inside the row's <DropdownMenu>.
export function RowMenuTrigger({ label, reveal, tabIndex, disabled }: RowMenuTriggerProps) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-xs"
								aria-label={label}
								tabIndex={tabIndex}
								disabled={disabled}
								focusableWhenDisabled={disabled}
								className={REVEAL_CLASS[reveal]}
								// Disabled, the button drops onClick, and the click would reach the row.
								onClickCapture={disabled === true ? stopRowPropagation : undefined}
								onClick={stopRowPropagation}
								onDoubleClick={stopRowPropagation}
							>
								<MoreHorizontalIcon className={disabled === true ? "opacity-50" : undefined} />
							</Button>
						}
					/>
				}
			/>
			<RowTooltipContent>{label}</RowTooltipContent>
		</Tooltip>
	)
}

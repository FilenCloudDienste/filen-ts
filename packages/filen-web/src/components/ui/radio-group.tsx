import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { Radio as RadioPrimitive } from "@base-ui/react/radio"
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group"
import type { BaseUIEvent } from "@base-ui/react/types"

import { cn } from "@filen/shared"
import { INVALID_RING_CLASS } from "@/components/ui/surface"

// Only an arrow key on a radio is the group's. Any other control inside it, or in a popup it renders, keeps its own:
// Base UI would move focus to a radio, and take the next focus of a radio for a choice.
function leaveArrowsToControl(event: BaseUIEvent<ReactKeyboardEvent<HTMLDivElement>>): void {
	if (event.key.startsWith("Arrow") && event.target instanceof Element && event.target.closest("[role=radio]") === null) {
		event.preventBaseUIHandler()
	}
}

function RadioGroup({ className, onKeyDown, onKeyDownCapture, ...props }: RadioGroupPrimitive.Props) {
	return (
		<RadioGroupPrimitive
			data-slot="radio-group"
			className={cn("grid w-full gap-3", className)}
			onKeyDown={event => {
				onKeyDown?.(event)
				leaveArrowsToControl(event)
			}}
			// Both phases: the capture one marks the group as moved through by keyboard.
			onKeyDownCapture={event => {
				onKeyDownCapture?.(event)
				leaveArrowsToControl(event)
			}}
			{...props}
		/>
	)
}

// The unselected ring is the only boundary of an empty radio, so it keeps --muted-foreground (3:1 or more
// against card, dialog and popover surfaces) even while focused; focus shows as the ring halo.
function RadioGroupItem({ className, ...props }: RadioPrimitive.Root.Props) {
	return (
		<RadioPrimitive.Root
			data-slot="radio-group-item"
			className={cn(
				"group/radio-group-item peer relative flex aspect-square size-4 shrink-0 rounded-2xl border border-muted-foreground bg-input/90 focus-ring outline-none group-has-[:focus-visible]/field-label:ring-0 after:absolute after:-inset-x-3 after:-inset-y-2 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50",
				INVALID_RING_CLASS,
				// The shared dark invalid border is half-strength (2.3:1); an empty radio has no other edge.
				"dark:aria-invalid:border-destructive",
				className
			)}
			{...props}
		>
			<RadioPrimitive.Indicator
				data-slot="radio-group-indicator"
				className="flex size-4 items-center justify-center"
			>
				<span className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary-foreground dark:size-2.5" />
			</RadioPrimitive.Indicator>
		</RadioPrimitive.Root>
	)
}

export { RadioGroup, RadioGroupItem }

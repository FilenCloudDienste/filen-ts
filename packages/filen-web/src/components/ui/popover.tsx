"use client"

import { use, useState } from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"

import { cn } from "@filen/shared"
import { SuspendDragRegions } from "@/components/ui/suspendDragRegions"
import { PopupAnchorInBand, anchorInWindowBand, positionerAnchorInBand, usePopupCollisionPadding } from "@/lib/popupCollisionPadding"

// Notes whether the trigger that opens it sits under the window buttons' band, for the positioner.
function Popover<Payload>({ onOpenChange, ...props }: PopoverPrimitive.Root.Props<Payload>) {
	const [inBand, setInBand] = useState(false)

	return (
		<PopupAnchorInBand value={inBand}>
			<PopoverPrimitive.Root
				{...props}
				onOpenChange={(open, eventDetails) => {
					if (open) {
						setInBand(anchorInWindowBand(eventDetails))
					}

					onOpenChange?.(open, eventDetails)
				}}
			/>
		</PopupAnchorInBand>
	)
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
	return (
		<PopoverPrimitive.Trigger
			data-slot="popover-trigger"
			{...props}
		/>
	)
}

// Rendered inside the Portal, so only an open popover follows the padding.
function PopoverPositioner({
	align,
	side,
	anchor,
	children
}: Pick<PopoverPrimitive.Positioner.Props, "align" | "side" | "anchor" | "children">) {
	const padding = usePopupCollisionPadding(positionerAnchorInBand(anchor, use(PopupAnchorInBand)))

	return (
		<PopoverPrimitive.Positioner
			align={align}
			alignOffset={0}
			side={side}
			sideOffset={4}
			anchor={anchor}
			collisionPadding={padding}
			className="isolate z-50"
		>
			{children}
		</PopoverPrimitive.Positioner>
	)
}

function PopoverContent({
	className,
	align: alignProp,
	side: sideProp,
	anchor,
	...props
}: PopoverPrimitive.Popup.Props &
	// anchor: a popover without a trigger (one shown at a selection).
	Pick<PopoverPrimitive.Positioner.Props, "align" | "side" | "anchor">) {
	// Not destructuring defaults, which the React Compiler cannot lower.
	const align = alignProp ?? "center"
	const side = sideProp ?? "bottom"

	return (
		<PopoverPrimitive.Portal>
			<SuspendDragRegions />
			<PopoverPositioner
				align={align}
				side={side}
				anchor={anchor}
			>
				<PopoverPrimitive.Popup
					data-slot="popover-content"
					className={cn(
						"z-50 flex w-72 origin-(--transform-origin) flex-col gap-4 rounded-3xl bg-popover p-4 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/5 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 dark:ring-foreground/10 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
						className
					)}
					{...props}
				/>
			</PopoverPositioner>
		</PopoverPrimitive.Portal>
	)
}

export { Popover, PopoverContent, PopoverTrigger }

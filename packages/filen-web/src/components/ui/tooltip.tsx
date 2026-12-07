import { use } from "react"
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"

import { cn } from "@filen/shared"
import { isFocusReturn, TOOLTIP_POSITIONER_CLASS } from "@/components/ui/tooltip.logic"
import { PopupAnchorInBand, usePopupCollisionPadding, usePopupRootAnchor, usePopupTriggerRef } from "@/lib/popupCollisionPadding"

function TooltipProvider({ ...props }: Omit<TooltipPrimitive.Provider.Props, "delay">) {
	return (
		<TooltipPrimitive.Provider
			data-slot="tooltip-provider"
			delay={0}
			{...props}
		/>
	)
}

// A trigger given focus back by a closing popup opens no tooltip: it would cover what sits beside the trigger and take
// the next Escape, which the user meant for the layer under it.
function Tooltip({ onOpenChange, ...props }: TooltipPrimitive.Root.Props) {
	const { anchor, opened } = usePopupRootAnchor(props.open)

	return (
		<PopupAnchorInBand value={anchor}>
			<TooltipPrimitive.Root
				{...props}
				onOpenChange={(open, eventDetails) => {
					if (open && eventDetails.reason === "trigger-focus" && isFocusReturn(eventDetails.event, eventDetails.trigger)) {
						eventDetails.cancel()

						return
					}

					if (open) {
						opened(eventDetails)
					}

					onOpenChange?.(open, eventDetails)
				}}
			/>
		</PopupAnchorInBand>
	)
}

function TooltipTrigger({ ref, ...props }: TooltipPrimitive.Trigger.Props) {
	return (
		<TooltipPrimitive.Trigger
			data-slot="tooltip-trigger"
			{...props}
			ref={usePopupTriggerRef(ref)}
		/>
	)
}

// Rendered inside the Portal, so only an open tooltip follows the padding.
function TooltipPositioner({ side, children }: Pick<TooltipPrimitive.Positioner.Props, "side" | "children">) {
	const padding = usePopupCollisionPadding(use(PopupAnchorInBand).inBand)

	return (
		<TooltipPrimitive.Positioner
			align="center"
			alignOffset={0}
			side={side}
			sideOffset={4}
			collisionPadding={padding}
			className={TOOLTIP_POSITIONER_CLASS}
		>
			{children}
		</TooltipPrimitive.Positioner>
	)
}

function TooltipContent({
	className,
	side: sideProp,
	children,
	...props
}: TooltipPrimitive.Popup.Props & Pick<TooltipPrimitive.Positioner.Props, "side">) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const side = sideProp ?? "top"

	return (
		<TooltipPrimitive.Portal>
			<TooltipPositioner side={side}>
				<TooltipPrimitive.Popup
					data-slot="tooltip-content"
					className={cn(
						"z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-xl bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-lg data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
						className
					)}
					{...props}
				>
					{children}
					<TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:translate-x-[1.5px] data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:translate-x-[-1.5px] data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:translate-x-[-1.5px] data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:translate-x-[1.5px] data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5" />
				</TooltipPrimitive.Popup>
			</TooltipPositioner>
		</TooltipPrimitive.Portal>
	)
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }

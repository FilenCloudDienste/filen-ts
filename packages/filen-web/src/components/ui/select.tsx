import * as React from "react"
import { Select as SelectPrimitive } from "@base-ui/react/select"

import { cn } from "@filen/shared"
import { ChevronDownIcon, CheckIcon, ChevronUpIcon } from "lucide-react"
import { FIELD_CONTROL_CLASS, INVALID_RING_CLASS } from "@/components/ui/surface"
import { MENU_POPUP_CLASS } from "@/components/ui/menuStyles"
import {
	POPUP_EDGE_PADDING,
	PopupAnchorInBand,
	usePopupCollisionPadding,
	usePopupRootAnchor,
	usePopupTriggerRef
} from "@/lib/popupCollisionPadding"

// Notes whether the trigger that opens it sits under the window buttons' band, for the positioner.
function Select<Value, Multiple extends boolean | undefined = false>({
	onOpenChange,
	...props
}: SelectPrimitive.Root.Props<Value, Multiple>) {
	const { anchor, opened } = usePopupRootAnchor(props.open)

	return (
		<PopupAnchorInBand value={anchor}>
			<SelectPrimitive.Root
				{...props}
				onOpenChange={(open, eventDetails) => {
					if (open) {
						opened(eventDetails)
					}

					onOpenChange?.(open, eventDetails)
				}}
			/>
		</PopupAnchorInBand>
	)
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
	return (
		<SelectPrimitive.Group
			data-slot="select-group"
			className={cn("scroll-my-1.5 p-1", className)}
			{...props}
		/>
	)
}

function SelectLabel({ className, ...props }: SelectPrimitive.GroupLabel.Props) {
	return (
		<SelectPrimitive.GroupLabel
			data-slot="select-label"
			className={cn("px-2 py-1 text-xs text-muted-foreground", className)}
			{...props}
		/>
	)
}

function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
	return (
		<SelectPrimitive.Value
			data-slot="select-value"
			className={cn("flex flex-1 text-left", className)}
			{...props}
		/>
	)
}

function SelectTrigger({
	className,
	size: sizeProp,
	children,
	ref,
	...props
}: SelectPrimitive.Trigger.Props & {
	size?: "sm" | "default"
}) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const size = sizeProp ?? "default"

	return (
		<SelectPrimitive.Trigger
			data-slot="select-trigger"
			data-size={size}
			className={cn(
				"flex w-fit items-center justify-between gap-1.5 px-3 py-2 text-sm whitespace-nowrap data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
				FIELD_CONTROL_CLASS,
				INVALID_RING_CLASS,
				className
			)}
			{...props}
			ref={usePopupTriggerRef(ref)}
		>
			{children}
			<SelectPrimitive.Icon render={<ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />} />
		</SelectPrimitive.Trigger>
	)
}

// Rendered inside the Portal, so only a mounted list follows the padding. Item-aligned, the list sits over the trigger
// (side "none") and ignores the vertical collision padding, keeping only its margins from the viewport. Equal top and
// bottom margins cancel in that layout, so the list stays aligned with the trigger and clamps below the window buttons'
// strip only when it would reach past it.
function SelectPositioner({ children }: Pick<SelectPrimitive.Positioner.Props, "children">) {
	const padding = usePopupCollisionPadding(React.use(PopupAnchorInBand).inBand)
	const strip = padding.top > POPUP_EDGE_PADDING

	return (
		<SelectPrimitive.Positioner
			side="bottom"
			sideOffset={4}
			align="center"
			alignOffset={0}
			alignItemWithTrigger
			collisionPadding={padding}
			className={strip ? "isolate z-50 data-[side=none]:my-(--popup-collision-top)" : "isolate z-50"}
			style={strip ? ({ "--popup-collision-top": `${String(padding.top)}px` } as React.CSSProperties) : undefined}
		>
			{children}
		</SelectPrimitive.Positioner>
	)
}

// The list inside the popup is the listbox (the popup is presentational): a name given here is the list's.
function SelectContent({ className, children, "aria-label": label, "aria-labelledby": labelledBy, ...props }: SelectPrimitive.Popup.Props) {
	return (
		<SelectPrimitive.Portal>
			<SelectPositioner>
				<SelectPrimitive.Popup
					data-slot="select-content"
					className={cn(MENU_POPUP_CLASS, "isolate w-(--anchor-width) min-w-36", className)}
					{...props}
				>
					<SelectScrollUpButton />
					<SelectPrimitive.List
						aria-label={label}
						aria-labelledby={labelledBy}
					>
						{children}
					</SelectPrimitive.List>
					<SelectScrollDownButton />
				</SelectPrimitive.Popup>
			</SelectPositioner>
		</SelectPrimitive.Portal>
	)
}

function SelectItem({ className, children, ...props }: SelectPrimitive.Item.Props) {
	return (
		<SelectPrimitive.Item
			data-slot="select-item"
			className={cn(
				"relative flex min-h-7 w-full items-center gap-2 rounded-lg py-1.5 pr-8 pl-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
				className
			)}
			{...props}
		>
			<SelectPrimitive.ItemText className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">{children}</SelectPrimitive.ItemText>
			<SelectPrimitive.ItemIndicator
				render={<span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />}
			>
				<CheckIcon className="pointer-events-none" />
			</SelectPrimitive.ItemIndicator>
		</SelectPrimitive.Item>
	)
}

function SelectSeparator({ className, ...props }: SelectPrimitive.Separator.Props) {
	return (
		<SelectPrimitive.Separator
			data-slot="select-separator"
			className={cn("pointer-events-none -mx-1 my-1 h-px bg-border/50", className)}
			{...props}
		/>
	)
}

function SelectScrollUpButton({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.ScrollUpArrow>) {
	return (
		<SelectPrimitive.ScrollUpArrow
			data-slot="select-scroll-up-button"
			className={cn(
				"top-0 z-10 flex w-full items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
				className
			)}
			{...props}
		>
			<ChevronUpIcon />
		</SelectPrimitive.ScrollUpArrow>
	)
}

function SelectScrollDownButton({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.ScrollDownArrow>) {
	return (
		<SelectPrimitive.ScrollDownArrow
			data-slot="select-scroll-down-button"
			className={cn(
				"bottom-0 z-10 flex w-full items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
				className
			)}
			{...props}
		>
			<ChevronDownIcon />
		</SelectPrimitive.ScrollDownArrow>
	)
}

export { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue }

"use client"

import { Menu as MenuPrimitive } from "@base-ui/react/menu"

import { cn } from "@filen/shared"
import { stopMenuContextMenu, stopRowPropagation } from "@/lib/domEvents"
import { ChevronRightIcon, CheckIcon } from "lucide-react"
import { MENU_POPUP_CLASS, menuEntryDisabledClass } from "@/components/ui/menuStyles"
import {
	PopupAnchorInBand,
	usePopupCollisionPadding,
	usePopupRootAnchor,
	usePopupTriggerRef,
	usePositionerAnchorInBand
} from "@/lib/popupCollisionPadding"

const ITEM_CLASS =
	"relative flex min-h-7 items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive"

const CHECK_ITEM_CLASS =
	"relative flex min-h-7 items-center gap-2 rounded-lg py-1.5 pr-8 pl-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"

const CHECK_INDICATOR_CLASS = "pointer-events-none absolute right-2 flex items-center justify-center"

// Notes whether the trigger that opens it sits under the window buttons' band, for the positioner (and its submenus').
function DropdownMenu<Payload>({ onOpenChange, ...props }: MenuPrimitive.Root.Props<Payload>) {
	const { anchor, opened } = usePopupRootAnchor(props.open)

	return (
		<PopupAnchorInBand value={anchor}>
			<MenuPrimitive.Root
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

function DropdownMenuTrigger({ ref, ...props }: MenuPrimitive.Trigger.Props) {
	return (
		<MenuPrimitive.Trigger
			data-slot="dropdown-menu-trigger"
			{...props}
			ref={usePopupTriggerRef(ref)}
		/>
	)
}

// Rendered inside the Portal, so only an open menu follows the padding.
function DropdownMenuPositioner({
	align,
	alignOffset,
	side,
	sideOffset,
	anchor,
	children
}: Pick<MenuPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset" | "anchor" | "children">) {
	const padding = usePopupCollisionPadding(usePositionerAnchorInBand(anchor))

	return (
		<MenuPrimitive.Positioner
			className="isolate z-50 outline-none"
			align={align}
			alignOffset={alignOffset}
			side={side}
			sideOffset={sideOffset}
			anchor={anchor}
			collisionPadding={padding}
		>
			{children}
		</MenuPrimitive.Positioner>
	)
}

function DropdownMenuContent({
	align: alignProp,
	alignOffset: alignOffsetProp,
	side: sideProp,
	sideOffset: sideOffsetProp,
	anchor,
	container,
	className,
	...props
}: MenuPrimitive.Popup.Props &
	// anchor: a menu without a trigger (one opened at a point).
	Pick<MenuPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset" | "anchor"> &
	// A fullscreen element shows only its own subtree, so a menu opened inside one portals into it.
	Pick<MenuPrimitive.Portal.Props, "container">) {
	// Not destructuring defaults, which the React Compiler cannot lower.
	const align = alignProp ?? "start"
	const alignOffset = alignOffsetProp ?? 0
	const side = sideProp ?? "bottom"
	const sideOffset = sideOffsetProp ?? 4

	return (
		<MenuPrimitive.Portal container={container}>
			<DropdownMenuPositioner
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				anchor={anchor}
			>
				{/* Sized to its entries, never below the trigger or 8rem: a narrow trigger (Sort, an item's ⋯) would
				    otherwise wrap its labels. */}
				<MenuPrimitive.Popup
					data-slot="dropdown-menu-content"
					className={cn(
						MENU_POPUP_CLASS,
						"w-max max-w-72 min-w-[max(--spacing(32),var(--anchor-width))] p-1 outline-none data-closed:overflow-hidden",
						className
					)}
					// Portaled, yet its clicks still bubble through the React tree into the row that mounts the menu.
					onClick={stopRowPropagation}
					onDoubleClick={stopRowPropagation}
					onContextMenu={stopMenuContextMenu}
					{...props}
				/>
			</DropdownMenuPositioner>
		</MenuPrimitive.Portal>
	)
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
	return (
		<MenuPrimitive.Group
			data-slot="dropdown-menu-group"
			{...props}
		/>
	)
}

function DropdownMenuLabel({ className, ...props }: MenuPrimitive.GroupLabel.Props) {
	return (
		<MenuPrimitive.GroupLabel
			data-slot="dropdown-menu-label"
			className={cn("px-2 py-1 text-xs text-muted-foreground", className)}
			{...props}
		/>
	)
}

function DropdownMenuItem({
	className,
	variant: variantProp,
	...props
}: MenuPrimitive.Item.Props & {
	variant?: "default" | "destructive"
}) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const variant = variantProp ?? "default"

	return (
		<MenuPrimitive.Item
			data-slot="dropdown-menu-item"
			data-variant={variant}
			className={cn(ITEM_CLASS, menuEntryDisabledClass(props.title), className)}
			{...props}
		/>
	)
}

// An item that navigates: render a router Link through `render`. Looks like DropdownMenuItem.
function DropdownMenuLinkItem({ className, ...props }: MenuPrimitive.LinkItem.Props) {
	return (
		<MenuPrimitive.LinkItem
			data-slot="dropdown-menu-item"
			className={cn(ITEM_CLASS, className)}
			{...props}
		/>
	)
}

const DropdownMenuSub = MenuPrimitive.SubmenuRoot

function DropdownMenuSubTrigger({ className, children, ...props }: MenuPrimitive.SubmenuTrigger.Props) {
	return (
		<MenuPrimitive.SubmenuTrigger
			data-slot="dropdown-menu-sub-trigger"
			className={cn(
				"flex min-h-7 items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-popup-open:bg-accent data-popup-open:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
				menuEntryDisabledClass(props.title),
				className
			)}
			{...props}
		>
			{children}
			<ChevronRightIcon className="ml-auto" />
		</MenuPrimitive.SubmenuTrigger>
	)
}

function DropdownMenuSubContent({ className, ...props }: MenuPrimitive.Popup.Props) {
	return (
		<DropdownMenuContent
			data-slot="dropdown-menu-sub-content"
			className={cn("w-auto min-w-[96px]", className)}
			alignOffset={-3}
			side="right"
			sideOffset={0}
			{...props}
		/>
	)
}

function DropdownMenuCheckboxItem({ className, children, checked, ...props }: MenuPrimitive.CheckboxItem.Props) {
	return (
		<MenuPrimitive.CheckboxItem
			data-slot="dropdown-menu-checkbox-item"
			className={cn(CHECK_ITEM_CLASS, menuEntryDisabledClass(props.title), className)}
			checked={checked}
			{...props}
		>
			<span
				className={CHECK_INDICATOR_CLASS}
				data-slot="dropdown-menu-checkbox-item-indicator"
			>
				<MenuPrimitive.CheckboxItemIndicator>
					<CheckIcon />
				</MenuPrimitive.CheckboxItemIndicator>
			</span>
			{children}
		</MenuPrimitive.CheckboxItem>
	)
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
	return (
		<MenuPrimitive.RadioGroup
			data-slot="dropdown-menu-radio-group"
			{...props}
		/>
	)
}

function DropdownMenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props) {
	return (
		<MenuPrimitive.RadioItem
			data-slot="dropdown-menu-radio-item"
			className={cn(CHECK_ITEM_CLASS, menuEntryDisabledClass(props.title), className)}
			{...props}
		>
			<span
				className={CHECK_INDICATOR_CLASS}
				data-slot="dropdown-menu-radio-item-indicator"
			>
				<MenuPrimitive.RadioItemIndicator>
					<CheckIcon />
				</MenuPrimitive.RadioItemIndicator>
			</span>
			{children}
		</MenuPrimitive.RadioItem>
	)
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
	return (
		<MenuPrimitive.Separator
			data-slot="dropdown-menu-separator"
			className={cn("-mx-1 my-1 h-px bg-border/50", className)}
			{...props}
		/>
	)
}

export {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubContent
}

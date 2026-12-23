import { useState, type ReactElement, type ReactNode } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { stopRowPropagation } from "@/lib/domEvents"

// A tooltip popup inside a row. Portaled out of the row's DOM, not out of its React tree: a click, right-click, press or
// touch on it would still reach a row's link, selection, long-press and context-menu handlers, so it stops them at its
// root.
export function RowTooltipContent({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<TooltipContent
			className={className}
			onClick={stopRowPropagation}
			onDoubleClick={stopRowPropagation}
			onContextMenu={stopRowPropagation}
			onPointerDown={stopRowPropagation}
			onTouchStart={stopRowPropagation}
		>
			{children}
		</TooltipContent>
	)
}

// A styled tooltip that costs nothing until the pointer reaches its element, for marks repeated in every row of a
// long list: it is created on the first pointer enter and only closed on leave, since dropping it would remount the
// element, which may hold the focus or anchor an open menu. The stable wrapper owns the hover, since that first enter
// does swap the element for the tooltip's trigger. The element should carry its own accessible text; the tooltip is a
// visual aid only.
export function LazyTooltip({ label, className, children }: { label: string; className?: string; children: ReactElement }) {
	const [armed, setArmed] = useState(false)
	const [open, setOpen] = useState(false)

	return (
		<span
			className={className}
			onPointerEnter={() => {
				setArmed(true)
				setOpen(true)
			}}
			onPointerLeave={() => {
				setOpen(false)
			}}
		>
			{armed ? (
				<Tooltip open={open}>
					<TooltipTrigger render={children} />
					<RowTooltipContent className="whitespace-pre-line">{label}</RowTooltipContent>
				</Tooltip>
			) : (
				children
			)}
		</span>
	)
}

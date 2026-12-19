import { ShieldAlertIcon } from "lucide-react"

// What the workbook shows while its project is read, or when the inspection found none although the reader saw macros
// (a project that cannot be read, or one a later version dropped): that it has macros, nothing to enable.
export function SheetMacroNote() {
	return (
		<div
			role="note"
			aria-label="Macros"
			data-slot="macro-note"
			className="flex items-center gap-x-3 border-b bg-muted/50 px-3 py-2 text-sm"
		>
			<ShieldAlertIcon
				aria-hidden
				className="size-4 shrink-0 text-muted-foreground"
			/>
			<p className="min-w-0 flex-1">This file contains macros.</p>
		</div>
	)
}

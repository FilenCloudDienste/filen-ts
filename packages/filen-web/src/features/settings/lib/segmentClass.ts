import { cn } from "@filen/shared"

// One segment of a settings row's segmented control (a radio group in a muted well), as it looks chosen or not.
export function settingsSegmentClass(active: boolean): string {
	return cn(
		"flex h-8 min-w-0 flex-1 items-center justify-center rounded-md px-2 text-sm font-medium whitespace-nowrap tabular-nums focus-ring transition-colors outline-none select-none disabled:opacity-50 pointer-coarse:h-11 data-disabled:opacity-50",
		active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
	)
}

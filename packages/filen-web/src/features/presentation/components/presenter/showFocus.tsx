import { useEffect, useSyncExternalStore } from "react"
import type { InkStore } from "@filen/office/react/presentation"
import { reclaimFocus } from "@/features/presentation/components/presenter/reclaimFocus"

// Keeps the running show's keys: after each change that may take a focused control away or disable it (Start slideshow,
// Show slideshow, the pen's colours, Erase all), focus it dropped goes to the presenter view where it covers the stage,
// else to the stage (which is inert while it is covered, until that change is on the page).
export function ShowFocus({
	live,
	ink,
	awaitingStart,
	covering
}: {
	live: { readonly running: boolean }
	ink: InkStore
	awaitingStart: boolean
	covering: boolean
}) {
	const { tool, inked } = useSyncExternalStore(ink.subscribe, ink.getSnapshot)

	useEffect(() => {
		if (!live.running) return

		reclaimFocus(
			document.querySelector<HTMLElement>('[data-slot="presenter-view"]') ??
				document.querySelector<HTMLElement>("[data-fo-show-stage]")
		)
	}, [live, awaitingStart, covering, tool, inked])

	return null
}

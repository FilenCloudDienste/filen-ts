import { useLayoutEffect, useRef, type RefObject } from "react"
import type { SheetId, SheetSummary } from "@filen/office/core/sheet"
import { revealDelta } from "@/features/spreadsheet/tabs/sheetTabs.logic"

// Browsers do not tell the system's double-click time; this is its usual default.
const DOUBLE_CLICK_MS = 500

// Keeps the active sheet's tab, its menu button too, in view: when another sheet is shown or that sheet moves, and while
// the user has not scrolled the bar since, when sheets around it come or go. By the bar's own offset: scrollIntoView
// would scroll its ancestors too. Returns what a pointer's click on a tab calls: that tab comes into view only once a
// second click can no longer be part of a double click, which would otherwise land on what moved under the pointer.
export function useTabInView(
	tabListRef: RefObject<HTMLDivElement | null>,
	shown: readonly SheetSummary[],
	sheet: SheetId
): (clicked: SheetId) => void {
	// -1 while the sheet on show has no tab (hidden, or added a moment ago).
	const index = shown.findIndex(entry => entry.id === sheet)
	// The other tabs in order: the same ones around another index are the sheet itself moved.
	const others = shown
		.filter(entry => entry.id !== sheet)
		.map(entry => entry.id)
		.join()
	// What was last brought into view, and where that left the bar.
	const revealed = useRef<{ sheet: SheetId; others: string; left: number } | null>(null)
	const clickedTab = useRef<{ sheet: SheetId; at: number } | null>(null)

	useLayoutEffect(() => {
		const tabList = tabListRef.current
		const tab = tabList?.children[index]

		if (!tabList || tab === undefined) {
			revealed.current = null

			return undefined
		}

		const last = revealed.current

		if (last?.sheet === sheet && last.others !== others) {
			// Fewer tabs may have pulled the bar back by themselves.
			const unscrolled = Math.min(last.left, tabList.scrollWidth - tabList.clientWidth)

			if (Math.abs(tabList.scrollLeft - unscrolled) > 1) {
				revealed.current = { ...last, others }

				return undefined
			}
		}

		let left = tabList.scrollLeft

		const reveal = (): void => {
			// Scrolled by the user while this waited: left there.
			if (tabList.scrollLeft === left) {
				const delta = revealDelta(tabList.getBoundingClientRect(), tab.getBoundingClientRect())

				if (delta !== 0) {
					tabList.scrollLeft += delta
				}

				left = tabList.scrollLeft
			}

			revealed.current = { sheet, others, left }
		}

		const clicked = clickedTab.current
		const wait = clicked?.sheet === sheet ? clicked.at + DOUBLE_CLICK_MS - performance.now() : 0

		if (wait <= 0) {
			reveal()

			return undefined
		}

		const timer = setTimeout(reveal, wait)

		return () => {
			clearTimeout(timer)
		}
	}, [tabListRef, sheet, index, others])

	return clicked => {
		clickedTab.current = { sheet: clicked, at: performance.now() }
	}
}

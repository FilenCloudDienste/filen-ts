// @vitest-environment jsdom

import { createElement, type ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import "@/lib/i18n"
import { emptyWatchState, itemKey, type WatchStateDoc } from "@filen/shared/videos"
import { stubElementSize } from "@/tests/stubElementSize"
import type { WatchItemTarget } from "@/features/videos/lib/player/watchTarget.logic"
import { EpisodesPanel } from "@/features/videos/components/player/episodesPanel"

// The episodes panel's seasons are toggle buttons in a labelled group, and a season without the playing episode
// opens at its top rather than at the previous season's scroll offset.

function episode(season: number, number: number): WatchItemTarget {
	return {
		key: `s${String(season)}e${String(number)}`,
		titleId: "series",
		titleName: "Series",
		kind: "episode",
		itemClass: "episode",
		versionLabel: "",
		parts: [],
		episode: { season, episode: number, episodeEnd: number, title: `Episode ${String(number)}`, order: season * 100 + number },
		seriesDirUuid: null
	} as unknown as WatchItemTarget
}

const EPISODES = [1, 2, 3].map(number => episode(1, number)).concat([1, 2, 3].map(number => episode(2, number)))
const DOC = emptyWatchState()

afterEach(() => {
	cleanup()
})

function renderPanel(props?: Partial<ComponentProps<typeof EpisodesPanel>>) {
	return render(
		createElement(EpisodesPanel, {
			episodes: EPISODES,
			currentKey: "s1e2",
			currentSeason: 1,
			doc: DOC,
			onPick: () => undefined,
			onClose: () => undefined,
			...props
		})
	)
}

describe("EpisodesPanel", () => {
	it("exposes the seasons as pressed buttons in a labelled group and focuses the pressed one", () => {
		const view = renderPanel()
		const group = view.getByRole("group", { name: "Seasons" })
		const season1 = view.getByRole("button", { name: "Season 1" })
		const season2 = view.getByRole("button", { name: "Season 2" })

		expect(group.contains(season1)).toBe(true)
		expect(view.queryByRole("tablist")).toBeNull()
		expect(view.queryByRole("tab")).toBeNull()
		expect(season1.getAttribute("aria-pressed")).toBe("true")
		expect(season2.getAttribute("aria-pressed")).toBe("false")
		expect(document.activeElement).toBe(season1)
	})

	it("starts a season without the playing episode at its top", () => {
		const view = renderPanel()
		const scroller = view.container.querySelector("ul")?.parentElement

		if (scroller === null || scroller === undefined) {
			throw new Error("no episode scroller")
		}

		scroller.scrollTop = 500

		fireEvent.click(view.getByRole("button", { name: "Season 2" }))

		expect(scroller.scrollTop).toBe(0)
		expect(view.getByRole("button", { name: "Season 2" }).getAttribute("aria-pressed")).toBe("true")
		expect(document.activeElement).toBe(view.getByRole("button", { name: "Season 2" }))
	})
})

describe("EpisodesPanel for an episode that left the show", () => {
	it("opens on the episode's season while that has others", () => {
		const view = renderPanel({ currentKey: "gone", currentSeason: 2 })
		const season2 = view.getByRole("button", { name: "Season 2" })

		expect(season2.getAttribute("aria-pressed")).toBe("true")
		expect(document.activeElement).toBe(season2)
	})

	it("opens on the first season once the episode's own is gone", () => {
		const view = renderPanel({ currentKey: "gone", currentSeason: 3 })

		expect(view.getByRole("button", { name: "Season 1" }).getAttribute("aria-pressed")).toBe("true")
	})
})

describe("EpisodesPanel in a sized panel", () => {
	let restoreSize: () => void = () => undefined

	beforeEach(() => {
		restoreSize = stubElementSize({ clientHeight: 600, clientWidth: 380 })
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(380)
		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(60 * 56)
		// As a browser: the position holds at once, its scroll event comes on a later frame.
		HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
			this.scrollTop = typeof options === "object" ? (options.top ?? 0) : 0
			requestAnimationFrame(() => this.dispatchEvent(new Event("scroll")))
		}
	})

	afterEach(() => {
		cleanup()
		restoreSize()
		vi.restoreAllMocks()
		Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
		document.body.replaceChildren()
	})

	function openPanel(params: { count: number; currentKey: string; episodes?: WatchItemTarget[]; doc?: WatchStateDoc }) {
		const trigger = document.createElement("button")

		document.body.append(trigger)
		trigger.focus()

		return render(
			createElement(EpisodesPanel, {
				episodes: params.episodes ?? Array.from({ length: params.count }, (_, index) => episode(1, index + 1)),
				currentKey: params.currentKey,
				currentSeason: 1,
				doc: params.doc ?? DOC,
				onPick: () => undefined,
				onClose: () => undefined
			})
		)
	}

	// One season has no season buttons, and the rows mount after the panel does.
	it.each([
		["far down a long season", 60, 40],
		["near the top of a long season", 60, 3],
		["in a short season", 3, 2]
	])("moves focus to the playing episode of a one-season show, %s", async (_name, count, current) => {
		const view = openPanel({ count, currentKey: `s1e${String(current)}` })

		await waitFor(() => {
			expect(document.activeElement?.getAttribute("aria-current")).toBe("true")
		})

		expect(document.activeElement?.textContent).toContain(`Episode ${String(current)}`)
		expect(view.getByRole("dialog").contains(document.activeElement)).toBe(true)
	})

	it("keeps focus on the playing episode while the list is scrolled away from it", async () => {
		const view = openPanel({ count: 60, currentKey: "s1e40" })

		await waitFor(() => {
			expect(document.activeElement?.getAttribute("aria-current")).toBe("true")
		})

		const scroller = view.container.querySelector("ul")?.parentElement

		scroller?.scrollTo({ top: 0 })

		await view.findByRole("button", { name: /Episode 1$/ })

		expect(document.activeElement?.textContent).toContain("Episode 40")
		expect(view.queryByRole("button", { name: /Episode 30$/ })).toBeNull()
	})

	it("keeps focus on another episode while the list is scrolled away from it", async () => {
		const view = openPanel({ count: 60, currentKey: "s1e40" })

		await waitFor(() => {
			expect(document.activeElement?.getAttribute("aria-current")).toBe("true")
		})

		const other = view.getByRole("button", { name: /Episode 45$/ })

		act(() => {
			other.focus()
		})
		view.container.querySelector("ul")?.parentElement?.scrollTo({ top: 0 })

		await view.findByRole("button", { name: /Episode 1$/ })

		expect(document.activeElement).toBe(other)
		expect(view.queryByRole("button", { name: /Episode 40$/ })).toBeNull()
	})

	it("focuses its close button when the playing episode is not in the list", async () => {
		const view = openPanel({ count: 3, currentKey: "gone" })

		await waitFor(() => {
			expect(document.activeElement).toBe(view.getByRole("button", { name: "Close" }))
		})
	})

	it("marks an episode watched in another version", async () => {
		const doc: WatchStateDoc = {
			...DOC,
			items: {
				[itemKey("s1e1-720")]: { w: { t: 1, d: "dev", pl: true, pc: 1 } }
			}
		}
		const episodes = [1, 2, 3].map(number => ({
			...episode(1, number),
			versionKeys: [`s1e${String(number)}`, `s1e${String(number)}-720`]
		}))
		const view = openPanel({ count: 3, currentKey: "s1e3", episodes, doc })
		const row = await view.findByRole("button", { name: /Episode 1/ })

		expect(within(row).getByLabelText("Watched")).toBeTruthy()
		expect(within(view.getByRole("button", { name: /Episode 2/ })).queryByLabelText("Watched")).toBeNull()
	})
})

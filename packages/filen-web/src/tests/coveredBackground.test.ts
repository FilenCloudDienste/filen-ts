// @vitest-environment jsdom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { holdCoveredBackground, useCoverBackgroundOnceShown } from "@/lib/coveredBackground"

// The app behind a full-window overlay pauses its endless loops while the overlay covers it, and only then.

const covered = (): boolean => document.documentElement.hasAttribute("data-background-covered")

describe("holdCoveredBackground", () => {
	it("marks the document while held and clears it on release", () => {
		const release = holdCoveredBackground()

		expect(covered()).toBe(true)
		release()
		expect(covered()).toBe(false)
	})

	it("stays covered until the last of several holds is released, a second release of one hold counting once", () => {
		const first = holdCoveredBackground()
		const second = holdCoveredBackground()

		first()
		first()
		expect(covered()).toBe(true)
		second()
		expect(covered()).toBe(false)
	})
})

describe("useCoverBackgroundOnceShown", () => {
	const frames = new Map<number, () => void>()
	let nextFrame = 0

	beforeEach(() => {
		frames.clear()
		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
			nextFrame += 1
			frames.set(nextFrame, callback)

			return nextFrame
		})
		vi.stubGlobal("cancelAnimationFrame", (id: number) => {
			frames.delete(id)
		})
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	// Runs the frame callbacks pending now (one each); those they request wait for the next call.
	const runFrame = (): void => {
		for (const [id, callback] of [...frames]) {
			frames.delete(id)
			callback()
		}
	}

	function overlayAppearing(): { element: HTMLElement; appeared: () => void } {
		const element = document.createElement("div")
		let appeared = (): void => undefined
		const finished = new Promise<void>(resolve => {
			appeared = resolve
		})

		element.getAnimations = () => [{ finished } as unknown as Animation]

		return { element, appeared }
	}

	it("covers only once the overlay has mounted and finished appearing, and uncovers on unmount", async () => {
		const { element, appeared } = overlayAppearing()
		const ref: { current: HTMLElement | null } = { current: null }
		const { unmount } = renderHook(() => {
			useCoverBackgroundOnceShown(ref)
		})

		runFrame()
		expect(covered()).toBe(false)

		ref.current = element
		runFrame()
		await Promise.resolve()
		expect(covered()).toBe(false)

		appeared()
		await vi.waitFor(() => {
			expect(covered()).toBe(true)
		})

		unmount()
		expect(covered()).toBe(false)
	})

	it("covers at once where the DOM has no Web Animations", async () => {
		const element = document.createElement("div")

		Reflect.set(element, "getAnimations", undefined)

		const ref = { current: element }
		const { unmount } = renderHook(() => {
			useCoverBackgroundOnceShown(ref)
		})

		runFrame()
		await vi.waitFor(() => {
			expect(covered()).toBe(true)
		})
		unmount()
		expect(covered()).toBe(false)
	})

	it("never covers when the overlay goes before it finished appearing", async () => {
		const { element, appeared } = overlayAppearing()
		const ref = { current: element }
		const { unmount } = renderHook(() => {
			useCoverBackgroundOnceShown(ref)
		})

		runFrame()
		unmount()
		appeared()
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(covered()).toBe(false)
	})
})

describe("index.css", () => {
	const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8")
	const match = /(:root\[data-background-covered\][^{]+)\{\s*animation-play-state: paused;\s*\}/.exec(css)
	const selector = (match?.[1] ?? "").replace(/\s+/g, " ").trim()

	it("pauses the app's endless loops inside #root while covered, never a toast's or anything outside #root", () => {
		expect(selector).not.toBe("")

		document.body.innerHTML = `
			<div id="root">
				<main><svg data-slot="spinner" id="listing-spinner"></svg><div class="animate-pulse" id="skeleton"></div><div class="animate-in" id="fade"></div></main>
				<section data-sonner-toaster><svg data-slot="spinner" id="toast-spinner"></svg></section>
			</div>
			<div role="dialog"><svg data-slot="spinner" id="overlay-spinner"></svg></div>`

		const paused = (id: string): boolean => document.getElementById(id)?.matches(selector) ?? false

		document.documentElement.dataset["backgroundCovered"] = ""
		expect(paused("listing-spinner")).toBe(true)
		expect(paused("skeleton")).toBe(true)
		expect(paused("fade")).toBe(false)
		expect(paused("toast-spinner")).toBe(false)
		expect(paused("overlay-spinner")).toBe(false)

		delete document.documentElement.dataset["backgroundCovered"]
		expect(paused("listing-spinner")).toBe(false)
	})
})

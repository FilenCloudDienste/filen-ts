// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { DesktopFileProviderAbandoned, DesktopFileProviderResult, DesktopFileProviderState } from "@filen/shared/desktop"
import { mounts } from "@/locales/en/mounts"
import "@/lib/i18n"

const host: {
	platform: "win32" | "darwin"
	calls: ((result: DesktopFileProviderResult<DesktopFileProviderAbandoned>) => void)[]
	state: DesktopFileProviderState | null
	toasts: { kind: string; message: string }[]
	toastOptions: unknown[]
} = vi.hoisted(() => ({
	platform: "win32",
	// Each abandon call, settled by the test.
	calls: [],
	state: null,
	toasts: [],
	toastOptions: []
}))

vi.mock("@/lib/desktop", () => ({
	desktopPlatform: () => host.platform,
	desktopBridge: () => ({
		platform: host.platform,
		fileProvider: {
			supported: true,
			state: () => Promise.resolve(host.state),
			...(host.platform === "win32"
				? {
						abandon: () =>
							new Promise<DesktopFileProviderResult<DesktopFileProviderAbandoned>>(resolve => {
								host.calls.push(resolve)
							})
					}
				: {})
		}
	})
}))

vi.mock("sonner", () => ({
	toast: {
		error: (message: string) => {
			host.toasts.push({ kind: "error", message })
		},
		success: (message: string, options?: unknown) => {
			host.toasts.push({ kind: "success", message })
			host.toastOptions.push(options)
		}
	}
}))

const { FinderCallouts } = await import("@/features/mounts/components/finderHero")
const { abandonFileProvider, fileProviderAbandonedText, useFileProviderStore } = await import("@/features/mounts/lib/fileProviderStore")

const HELD: DesktopFileProviderState = {
	supported: true,
	enabled: false,
	lockBlocked: false,
	userEnabled: null,
	translocated: false,
	held: true,
	rootHeld: true
}

const ABANDONED: DesktopFileProviderAbandoned = {
	keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-27)",
	kept: 4,
	incomplete: 2,
	manifest: "C:\\Users\\u\\Filen (not synced 2026-11-27)\\Incomplete files.txt",
	dropped: 1,
	pendingOperations: 3
}

function show(state: DesktopFileProviderState): void {
	host.state = state
	useFileProviderStore.setState({ state, pending: null, failure: null })
	render(createElement(FinderCallouts))
}

// The dialog's confirm button: the last one named so.
function confirmButton(): HTMLElement {
	const button = screen.getAllByRole("button", { name: mounts.explorerRemoveAnyway }).at(-1)

	if (button === undefined) {
		throw new Error("no confirm button")
	}

	return button
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve()
	})
}

describe("the held Filen directory's callout", () => {
	beforeEach(() => {
		host.platform = "win32"
		host.calls = []
		host.toasts = []
	})

	afterEach(() => {
		cleanup()
	})

	it("offers to remove it anyway only behind a confirmation that says what is kept and what is lost", async () => {
		show(HELD)

		expect(screen.getByText(mounts.explorerRootHeld)).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: mounts.explorerRemoveAnyway }))
		await flush()

		expect(screen.getByText(mounts.explorerAbandonTitle)).toBeTruthy()
		expect(screen.getByText(mounts.explorerAbandonBody)).toBeTruthy()
		expect(mounts.explorerAbandonBody).toMatch(/removed from File Explorer/)
		expect(mounts.explorerAbandonBody).toMatch(
			/Changed files and files that aren't in your Filen drive yet are kept in a directory beside it/
		)
		// Downloaded copies of drive files go, as an unregister's deleteHydrated deletes them: never told as kept.
		expect(mounts.explorerAbandonBody).toMatch(/downloaded copies of files that are in your drive are deleted from this PC/)
		expect(mounts.explorerAbandonBody).not.toMatch(/Everything in it/)
		expect(mounts.explorerAbandonBody).toMatch(/saved incomplete and listed in a text file/)
		expect(mounts.explorerAbandonBody).toMatch(/never downloaded can't be recovered/)
		expect(mounts.explorerAbandonBody).toMatch(/deletes and renames that haven't reached your drive yet never will/)
		// Nothing goes until the user confirms.
		expect(host.calls).toHaveLength(0)
	})

	it("removes it on confirmation, waits while it runs, then tells what was kept", async () => {
		show(HELD)
		fireEvent.click(screen.getByRole("button", { name: mounts.explorerRemoveAnyway }))
		await flush()

		fireEvent.click(confirmButton())
		await flush()
		expect(host.calls).toHaveLength(1)

		// In flight: neither button starts another.
		// The confirm button's name now carries its spinner's too.
		const buttons = screen.getAllByRole("button", { name: new RegExp(mounts.explorerRemoveAnyway), hidden: true })

		expect(buttons).toHaveLength(2)

		for (const button of buttons) {
			// The dialog's keeps the focus, so it is not natively disabled.
			expect((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true").toBe(true)
			fireEvent.click(button)
		}

		expect(host.calls).toHaveLength(1)

		host.state = { ...HELD, held: undefined, rootHeld: undefined } as unknown as DesktopFileProviderState
		await act(async () => {
			host.calls[0]?.({ ok: true, value: ABANDONED })
			await Promise.resolve()
		})
		await flush()

		expect(host.toasts).toEqual([{ kind: "success", message: fileProviderAbandonedText(ABANDONED) }])
	})

	it("tells why it stayed when the removal fails", async () => {
		show(HELD)
		fireEvent.click(screen.getByRole("button", { name: mounts.explorerRemoveAnyway }))
		await flush()
		fireEvent.click(confirmButton())
		await flush()
		await act(async () => {
			host.calls[0]?.({ ok: false, error: { code: "fileInUse" } })
			await Promise.resolve()
		})
		await flush()

		expect(host.toasts).toEqual([{ kind: "error", message: mounts.explorerErrorFileInUse }])
	})

	it("is never offered on macOS", () => {
		host.platform = "darwin"
		show(HELD)

		expect(screen.queryByRole("button", { name: mounts.explorerRemoveAnyway })).toBeNull()
	})
})

describe("the toast after removing it anyway", () => {
	const NOTHING: DesktopFileProviderAbandoned = {
		keptIn: null,
		kept: 0,
		incomplete: null,
		manifest: null,
		dropped: 0,
		pendingOperations: null
	}

	beforeEach(() => {
		host.platform = "win32"
		host.calls = []
		host.toasts = []
		host.toastOptions = []
		host.state = HELD
	})

	async function optionsFor(value: DesktopFileProviderAbandoned): Promise<unknown> {
		const done = abandonFileProvider()

		host.calls.at(-1)?.({ ok: true, value })
		await done

		return host.toastOptions.at(-1)
	}

	it("stays until dismissed when it tells what was kept or lost", async () => {
		const stays = { duration: Infinity }

		expect(await optionsFor(ABANDONED)).toEqual(stays)
		expect(await optionsFor({ ...NOTHING, keptIn: ABANDONED.keptIn, kept: 1 })).toEqual(stays)
		expect(await optionsFor({ ...NOTHING, incomplete: 1 })).toEqual(stays)
		expect(await optionsFor({ ...NOTHING, dropped: 1 })).toEqual(stays)
		expect(await optionsFor({ ...NOTHING, pendingOperations: 1 })).toEqual(stays)
	})

	it("goes by itself after a plain removal", async () => {
		expect(await optionsFor(NOTHING)).toBeUndefined()
		expect(await optionsFor({ ...NOTHING, incomplete: 0, pendingOperations: 0 })).toBeUndefined()
		expect(host.toasts).toHaveLength(2)
	})
})

describe("fileProviderAbandonedText", () => {
	it("says where everything is, what was saved incomplete and the text file listing it, and what the drive still has", () => {
		const text = fileProviderAbandonedText(ABANDONED)

		expect(text).toContain(mounts.explorerAbandoned)
		expect(text).toContain("What hadn't reached your Filen drive is kept in C:\\Users\\u\\Filen (not synced 2026-11-27).")
		expect(text).toContain("2 files that were only partly downloaded are saved there incomplete; Incomplete files.txt lists them.")
		expect(text).toContain("1 file that wasn't fully on this PC went with it and is still in your Filen drive.")
		expect(text).toContain("3 changes made on this PC, such as deletes or renames, hadn't reached your Filen drive and won't.")
	})

	it("leaves out what did not happen, or is not known", () => {
		expect(fileProviderAbandonedText({ keptIn: null, kept: 0, incomplete: 0, manifest: null, dropped: 0, pendingOperations: 0 })).toBe(
			mounts.explorerAbandoned
		)
		expect(
			fileProviderAbandonedText({ keptIn: null, kept: 0, incomplete: null, manifest: null, dropped: 0, pendingOperations: null })
		).toBe(mounts.explorerAbandoned)
	})
})

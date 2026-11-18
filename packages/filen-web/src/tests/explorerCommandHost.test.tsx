// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { DesktopExplorerCommand, DesktopLockStatus } from "@filen/shared/desktop"
import type { ExplorerCommandOutcome } from "@/features/desktop/lib/explorerCommands.logic"
import "@/lib/i18n"

const host = vi.hoisted(() => ({
	platform: "win32",
	listener: null as ((command: DesktopExplorerCommand) => void) | null,
	unsubscribed: 0,
	lookups: [] as { command: DesktopExplorerCommand; settle: (outcome: ExplorerCommandOutcome) => void }[],
	toasts: [] as string[]
}))

vi.mock("@/lib/desktop", () => ({
	desktopBridge: () => ({
		platform: host.platform,
		fileProvider: {
			onExplorerCommand: (callback: (command: DesktopExplorerCommand) => void) => {
				host.listener = callback

				return () => {
					host.unsubscribed++
					host.listener = null
				}
			}
		}
	})
}))

vi.mock("@/features/desktop/lib/explorerCommands.logic", () => ({
	resolveExplorerCommand: (command: DesktopExplorerCommand) =>
		new Promise<ExplorerCommandOutcome>(settle => {
			host.lookups.push({ command, settle })
		})
}))

vi.mock("@/features/drive/components/itemDialogs", () => ({
	ItemDialog: (props: { kind: string; items: { data: { uuid: string } }[] }) =>
		createElement("div", { "data-testid": "dialog" }, `${props.kind} ${props.items.map(item => item.data.uuid).join(",")}`)
}))

vi.mock("@/features/settings/hooks/useEventItemActions", () => ({ eventItemLookupDeps: {} }))

vi.mock("sonner", () => ({
	toast: {
		error: (message: string) => {
			host.toasts.push(message)
		}
	}
}))

const { useDesktopLock } = await import("@/features/desktop/lib/lock")
const { ExplorerCommandHost } = await import("@/features/desktop/components/explorerCommandHost")

const UNLOCKED: DesktopLockStatus = { enabled: true, locked: false, unreadable: false, retryAt: null, waitingForSecureStorage: false }
const LOCKED: DesktopLockStatus = { ...UNLOCKED, locked: true }

function share(uuid: string): DesktopExplorerCommand {
	return { action: "share", item: { type: "directory", uuid } }
}

function opened(uuid: string): ExplorerCommandOutcome {
	return {
		type: "open",
		kind: "link",
		// Only what the mocked dialog reads.
		item: { type: "directory", data: { uuid } } as unknown as Extract<ExplorerCommandOutcome, { type: "open" }>["item"]
	}
}

function send(command: DesktopExplorerCommand): void {
	act(() => {
		host.listener?.(command)
	})
}

async function settle(index: number, outcome: ExplorerCommandOutcome): Promise<void> {
	await act(async () => {
		host.lookups[index]?.settle(outcome)
		await Promise.resolve()
	})
}

beforeEach(() => {
	host.platform = "win32"
	host.listener = null
	host.unsubscribed = 0
	host.lookups = []
	host.toasts = []
})

afterEach(() => {
	cleanup()
	useDesktopLock.setState({ status: null, revealed: false, signingOut: false })
})

describe("ExplorerCommandHost", () => {
	it("holds the latest command until the lock state is known and unlocked, then opens its dialog", async () => {
		render(createElement(ExplorerCommandHost))

		send(share("a"))
		send(share("b"))
		expect(host.lookups).toEqual([])

		act(() => {
			useDesktopLock.setState({ status: LOCKED })
		})
		expect(host.lookups).toEqual([])

		act(() => {
			useDesktopLock.setState({ status: UNLOCKED, signingOut: true })
		})
		expect(host.lookups).toEqual([])

		act(() => {
			useDesktopLock.setState({ signingOut: false })
		})
		expect(host.lookups.map(lookup => lookup.command)).toEqual([share("b")])

		await settle(0, opened("b"))
		expect(screen.getByTestId("dialog").textContent).toBe("link b")
	})

	it("runs a command at once while unlocked, and runs it only once", () => {
		useDesktopLock.setState({ status: UNLOCKED })
		render(createElement(ExplorerCommandHost))

		send(share("a"))
		act(() => {
			useDesktopLock.setState({ revealed: true })
		})

		expect(host.lookups).toHaveLength(1)
	})

	it("drops a lookup a newer command overtook, its toast too", async () => {
		useDesktopLock.setState({ status: UNLOCKED })
		render(createElement(ExplorerCommandHost))

		send(share("a"))
		send(share("b"))
		await settle(1, opened("b"))
		await settle(0, { type: "gone" })

		expect(screen.getByTestId("dialog").textContent).toBe("link b")
		expect(host.toasts).toEqual([])
	})

	it("tells an item that is gone", async () => {
		useDesktopLock.setState({ status: UNLOCKED })
		render(createElement(ExplorerCommandHost))

		send(share("a"))
		await settle(0, { type: "gone" })

		expect(host.toasts).toHaveLength(1)
		expect(screen.queryByTestId("dialog")).toBeNull()
	})

	it("stops listening when unmounted", () => {
		const { unmount } = render(createElement(ExplorerCommandHost))

		expect(host.listener).not.toBeNull()
		unmount()
		expect(host.unsubscribed).toBe(1)

		act(() => {
			useDesktopLock.setState({ status: UNLOCKED })
		})
		expect(host.lookups).toEqual([])
	})

	it("listens for nothing off Windows", () => {
		host.platform = "darwin"
		render(createElement(ExplorerCommandHost))

		expect(host.listener).toBeNull()
	})
})

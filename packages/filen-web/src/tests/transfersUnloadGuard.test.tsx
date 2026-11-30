// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const { reachabilityMock, listeners, confirmedListeners, net } = vi.hoisted(() => {
	const listeners: ((online: boolean) => void)[] = []
	const confirmedListeners: (() => void)[] = []
	const net = { online: true }

	return {
		listeners,
		confirmedListeners,
		net,
		reachabilityMock: {
			isOnline: () => net.online,
			subscribe: (listener: (online: boolean) => void) => {
				listeners.push(listener)

				return () => {
					listeners.splice(listeners.indexOf(listener), 1)
				}
			},
			subscribeConfirmed: (listener: () => void) => {
				confirmedListeners.push(listener)

				return () => {
					confirmedListeners.splice(confirmedListeners.indexOf(listener), 1)
				}
			}
		}
	}
})

vi.mock("@/lib/reachability", () => ({ reachability: reachabilityMock }))
vi.mock("@/features/transfers/lib/retryActions", () => ({ retryTransfers: vi.fn() }))

import { TransfersUnloadGuard } from "@/features/shell/components/transfersUnloadGuard"
import { FAILURE_WINDOW_MS, startTransferAutoRestart } from "@/features/transfers/lib/autoRestart"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { consumeUnloadAllowance } from "@/lib/unloadGuard"

function transfer(overrides: Partial<Transfer> = {}): Transfer {
	return {
		id: "t1",
		direction: "upload",
		name: "report.pdf",
		size: 100,
		bytesTransferred: 0,
		status: "uploading",
		paused: false,
		parentUuid: null,
		startedAt: 0,
		...overrides
	}
}

// Whether a beforeunload dispatched now would make the browser ask before leaving.
function unloadIsBlocked(): boolean {
	const event = new Event("beforeunload", { cancelable: true })

	window.dispatchEvent(event)

	return event.defaultPrevented
}

beforeEach(() => {
	useTransfersStore.setState({ transfers: [], speedSamples: [] })
	consumeUnloadAllowance()
})

afterEach(() => {
	cleanup()
	stopAutoRestart?.()
	stopAutoRestart = null
	net.online = true
	Reflect.deleteProperty(window, "showSaveFilePicker")
})

let stopAutoRestart: (() => void) | null = null

const file = new File(["x"], "a.txt")

function goOffline(): void {
	net.online = false

	for (const listener of [...listeners]) {
		listener(false)
	}
}

// Back online with the probe's reachable answer.
function confirmOnline(): void {
	net.online = true

	for (const listener of [...listeners]) {
		listener(true)
	}

	for (const listener of [...confirmedListeners]) {
		listener()
	}
}

describe("TransfersUnloadGuard", () => {
	it("leaves the tab free to close while nothing is running", () => {
		render(<TransfersUnloadGuard />)

		expect(unloadIsBlocked()).toBe(false)
	})

	it.each(["uploading", "downloading", "copying", "compressing", "extracting"] as const)(
		"asks before leaving while a transfer is %s",
		status => {
			render(<TransfersUnloadGuard />)

			act(() => {
				useTransfersStore.setState({ transfers: [transfer({ status })] })
			})

			expect(unloadIsBlocked()).toBe(true)
		}
	)

	it("stops asking once every transfer has finished", () => {
		useTransfersStore.setState({ transfers: [transfer()] })
		render(<TransfersUnloadGuard />)

		act(() => {
			useTransfersStore.setState({ transfers: [transfer({ status: "done" }), transfer({ id: "t2", status: "completedWithErrors" })] })
		})

		expect(unloadIsBlocked()).toBe(false)
	})

	it("native transfers do not hold the unload guard", () => {
		render(<TransfersUnloadGuard />)

		act(() => {
			useTransfersStore.setState({
				transfers: [transfer({ native: true }), transfer({ id: "t2", direction: "download", status: "downloading", native: true })]
			})
		})

		expect(unloadIsBlocked()).toBe(false)

		act(() => {
			useTransfersStore.setState({ transfers: [transfer({ native: true }), transfer({ id: "t2" })] })
		})

		expect(unloadIsBlocked()).toBe(true)
	})

	describe("during an outage", () => {
		beforeEach(() => {
			stopAutoRestart = startTransferAutoRestart()
		})

		function waitingUpload(): Transfer {
			return transfer({ status: "error", retry: { kind: "upload", file }, networkFailedAt: Date.now() })
		}

		it("holds during an outage while a page upload waits for its restart", () => {
			render(<TransfersUnloadGuard />)

			act(() => {
				goOffline()
			})
			act(() => {
				useTransfersStore.setState({ transfers: [waitingUpload()] })
			})

			expect(unloadIsBlocked()).toBe(true)
		})

		it("holds when the outage begins after the upload failed", () => {
			useTransfersStore.setState({ transfers: [waitingUpload()] })
			render(<TransfersUnloadGuard />)

			expect(unloadIsBlocked()).toBe(false)

			act(() => {
				goOffline()
			})

			expect(unloadIsBlocked()).toBe(true)
		})

		it("releases that hold once Filen is confirmed reachable again", () => {
			render(<TransfersUnloadGuard />)

			act(() => {
				goOffline()
			})
			act(() => {
				useTransfersStore.setState({ transfers: [waitingUpload()] })
			})
			act(() => {
				confirmOnline()
			})

			expect(unloadIsBlocked()).toBe(false)
		})

		it("an unconfirmed online flip keeps the hold", () => {
			render(<TransfersUnloadGuard />)

			act(() => {
				goOffline()
				useTransfersStore.setState({ transfers: [waitingUpload()] })
			})
			act(() => {
				net.online = true

				for (const listener of [...listeners]) {
					listener(true)
				}
			})

			expect(unloadIsBlocked()).toBe(true)
		})

		it("holds while a flagged native row waits for the restart the page sends", () => {
			render(<TransfersUnloadGuard />)

			act(() => {
				goOffline()
			})
			act(() => {
				useTransfersStore.setState({
					transfers: [
						transfer({
							id: "n1",
							status: "error",
							native: true,
							retry: { kind: "native", id: "n1" },
							networkFailedAt: Date.now()
						})
					]
				})
			})

			expect(unloadIsBlocked()).toBe(true)
		})

		it("a stale or gesture-bound failure does not hold", () => {
			Object.defineProperty(window, "showSaveFilePicker", { value: () => undefined, configurable: true })
			render(<TransfersUnloadGuard />)

			act(() => {
				goOffline()
			})
			act(() => {
				useTransfersStore.setState({
					transfers: [
						transfer({
							id: "stale",
							status: "error",
							retry: { kind: "upload", file },
							networkFailedAt: Date.now() - FAILURE_WINDOW_MS - 1_000
						}),
						transfer({
							id: "picker",
							direction: "download",
							status: "error",
							retry: { kind: "download", items: [] },
							networkFailedAt: Date.now()
						}),
						transfer({ id: "n1", status: "error", native: true, retry: { kind: "native", id: "n1" } }),
						transfer({ id: "unflagged", status: "error", retry: { kind: "upload", file } })
					]
				})
			})

			expect(unloadIsBlocked()).toBe(false)
		})
	})

	it("stops listening when unmounted", () => {
		useTransfersStore.setState({ transfers: [transfer()] })

		const { unmount } = render(<TransfersUnloadGuard />)

		unmount()

		expect(unloadIsBlocked()).toBe(false)
	})
})

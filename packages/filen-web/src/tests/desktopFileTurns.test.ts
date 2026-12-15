import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopFileTurn, DesktopTransferResult, DesktopTransfers } from "@filen/shared/desktop"

// The main thread's side of the SDK worker's file turns: the bridge's calls, and the page client's own files at once
// while the host has failed.
const { setDesktopPageFilesCap } = vi.hoisted(() => ({
	setDesktopPageFilesCap: vi.fn<(capped: boolean) => Promise<void>>(() => Promise.resolve())
}))

vi.mock("@/features/desktop/lib/transferPrefs", () => ({ setDesktopPageFilesCap }))
vi.mock("comlink", () => ({ proxy: (value: unknown) => value }))

const ID = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const ID2 = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"
const CONTROL = "1e4d7c2f-9a5b-4d3e-8c8f-6b2a4f3e5d7c"

type Answer = DesktopTransferResult<DesktopFileTurn>

// Fresh module state per test: the host's state and the turns held without one are the page's.
async function setup() {
	vi.resetModules()

	const turns = await import("@/features/desktop/lib/fileTurns")
	const takeTurn = vi.fn<(id: string, paused: boolean) => Promise<Answer>>()
	const transfers = { takeTurn, releaseTurn: vi.fn(), pauseTurn: vi.fn() }
	const broker = turns.desktopFileTurnBroker(transfers as unknown as DesktopTransfers)

	return { ...turns, broker, transfers, takeTurn }
}

beforeEach(() => {
	setDesktopPageFilesCap.mockClear()
})

describe("desktop file turns", () => {
	it("takes, releases and pauses through the bridge; only an SDK without turns goes on without one", async () => {
		const { broker, transfers, takeTurn, waitingForFileTurn } = await setup()
		const line = Promise.withResolvers<Answer>()

		takeTurn
			.mockReturnValueOnce(line.promise)
			.mockResolvedValueOnce({ ok: true, value: "unsupported" })
			.mockResolvedValueOnce({ ok: false, error: { code: "unauthenticated" } })

		const held = broker.take(ID, true, CONTROL)

		// The export's watchdog sees the wait.
		expect(waitingForFileTurn(CONTROL)).toBe(true)
		line.resolve({ ok: true, value: "held" })
		await expect(held).resolves.toBe(true)
		expect(waitingForFileTurn(CONTROL)).toBe(false)
		await broker.pause(ID, false)
		await broker.release(ID)

		await expect(broker.take(ID2, false, CONTROL)).resolves.toBe(false)
		// Nothing the host holds: its release and pause stay here.
		await broker.release(ID2)
		await expect(broker.take(ID2, false, CONTROL)).rejects.toThrow("unauthenticated")

		expect(takeTurn.mock.calls[0]).toEqual([ID, true])
		expect(transfers.pauseTurn).toHaveBeenCalledExactlyOnceWith(ID, false)
		expect(transfers.releaseTurn).toHaveBeenCalledExactlyOnceWith(ID)
		expect(setDesktopPageFilesCap).not.toHaveBeenCalled()
	})

	it("caps the page client before a waiting upload goes on while the host has failed, and asks the host nothing then", async () => {
		const { broker, transfers, takeTurn, hostTurnsChanged } = await setup()
		const capped = Promise.withResolvers<undefined>()

		setDesktopPageFilesCap.mockReturnValueOnce(capped.promise)
		takeTurn.mockResolvedValueOnce({ ok: true, value: "hostDown" })

		let wentOn = false
		const waiting = broker.take(ID, false, CONTROL).then(held => {
			wentOn = true

			return held
		})

		await vi.waitFor(() => {
			expect(setDesktopPageFilesCap).toHaveBeenCalledExactlyOnceWith(true)
		})
		// Not before the cap is set: it would start outside any limit.
		expect(wentOn).toBe(false)
		capped.resolve(undefined)
		await expect(waiting).resolves.toBe(false)

		// Main's event as well: nothing changes twice.
		hostTurnsChanged(true)
		await expect(broker.take(ID2, false, CONTROL)).resolves.toBe(false)
		expect(takeTurn).toHaveBeenCalledOnce()
		await broker.pause(ID2, true)
		expect(transfers.pauseTurn).not.toHaveBeenCalled()
		expect(setDesktopPageFilesCap).toHaveBeenCalledOnce()
	})

	it("once the host runs again, takes turns for new uploads and lifts the page cap when the uploads without one settled", async () => {
		const { broker, transfers, takeTurn, hostTurnsChanged } = await setup()

		hostTurnsChanged(true)
		await expect(broker.take(ID, false, CONTROL)).resolves.toBe(false)
		expect(setDesktopPageFilesCap.mock.calls).toEqual([[true]])

		hostTurnsChanged(false)
		takeTurn.mockResolvedValueOnce({ ok: true, value: "held" })
		await expect(broker.take(ID2, false, CONTROL)).resolves.toBe(true)
		// ID still runs under the page cap, so it stays.
		expect(setDesktopPageFilesCap.mock.calls).toEqual([[true]])

		await broker.release(ID)
		await vi.waitFor(() => {
			expect(setDesktopPageFilesCap.mock.calls).toEqual([[true], [false]])
		})
		expect(transfers.releaseTurn).not.toHaveBeenCalled()
		await broker.release(ID2)
		expect(transfers.releaseTurn).toHaveBeenCalledExactlyOnceWith(ID2)
	})

	it("an upload aborted in line before the host's hostDown answer holds no page cap", async () => {
		const { broker, transfers, takeTurn } = await setup()
		const answer = Promise.withResolvers<Answer>()

		takeTurn.mockReturnValueOnce(answer.promise)

		const taking = broker.take(ID, false, CONTROL)

		await broker.release(ID)
		answer.resolve({ ok: true, value: "hostDown" })
		await expect(taking).resolves.toBe(false)
		expect(transfers.releaseTurn).toHaveBeenCalledExactlyOnceWith(ID)

		// The host runs again: nothing went on without a turn, so the cap is lifted at once.
		const { hostTurnsChanged } = await import("@/features/desktop/lib/fileTurns")

		hostTurnsChanged(false)
		await vi.waitFor(() => {
			expect(setDesktopPageFilesCap.mock.calls).toEqual([[true], [false]])
		})
	})
})

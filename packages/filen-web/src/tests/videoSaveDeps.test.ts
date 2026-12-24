import { afterEach, describe, expect, it, vi } from "vitest"
import { makeTransfer } from "@/tests/fixtures/transfers"

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/features/preview/videoEdit/exportClient", () => ({ exporter: {} }))

import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { videoSaveDeps } from "@/features/preview/videoEdit/saveDeps"
import { setSdkNetworkOnline } from "@/lib/sdk/sdkNetwork"

afterEach(() => {
	setSdkNetworkOnline(true)
	useTransfersStore.setState({ transfers: [] })
})

describe("videoSaveDeps", () => {
	it("holds a save on the network while its upload waits or the page has no interface", () => {
		const deps = videoSaveDeps()

		useTransfersStore.setState({ transfers: [makeTransfer({ id: "row" })] })
		expect(deps.waitingForNetwork("row")).toBe(false)

		// Only the source's read may be waiting, which the row never hears of.
		setSdkNetworkOnline(false)
		expect(deps.waitingForNetwork("row")).toBe(true)

		setSdkNetworkOnline(true)
		useTransfersStore.setState({ transfers: [makeTransfer({ id: "row", retryState: "retrying" })] })
		expect(deps.waitingForNetwork("row")).toBe(true)
	})
})

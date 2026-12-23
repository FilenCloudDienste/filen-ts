// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, act } from "@testing-library/react"

const { sdkClient, handle, appStateListeners } = vi.hoisted(() => {
	const providerHandle = {
		port: () => 18199,
		getFileUrl: () => "http://127.0.0.1:18199/file?token=a",
		uniffiDestroy: vi.fn()
	}

	return {
		handle: providerHandle,
		sdkClient: { startHttpProvider: vi.fn(async () => providerHandle) },
		appStateListeners: new Set<(state: string) => void>()
	}
})

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")

	return {
		...actual,
		AppState: {
			currentState: "active",
			addEventListener: (_event: string, listener: (state: string) => void) => {
				appStateListeners.add(listener)

				return { remove: () => appStateListeners.delete(listener) }
			}
		}
	}
})
vi.mock("@/lib/auth", () => ({ useSdkClients: () => ({ authedSdkClient: sdkClient }) }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", () => ({ default: { error: vi.fn() } }))
vi.mock("@/queries/client", () => ({ queryClient: { invalidateQueries: vi.fn() } }))
vi.mock("@/queries/useFileUrl.query", () => ({ BASE_QUERY_KEY: "useFileUrlQuery" }))
vi.mock("@/constants", () => ({ HTTP_PROVIDER_PRIMARY_PORT: 18199 }))

import { AppState } from "react-native"
import Http, { PROVIDER_GRACE_DESTROY_MS, ensureHttpProviderHealthy } from "@/components/http"
import useHttpStore from "@/stores/useHttp.store"
import usePipStore from "@/stores/usePip.store"

async function setAppState(state: "active" | "inactive" | "background") {
	AppState.currentState = state

	await act(async () => {
		for (const listener of appStateListeners) {
			listener(state)
		}
	})
}

async function passGrace() {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(PROVIDER_GRACE_DESTROY_MS)
	})
}

beforeEach(async () => {
	vi.useFakeTimers()
	vi.clearAllMocks()
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({ ok: false }))
	)

	AppState.currentState = "active"

	render(createElement(Http))

	await vi.waitFor(() => expect(useHttpStore.getState().port).toBe(18199))
})

afterEach(async () => {
	cleanup()
	await vi.advanceTimersByTimeAsync(0)
	usePipStore.setState({ activeKey: null })
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("HTTP provider in the background", () => {
	it("is torn down after the grace window", async () => {
		await setAppState("background")

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()

		await passGrace()

		expect(handle.uniffiDestroy).toHaveBeenCalledTimes(1)
		expect(useHttpStore.getState().port).toBeNull()
	})

	it("stays up while an audio preview streams from it and goes once that stops", async () => {
		const release = useHttpStore.getState().holdAudioStream()

		await setAppState("background")
		await passGrace()

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()

		release()
		await passGrace()

		expect(handle.uniffiDestroy).toHaveBeenCalledTimes(1)
	})

	it("stays up when playback resumes within the grace window", async () => {
		await setAppState("background")

		const release = useHttpStore.getState().holdAudioStream()

		await passGrace()

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()

		release()
	})

	it("stays up for a PiP video when an audio preview stops", async () => {
		const release = useHttpStore.getState().holdAudioStream()

		usePipStore.setState({ activeKey: "video" })

		await setAppState("background")
		release()
		await passGrace()

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()
	})

	it("is left alone when a system overlay stops an audio preview, until the app is in the background", async () => {
		const release = useHttpStore.getState().holdAudioStream()

		await setAppState("inactive")
		release()
		await passGrace()

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()

		await setAppState("background")
		await passGrace()

		expect(handle.uniffiDestroy).toHaveBeenCalledTimes(1)
	})

	it("is left alone when an audio preview stops in the foreground", async () => {
		useHttpStore.getState().holdAudioStream()()

		await passGrace()

		expect(handle.uniffiDestroy).not.toHaveBeenCalled()
	})
})

describe("HTTP provider recovery", () => {
	it("does not restart a provider that came up while the check waited for it", async () => {
		await setAppState("background")
		await passGrace()

		sdkClient.startHttpProvider.mockClear()
		handle.uniffiDestroy.mockClear()

		let started: () => void = () => {}

		sdkClient.startHttpProvider.mockImplementationOnce(async () => {
			await new Promise<void>(resolve => (started = resolve))

			return handle
		})

		await setAppState("active")

		const recovery = ensureHttpProviderHealthy()

		await vi.advanceTimersByTimeAsync(0)
		started()
		await recovery

		expect(sdkClient.startHttpProvider).toHaveBeenCalledTimes(1)
		expect(handle.uniffiDestroy).not.toHaveBeenCalled()
		expect(useHttpStore.getState().port).toBe(18199)
	})

	it("restarts a provider that does not answer", async () => {
		sdkClient.startHttpProvider.mockClear()
		vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Network request failed"))

		await ensureHttpProviderHealthy()

		expect(handle.uniffiDestroy).toHaveBeenCalledTimes(1)
		expect(sdkClient.startHttpProvider).toHaveBeenCalledTimes(1)
	})
})

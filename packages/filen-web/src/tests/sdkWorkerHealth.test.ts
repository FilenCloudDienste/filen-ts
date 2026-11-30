import { describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"

// Signed out, the reachability probe reuses one unauthed client, freed on sign-in once its call settled.

interface FakeUnauth {
	health: ReturnType<typeof vi.fn<() => Promise<void>>>
	fromStringified: () => unknown
	free: ReturnType<typeof vi.fn>
}

const { exposed, unauths, signedIn } = vi.hoisted(() => ({
	exposed: new Map<"api", unknown>(),
	unauths: [] as FakeUnauth[],
	signedIn: { root: () => ({ uuid: "root" }), health: vi.fn(() => Promise.resolve()), free: vi.fn() }
}))

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: {
		from_config: (): FakeUnauth => {
			const unauth: FakeUnauth = { health: vi.fn(() => Promise.resolve()), fromStringified: () => signedIn, free: vi.fn() }

			unauths.push(unauth)

			return unauth
		}
	}
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>

describe("sdk worker health probe", () => {
	it("reuses one unauthed client while signed out and frees it on sign-in once its call settled", async () => {
		await api.health()
		await api.health()

		expect(unauths).toHaveLength(1)

		const [probe] = unauths

		if (probe === undefined) {
			throw new Error("no probe client")
		}

		expect(probe.health).toHaveBeenCalledTimes(2)

		let answer: () => void = () => undefined

		probe.health.mockReturnValueOnce(
			new Promise<void>(resolve => {
				answer = resolve
			})
		)

		const pending = api.health()

		await api.injectClient("session" as unknown as StringifiedClient)
		await Promise.resolve()

		expect(probe.free).not.toHaveBeenCalled()

		answer()
		await pending
		await vi.waitFor(() => {
			expect(probe.free).toHaveBeenCalledOnce()
		})

		await api.health()

		expect(signedIn.health).toHaveBeenCalledOnce()
		expect(probe.health).toHaveBeenCalledTimes(3)
	})
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createProxyRecheck,
	PROXY_CONFIRM_MS,
	PROXY_PROBE_URL,
	PROXY_RETURN_CHECKS,
	PROXY_RETURN_MS,
	PROXY_SETTLE_MS,
	proxyEnv,
	proxyFromPac,
	resolveHostProxy
} from "../main/proxy.ts"

describe("proxyFromPac", () => {
	it.each([
		["PROXY proxy.corp:8080", "http://proxy.corp:8080"],
		["HTTPS secure.corp:443", "https://secure.corp"],
		["HTTPS secure.corp:8443", "https://secure.corp:8443"],
		["proxy 10.0.0.1:3128; DIRECT", "http://10.0.0.1:3128"],
		["  PROXY [fd00::1]:3128 ;PROXY backup:3128", "http://[fd00::1]:3128"],
		["SOCKS5 socks.corp:1080", "socks5h://socks.corp:1080"],
		["SOCKS socks.corp:1080", "socks5h://socks.corp:1080"],
		["socks5 10.0.0.2:1080; DIRECT", "socks5h://10.0.0.2:1080"],
		["SOCKS5 [fd00::2]:1080", "socks5h://[fd00::2]:1080"]
	])("takes %s as %s", (result, expected) => {
		expect(proxyFromPac(result)).toBe(expected)
	})

	it.each([
		"DIRECT",
		"",
		"DIRECT; PROXY proxy.corp:8080",
		"QUIC quic.corp:443",
		"PROXY",
		"SOCKS5",
		"PROXY user:pass@proxy.corp:8080",
		"PROXY proxy.corp:8080/path",
		"PROXY proxy.corp:notaport",
		"SOCKS5 user:pass@socks.corp:1080",
		"SOCKS5 socks.corp:1080/path",
		"SOCKS5 socks.corp:1080#x",
		"SOCKS5 socks.corp:notaport"
	])("goes direct for %j", result => {
		expect(proxyFromPac(result)).toBeNull()
	})
})

describe("proxyEnv", () => {
	it("adds nothing without a proxy", () => {
		expect(proxyEnv({}, null)).toEqual({})
	})

	it("sets the proxy and keeps loopback direct", () => {
		expect(proxyEnv({ PATH: "/usr/bin" }, "http://proxy.corp:8080")).toEqual({
			HTTPS_PROXY: "http://proxy.corp:8080",
			NO_PROXY: "localhost,127.0.0.1,::1"
		})
	})

	it("hands a SOCKS proxy on as ALL_PROXY for the SDK and HTTPS_PROXY for rclone", () => {
		expect(proxyEnv({ PATH: "/usr/bin" }, "socks5h://socks.corp:1080")).toEqual({
			ALL_PROXY: "socks5h://socks.corp:1080",
			HTTPS_PROXY: "socks5h://socks.corp:1080",
			NO_PROXY: "localhost,127.0.0.1,::1"
		})
	})

	it.each([
		{ HTTPS_PROXY: "http://mine:1" },
		{ https_proxy: "http://mine:1" },
		{ ALL_PROXY: "socks5://mine:1" },
		{ all_proxy: "socks5://mine:1" }
	])("leaves a proxy the user set alone: %j", env => {
		expect(proxyEnv(env, "http://proxy.corp:8080")).toEqual({})
		expect(proxyEnv(env, "socks5h://socks.corp:1080")).toEqual({})
	})

	it("takes an empty user proxy as unset, replacing it under its own spelling", () => {
		expect(proxyEnv({ HTTPS_PROXY: " " }, "http://proxy.corp:8080")["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")
		expect(proxyEnv({ https_proxy: "", all_proxy: " ", no_proxy: "" }, "socks5h://socks.corp:1080")).toEqual({
			all_proxy: "socks5h://socks.corp:1080",
			https_proxy: "socks5h://socks.corp:1080",
			no_proxy: "localhost,127.0.0.1,::1"
		})
	})

	it("keeps the user's NO_PROXY entries, under the user's spelling, adding only missing loopback", () => {
		expect(proxyEnv({ no_proxy: ".corp, localhost" }, "http://proxy.corp:8080")).toEqual({
			HTTPS_PROXY: "http://proxy.corp:8080",
			no_proxy: ".corp,localhost,127.0.0.1,::1"
		})
		expect(proxyEnv({ NO_PROXY: "localhost,127.0.0.1,::1" }, "http://proxy.corp:8080")["NO_PROXY"]).toBe("localhost,127.0.0.1,::1")
	})
})

describe("resolveHostProxy", () => {
	const log = { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() }

	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("asks for the API's address and adds the proxy to the host's environment", async () => {
		const resolve = vi.fn<(url: string) => Promise<string>>(() => Promise.resolve("PROXY proxy.corp:8080"))
		const env = { PATH: "/usr/bin" }
		const proxy = resolveHostProxy({ env, resolve, log, waitMs: 3000 })

		expect(proxy.env()).toBe(env)
		await proxy.ready
		expect(resolve).toHaveBeenCalledWith(PROXY_PROBE_URL)
		expect(proxy.env()).toEqual({ PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: "localhost,127.0.0.1,::1" })
		expect(env).toEqual({ PATH: "/usr/bin" })
	})

	it("adds a SOCKS answer to the host's environment", async () => {
		const proxy = resolveHostProxy({ env: {}, resolve: () => Promise.resolve("SOCKS5 socks.corp:1080"), log, waitMs: 3000 })

		await proxy.ready
		expect(proxy.env()).toEqual({
			ALL_PROXY: "socks5h://socks.corp:1080",
			HTTPS_PROXY: "socks5h://socks.corp:1080",
			NO_PROXY: "localhost,127.0.0.1,::1"
		})
		expect(log.info).toHaveBeenCalledWith("proxy: the native host uses socks5h://socks.corp:1080")
	})

	it("keeps the app's environment for a proxy the user set", async () => {
		const env = { ALL_PROXY: "socks5://mine:1" }
		const proxy = resolveHostProxy({ env, resolve: () => Promise.resolve("PROXY proxy.corp:8080"), log, waitMs: 3000 })

		await proxy.ready
		expect(proxy.env()).toBe(env)
	})

	it("keeps the app's environment for DIRECT and for a failed lookup", async () => {
		const env = { PATH: "/usr/bin" }
		const direct = resolveHostProxy({ env, resolve: () => Promise.resolve("DIRECT"), log, waitMs: 3000 })
		const failed = resolveHostProxy({ env, resolve: () => Promise.reject(new Error("pac failed")), log, waitMs: 3000 })

		await direct.ready
		await failed.ready
		expect(direct.env()).toBe(env)
		expect(failed.env()).toBe(env)
		expect(log.warn).toHaveBeenCalledWith("proxy: not resolved: pac failed")
	})

	it("stops waiting for a slow answer, which later hosts still get", async () => {
		const answer = Promise.withResolvers<string>()
		const proxy = resolveHostProxy({ env: {}, resolve: () => answer.promise, log, waitMs: 3000 })
		let ready = false

		void proxy.ready.then(() => {
			ready = true
		})
		await vi.advanceTimersByTimeAsync(2999)
		expect(ready).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(ready).toBe(true)
		expect(proxy.env()["HTTPS_PROXY"]).toBeUndefined()

		answer.resolve("PROXY proxy.corp:8080")
		await vi.advanceTimersByTimeAsync(0)
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")
	})

	it("a refresh follows the resolver both ways, and DIRECT is the app's own environment again", async () => {
		const env = { PATH: "/usr/bin" }
		let answer = "PROXY proxy.corp:8080; DIRECT"
		const proxy = resolveHostProxy({ env, resolve: () => Promise.resolve(answer), log, waitMs: 3000 })

		await proxy.ready
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")

		answer = "DIRECT"
		expect(await proxy.refresh()).toBe(true)
		expect(proxy.env()).toBe(env)
		expect(log.info).toHaveBeenLastCalledWith("proxy: the native host goes direct")

		answer = "PROXY home:3128"
		expect(await proxy.refresh()).toBe(true)
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://home:3128")

		const logged = log.info.mock.calls.length

		expect(await proxy.refresh()).toBe(true)
		expect(log.info).toHaveBeenCalledTimes(logged)
	})

	it("a refresh that fails or takes too long keeps the last answer", async () => {
		const resolve = vi.fn<(url: string) => Promise<string>>(() => Promise.resolve("PROXY proxy.corp:8080"))
		const proxy = resolveHostProxy({ env: {}, resolve, log, waitMs: 3000 })

		await proxy.ready
		resolve.mockRejectedValueOnce(new Error("pac failed"))
		expect(await proxy.refresh()).toBe(false)
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")

		resolve.mockReturnValueOnce(new Promise(() => undefined))

		const late = proxy.refresh()

		await vi.advanceTimersByTimeAsync(3000)
		expect(await late).toBe(false)
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")
	})

	it("an answer that comes after a newer one is dropped", async () => {
		const old = Promise.withResolvers<string>()
		const resolve = vi.fn<(url: string) => Promise<string>>(() => Promise.resolve("PROXY new.corp:8080"))

		resolve.mockReturnValueOnce(old.promise)

		const proxy = resolveHostProxy({ env: {}, resolve, log, waitMs: 3000 })

		await proxy.refresh()
		old.resolve("PROXY old.corp:8080")
		await proxy.ready
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://new.corp:8080")
	})

	it("a proxy is lost while the answer is DIRECT after one that named it", async () => {
		let answer = "DIRECT"
		const proxy = resolveHostProxy({ env: {}, resolve: () => Promise.resolve(answer), log, waitMs: 3000 })

		await proxy.ready
		expect(proxy.lostProxy()).toBe(false)

		answer = "PROXY proxy.corp:8080"
		await proxy.refresh()
		expect(proxy.lostProxy()).toBe(false)

		answer = "DIRECT"
		await proxy.refresh()
		expect(proxy.lostProxy()).toBe(true)

		answer = "PROXY home:3128"
		await proxy.refresh()
		expect(proxy.lostProxy()).toBe(false)
	})

	it("a question is unanswered while its answer is out and after it failed", async () => {
		const answer = Promise.withResolvers<string>()
		const resolve = vi.fn<(url: string) => Promise<string>>(() => Promise.resolve("DIRECT"))

		resolve.mockReturnValueOnce(answer.promise)

		const proxy = resolveHostProxy({ env: {}, resolve, log, waitMs: 3000 })

		await vi.advanceTimersByTimeAsync(3000)
		await proxy.ready
		expect(proxy.unanswered()).toBe(true)
		answer.resolve("PROXY proxy.corp:8080")
		await vi.advanceTimersByTimeAsync(0)
		expect(proxy.unanswered()).toBe(false)

		resolve.mockRejectedValueOnce(new Error("pac failed"))
		await proxy.refresh()
		expect(proxy.unanswered()).toBe(true)
		await proxy.refresh()
		expect(proxy.unanswered()).toBe(false)
	})

	it("a refresh asks nothing while the user set the proxy", async () => {
		const env = { https_proxy: "http://mine:1" }
		const resolve = vi.fn<(url: string) => Promise<string>>(() => Promise.resolve("PROXY proxy.corp:8080"))
		const proxy = resolveHostProxy({ env, resolve, log, waitMs: 3000 })

		await proxy.ready

		const asked = resolve.mock.calls.length

		expect(await proxy.refresh()).toBe(false)
		expect(proxy.unanswered()).toBe(false)
		expect(resolve).toHaveBeenCalledTimes(asked)
		expect(proxy.env()).toBe(env)
	})
})

describe("createProxyRecheck", () => {
	const log = { info: vi.fn(), warn: vi.fn() }

	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	async function setup(launch: string) {
		const state = { answer: launch, online: true, host: null as NodeJS.ProcessEnv | null }
		const resolve = vi.fn(() => Promise.resolve(state.answer))
		const proxy = resolveHostProxy({ env: { PATH: "/usr/bin" }, resolve, log, waitMs: 3000 })

		await proxy.ready
		state.host = proxy.env()
		resolve.mockClear()

		const restart = vi.fn<(due: () => boolean) => void>()
		const recheck = createProxyRecheck({ proxy: () => proxy, isOnline: () => state.online, hostEnv: () => state.host, restart })

		return { state, resolve, proxy, restart, recheck }
	}

	it("restarts the host once a changed answer was given twice", async () => {
		const { state, proxy, resolve, restart, recheck } = await setup("PROXY proxy.corp:8080")

		state.answer = "DIRECT"
		// A wake and the network's return come together.
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS - 1)
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		expect(resolve).toHaveBeenCalledOnce()
		expect(restart).not.toHaveBeenCalled()

		// DIRECT may only mean that the VPN is not up yet.
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS - 1)
		expect(resolve).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(1)
		expect(resolve).toHaveBeenCalledTimes(2)
		expect(restart).toHaveBeenCalledOnce()

		// What the restart asks when its turn comes: a host forked meanwhile has the answer already.
		const due = restart.mock.calls[0]?.[0]

		expect(due?.()).toBe(true)
		state.host = proxy.env()
		expect(due?.()).toBe(false)
	})

	it.each([1, 20, 50])("a DIRECT given while the VPN was still coming up restarts nothing (back after %i s)", async seconds => {
		const { state, restart, recheck } = await setup("PROXY proxy.corp:8080")

		state.answer = "DIRECT"
		// A wake calls twice.
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS + seconds * 1000)
		state.answer = "PROXY proxy.corp:8080"
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS * 5)
		expect(restart).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("a slow answer counts, with no further call", async () => {
		const { resolve, restart, recheck } = await setup("PROXY proxy.corp:8080")

		resolve.mockImplementation(() => new Promise(settle => setTimeout(settle, 20_000, "DIRECT")))
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS + 20_000 + PROXY_RETURN_MS + 20_000)
		expect(resolve).toHaveBeenCalledTimes(2)
		expect(restart).toHaveBeenCalledOnce()
	})

	it("a host started before a slow resolver answered is restarted with the proxy", async () => {
		const env = { PATH: "/usr/bin" }
		const resolve = vi.fn(() => new Promise<string>(settle => setTimeout(settle, 10_000, "PROXY proxy.corp:8080")))
		const proxy = resolveHostProxy({ env, resolve, log, waitMs: 3000 })
		const restart = vi.fn<(due: () => boolean) => void>()
		const recheck = createProxyRecheck({ proxy: () => proxy, isOnline: () => true, hostEnv: () => env, restart })

		await vi.advanceTimersByTimeAsync(3000)
		await proxy.ready
		expect(proxy.env()).toBe(env)
		expect(proxy.unanswered()).toBe(true)
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS + 10_000 + PROXY_CONFIRM_MS + 10_000)
		expect(restart).toHaveBeenCalledOnce()
		expect(proxy.env()["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")
	})

	it("a call while an answer is still out asks anew, and only that answer counts", async () => {
		const { state, resolve, restart, recheck } = await setup("DIRECT")

		state.answer = "PROXY a.corp:8080"
		resolve.mockImplementationOnce(() => new Promise(settle => setTimeout(settle, 20_000, "DIRECT")))
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS + PROXY_CONFIRM_MS)
		expect(restart).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS)
		expect(resolve).toHaveBeenCalledTimes(3)
		expect(restart).toHaveBeenCalledOnce()
	})

	it("a question without an answer is asked again for a while", async () => {
		const { state, resolve, restart, recheck } = await setup("DIRECT")

		state.answer = "PROXY a.corp:8080"
		resolve.mockRejectedValueOnce(new Error("pac failed"))
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		expect(resolve).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS + PROXY_CONFIRM_MS)
		expect(restart).toHaveBeenCalledOnce()

		restart.mockClear()
		resolve.mockClear()
		resolve.mockRejectedValue(new Error("pac failed"))
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS * PROXY_RETURN_CHECKS * 2)
		expect(resolve).toHaveBeenCalledTimes(1 + PROXY_RETURN_CHECKS)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("arms nothing while the user set the proxy", async () => {
		const env = { HTTPS_PROXY: "http://mine:1" }
		const proxy = resolveHostProxy({ env, resolve: () => Promise.resolve("DIRECT"), log, waitMs: 3000 })
		const recheck = createProxyRecheck({ proxy: () => proxy, isOnline: () => true, hostEnv: () => env, restart: vi.fn() })

		await proxy.ready
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("a second answer that is another one again is confirmed in turn, and one that fails waits for the next", async () => {
		const { state, resolve, restart, recheck } = await setup("DIRECT")

		state.answer = "PROXY a.corp:8080"
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		state.answer = "PROXY b.corp:8080"
		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS)
		expect(restart).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS * 10)
		expect(restart).toHaveBeenCalledOnce()
		expect(resolve).toHaveBeenCalledTimes(3)

		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS)
		resolve.mockRejectedValueOnce(new Error("pac failed"))
		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS * 10)
		expect(restart).toHaveBeenCalledOnce()
		expect(resolve).toHaveBeenCalledTimes(5)

		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS)
		expect(restart).toHaveBeenCalledTimes(2)
	})

	it("a proxy a wake lost is taken up again once a VPN brings it back, with no further call", async () => {
		const { state, proxy, resolve, restart, recheck } = await setup("PROXY proxy.corp:8080")

		restart.mockImplementation(due => {
			if (due()) {
				state.host = proxy.env()
			}
		})
		state.answer = "DIRECT"
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_SETTLE_MS + PROXY_RETURN_MS)
		expect(restart).toHaveBeenCalledOnce()
		expect(state.host?.["HTTPS_PROXY"]).toBeUndefined()

		// A question that fails does not end the watch.
		resolve.mockRejectedValueOnce(new Error("pac failed"))
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS)
		state.answer = "PROXY proxy.corp:8080"
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS + PROXY_CONFIRM_MS)
		expect(restart).toHaveBeenCalledTimes(2)
		expect(state.host?.["HTTPS_PROXY"]).toBe("http://proxy.corp:8080")

		const asked = resolve.mock.calls.length

		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS * 3)
		expect(resolve).toHaveBeenCalledTimes(asked)
	})

	it("the watch for a lost proxy ends, and the next wake starts it again", async () => {
		const { state, proxy, resolve, restart, recheck } = await setup("PROXY proxy.corp:8080")

		restart.mockImplementation(() => {
			state.host = proxy.env()
		})
		state.answer = "DIRECT"
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS * PROXY_RETURN_CHECKS * 2)
		expect(resolve).toHaveBeenCalledTimes(2 + PROXY_RETURN_CHECKS)
		expect(vi.getTimerCount()).toBe(0)

		resolve.mockClear()
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_RETURN_MS * PROXY_RETURN_CHECKS * 2)
		expect(resolve).toHaveBeenCalledTimes(1 + PROXY_RETURN_CHECKS)
		expect(restart).toHaveBeenCalledOnce()
	})

	it("asks once for an unchanged answer, and not at all offline or without a host", async () => {
		const { state, resolve, restart, recheck } = await setup("PROXY proxy.corp:8080")

		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS * 10)
		expect(resolve).toHaveBeenCalledOnce()

		state.online = false
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS * 10)
		state.online = true
		state.host = null
		recheck()
		await vi.advanceTimersByTimeAsync(PROXY_CONFIRM_MS * 10)
		expect(resolve).toHaveBeenCalledOnce()
		expect(restart).not.toHaveBeenCalled()
	})
})

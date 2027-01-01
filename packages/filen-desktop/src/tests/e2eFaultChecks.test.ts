import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { hostMatches, parseAuthority, startConnectProxy, type ConnectProxy } from "../../scripts/ci/e2e/connectProxy.ts"
import { grantWindow } from "../../scripts/ci/e2e/driveLock.ts"
import { nothingSeen } from "../../scripts/ci/e2e/extraPair.ts"
import { lockScript } from "../../scripts/ci/e2e/fileLock.ts"
import {
	addedVolumeOf,
	apfsContainerOf,
	diskpartCreate,
	diskpartRemove,
	freeBytes,
	freeDriveLetter
} from "../../scripts/ci/e2e/smallVolume.ts"
import {
	allIdle,
	firstNewTunnel,
	listingRetried,
	outageTiming,
	proxyLaunch,
	sdkSocket,
	startedClean,
	tunnelsPerHost
} from "../../scripts/ci/e2e/chains/proxyCheck.ts"
import { noTempBetweenPasses, type QuietProbe, tempFiles } from "../../scripts/ci/e2e/chains/diskFullCheck.ts"
import { faultChecks } from "../../scripts/ci/e2e/chains/previous.ts"
import { firstPassesDone } from "../../scripts/ci/e2e/chains/common.ts"
import { MAX_LOGINS_PER_RUN, plan, type PlanInput, QUOTA_ENTRY, SESSION_SLOTS, STEP_MINUTES } from "../../scripts/ci/e2ePlan.ts"
import { LEASE_MS, leaseName, leaseStart, leaseState } from "../../scripts/ci/e2e/quotaLease.ts"

// The pure parts of the disk-full, file-lock and proxy checks: the CONNECT proxy and its faults against a local echo server, the
// small volumes' tool scripts and parsers, the lock holder's script, the plan's quota entry and the workflow's wiring.
// Nothing here installs, launches or mounts anything.

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup()
	}
})

// An echo server on 127.0.0.1: every byte comes back. With `banner`, it speaks first (as a TLS server's reply would).
async function echoServer(banner?: Buffer): Promise<number> {
	const server: Server = createServer(socket => {
		socket.on("error", () => undefined)

		if (banner !== undefined) {
			socket.write(banner)
		}

		socket.pipe(socket)
	})

	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
	cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))

	return (server.address() as AddressInfo).port
}

async function proxy(): Promise<ConnectProxy> {
	const started = await startConnectProxy(() => undefined)

	cleanups.push(() => started.close())

	return started
}

// A server on 127.0.0.1 that answers each chunk it reads, a decimal byte count, with that many bytes (as a server
// answers a request).
async function replyServer(): Promise<number> {
	const server: Server = createServer(socket => {
		socket.on("error", () => undefined)
		socket.on("data", (chunk: Buffer) => socket.write(Buffer.alloc(Number(chunk.toString()), 5)))
	})

	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
	cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))

	return (server.address() as AddressInfo).port
}

// A tunnel through `via` to 127.0.0.1:`port`, after the proxy's 200; with `userAgent`, the CONNECT names it.
async function tunnel(via: ConnectProxy, port: number, userAgent?: string): Promise<Socket> {
	const socket = connect(via.port, "127.0.0.1")

	cleanups.push(() => {
		socket.destroy()
	})
	socket.write(
		`CONNECT 127.0.0.1:${String(port)} HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n${userAgent === undefined ? "" : `User-Agent: ${userAgent}\r\n`}\r\n`
	)

	await new Promise<void>((resolve, reject) => {
		let head = ""
		const onData = (chunk: Buffer) => {
			head += chunk.toString("latin1")

			if (head.includes("\r\n\r\n")) {
				socket.off("data", onData)

				if (!head.startsWith("HTTP/1.1 200")) {
					reject(new Error(head))
				}

				resolve()
			}
		}

		socket.on("data", onData)
		socket.once("error", reject)
	})

	return socket
}

// One request of `bytes` to a replyServer through `socket`: how its reply ended.
async function exchange(socket: Socket, bytes: number): Promise<string> {
	const reply = new Promise<string>(resolve => {
		let length = 0
		const done = (end: string) => {
			socket.off("data", onData)
			resolve(end)
		}
		const onData = (chunk: Buffer) => {
			length += chunk.length

			if (length >= bytes) {
				done("complete")
			}
		}

		socket.on("data", onData)
		socket.once("error", () => done("reset"))
		socket.once("close", () => done("reset"))
	})

	socket.write(String(bytes))

	return reply
}

// Everything the socket reads until `bytes` arrived or it closed, and how it ended.
function readUntil(socket: Socket, bytes: number): Promise<{ data: Buffer; end: string }> {
	return new Promise(resolve => {
		const chunks: Buffer[] = []
		let length = 0
		const done = (end: string) => resolve({ data: Buffer.concat(chunks), end })

		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk)
			length += chunk.length

			if (length >= bytes) {
				done("complete")
			}
		})
		socket.once("error", error => done(`error ${(error as NodeJS.ErrnoException).code ?? error.message}`))
		socket.once("close", () => done("closed"))
	})
}

describe("e2e CONNECT proxy", () => {
	it("parses CONNECT authorities", () => {
		expect(parseAuthority("gateway.filen.io:443")).toEqual({ host: "gateway.filen.io", port: 443 })
		expect(parseAuthority("Ingest.Filen.IO:443")).toEqual({ host: "ingest.filen.io", port: 443 })
		expect(parseAuthority("[::1]:8443")).toEqual({ host: "::1", port: 8443 })
		expect(parseAuthority("gateway.filen.io")).toBeNull()
		expect(parseAuthority("host:0")).toBeNull()
		expect(parseAuthority("host:70000")).toBeNull()
		expect(parseAuthority("/v3/user/info")).toBeNull()
	})

	it("relays a tunnel both ways and records its host, port and bytes", async () => {
		const port = await echoServer()
		const via = await proxy()
		const socket = await tunnel(via, port)
		const payload = Buffer.alloc(200_000, 7)
		const read = readUntil(socket, payload.length)

		socket.write(payload)

		const { data, end } = await read

		expect(end).toBe("complete")
		expect(data.equals(payload)).toBe(true)
		expect(via.hosts()).toEqual([`127.0.0.1:${String(port)}`])
		expect(via.tunnels()[0]).toMatchObject({ host: "127.0.0.1", port, up: payload.length, down: payload.length })
		expect(tunnelsPerHost(via)).toBe(`127.0.0.1:${String(port)} x1 (up 200000, down 200000)`)
	})

	it("refuses plain HTTP requests", async () => {
		const via = await proxy()
		const status = await new Promise<number>((resolve, reject) => {
			request({ host: "127.0.0.1", port: via.port, path: "http://example.invalid/", method: "GET" }, response => {
				response.resume()
				resolve(response.statusCode ?? 0)
			})
				.on("error", reject)
				.end()
		})

		expect(status).toBe(405)
		expect(via.tunnels()).toHaveLength(0)
	})

	it("resets the first N tunnels once they relayed so many bytes, then lets the next through", async () => {
		const port = await echoServer()
		const via = await proxy()
		const fault = via.arm({ kind: "resetAfter", host: "127.0.0.1", direction: "up", bytes: 64 * 1024, tunnels: 1 })
		const first = await tunnel(via, port)
		const firstRead = readUntil(first, 256 * 1024)

		first.write(Buffer.alloc(256 * 1024, 1))
		expect((await firstRead).end).toMatch(/^error ECONNRESET$|^closed$/)
		expect(fault.fired).toBe(1)

		const second = await tunnel(via, port)
		const secondRead = readUntil(second, 256 * 1024)

		second.write(Buffer.alloc(256 * 1024, 2))
		expect((await secondRead).end).toBe("complete")
		expect(fault.fired).toBe(1)
		expect(via.tunnels()[0]?.end).toMatch(/resetAfter/)
		fault.disarm()
	})

	it("records each CONNECT's User-Agent, null without one", async () => {
		const port = await echoServer()
		const via = await proxy()

		await tunnel(via, port)
		await tunnel(via, port, "Mozilla/5.0 Chrome")

		expect(via.tunnels().map(item => item.userAgent)).toEqual([null, "Mozilla/5.0 Chrome"])
	})

	it("resets an SDK tunnel inside its first large reply, never the handshake flight or a small reply", async () => {
		const port = await replyServer()
		const via = await proxy()
		const fault = via.arm({ kind: "resetInReply", host: "127.0.0.1", minReplyBytes: 16 * 1024, tunnels: 1, sdkOnly: true })
		// A tunnel with a User-Agent (Chromium's, rclone's) is never the SDK's.
		const browser = await tunnel(via, port, "Mozilla/5.0 Chrome")

		expect(await exchange(browser, 1000)).toBe("complete")
		expect(await exchange(browser, 40_000)).toBe("complete")

		const sdk = await tunnel(via, port)

		// The first reply is the TLS server's flight; then each reply counts from the request before it.
		expect(await exchange(sdk, 40_000)).toBe("complete")
		expect(await exchange(sdk, 8 * 1024)).toBe("complete")
		expect(await exchange(sdk, 12 * 1024)).toBe("complete")
		expect(fault.fired).toBe(0)
		expect(await exchange(sdk, 40_000)).toBe("reset")
		expect(fault.fired).toBe(1)
		expect(via.tunnels()[1]?.end).toMatch(/^reset in a reply at \d+ bytes down \(resetInReply\)$/)

		// Only `tunnels` of them.
		const next = await tunnel(via, port)

		expect(await exchange(next, 10)).toBe("complete")
		expect(await exchange(next, 40_000)).toBe("complete")
		expect(fault.fired).toBe(1)
		fault.disarm()
	})

	it("counts any tunnel's reply without sdkOnly", async () => {
		const port = await replyServer()
		const via = await proxy()
		const fault = via.arm({ kind: "resetInReply", host: "127.0.0.1", minReplyBytes: 16 * 1024, tunnels: 1, sdkOnly: false })
		const browser = await tunnel(via, port, "Mozilla/5.0 Chrome")

		expect(await exchange(browser, 10)).toBe("complete")
		expect(await exchange(browser, 40_000)).toBe("reset")
		expect(fault.fired).toBe(1)
	})

	it("keeps when a pooled tunnel first resumed after a reset, whatever it carries later", async () => {
		const port = await replyServer()
		const via = await proxy()

		via.arm({ kind: "resetInReply", host: "127.0.0.1", minReplyBytes: 16 * 1024, tunnels: 1, sdkOnly: true })

		const pooled = await tunnel(via, port)
		const sdk = await tunnel(via, port)

		expect(await exchange(pooled, 10)).toBe("complete")
		expect(await exchange(sdk, 10)).toBe("complete")

		expect(await exchange(sdk, 40_000)).toBe("reset")
		// What it carried before the reset does not count.
		expect(via.tunnels()[0]?.resumedAt).toBeNull()

		expect(await exchange(pooled, 40_000)).toBe("complete")

		const resumedAt = via.tunnels()[0]?.resumedAt

		expect(resumedAt).toBeTypeOf("number")
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(await exchange(pooled, 10)).toBe("complete")
		expect(via.tunnels()[0]?.resumedAt).toBe(resumedAt)
	})

	it("matches a fault's host exactly, or by prefix when it ends in a dot", () => {
		expect(hostMatches("ingest.filen.io", "ingest.filen.io")).toBe(true)
		expect(hostMatches("ingest.filen-3.net", "ingest.filen.io")).toBe(false)
		expect(hostMatches("ingest.filen-3.net", "ingest.")).toBe(true)
		expect(hostMatches("ingest.filen.io", "ingest.")).toBe(true)
		expect(hostMatches("egest.filen.io", "ingest.")).toBe(false)
		expect(hostMatches("gateway.filen.io", "egest.")).toBe(false)
	})

	it("resets every tunnel to a host prefix while armed", async () => {
		const port = await echoServer()
		const via = await proxy()
		const fault = via.arm({ kind: "resetAll", host: "127." })
		const fresh = await tunnel(via, port)
		const freshRead = readUntil(fresh, 10)

		fresh.write("0123456789")
		expect((await freshRead).end).not.toBe("complete")
		expect(fault.fired).toBe(1)
		fault.disarm()
	})

	it("resets every tunnel to the host while armed, open and new, and none once disarmed", async () => {
		const port = await echoServer()
		const via = await proxy()
		const open = await tunnel(via, port)
		const openRead = readUntil(open, 1)
		const fault = via.arm({ kind: "resetAll", host: "127.0.0.1" })

		expect((await openRead).end).not.toBe("complete")

		const fresh = await tunnel(via, port)
		const freshRead = readUntil(fresh, 10)

		fresh.write("0123456789")
		expect((await freshRead).end).not.toBe("complete")
		expect(fault.fired).toBe(2)
		fault.disarm()

		const after = await tunnel(via, port)
		const afterRead = readUntil(after, 10)

		after.write("0123456789")
		expect((await afterRead).end).toBe("complete")
	})

	it("holds the first reply bytes after arming, then relays them in order", async () => {
		const port = await echoServer(Buffer.from("hello"))
		const via = await proxy()
		const fault = via.arm({ kind: "holdFirstReply", host: "127.0.0.1", ms: 300 })
		const started = Date.now()
		const socket = await tunnel(via, port)
		const { data, end } = await readUntil(socket, 5)

		expect(end).toBe("complete")
		expect(data.toString()).toBe("hello")
		expect(Date.now() - started).toBeGreaterThanOrEqual(280)
		expect([fault.fired, fault.delayedMs]).toEqual([1, 300])
	})

	it("throttles every tunnel together", async () => {
		const port = await echoServer()
		const via = await proxy()
		const fault = via.arm({ kind: "throttle", bytesPerSecond: 512 * 1024 })
		const socket = await tunnel(via, port)
		const payload = Buffer.alloc(256 * 1024, 3)
		const started = Date.now()
		const read = readUntil(socket, payload.length)

		socket.write(payload)

		const { data, end } = await read

		expect(end).toBe("complete")
		expect(data.equals(payload)).toBe(true)
		// 256 KiB at 512 KiB/s, each way: at least most of half a second.
		expect(Date.now() - started).toBeGreaterThanOrEqual(350)
		expect(fault.fired).toBeGreaterThan(0)
	})

	it("starts N with the proxy for the native host, rclone and (unless asked not to) Chromium", () => {
		expect(proxyLaunch({ url: "http://127.0.0.1:4100" })).toEqual({
			env: { HTTPS_PROXY: "http://127.0.0.1:4100", NO_PROXY: "localhost,127.0.0.1" },
			args: ["--proxy-server=http://127.0.0.1:4100"]
		})
		expect(proxyLaunch({ url: "http://127.0.0.1:4100" }, false).args).toEqual([])
	})

	it("counts a sample as settled only with every pair idle and none offline", () => {
		expect(allIdle({ phases: "a:idle, b:idle(lastError)", offline: 0 })).toBe(true)
		expect(allIdle({ phases: "a:idle, b:syncing", offline: 0 })).toBe(false)
		expect(allIdle({ phases: "a:offline", offline: 1 })).toBe(false)
	})

	it("starts P14 only without attention, so none left by an earlier check is blamed on the proxy", () => {
		expect(startedClean({ phases: "a:idle, b:idle", offline: 0, syncAttention: false })).toBe(true)
		expect(startedClean({ phases: "a:idle, b:idle", offline: 0, syncAttention: true })).toBe(false)
		expect(startedClean({ phases: "a:syncing", offline: 0, syncAttention: false })).toBe(false)
	})

	it("reads the SDK's websocket from main.log, never from a tunnel the renderer's own socket makes", () => {
		const refused =
			"[2026-11-03T10:46:07.450Z] WARN filen_sdk_rs::socket::thread_handling: Error initializing WebSocket connection: failed to connect to websocket: IO error: Connection refused (os error 111), retrying..."
		const handshake = "[2026-11-03T10:46:08.120Z] INFO filen_sdk_rs::socket::thread_handling: websocket_handshake close time.busy=2ms"
		const unrelated = "[2026-11-03T10:46:09.000Z] INFO http_request{endpoint=v3/dir} close"

		expect(sdkSocket([refused, unrelated, refused].join("\n"))).toBe("direct")
		expect(sdkSocket([refused, handshake, unrelated].join("\n"))).toBe("proxied")
		// A dial refused after a handshake: the socket went back to dialling directly.
		expect(sdkSocket([handshake, refused].join("\n"))).toBe("direct")
		expect(sdkSocket(unrelated)).toBe("silent")
		// A refusal that is not the dial (the proxy refusing, say) proves nothing either way.
		expect(sdkSocket("WARN filen_sdk_rs::socket::thread_handling: Error initializing WebSocket connection: unauthorized")).toBe(
			"silent"
		)
	})

	it("starts F6's outage at the first tunnel N opens to the host after arming", () => {
		const tunnels = [
			{ host: "ingest.filen.io", openedAt: 900 },
			{ host: "gateway.filen.io", openedAt: 1100 },
			{ host: "ingest.filen.io", openedAt: 1300 },
			{ host: "ingest.filen.io", openedAt: 1200 }
		]

		expect(firstNewTunnel(tunnels, "ingest.filen.io", 1000)).toBe(1200)
		expect(firstNewTunnel(tunnels, "ingest.filen.io", 1300)).toBeNull()
		expect(firstNewTunnel(tunnels, "egest.filen.io", 0)).toBeNull()
		// sdk-rs's retries rotate among the ingest hosts: any of them starts it.
		expect(firstNewTunnel([...tunnels, { host: "ingest.filen-2.net", openedAt: 1100 }], "ingest.", 1000)).toBe(1100)
	})

	it("times F6's upload from the lift: the longest retry pause plus a minute, or a minute from a later drive-write", () => {
		const lifted = 1_000_000
		const timing = outageTiming(lifted)

		expect(grantWindow("", timing)).toEqual({ end: lifted + 90_000, grant: null, waiting: false })
		expect(timing.windowMs).toBe(60_000)
	})

	it("lets P14's first edit wait for every pair's first pass of the launch", () => {
		const ids = new Set(["1", "2"])
		const pair = (id: string, phase: "idle" | "syncing", lastSyncedAt: number | null) => ({ id, phase, lastSyncedAt })

		expect(firstPassesDone([pair("1", "idle", 1200), pair("2", "idle", 1000), pair("9", "syncing", null)], ids, 1000)).toBe(true)
		// Idle at the launch, before its first pass: the edit could meet that pass's grant.
		expect(firstPassesDone([pair("1", "idle", 1200), pair("2", "idle", null)], ids, 1000)).toBe(false)
		// A pass of an earlier run does not count.
		expect(firstPassesDone([pair("1", "idle", 1200), pair("2", "idle", 900)], ids, 1000)).toBe(false)
		expect(firstPassesDone([pair("1", "idle", 1200), pair("2", "syncing", 1300)], ids, 1000)).toBe(false)
		expect(firstPassesDone([pair("1", "idle", 1200)], ids, 1000)).toBe(false)
	})

	it("finds the SDK's retry of F3's reset on another of its gateway tunnels", () => {
		const gateway = "gateway.filen.io"
		const reset = { id: 5, userAgent: null, closedAt: 10_000 }
		const tunnel = (
			id: number,
			openedAt: number,
			extra: { userAgent?: string | null; host?: string; resumedAt?: number | null } = {}
		) => ({
			id,
			host: extra.host ?? gateway,
			userAgent: extra.userAgent ?? null,
			openedAt,
			resumedAt: extra.resumedAt ?? null,
			closedAt: null
		})
		const resetTunnel = { ...tunnel(5, 1000), closedAt: 10_000 }

		// A new SDK tunnel, or a pooled one that received bytes after the reset.
		expect(listingRetried(reset, [resetTunnel, tunnel(6, 11_000)], gateway, 10_000)).toBe(true)
		expect(listingRetried(reset, [resetTunnel, tunnel(4, 500, { resumedAt: 12_000 })], gateway, 10_000)).toBe(true)
		// A pooled one that resumed before the reset tunnel's close was seen.
		expect(listingRetried(reset, [resetTunnel, tunnel(4, 500, { resumedAt: 9_999 })], gateway, 10_000)).toBe(true)
		// Only the reset tunnel itself, too late, another client's, another host's, or a pooled one idle since.
		expect(listingRetried(reset, [resetTunnel], gateway, 10_000)).toBe(false)
		expect(listingRetried(reset, [resetTunnel, tunnel(6, 25_000)], gateway, 10_000)).toBe(false)
		expect(listingRetried(reset, [resetTunnel, tunnel(6, 11_000, { userAgent: "Mozilla/5.0" })], gateway, 10_000)).toBe(false)
		expect(listingRetried(reset, [resetTunnel, tunnel(6, 11_000, { host: "ingest.filen.io" })], gateway, 10_000)).toBe(false)
		expect(listingRetried(reset, [resetTunnel, tunnel(4, 500)], gateway, 10_000)).toBe(false)
		expect(listingRetried(reset, [resetTunnel, tunnel(4, 500, { resumedAt: 25_000 })], gateway, 10_000)).toBe(false)
		// A reset of a tunnel with a User-Agent is not the SDK's.
		expect(listingRetried({ ...reset, userAgent: "Mozilla/5.0" }, [tunnel(6, 11_000)], gateway, 10_000)).toBe(false)
	})
})

describe("e2e pair watch", () => {
	it("fails on what it must not have seen and says what it saw otherwise", () => {
		const seen = { samples: 12, offline: "a:offline", error: null, attention: null, failed: 0 }

		expect(() => nothingSeen(seen, ["offline", "error"])).toThrow(/offline: a:offline/)
		expect(nothingSeen(seen, ["attention"])).toBe("no attention in 12 samples")
		expect(nothingSeen({ ...seen, offline: null }, ["offline", "error", "attention"])).toBe(
			"no offline, no error, no attention in 12 samples"
		)
	})
})

describe("e2e small volumes", () => {
	it("finds the boot disk's APFS container and the volume addVolume made", () => {
		const plist = "<dict>\n\t<key>APFSContainerReference</key>\n\t<string>disk3</string>\n\t<key>x</key>\n</dict>"

		expect(apfsContainerOf(plist)).toBe("disk3")
		expect(apfsContainerOf("<dict></dict>")).toBeNull()
		expect(addedVolumeOf("Exporting new APFS Volume\nDisk from APFS operation: disk3s7\nFinished APFS operation")).toBe("disk3s7")
		expect(addedVolumeOf("Error: -69625")).toBeNull()
	})

	it("picks a drive letter nothing uses, and scripts diskpart", () => {
		expect(freeDriveLetter(["C:\\", "D:\\"])).toBe("R")
		expect(freeDriveLetter(["C:\\", "r:\\", "S:\\"])).toBe("T")
		expect(freeDriveLetter([..."CDEFGHIJKLMNOPQRSTUVWXY"].map(letter => `${letter}:\\`))).toBeNull()

		const create = diskpartCreate("C:\\v.vhdx", 64, "R")

		expect(create.split("\r\n")).toEqual([
			'create vdisk file="C:\\v.vhdx" maximum=64 type=expandable',
			'select vdisk file="C:\\v.vhdx"',
			"attach vdisk",
			"convert mbr",
			"create partition primary",
			"format fs=ntfs quick label=FilenE2E",
			"assign letter=R",
			""
		])
		expect(diskpartRemove("C:\\v.vhdx")).toBe('select vdisk file="C:\\v.vhdx"\r\ndetach vdisk\r\n')
	})

	it("reads the free bytes of a directory's volume", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-free-"))

		cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
		expect(freeBytes(dir)).toBeGreaterThan(0)
	})
})

describe("e2e disk full: download temps", () => {
	// A volume root holding a directory nobody may read (macOS's .Spotlight-V100, root-owned, mode 700).
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("finds the temps and skips what it may not read", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-temps-"))
		const sealed = path.join(dir, ".Spotlight-V100")

		cleanups.push(() => {
			chmodSync(sealed, 0o700)
			rmSync(dir, { recursive: true, force: true })
		})
		mkdirSync(path.join(dir, "pair", "sub"), { recursive: true })
		mkdirSync(sealed)
		writeFileSync(path.join(dir, "pair", "sub", "a.filendl"), "")
		writeFileSync(path.join(dir, "pair", "b.bin"), "")
		writeFileSync(path.join(sealed, "c.filendl"), "")
		chmodSync(sealed, 0)

		expect(tempFiles(dir)).toEqual([path.join("pair", "sub", "a.filendl")])
		expect(tempFiles(path.join(dir, "gone"))).toEqual([])
	})
})

// A halted pair's retries on a fake clock: pass ends at `ends` (ms), retry passes starting at `starts` and running for
// 300 ms with their temp on disk and a transfer listed, each read of the app taking 20 ms.
function retries(ends: number[], starts: number[], extra: { tempAt?: (now: number) => boolean } = {}) {
	let now = 0
	const running = (at: number) => starts.some(start => at >= start && at < start + 300)
	const probe: QuietProbe = {
		activity: () => {
			now += 20

			const seen = ends.map((at, seq) => ({ seq, pairId: "p", at, kind: "passCompleted" as const })).filter(item => item.at <= now)

			return Promise.resolve(seen.reverse())
		},
		pair: () => {
			now += 20

			return Promise.resolve({ transfers: running(now) ? [{ name: "big.bin" } as never] : [] })
		},
		temps: () => (running(now) || extra.tempAt?.(now) === true ? ["e2e-diskfull/big.bin.filendl"] : []),
		now: () => now,
		sleep: ms => {
			now += ms

			return Promise.resolve()
		}
	}

	return { probe, setNow: (at: number) => (now = at) }
}

describe("e2e disk-full temp window", () => {
	it("passes a reading between two passes with no temp", async () => {
		const { probe } = retries([0], [2000])

		await expect(noTempBetweenPasses(probe, 0, 10_000)).resolves.toEqual({ afterMs: 60, missed: 0 })
	})

	it("fails a counted reading with a leftover temp, naming it", async () => {
		const { probe } = retries([0], [2000], { tempAt: () => true })

		await expect(noTempBetweenPasses(probe, 0, 10_000)).rejects.toThrow(
			"download temps left between passes (read 60 ms after a pass end): e2e-diskfull/big.bin.filendl"
		)
	})

	it("discards a reading a new pass cuts into and counts the next window", async () => {
		// The retry starts 30 ms after the end, while the first scan runs (its temp already there): that scan is dropped.
		const { probe } = retries([0, 4000], [30, 6000], { tempAt: now => now < 30 })

		await expect(noTempBetweenPasses(probe, 0, 10_000)).resolves.toEqual({ afterMs: 60, missed: 1 })
	})

	it("discards a reading when a newer pass end lands during it", async () => {
		// A pass ran and ended (at 30) between the scan at 20 and the re-read at 60: the scan is dropped, the next counts.
		const { probe } = retries([0, 30], [2000], { tempAt: now => now < 30 })

		await expect(noTempBetweenPasses(probe, 0, 10_000)).resolves.toEqual({ afterMs: 190, missed: 1 })
	})

	it("waits for the next pass end when the window was missed", async () => {
		const { probe, setNow } = retries([0, 4000], [2000, 8000])

		setNow(1600)

		await expect(noTempBetweenPasses(probe, 0, 10_000)).resolves.toEqual({ afterMs: 60, missed: 1 })
	})

	it("ignores pass ends before the upload and gives up after the timeout", async () => {
		const { probe } = retries([0], [2000])

		await expect(noTempBetweenPasses(probe, 1, 5000)).rejects.toThrow(
			"no temp scan between two passes within 5 s (0 windows missed; last pass end none)"
		)
	})
})

describe("e2e file locks", () => {
	it("opens without sharing, creating and filling the file only when asked", () => {
		const existing = lockScript("C:\\p\\it's.bin", null)
		const created = lockScript("C:\\p\\new.bin", "C:\\work\\new.bin")

		expect(existing).toContain("[IO.File]::Open('C:\\p\\it''s.bin', 'Open', 'ReadWrite', 'None')")
		expect(existing).not.toContain("ReadAllBytes")
		expect(created).toContain("[IO.File]::Open('C:\\p\\new.bin', 'CreateNew', 'ReadWrite', 'None')")
		expect(created).toContain("[IO.File]::ReadAllBytes('C:\\work\\new.bin')")
		// Held until stdin closes or says release; the hash is read through the holder's own handle.
		expect(created).toMatch(/\$null -eq \$line -or \$line -eq 'release'/)
		expect(created).toContain("ComputeHash($file)")
		expect(created.trimEnd().endsWith("$file.Close()")).toBe(true)
	})
})

describe("e2e plan: the quota account's check", () => {
	const dispatch: PlanInput = {
		platforms: "windows,mac,linux",
		profile: "custom",
		eventName: "workflow_dispatch",
		signed: true,
		scenarios: "previous,legacy",
		legacy: true,
		formats: "",
		depth: "",
		spike: "none",
		signin: "",
		day: 0
	}
	const quotaOf = (input: PlanInput) =>
		plan(input)
			.tests.filter(entry => entry.quota)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

	it("runs on chain P of linux-x64-deb only, counted as one more login", () => {
		expect(QUOTA_ENTRY).toBe("linux-x64-deb")
		expect(quotaOf(dispatch)).toEqual(["linux-x64-deb"])
		expect(quotaOf({ ...dispatch, profile: "", eventName: "schedule", platforms: "" })).toEqual(["linux-x64-deb"])
		expect(plan(dispatch).logins).toBe(SESSION_SLOTS + 6 + 1)
		// No chain P, no spike, no deep: none.
		expect(quotaOf({ ...dispatch, scenarios: "legacy" })).toEqual([])
		expect(quotaOf({ ...dispatch, spike: "offline" })).toEqual([])
		expect(quotaOf({ ...dispatch, depth: "install" })).toEqual([])
		expect(quotaOf({ ...dispatch, platforms: "windows,mac" })).toEqual([])
		expect(plan({ ...dispatch, scenarios: "legacy" }).logins).toBe(SESSION_SLOTS + 3)
	})

	it("is skipped with a notice when the run's sign-ins already reach the cap", () => {
		const full = plan({ ...dispatch, platforms: "linux", depth: "deep", signin: "real" })

		expect(full.logins).toBe(MAX_LOGINS_PER_RUN)
		expect(full.tests.some(entry => entry.quota)).toBe(false)
		expect(full.notices.some(notice => notice.startsWith("The cloud-storage-full check is skipped"))).toBe(true)
	})
})

describe("e2e quota lease", () => {
	const now = 1_800_000_000_000

	it("names a lease so that the earliest sorts first", () => {
		const name = leaseName(now, "123-1", "ab12cd34")

		expect(name).toBe("001800000000000-123-1-ab12cd34")
		expect(leaseStart(name)).toBe(now)
		expect(leaseStart("filler.bin")).toBe(null)
		expect(leaseName(now - 1, "999-1", "ff").localeCompare(name)).toBeLessThan(0)
	})

	it("gives the account to the earliest unexpired lease and expires the rest past the lease time", () => {
		const old = leaseName(now - LEASE_MS - 1, "1-1", "aa")
		const first = leaseName(now - 1000, "2-1", "bb")
		const second = leaseName(now, "3-1", "cc")

		expect(leaseState([second, old, "stray", first], now)).toEqual({ expired: [old, "stray"], holder: first })
		expect(leaseState([], now)).toEqual({ expired: [], holder: null })
		// Two runs listing the same two leases agree on the holder.
		expect(leaseState([first, second], now).holder).toBe(leaseState([second, first], now).holder)
	})
})

describe("e2e workflow: the disk-full, file-lock and proxy checks", () => {
	const text = readFileSync(fileURLToPath(new URL("../../../../.github/workflows/desktop-e2e.yml", import.meta.url)), "utf8")
	const step = text.slice(text.indexOf("- name: N-1 -> N, signed in"), text.indexOf("- name: N-1 -> N (Fedora container)"))

	it("hands the quota account and the plan's choice to chain P's deep step only", () => {
		expect(step).toContain("E2E_QUOTA: ${{ matrix.quota && '1' || '' }}")
		expect(step).toContain("FILEN_DESKTOP_E2E_QUOTA_EMAIL: ${{ secrets.FILEN_DESKTOP_E2E_QUOTA_EMAIL }}")
		expect(step).toContain("FILEN_DESKTOP_E2E_QUOTA_PASSWORD: ${{ secrets.FILEN_DESKTOP_E2E_QUOTA_PASSWORD }}")
		expect(text.split("FILEN_DESKTOP_E2E_QUOTA_EMAIL: ${{").length - 1).toBe(2)
	})

	it("keeps the chain's budget below its step's timeout, and both chains below the job's", () => {
		const budget = Number(/E2E_CHAIN_BUDGET_MINUTES: (\d+)/.exec(step)?.[1])
		const timeout = Number(/timeout-minutes: (\d+)/.exec(step)?.[1])
		const legacy = text.slice(text.indexOf("- name: 3.0.55 -> N, signed in"))
		const legacyTimeout = Number(/timeout-minutes: (\d+)/.exec(legacy)?.[1])

		expect(budget).toBeLessThan(timeout)
		expect(timeout).toBe(STEP_MINUTES.previousDeep)
		expect(legacyTimeout).toBe(STEP_MINUTES.legacyDeep)
		expect(text).toContain("timeout-minutes: ${{ matrix.timeout }}")
	})
})

describe("the fault checks in chain P", () => {
	it("runs the disk full, then Windows' file locks, then the proxy and its faults, and none inside the offline spike", () => {
		expect(faultChecks("win", false)).toEqual(["diskFull", "fileLock", "proxy"])
		expect(faultChecks("mac", false)).toEqual(["diskFull", "proxy"])
		expect(faultChecks("linux", false)).toEqual(["diskFull", "proxy"])

		for (const platform of ["win", "mac", "linux"] as const) {
			expect(faultChecks(platform, true)).toEqual([])
		}
	})
})

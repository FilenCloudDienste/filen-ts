import { errorMessage } from "./atomicFile.ts"

// The native host (the SDK's HTTP client and websocket) and the rclone it starts read their proxy from the environment,
// which a PAC script, WPAD or the OS settings never reach. Main asks Chromium's resolver, for the API's address, before
// each start of the host and hands the answer on. A host keeps the environment it started with, so one whose answer
// changed with the network is restarted (createProxyRecheck).
export const PROXY_PROBE_URL = "https://gateway.filen.io"
// What a start of the native host waits for the answer before it goes on with the last one.
export const PROXY_RESOLVE_WAIT_MS = 3 * 1000
// A wake and the network's return come in bursts; the resolver is asked once this long after the last.
export const PROXY_SETTLE_MS = 3 * 1000
// A changed answer is asked for again after this long.
export const PROXY_CONFIRM_MS = 5 * 1000
// DIRECT in a proxy's place is asked for again only after this long: Chromium answers it while a PAC script is out of
// reach, as before a VPN is up again after a wake. The proxy is then asked for this often, this many times, as its return
// raises no event.
export const PROXY_RETURN_MS = 60 * 1000
export const PROXY_RETURN_CHECKS = 15

const LOOPBACK = ["localhost", "127.0.0.1", "::1"]

const PAC_SCHEMES: Record<string, string> = {
	PROXY: "http",
	HTTPS: "https",
	// socks5h: the proxy resolves the API's name, as Chromium has it do. SOCKS (version 4 to a PAC script) goes the
	// same way, as neither the SDK nor rclone speaks SOCKS4.
	SOCKS5: "socks5h",
	SOCKS: "socks5h"
}

// The first entry of a PAC result ("PROXY host:port; DIRECT") as a proxy URL. DIRECT, an empty answer and the kinds
// neither the SDK nor rclone speaks (QUIC) give null.
export function proxyFromPac(result: string): string | null {
	const first = result.split(";")[0]?.trim() ?? ""
	const match = /^(\S+)\s+(\S+)$/.exec(first)
	const scheme = match === null ? undefined : PAC_SCHEMES[(match[1] ?? "").toUpperCase()]

	if (match === null || scheme === undefined) {
		return null
	}

	try {
		const url = new URL(`${scheme}://${match[2] ?? ""}`)

		// A SOCKS URL is not a special scheme to WHATWG URL: its path is empty rather than "/".
		return url.username === "" && (url.pathname === "/" || url.pathname === "") && url.search === "" && url.hash === ""
			? `${scheme}://${url.host}`
			: null
	} catch {
		return null
	}
}

// The variable the environment holds `name` under, in any case and set to something; Windows' variables are
// case-insensitive, so a second spelling of one would be a duplicate.
function envKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
	return Object.keys(env).find(key => key.toUpperCase() === name && (env[key]?.trim() ?? "") !== "")
}

// The spelling to write `name` under: the environment's own, set or empty, so it is replaced rather than doubled.
function spelling(env: NodeJS.ProcessEnv, name: string): string {
	return Object.keys(env).find(key => key.toUpperCase() === name) ?? name
}

// A proxy the user set in the environment.
function userProxy(env: NodeJS.ProcessEnv): boolean {
	return envKey(env, "HTTPS_PROXY") !== undefined || envKey(env, "ALL_PROXY") !== undefined
}

function sameProxy(a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): boolean {
	return ["HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].every(name => a[envKey(a, name) ?? name] === b[envKey(b, name) ?? name])
}

// The variables to add to the host's environment for `proxy`. A proxy the user set in the environment (HTTPS_PROXY or
// ALL_PROXY) stays as it is; NO_PROXY keeps the user's entries and always covers loopback (rclone's control port, the
// local serves). A SOCKS proxy goes in ALL_PROXY, which the SDK reads, and in HTTPS_PROXY as well: rclone (Go's
// ProxyFromEnvironment) reads no ALL_PROXY, but takes a socks5h:// URL there.
export function proxyEnv(env: NodeJS.ProcessEnv, proxy: string | null): Record<string, string> {
	if (proxy === null || userProxy(env)) {
		return {}
	}

	const noProxyKey = envKey(env, "NO_PROXY")
	const entries =
		noProxyKey === undefined
			? []
			: (env[noProxyKey] ?? "")
					.split(",")
					.map(entry => entry.trim())
					.filter(entry => entry !== "")
	const missing = LOOPBACK.filter(host => !entries.includes(host))

	return {
		...(proxy.startsWith("socks5h://") ? { [spelling(env, "ALL_PROXY")]: proxy } : {}),
		[spelling(env, "HTTPS_PROXY")]: proxy,
		[noProxyKey ?? spelling(env, "NO_PROXY")]: [...entries, ...missing].join(",")
	}
}

export interface HostProxyDeps {
	env: NodeJS.ProcessEnv
	// session.resolveProxy.
	resolve(url: string): Promise<string>
	log: { info(message: string): void; warn(message: string): void }
	waitMs: number
}

export interface HostProxy {
	// The user set the proxy in the environment: the resolver is not asked.
	fixed: boolean
	// The native host's environment: the app's own, with the proxy of the last answer.
	env(): NodeJS.ProcessEnv
	// Settles once the proxy is first resolved, or after `waitMs` while it still is not.
	ready: Promise<void>
	// Asks again, waiting `waitMs` or as long: true once a new answer is in `env`. One that fails or comes later leaves the
	// last (a late one still counts for later hosts). Not to be called offline: Chromium then answers DIRECT for a PAC
	// script it cannot reach.
	refresh(waitMs?: number): Promise<boolean>
	// The last answer is DIRECT after an earlier one named a proxy.
	lostProxy(): boolean
	// The last question has no answer (yet): `env` may not be what the network asks for.
	unanswered(): boolean
}

export function resolveHostProxy(deps: HostProxyDeps): HostProxy {
	const fixed = userProxy(deps.env)
	let env = deps.env
	let asked = 0
	let answered = 0
	let named = false

	function apply(result: string): void {
		const proxy = proxyFromPac(result)
		const extra = proxyEnv(deps.env, proxy)
		const next = Object.keys(extra).length > 0 ? { ...deps.env, ...extra } : deps.env

		named ||= next !== deps.env

		if (!sameProxy(next, env)) {
			env = next
			deps.log.info(`proxy: the native host ${proxy === null ? "goes direct" : `uses ${proxy}`}`)
		}
	}

	async function resolve(waitMs = deps.waitMs): Promise<boolean> {
		const id = ++asked
		let timer: NodeJS.Timeout | undefined

		try {
			return await Promise.race([
				deps.resolve(PROXY_PROBE_URL).then(
					result => {
						// Never over a newer question's answer.
						if (id > answered) {
							answered = id
							apply(result)
						}

						return true
					},
					(error: unknown) => {
						deps.log.warn(`proxy: not resolved: ${errorMessage(error)}`)

						return false
					}
				),
				new Promise<boolean>(settle => {
					timer = setTimeout(() => {
						settle(false)
					}, waitMs)
				})
			])
		} finally {
			clearTimeout(timer)
		}
	}

	return {
		fixed,
		env: () => env,
		ready: resolve().then(() => undefined),
		refresh: waitMs => (fixed ? Promise.resolve(false) : resolve(waitMs)),
		lostProxy: () => named && env === deps.env,
		unanswered: () => !fixed && asked > answered
	}
}

export interface ProxyRecheckDeps {
	// null: not resolved yet.
	proxy(): HostProxy | null
	isOnline(): boolean
	// What the running host was started with; null while none runs (the next start asks itself).
	hostEnv(): NodeJS.ProcessEnv | null
	// Restarts the host if `due` still holds once it can.
	restart(due: () => boolean): void
}

// Call the result when the network may have changed (a wake, its return). The host restarts, which ends its running
// transfers, only once two answers in a row name the same proxy, and not the one it runs with. After a lost proxy, or a
// question without an answer, it goes on asking for a while.
export function createProxyRecheck(deps: ProxyRecheckDeps): () => void {
	let timer: NodeJS.Timeout | undefined
	let armed = 0
	let returnChecks = 0

	function due(): boolean {
		const hostEnv = deps.hostEnv()
		const proxy = deps.proxy()

		return hostEnv !== null && proxy !== null && !sameProxy(hostEnv, proxy.env())
	}

	function arm(ms: number, first: NodeJS.ProcessEnv | null): void {
		const id = ++armed

		clearTimeout(timer)
		timer = setTimeout(() => {
			void check(first, id)
		}, ms)
	}

	async function check(first: NodeJS.ProcessEnv | null, id: number): Promise<void> {
		const proxy = deps.proxy()

		// Offline: its return asks again.
		if (proxy === null || proxy.fixed || deps.hostEnv() === null || !deps.isOnline()) {
			return
		}

		// Nothing waits for it: a slow PAC script gets its time.
		const answered = await proxy.refresh(PROXY_RETURN_MS)

		// A newer call's timer asks for itself.
		if (id !== armed) {
			return
		}

		if (answered && due()) {
			if (first === null || !sameProxy(first, proxy.env())) {
				arm(proxy.lostProxy() ? PROXY_RETURN_MS : PROXY_CONFIRM_MS, proxy.env())

				return
			}

			deps.restart(due)
		}

		if ((!answered || proxy.lostProxy()) && returnChecks > 0) {
			returnChecks--
			arm(PROXY_RETURN_MS, answered ? null : first)
		}
	}

	return () => {
		returnChecks = PROXY_RETURN_CHECKS
		arm(PROXY_SETTLE_MS, null)
	}
}

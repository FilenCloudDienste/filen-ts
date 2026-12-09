import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test as base, expect, type BrowserContext, type BrowserType, type Page, type Request, type TestInfo } from "@playwright/test"
import { fixtureManifestName } from "@/e2e-hooks/runManifest"
import { SESSION_BINDING } from "@/e2e-hooks/sessionSeed"
import { E2E_AUTOSAVE_KEY } from "@/e2e-hooks/storageKeys"
import { E2E_TRACE } from "@/e2e-hooks/trace"
import { common } from "@/locales/en/common"
import { silenceMediaElements } from "./helpers/muteMedia"
import { attachTopScreenshots, pageStateLines, stateReport } from "./helpers/pageState"

// The session blob is secret-equivalent and lives ONLY here (gitignored, mode 0600) and in the page
// binding that serves it (seedSession) — it is never typed into a page, passed as a call argument or
// returned from one, so it cannot appear in screenshots, DOM or traces.
export const AUTH_DIR = fileURLToPath(new URL(".auth", import.meta.url))
export const SESSION_FILE = fileURLToPath(new URL(".auth/session.json", import.meta.url))

// Where setup/fixtures.setup.ts records the shared read-only fixture tree it built, for every spec
// worker (a separate process) and the teardown project to read back. Gitignored for the same reason
// as .auth/ above — it is per-run state, never source — though unlike the session blob it holds
// nothing secret: just a run id and a directory name. One file per run (E2E_RUN_ID, set once by
// playwright.config.ts in the runner and inherited by its workers): concurrent local runs share this
// directory, and one run's teardown must never remove another run's manifest.
export const FIXTURES_DIR = fileURLToPath(new URL(".fixtures", import.meta.url))
export const FIXTURES_FILE = join(FIXTURES_DIR, fixtureManifestName(process.env["E2E_RUN_ID"]))

export interface FixtureManifest {
	runId: string
	// The fixture root's NAME, not its uuid: every navigation to it goes through the listing UI, which
	// locates rows by name.
	fixtureRoot: string
}

// Throws rather than returning null: every caller is mid-test with nowhere useful to go without the
// tree, and the two ways this file can be missing (the fixtures-setup project did not run, or it ran
// in a different working copy) are both configuration mistakes that a "directory not found" timeout
// several steps later would disguise.
export function readFixtureManifest(): FixtureManifest {
	if (!existsSync(FIXTURES_FILE)) {
		throw new Error(`no fixture manifest at ${FIXTURES_FILE} — the fixtures-setup project has not run for this suite`)
	}

	return JSON.parse(readFileSync(FIXTURES_FILE, "utf8")) as FixtureManifest
}

// The conversations a run's chats lanes share (chats.spec.ts), one per lane, all named under this. The
// run's own fixtures-teardown removes them, the next run's cleanup sweep ("e2e-chat-") anything left.
export function runChatNamePrefix(runId: string): string {
	return `e2e-chat-${runId}-`
}

// Null when auth-setup harvested nothing, which locally means no credentials (the authed specs skip). In CI that is
// a misconfiguration (the credential secrets missing), and a run of skips would pass, so it throws there.
export function readHarvestedSession(): string | null {
	if (!existsSync(SESSION_FILE)) {
		if (process.env["CI"]) {
			throw new Error("no harvested session in CI: auth-setup ran without e2e credentials")
		}

		return null
	}

	const { session } = JSON.parse(readFileSync(SESSION_FILE, "utf8")) as { session: string }

	return session
}

// Served to every navigation of the page, reloads included: the app's boot asks the binding before it
// resumes (src/e2e-hooks/sessionSeed.ts). A trace records a binding's registration, never its answer,
// where an init script's argument or an evaluate's would be kept verbatim. `serve` decides per call, so a
// spec can serve the blob once and then null.
export async function seedSession(page: Page, session: string, serve: (context: BrowserContext) => boolean = () => true): Promise<void> {
	await page.exposeBinding(SESSION_BINDING, ({ context }) => (serve(context) ? session : null))
}

// Every write serialises on an account-wide lease the SDK takes with `POST …/v3/user/lock`
// (resource `drive-write` / `notes-write` / `chats-write`) and releases fire-and-forget once the last
// write in the page finishes. Watched through the wire rather than asked for: the SDK exposes no way to
// enumerate or await held leases, and Playwright sees these requests even though the SDK runs in a
// dedicated Worker.
const LOCK_PATH = "/v3/user/lock"

interface LockRequestBody {
	uuid?: unknown
	type?: unknown
	resource?: unknown
}

// Throws on a page that is closing (postDataJSON), so every caller guards it.
function readLockRequest(request: Request): LockRequestBody | null {
	if (!new URL(request.url()).pathname.endsWith(LOCK_PATH)) {
		return null
	}

	return request.postDataJSON() as LockRequestBody | null
}

// The answer is an envelope — `{status, message, code, data: {acquired, released, …}}` — so the flag
// sits one level down. Reading it off the top level fails silently: every lease then looks unheld, and
// the wait below returns on a page that is still holding one.
interface LockResponseBody {
	data?: {
		acquired?: unknown
	}
}

// Bounded, but generously: a lease nobody releases ages out on its own in ~70s (measured on this
// account), and the next test's first write pays every second of that — so waiting here up to 40s
// strictly dominates giving up at 10s, which is what the previous budget did.
const LEASE_RELEASE_TIMEOUT_MS = 40_000
const LEASE_RELEASE_POLL_MS = 100
// Every lock round trip on this account answers in tens of milliseconds, so an acquire still
// unanswered after this is one the CLIENT abandoned rather than one in flight. Observed live on the
// hop to /trash: the SDK fires two acquires and drops both — Chromium reports one `net::ERR_ABORTED`
// and the other no event at all — and the server grants one of them a lease that nothing ever
// releases. Waiting on those can only burn the whole budget (no answer is coming, and the lease is not
// ours to release), so they stop counting and are named in the warning instead.
const LEASE_ACQUIRE_ANSWER_MS = 5_000

// Every page's release wait, so closeTrackedPage can find the one the fixture attached.
const leaseTrackers = new WeakMap<Page, () => Promise<void>>()

// Closes a page a spec opened itself only once its leases are released: closing it with a release in
// flight orphans the lease, and the next write anywhere on the account waits ~70s for it to age out.
export async function closeTrackedPage(page: Page): Promise<void> {
	await leaseTrackers.get(page)?.()
	await page.close()
}

// For a spec about to reload or navigate away right after a write: the SDK releases the lease
// fire-and-forget, and unloading the page with that release in flight orphans it the same way.
export async function settleLeases(page: Page): Promise<void> {
	await leaseTrackers.get(page)?.()
}

// Watches the write leases a page takes and registers a bounded wait for their releases. The
// listeners attach on call, so a lease taken before that is invisible to it.
export function trackLeaseReleases(page: Page): void {
	// uuid -> resource for every lease acquired and not released again. The SDK mints a uuid per lease,
	// not per page, and its writes serialise on the lock anyway, so this holds one entry at a time.
	const heldLeases = new Map<string, string>()
	// An acquire whose answer has not been read yet. Waited on like a held lease: the answer lands
	// milliseconds after teardown starts and is usually `acquired: true`, so a wait that ignored these
	// would return on exactly the lease it exists to wait for. `startedAt` is what tells one of those
	// apart from an abandoned request that will never answer at all.
	const pendingAcquires = new Map<Request, { uuid: string; resource: string; startedAt: number }>()
	// uuids let go while their acquire was still undecided, so the late answer cannot re-mark them.
	const releasedUuids = new Set<string>()
	// A release the server has not answered yet. The request going out is NOT the end of the story: it
	// is dispatched to the network service, and a context closed before the answer comes back cancels it
	// with the lease still held.
	const pendingReleases = new Map<Request, { uuid: string; resource: string }>()

	// Guarded throughout: postDataJSON()/json() throw on a page that is closing, and a frame missed
	// here may only ever cost the wait below, never the test.
	page.on("request", request => {
		try {
			const body = readLockRequest(request)

			if (body === null || typeof body.uuid !== "string") {
				return
			}

			const uuid = body.uuid
			const resource = typeof body.resource === "string" ? body.resource : "unknown"

			if (body.type === "acquire") {
				releasedUuids.delete(uuid)
				pendingAcquires.set(request, { uuid, resource, startedAt: Date.now() })
			}

			if (body.type === "release") {
				// The SDK never awaits this, so the wait below does it instead. Any acquire for this uuid
				// still awaiting an answer is dropped with it, so a late one cannot re-mark a lease that
				// has already been let go.
				heldLeases.delete(uuid)
				releasedUuids.add(uuid)
				pendingReleases.set(request, { uuid, resource })

				for (const [pending, acquire] of pendingAcquires) {
					if (acquire.uuid === uuid) {
						pendingAcquires.delete(pending)
					}
				}
			}
		} catch {
			// see above
		}
	})

	page.on("response", response => {
		try {
			pendingReleases.delete(response.request())

			const acquire = pendingAcquires.get(response.request())

			if (acquire === undefined) {
				return
			}

			// Stays pending until the body has been read and acted on, not just until the headers land:
			// reading it is I/O, and dropping it first opens a window where the lease is neither pending
			// nor held and the wait below sees nothing to wait for.
			void response
				.json()
				.then((body: LockResponseBody | null) => {
					if (body?.data?.acquired === true && !releasedUuids.has(acquire.uuid)) {
						heldLeases.set(acquire.uuid, acquire.resource)
					}
				})
				.catch(() => undefined)
				.finally(() => pendingAcquires.delete(response.request()))
		} catch {
			// see above
		}
	})

	// A request that never answers (a page torn down mid-flight) would otherwise hold the wait open for
	// its whole budget.
	page.on("requestfailed", request => {
		pendingAcquires.delete(request)
		pendingReleases.delete(request)
	})

	// Hold the context open until the server has answered the release. Killing it with one still in
	// flight leaves the lease to age out on its own, and the next test's first write waits that out:
	// measured at 74,683ms against 544ms, and one such orphan cost a later create 49s even after the
	// release request itself had gone out. A page that acquired nothing waits for nothing, so this is
	// free on the read lane.
	leaseTrackers.set(page, async () => {
		const deadline = Date.now() + LEASE_RELEASE_TIMEOUT_MS
		const answerable = () =>
			[...pendingAcquires.values()].filter(({ startedAt }) => Date.now() - startedAt < LEASE_ACQUIRE_ANSWER_MS).length

		while ((heldLeases.size > 0 || answerable() > 0 || pendingReleases.size > 0) && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, LEASE_RELEASE_POLL_MS))
		}

		// Named per bucket, because the three mean different things and the silent version of this
		// reported only the first: a HELD lease means the release never went out, an UNANSWERED
		// release that it went out and died in flight, and an ABANDONED acquire that the client threw
		// a lock request away — which is the one that leaves a lease nobody can release. All three
		// cost the next test's first write, so none of them may pass unremarked.
		const stuck = [
			...[...heldLeases.values()].map(resource => `held ${resource}`),
			...[...pendingAcquires.values()].map(({ uuid, resource }) => `abandoned acquire ${resource} ${uuid}`),
			...[...pendingReleases.values()].map(({ uuid, resource }) => `unanswered release ${resource} ${uuid}`)
		]

		if (stuck.length > 0) {
			console.warn(`lease not settled at teardown (${stuck.join(", ")})`)
		}
	})
}

// What a failed test's page did, attached to its report: console errors (dedicated workers' included),
// uncaught page errors, failed or >= 400 requests and the lock timeline, each with its offset from the
// test's start. Method and path only, never headers, query strings or bodies. Collected on every test but
// attached only on failure, so a green run pays for nothing but the listeners.
// Runs in every page: reports main-thread long tasks, stalled timers (script blocked) and frames that do
// not come (rendering paused) to the diagnostics. An action stuck on "waiting for element to be …" with
// no reason logged is Playwright's in-page check never answering, which otherwise leaves no trace.
// It also watches for the app-update toast. sw.js and the page come from one build here, so that toast
// is always a false update prompt (src/lib/sw/register.ts), and it blocks the clicks under it for good
// (duration Infinity): reported, it fails the test by name (failureDiagnostics) instead of as a timeout.
function stallProbe(updateToastText: string): void {
	const report = (line: string): void => {
		void (window as unknown as { __e2eStall?: (line: string) => Promise<void> }).__e2eStall?.(line)
	}
	let updateToastSeen = false

	if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
		new PerformanceObserver(list => {
			for (const entry of list.getEntries()) {
				if (entry.duration >= 500) {
					report(`long task ${String(Math.round(entry.duration))}ms`)
				}
			}
		}).observe({ type: "longtask" })
	}

	let last = performance.now()
	let ticks = 0

	setInterval(() => {
		const now = performance.now()
		const late = now - last - 1000

		last = now
		ticks += 1

		// Proof of life for the frozen-page watchdog (collectDiagnostics), which only a running main thread can
		// send. From the first tick, then every 5s: the watchdog's threshold is minutes. A literal, as this function
		// runs in the page.
		if (ticks % 5 === 1) {
			void (window as unknown as { __e2eHeartbeat?: () => Promise<void> }).__e2eHeartbeat?.()
		}

		if (late >= 1000) {
			report(`timers stalled ${String(Math.round(late))}ms`)
		}

		if (!updateToastSeen) {
			for (const toast of document.querySelectorAll("[data-sonner-toast]")) {
				if (toast.textContent.includes(updateToastText)) {
					updateToastSeen = true
					void (window as unknown as { __e2eUpdateToast?: () => Promise<void> }).__e2eUpdateToast?.()
				}
			}
		}

		if (document.visibilityState === "visible") {
			requestAnimationFrame(() => {
				const waited = performance.now() - now

				if (waited >= 1000) {
					report(`frame stalled ${String(Math.round(waited))}ms`)
				}
			})
		}
	}, 1000)
}

interface Diagnostics {
	report: () => string
	// The native stacks of a frozen page's WebKit processes (webkitStacks), once taken.
	stacks: () => Promise<string>
	updateToastSeen: () => boolean
	stop: () => void
}

// Playwright's Linux WebKit: pw_run.sh runs minibrowser-wpe/MiniBrowser (headless) or minibrowser-gtk/MiniBrowser, whose
// auxiliary processes are WPE's or WebKitGTK's. Compared as `comm`, which the kernel cuts to 15 characters.
const WEBKIT_PROCESSES = new Set(
	[
		"WPEWebProcess",
		"WebKitWebProcess",
		"WPENetworkProcess",
		"WebKitNetworkProcess",
		"WPEGPUProcess",
		"WebKitGPUProcess",
		"MiniBrowser"
	].map(name => name.slice(0, 15))
)
const STACK_PROCESS_TIMEOUT_MS = 20_000
const STACK_TOTAL_MS = 90_000
const STACK_MAX_PROCESSES = 6

// `file args` with its stdout, or the failure as text; never throws.
function run(file: string, args: string[], timeout: number): Promise<{ ok: boolean; out: string }> {
	return new Promise(resolve => {
		execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			resolve(error === null ? { ok: true, out: stdout } : { ok: false, out: `${error.message}\n${stdout}${stderr}` })
		})
	})
}

// This worker's own WebKit processes (another worker's browser is not its descendant): web processes first, then the
// newest first, at most STACK_MAX_PROCESSES. Why there are none, as text.
async function webkitDescendants(): Promise<string[] | string> {
	const listed = await run("ps", ["-e", "-o", "pid=,ppid=,comm="], 5_000)

	if (!listed.ok) {
		return `ps failed (${listed.out.split("\n")[0] ?? ""})`
	}

	const children = new Map<number, { pid: number; comm: string }[]>()

	for (const line of listed.out.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line)

		if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
			const ppid = Number(match[2])
			const siblings = children.get(ppid) ?? []

			siblings.push({ pid: Number(match[1]), comm: match[3] })
			children.set(ppid, siblings)
		}
	}

	const found: { pid: number; comm: string }[] = []
	const queue = [process.pid]

	for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
		for (const child of children.get(parent) ?? []) {
			queue.push(child.pid)

			if (WEBKIT_PROCESSES.has(child.comm)) {
				found.push(child)
			}
		}
	}

	if (found.length === 0) {
		return `no WebKit process under pid ${String(process.pid)}`
	}

	const webProcess = (comm: string) => (comm.includes("WebProce") ? 0 : 1)

	return found
		.sort((a, b) => webProcess(a.comm) - webProcess(b.comm) || b.pid - a.pid)
		.slice(0, STACK_MAX_PROCESSES)
		.map(({ pid }) => String(pid))
}

// A WebKit page's frozen main thread says nothing of where it hangs: its processes' native stacks do. Linux CI only,
// where the workflow installs gdb and sudo needs no password.
async function webkitStacks(): Promise<string> {
	const gdb = await run("sudo", ["-n", "gdb", "--version"], 5_000)

	if (!gdb.ok) {
		return `no stacks: gdb or passwordless sudo unavailable (${gdb.out.split("\n")[0] ?? ""})`
	}

	const pids = await webkitDescendants()

	if (typeof pids === "string") {
		return `no stacks: ${pids}`
	}

	const deadline = Date.now() + STACK_TOTAL_MS
	const parts: string[] = []

	for (const pid of pids) {
		const left = deadline - Date.now()

		if (left <= 0) {
			parts.push(`== pid ${pid}: skipped, past the ${String(STACK_TOTAL_MS)}ms cap`)

			continue
		}

		const command = await run("ps", ["-o", "args=", "-p", pid], 5_000)
		const stacks = await run(
			"sudo",
			["-n", "gdb", "-p", pid, "-batch", "-ex", "thread apply all bt"],
			Math.min(STACK_PROCESS_TIMEOUT_MS, left)
		)

		parts.push(`== pid ${pid}: ${command.out.trim()}${stacks.ok ? "" : " (gdb failed)"}`, stacks.out)
	}

	return parts.join("\n")
}

// A page whose main thread has sent no heartbeat (stallProbe) for this long is frozen, not slow: every action and
// assertion budget here is far shorter, a stall the probe reports runs to seconds, and a hidden page's throttled
// timers still fire once a minute. Calls with no timeout of their own (locator.count, evaluate) never return on such
// a page, so without this a WebKit content process that hung once held its test for the whole 45-minute test.slow
// budget. Closing the page fails the test now, with the reason on every call it interrupts.
const FROZEN_PAGE_MS = 120_000
const FROZEN_PAGE_CHECK_MS = 10_000
// Before closing, the page must also leave an evaluate unanswered this long: a document without the init script
// (a PDF the browser renders itself) never beats, yet answers.
const FROZEN_PAGE_PROBE_MS = 10_000

// Whether the page's main thread runs a trivial evaluate within `ms`. A rejection (a navigation tearing the
// context down, a closing page) is an answer too: only silence means frozen.
async function answersWithin(page: Page, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined

	try {
		return await Promise.race([
			page
				.evaluate(() => true)
				.then(
					() => true,
					() => true
				),
			new Promise<boolean>(resolve => {
				timer = setTimeout(() => {
					resolve(false)
				}, ms)
			})
		])
	} finally {
		clearTimeout(timer)
	}
}

async function collectDiagnostics(context: BrowserContext, browserName: string): Promise<Diagnostics> {
	const startedAt = Date.now()
	const lines: string[] = []
	// Taken once, on the first frozen page.
	let stacks: Promise<string> | null = null
	const log = (line: string) => {
		lines.push(`+${String(Date.now() - startedAt).padStart(6)}ms ${line}`)
	}
	const path = (url: string) => {
		try {
			return new URL(url).pathname
		} catch {
			return "?"
		}
	}
	const inFlight = new Map<Request, { tab: string; startedAt: number }>()
	// Last heartbeat per page (stallProbe). A page is only watched once it has sent one: the first page of a
	// persistent context (WebKit's start page) predates the init script and never will.
	const heartbeats = new Map<Page, number>()
	// Pages the watchdog is probing (answersWithin), so a slow probe is not started twice.
	const probing = new Set<Page>()
	const takeStacks = async (tab: string): Promise<void> => {
		if (browserName !== "webkit" || process.platform !== "linux" || process.env["CI"] === undefined || stacks !== null) {
			return
		}

		stacks = webkitStacks().catch((error: unknown) => `no stacks: ${String(error)}`)

		const text = await stacks

		log(`${tab} native stacks taken: ${String(text.length)} chars, attached as webkit-stacks`)
	}
	const watch = (page: Page) => {
		const tab = `tab${String(context.pages().indexOf(page))}`

		page.on("console", message => {
			// Workers' messages included. The app's e2e trace lines (debug, E2E_TRACE) name each step of work that
			// may never end.
			if (message.type() === "error" || message.type() === "warning" || message.text().startsWith(E2E_TRACE)) {
				log(`${tab} console.${message.type()}: ${message.text().slice(0, 500)}`)
			}
		})
		page.on("pageerror", error => {
			log(`${tab} pageerror: ${error.message.slice(0, 500)}`)
		})
		page.on("requestfailed", request => {
			log(`${tab} request failed ${request.method()} ${path(request.url())}: ${request.failure()?.errorText ?? "?"}`)
		})
		page.on("request", request => {
			try {
				const body = readLockRequest(request)

				if (body !== null) {
					log(`${tab} lock ${String(body.type)} ${String(body.resource)} ${String(body.uuid)}`)
				}
			} catch {
				// A closing page's request can no longer be read; the timeline just loses that line.
			}
		})
		page.on("response", response => {
			if (response.status() >= 400) {
				log(`${tab} ${String(response.status())} ${response.request().method()} ${path(response.url())}`)
			}
		})
		page.on("close", () => {
			heartbeats.delete(page)
			log(`${tab} closed`)
		})
		// A navigation nobody asked for (a drop the page did not cancel, a reload) restarts the app. The page stays
		// watched: this also fires for the app's own history navigations, and a page dropped from the watch here
		// and frozen before its next beat (a WebKit page that hung on reaching /trash) held its test for the whole
		// test.slow budget. A new document that never beats is told apart by the probe instead.
		page.on("framenavigated", frame => {
			if (frame === page.mainFrame()) {
				log(`${tab} navigated ${path(frame.url())}`)
			}
		})
		// Requests still unanswered when the test ends: a listing or a stream that never arrives shows up
		// as a request left hanging, or as none at all.
		page.on("request", request => {
			inFlight.set(request, { tab, startedAt: Date.now() })
		})
		page.on("requestfinished", request => {
			inFlight.delete(request)
		})
		page.on("requestfailed", request => {
			inFlight.delete(request)
		})
	}

	for (const page of context.pages()) {
		watch(page)
	}

	context.on("page", watch)

	const watchdog = setInterval(() => {
		const now = Date.now()

		for (const [page, at] of heartbeats) {
			if (now - at < FROZEN_PAGE_MS || probing.has(page)) {
				continue
			}

			probing.add(page)

			void answersWithin(page, FROZEN_PAGE_PROBE_MS).then(answered => {
				probing.delete(page)

				const tab = `tab${String(context.pages().indexOf(page))}`
				const last = heartbeats.get(page)

				// Closed meanwhile, or beating again.
				if (last === undefined || Date.now() - last < FROZEN_PAGE_MS) {
					return
				}

				if (answered) {
					log(`${tab} sent no heartbeat for ${String(Date.now() - last)}ms but answered a probe: not frozen`)
					heartbeats.set(page, Date.now())

					return
				}

				heartbeats.delete(page)

				const reason = `the page's main thread last answered at +${String(last - startedAt)}ms (no heartbeat for ${String(Date.now() - last)}ms, and no answer to a probe for ${String(FROZEN_PAGE_PROBE_MS)}ms): closed by the frozen-page watchdog (e2e/fixtures.ts)`

				log(`${tab} ${reason}`)
				// The stacks are of the hung processes: taken before the close ends them.
				void takeStacks(tab)
					.then(() => page.close({ reason }))
					.catch(() => undefined)
			})
		}
	}, FROZEN_PAGE_CHECK_MS)

	let updateToastSeen = false

	await context.exposeBinding("__e2eStall", ({ page }, line: string) => {
		log(`tab${String(context.pages().indexOf(page))} ${line}`)
	})
	await context.exposeBinding("__e2eHeartbeat", ({ page }) => {
		// A debugger paused on a breakpoint is not a frozen page.
		if (process.env["PWDEBUG"] === undefined && !page.isClosed()) {
			heartbeats.set(page, Date.now())
		}
	})
	await context.exposeBinding("__e2eUpdateToast", ({ page }) => {
		updateToastSeen = true
		log(`tab${String(context.pages().indexOf(page))} app-update toast mounted`)
	})
	await context.addInitScript(stallProbe, common.updateReadyBody)
	// Headless Chromium exposes the native save picker on a secure origin and Playwright cannot answer it, so a
	// download would wait on a dialog nobody sees. Without it the app saves through the service worker, a real
	// browser download. A spec's own stub (downloads.spec) is not native code and stays, whichever runs first.
	await context.addInitScript(() => {
		if (String(Reflect.get(window, "showSaveFilePicker")).includes("[native code]")) {
			Reflect.deleteProperty(window, "showSaveFilePicker")
		}
	})

	return {
		report: () => {
			const now = Date.now()
			const pending = [...inFlight].map(
				([request, { tab, startedAt }]) =>
					`+${String(now - startedAt).padStart(6)}ms ago ${tab} still in flight ${request.method()} ${path(request.url())}`
			)

			// The watchdog's view at the end: a page silent for less than its threshold was not closed.
			const beats = [...heartbeats].map(
				([page, at]) => `tab${String(context.pages().indexOf(page))} last heartbeat ${String(now - at)}ms ago`
			)

			return [
				...lines,
				...(pending.length === 0 ? [] : ["-- in flight at the end --", ...pending]),
				...(beats.length === 0 ? [] : ["-- heartbeats at the end --", ...beats])
			].join("\n")
		},
		stacks: async () => (await stacks) ?? "",
		updateToastSeen: () => updateToastSeen,
		stop: () => {
			clearInterval(watchdog)
		}
	}
}

// Every lane runs once per browser, but the account has one write lease per resource, and two browsers'
// writes to the same resource only queue on it: every extra in-flight write is one more lease a timeout
// can orphan (see playwright.config.ts). So a test in a lane that writes (its project's
// `metadata.accountLock` names the resource: drive, notes or chats) holds a cross-process lock for that
// resource for its whole run, page and lease settling included. Reads take none.
const LOCK_DIR = fileURLToPath(new URL(".locks", import.meta.url))
const LOCK_POLL_MS = 250
// Waiting is not the test's own work, so it gets its own budget (the fixture timeout below) rather than
// eating the test's. Sized for every other browser's writes to the same resource queued ahead of it.
const LOCK_WAIT_TIMEOUT_MS = 60 * 60_000
// A lock whose owner has not written its record yet is only that old for an instant.
const LOCK_UNCLAIMED_MS = 10_000

interface LockOwner {
	pid: number
	test: string
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)

		return true
	} catch (error) {
		// EPERM: alive, owned by someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM"
	}
}

// A lock left by a worker that died (killed at its timeout, or a crashed earlier run) has no live owner.
function isAbandoned(lock: string): boolean {
	try {
		const owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")) as LockOwner

		return !isProcessAlive(owner.pid)
	} catch {
		try {
			return Date.now() - statSync(lock).mtimeMs > LOCK_UNCLAIMED_MS
		} catch {
			return false
		}
	}
}

function lockOwner(testInfo: TestInfo): string {
	return `${testInfo.project.name} › ${testInfo.titlePath.join(" › ")}`
}

// A cross-process lock shared by every worker of the run (and any other local run on this checkout).
// mkdir is atomic, so exactly one process creates the lock. An abandoned one is renamed away before it is
// removed, so two waiters that both find it abandoned cannot delete the lock one of them has just taken.
async function acquireLock(name: string, test: string): Promise<() => void> {
	const lock = join(LOCK_DIR, name)

	mkdirSync(LOCK_DIR, { recursive: true })

	for (;;) {
		try {
			mkdirSync(lock)
			writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, test } satisfies LockOwner))

			return () => {
				rmSync(lock, { recursive: true, force: true })
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error
			}
		}

		if (isAbandoned(lock)) {
			const stale = `${lock}.stale-${String(process.pid)}-${String(Date.now())}`

			try {
				renameSync(lock, stale)
				rmSync(stale, { recursive: true, force: true })
				console.warn(`lock "${name}" was abandoned by a dead worker, taken over`)
			} catch {
				// Another waiter took it over first.
			}

			continue
		}

		await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS))
	}
}

// Playwright's WebKit keeps OPFS in one directory per origin for the whole machine (macOS:
// ~/Library/WebKit/org.webkit.Playwright/WebsiteData), whatever profile a persistent context is given, so
// every webkit test shares the app's storage: its session, its settings, its database files. So webkit
// tests run one at a time under this lock, each from a wiped origin (wipeWebkitOrigin).
const WEBKIT_STORAGE_LOCK = "webkit-storage"

// An unregistered worker keeps controlling the document that was open when it went, so the wipe is
// done only once a fresh load of that document comes up uncontrolled with no registration left.
const WEBKIT_WIPE_TIMEOUT_MS = 15_000

// Clears what outlives a profile, from a same-origin document that does not boot the app (booting would
// open the database and lock the very files this removes). Every test then starts from a real first
// service-worker install, never beside a worker an earlier test left behind.
async function wipeWebkitOrigin(context: BrowserContext, baseURL: string): Promise<void> {
	const page = await context.newPage()

	await page.goto(new URL("/robots.txt", baseURL).toString())
	await page.evaluate(async () => {
		const root = await navigator.storage.getDirectory()
		const names: string[] = []

		for await (const [name] of root.entries()) {
			names.push(name)
		}

		await Promise.all(names.map(name => root.removeEntry(name, { recursive: true })))
		await Promise.all((await navigator.serviceWorker.getRegistrations()).map(registration => registration.unregister()))
		await Promise.all((await caches.keys()).map(key => caches.delete(key)))
	})

	const deadline = Date.now() + WEBKIT_WIPE_TIMEOUT_MS

	for (;;) {
		await page.reload()

		const state = await page.evaluate(async () => ({
			registrations: (await navigator.serviceWorker.getRegistrations()).length,
			controlled: navigator.serviceWorker.controller !== null
		}))

		if (state.registrations === 0 && !state.controlled) {
			break
		}

		if (Date.now() > deadline) {
			throw new Error(
				`the webkit origin still has a service worker after the wipe (${String(state.registrations)} registrations, controlled: ${String(state.controlled)})`
			)
		}

		await page.evaluate(async () => {
			await Promise.all((await navigator.serviceWorker.getRegistrations()).map(registration => registration.unregister()))
		})
		await new Promise(resolve => setTimeout(resolve, 250))
	}

	await page.close()
}

// A persistent webkit context over a fresh profile, its origin wiped. `discard` removes the profile once
// the context is closed. Its blank start page stays open: on Linux, MiniBrowser opens every later page
// in that page's web context through a pointer it holds no reference to, so closing it frees the context
// and the next newPage() aborts the browser.
async function launchWebkitContext(
	webkit: BrowserType,
	options: Parameters<BrowserType["launchPersistentContext"]>[1]
): Promise<{ context: BrowserContext; discard: () => void }> {
	const profile = mkdtempSync(join(tmpdir(), "filen-e2e-webkit-"))
	const context = await webkit.launchPersistentContext(profile, options)

	if (options?.baseURL !== undefined) {
		await wipeWebkitOrigin(context, options.baseURL)
	}

	return {
		context,
		discard: () => {
			rmSync(profile, { recursive: true, force: true })
		}
	}
}

// Opt-in only: reproduces CI's slower runners locally by slowing every Chromium renderer in the
// context by this factor. Anything but a number above 1 (unset, garbage, 1) leaves the run untouched.
export const CPU_THROTTLE_RATE = Number(process.env["E2E_CPU_THROTTLE"] ?? "1")

// Slows `page`, and every later page of its context, by CPU_THROTTLE_RATE. CDP is chromium-only, so firefox/webkit
// run at full speed whatever the variable says.
export async function throttleCpu(context: BrowserContext, page: Page, browserName: string): Promise<void> {
	if (browserName !== "chromium" || !(CPU_THROTTLE_RATE > 1)) {
		return
	}

	const throttle = async (target: Page) => {
		const cdp = await context.newCDPSession(target)

		await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE_RATE })
	}

	// Second pages a spec opens itself (notes, storage, auth) carry their own renderer.
	// Catches: a page closed before its CDP session attaches rejects, and an unhandled rejection
	// here fails the run.
	context.on("page", opened => {
		void throttle(opened).catch(() => undefined)
	})

	await throttle(page)
}

// The remote config the app fetches at boot: cfg.json and dev's cfg.test.json alike.
const REMOTE_CONFIG_ROUTE = /^https:\/\/cdn\.filen\.io\/cfg[^/]*\.json(?:\?.*)?$/

const NEUTRAL_REMOTE_CONFIG = JSON.stringify({
	maintenance: false,
	readOnly: false,
	announcements: [],
	pricing: { lifetimeEnabled: false, saleEnabled: false, plans: [] }
})

// The live remote config would let an announcement strip or a maintenance notice change any page under test.
export async function neutralizeRemoteConfig(context: BrowserContext): Promise<void> {
	await context.route(REMOTE_CONFIG_ROUTE, route =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			headers: { "access-control-allow-origin": "*" },
			body: NEUTRAL_REMOTE_CONFIG
		})
	)
}

export const test = base.extend<{
	injectSession: boolean
	injectedSession: string
	failureDiagnostics: undefined
	accountLock: undefined
	webkitStorageLock: undefined
}>({
	injectSession: [true, { option: true }],
	accountLock: [
		// Playwright requires a destructured first argument; browserName is a free worker-scoped one.
		async ({ browserName: _browserName }, use, testInfo) => {
			const resource: unknown = testInfo.project.metadata["accountLock"]

			if (typeof resource !== "string") {
				await use(undefined)

				return
			}

			const release = await acquireLock(resource, lockOwner(testInfo))

			try {
				await use(undefined)
			} finally {
				release()
			}
		},
		{ auto: true, timeout: LOCK_WAIT_TIMEOUT_MS }
	],
	// Taken after the account lock, always in that order, so two tests can never hold one each and wait
	// on the other's.
	webkitStorageLock: [
		async ({ browserName, accountLock: _accountLock }, use, testInfo) => {
			if (browserName !== "webkit") {
				await use(undefined)

				return
			}

			const release = await acquireLock(WEBKIT_STORAGE_LOCK, lockOwner(testInfo))

			try {
				await use(undefined)
			} finally {
				release()
			}
		},
		{ auto: true, timeout: LOCK_WAIT_TIMEOUT_MS }
	],
	// WebKit backs OPFS only in a browser profile on disk, never in Playwright's default in-memory
	// contexts (getDirectory() rejects with UnknownError there), and the app cannot boot without it. So a
	// webkit test runs in a persistent context over a fresh profile of its own (which isolates everything
	// but OPFS, see WEBKIT_STORAGE_LOCK), with the options the project's context would have had. The
	// default context is still created, but no page ever opens in it. Depends on the locks so they
	// outlive the context.
	context: async (
		{
			context,
			webkitStorageLock: _webkitStorageLock,
			browserName,
			playwright,
			baseURL,
			viewport,
			userAgent,
			deviceScaleFactor,
			isMobile,
			hasTouch,
			colorScheme,
			locale,
			serviceWorkers,
			acceptDownloads,
			video
		},
		use,
		testInfo
	) => {
		if (browserName !== "webkit") {
			await use(context)

			return
		}

		const videoMode = typeof video === "string" ? video : video.mode
		const videoDir = testInfo.outputPath("webkit-video")
		const { context: persistent, discard } = await launchWebkitContext(playwright.webkit, {
			...(baseURL !== undefined ? { baseURL } : {}),
			viewport,
			...(userAgent !== undefined ? { userAgent } : {}),
			...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
			isMobile,
			hasTouch,
			colorScheme,
			...(locale !== undefined ? { locale } : {}),
			serviceWorkers,
			acceptDownloads,
			...(videoMode === "off" ? {} : { recordVideo: { dir: videoDir } })
		})

		await persistent.addInitScript(silenceMediaElements)

		// Collected as pages open: one a test closes itself is gone from pages() by the end.
		const videos: NonNullable<ReturnType<Page["video"]>>[] = []

		persistent.on("page", opened => {
			const recording = opened.video()

			if (recording !== null) {
				videos.push(recording)
			}
		})

		try {
			await use(persistent)
		} finally {
			await persistent.close()

			if (videoMode === "retain-on-failure" && testInfo.status !== testInfo.expectedStatus) {
				for (const [index, recording] of videos.entries()) {
					await testInfo.attach(`video${index === 0 ? "" : `-${String(index)}`}`, {
						path: await recording.path(),
						contentType: "video/webm"
					})
				}
			} else {
				rmSync(videoDir, { recursive: true, force: true })
			}

			discard()
		}
	},
	failureDiagnostics: [
		async ({ context, browserName }, use, testInfo) => {
			const diagnostics = await collectDiagnostics(context, browserName)

			await use(undefined)

			diagnostics.stop()

			const stacks = await diagnostics.stacks()

			if (stacks !== "") {
				await testInfo.attach("webkit-stacks", { body: stacks, contentType: "text/plain" })
			}

			const failed = testInfo.status !== testInfo.expectedStatus

			if (failed || diagnostics.updateToastSeen()) {
				const body = [diagnostics.report(), ...stateReport(await pageStateLines(context), "at the end")].join("\n").trim()

				await testInfo.attach("diagnostics", { body: body || "(nothing recorded)", contentType: "text/plain" })
				await attachTopScreenshots(context, testInfo)
			}

			if (diagnostics.updateToastSeen()) {
				throw new Error(
					"the app-update toast mounted, but sw.js and the page come from one build here: a false update prompt (src/lib/sw/register.ts)"
				)
			}
		},
		{ auto: true }
	],
	page: async ({ page, context, browserName }, use, testInfo) => {
		await neutralizeRemoteConfig(context)

		// Read lanes share the read-only fixture tree: a DOCX edited there never saves on its own (E2E builds read
		// this key, features/office/lib/officeAutosave.ts E2E_AUTOSAVE_OFF; the spreadsheet editor reads it too).
		if (testInfo.project.name.endsWith("-read")) {
			await context.addInitScript(key => {
				sessionStorage.setItem(key, "off")
			}, E2E_AUTOSAVE_KEY)
		}

		await throttleCpu(context, page, browserName)

		await use(page)
	},
	// Seeds the session auth-setup harvested (via `dumpSession`, stored to a file) into every test's page by default:
	// served on every navigation through the session page binding (seedSession, src/e2e-hooks/sessionSeed.ts), which
	// bootSdk reads before its own resumeSession. Skips when no session was harvested (no credentials), outside CI
	// (readHarvestedSession). SDK-free and logged-out tests opt out with `test.use({ injectSession: false })`, which
	// also keeps them running for contributors without credentials. Requested by name only where the blob itself is
	// consumed.
	injectedSession: [
		async ({ page, context, injectSession, accountLock: _accountLock }, use) => {
			if (!injectSession) {
				await use("")

				return
			}

			const session = readHarvestedSession()

			if (session === null) {
				test.skip(true, "no injected session (e2e credentials not configured)")

				return
			}

			if (session === "") {
				throw new Error("the harvested session blob is empty")
			}

			await seedSession(page, session)

			// Second pages a spec opens itself take leases too, and a spec closing one mid-release orphans it
			// the same way a closed context would (closeTrackedPage avoids that).
			trackLeaseReleases(page)
			context.on("page", trackLeaseReleases)

			await use(session)

			await Promise.all(
				context
					.pages()
					.filter(open => !open.isClosed())
					.flatMap(open => {
						const waitForReleases = leaseTrackers.get(open)

						return waitForReleases === undefined ? [] : [waitForReleases()]
					})
			)
		},
		{ auto: true }
	]
})

export { expect }

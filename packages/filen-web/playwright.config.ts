import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { defineConfig, devices, type Project } from "@playwright/test"
import { e2eBaseUrl } from "./e2e/baseUrl"

// Playwright does not auto-load .env; load the local credentials file explicitly. Node >= 24 ships
// process.loadEnvFile, which throws when the file is missing — tolerated here because CI supplies the
// same variables (FILEN_WEB_E2E_TEST_EMAIL / FILEN_WEB_E2E_TEST_PASSWORD) directly from repository
// secrets, and contributors without credentials simply run the SDK-free subset.
try {
	process.loadEnvFile(fileURLToPath(new URL(".env", import.meta.url)))
} catch {
	// no local .env — credentials come from the environment (or the authed specs skip)
}

// One id per run of the suite, set here in the runner and inherited by every worker it starts (each
// loads this file again and keeps it): run-scoped files on disk, the fixture manifest (e2e/fixtures.ts),
// are keyed by it, so two runs at once never read or delete each other's.
process.env["E2E_RUN_ID"] ??= randomUUID()

const BASE_URL = e2eBaseUrl()

// Lane membership is decided by ONE question: does the spec take the account-wide `drive-write` lock?
// (Verified per file by grepping for withScratchDirectory / enterScratchDirectory / uploadFiles /
// createDirectoryViaDialog / setInputFiles / createTestFile / trashScratchDirectory, then reading each
// hit.) That lock is a SERVER-SIDE LEASE with a client keep-alive — the wasm carries `v3/user/lock`,
// the resource name `drive-write`, and `Refreshed lock` — and the SDK's write path waits for it with
// unbounded patience and no error (it polls ~8640 times on a fibonacci backoff capped at 30s, which is
// forever in any practical sense).
// Two consequences shape everything below: a browser context killed mid-write stops refreshing its
// lease but does NOT release it, so it blocks every other client until the TTL expires; and one such
// orphaned lease cascades, because the next test to want the lock also hangs, also gets killed, and
// orphans another.
//
// READ_SPECS therefore is not a performance tier — it is the set that waits for no write, and so cannot be starved by
// the lock. Selecting a row still takes it for a moment (the details panel looks the item's path up under it), so these
// contexts settle their leases before they close as well (settleLeases, e2e/fixtures.ts). Those get real
// concurrency and retries. Everything that writes gets bounded concurrency and NO retries: a retried write
// re-runs its creates and uploads against an account that is, by the very fact of the first failure, already
// contended.
//
// Most of this lane's newer members (archive-browse, archive-dialogs, downloads, drive-marquee,
// preview-legacy-bframes, preview-legacy-media, preview-media, preview-media-formats, preview-slideshow, thumbnails) are here because they no longer
// PROVISION anything: they read a shared, read-only fixture tree the fixtures-setup project builds once (e2e/helpers/fixtures.ts), instead of each test
// creating a scratch directory and uploading its own files. Provisioning was the only reason those
// specs ever took the lock.
const READ_SPECS =
	/\/(archive-browse|archive-dialogs|assistant-preview|assistant-settings|assistant-transform|archive-nested|archive-rar|auth|boot|bootCost|comics|contacts|docx-a11y|docx-equation|docx-insert|docx-smoke|docx-touch|downloads|drive|drive-marquee|ebookLayout|keymap|macro-calibrate|narrow-viewport|nativeImageDecode|no-coi|no-opfs|pdf-print|preview-iwork|preview-legacy-bframes|preview-legacy-media|preview-media|preview-media-formats|preview-rich|preview-slideshow|preview-text-read|public-links|register|reset|settings|shell|shortcuts|storage|sw-version|thumbnails|touch|turnstile-frame|webgl-probe)\.spec\.ts$/
// Own surfaces, own limits: notes hits the free plan's 10-note cap, chats the conversation-create rate
// limiter. Neither touches the drive lock, but both race THEMSELVES, so each owns a serial lane.
// The assistant's specs that create notes or read chats share those lanes and their locks.
const NOTES_SPEC = /\/(notes|assistant-notes)\.spec\.ts$/
const CHATS_SPEC = /\/(chats|assistant-chats)\.spec\.ts$/

// Every lane runs on every browser. The three share the setup projects and the one fixture tree, and the
// writers among them share the one account: a write lane's tests hold that resource's cross-process
// account lock (e2e/fixtures.ts, keyed by `metadata.accountLock`), so writes to a resource never overlap
// across browsers while reads still do. One browser build needs a different context:
//   - Playwright's WebKit backs OPFS only in an on-disk profile, so its tests run in a persistent context.
//     It keeps that OPFS machine-wide per origin whatever the profile, so webkit tests also run one at a
//     time from a wiped origin (e2e/fixtures.ts), and its read lane gets a single worker. Isolation and
//     SharedArrayBuffer work as in Safari.
const ALL_BROWSERS = ["chromium", "firefox", "webkit"] as const

type Browser = (typeof ALL_BROWSERS)[number]

// E2E_BROWSER narrows the run to one browser's lanes (CI runs one job per browser, each on its own runner
// and account, and splits WebKit's lanes over two, see tests.yml); the setup and teardown projects stay, they
// are browser-agnostic. Unset runs all three.
function selectedBrowsers(): readonly Browser[] {
	const selected = process.env["E2E_BROWSER"]

	if (selected === undefined || selected === "") {
		return ALL_BROWSERS
	}

	const browser = ALL_BROWSERS.find(name => name === selected)

	if (browser === undefined) {
		throw new Error(`E2E_BROWSER must be one of ${ALL_BROWSERS.join(", ")}, got "${selected}"`)
	}

	return [browser]
}

// Media specs play real audio; muted at the output, which pages cannot observe. WebKit has no such
// switch, see e2e/helpers/muteMedia.ts.
const BROWSER_USE = {
	chromium: { ...devices["Desktop Chrome"], launchOptions: { args: ["--mute-audio"] } },
	firefox: { ...devices["Desktop Firefox"], launchOptions: { firefoxUserPrefs: { "media.volume_scale": "0.0" } } },
	// At 1x like the other two: the helpers stretch the page to 1280x8000 (virtualization), and Linux WebKit
	// paints in software, so Desktop Safari's 2x (a 2560x16000 surface) runs at a few frames a second, too
	// slow for actions that wait on a stable element.
	webkit: { ...devices["Desktop Safari"], deviceScaleFactor: 1 }
} satisfies Record<Browser, Project["use"]>

function lanes(browser: Browser): Project[] {
	const use = BROWSER_USE[browser]

	return [
		// Cannot take the drive lock, so it can neither starve nor orphan one: real concurrency, and a
		// retry here is a genuine transient-infra retry rather than a second write against an account
		// the first attempt already left contended.
		{
			name: `${browser}-read`,
			use,
			dependencies: ["fixtures-setup"],
			testMatch: READ_SPECS,
			// WebKit's tests run one at a time anyway (its storage lock), so more workers would only wait.
			workers: browser === "webkit" ? 1 : process.env["CI"] ? 2 : 5,
			// ONE retry, not two. This is the only lane that retries at all and it carries most of the
			// suite, so it is also where the signal is weakest: at two retries a test that passes one run
			// in three still reports green. One absorbs a single blip against the live account while a
			// genuine break still has to fail both attempts.
			retries: process.env["CI"] ? 1 : 0,
			// The suite default is 120s because a kill there orphans a `drive-write` lease — a rationale
			// that does not apply to this lane at all, nothing here takes the lock. What does apply is the
			// other half of it: a wait has to be able to reach its OWN pin and name what it was waiting
			// for, instead of being cut off by a harness kill that names nothing. Several specs here pin
			// past 120s unaided, because entering the shared fixture tree is itself expensive: one entry
			// declares 30s goto + 30s settle + TWO descents (each 30s row + 30s descendInto retry envelope
			// + 10s breadcrumb + 30s settle) + 30s settle = 290s.
			//
			// 480s, rather than a ceiling sized off the single most expensive spec in the lane: it holds
			// that 290s preamble with a body's worth of headroom left over for the specs that read the tree
			// (archive-browse, archive-dialogs, downloads, drive-marquee, narrow-viewport, preview-legacy-bframes,
			// preview-legacy-media, preview-media, preview-media-formats, preview-slideshow, thumbnails), while the rest here never touch it and would only inherit dead headroom — and none of those
			// waits is spent on a healthy run, each closes on a rendered row. A spec whose own pinned waits
			// need more says so with test.setTimeout, where the cost is visible in the file —
			// downloads.spec.ts (it enters the tree TWICE, so it pays the whole preamble again) and
			// preview-media-formats.spec.ts (two 60s pdf.js canvas renders on top of it) are the two that do.
			// A kill here costs the run wall clock, not the account's write lock — though with the retry
			// above, a systematically hung test costs it twice, which is what globalTimeout backstops.
			timeout: 480_000
		},
		// Everything that takes the drive lock, ONE worker. Writes serialise on the account-wide lease
		// regardless, so a second worker adds no throughput — it only contends: its writes queue behind
		// the first's, every extra in-flight write is one more lease a timeout can orphan, and a create
		// that loses the race wedges its dialog pending, which makes the page inert and leaves the
		// client blind past the SDK backoff's 22s mark. Serialised, the only hold a test ever waits out
		// is an orphaned lease's own 30s TTL, which every write budget here already covers — though what
		// a test actually WAITS is longer than that TTL: the SDK probes for the lease on a backoff that
		// is blind for long stretches, so a lease free at 30s is not noticed until the next probe.
		// Measured end to end, the first write after another context closed costs 35-72s (the method and
		// the numbers are in helpers/listing.ts's LIVE_WRITE_TIMEOUT_MS note).
		//
		// drive-search.spec.ts is a member like any other — it builds its own nested scratch tree, so it
		// takes the lock by the lane's own criterion — but it leans on the single worker for a second
		// reason. Subtree search opens the SDK's cache-search engine, whose convergence resync walks the
		// subtree under that same lock, yet acquires it BOUNDED and politely-yielding while every FS
		// write acquires it unboundedly. A CONCURRENT unbounded writer therefore starves the search
		// indefinitely: it never converges, the listing never leaves its searching state, and no
		// assertion ceiling can fix that because the starvation has no bound. `workers: 1` is exactly
		// the guarantee that there is never one. It used to sit in its own project depending on this
		// one, which bought that same guarantee plus one thing nobody wanted: Playwright does not
		// schedule a project whose dependency failed, so any single write failure silently dropped the
		// only live coverage the cache-search engine has.
		{
			name: `${browser}-write`,
			use,
			dependencies: ["fixtures-setup"],
			testIgnore: [READ_SPECS, NOTES_SPEC, CHATS_SPEC],
			metadata: { accountLock: "drive" },
			workers: 1,
			retries: 0,
			// Above the suite default because this lane, and only this lane, pays for the scratch directory
			// a live-write test brackets itself with — and BOTH ends have to fit inside one test. That is
			// not a comfort requirement: a test the harness KILLS never releases the lease it is holding,
			// which is the orphan this whole lane design exists to prevent, while a test that fails on an
			// assertion's own pin unwinds cleanly. So the ceiling has to sit above what those brackets can
			// burn on a contended account (helpers/listing.ts). Counting only the waits pinned at their own
			// call sites there:
			//
			//   create retry loop  338s = attempt 1 154s (30s settle + 120s pinned create wait + 4s dialog
			//                             probes) + attempt 2 169s (the same, plus the 15s adopt poll,
			//                             which is gated on attempt > 1) + 15s reload
			//   descent            130s = 30s row + 30s descendInto retry envelope + 10s breadcrumb
			//                             + 2 x 30s settle
			//   teardown           260s = 30s overlay-reload fallback + 15s sidebar click + 30s settle
			//                             + 15s row poll + 170s selectAndTrashRow envelope (40s
			//                             interaction + 120s confirm + 10s trailing row)
			//   -----------------------
			//                      728s, and all of it is reachable on a run that still PASSES: each of
			//                      those loops retries, so burning the whole envelope is a slow success,
			//                      not a failure.
			//
			// FOUR waits inside createDirectoryViaDialog are NOT pinned and are excluded above: the
			// "New directory" click, the name fill and the "Create" click each inherit the 15s
			// actionTimeout, and the dialog's own toBeVisible inherits the 10s expect default — +55s per
			// attempt, so the loop's literal ceiling is 448s and the total 838s. This budget deliberately
			// assumes they do not all expire: unlike the pinned waits, none of them closes on a live
			// account write. They are local actionability/visibility waits against a dialog the page has
			// already rendered, so a run that spends them is not slow, it is broken somewhere else.
			//
			// The old 120s held neither end, and the end it cut was the teardown — leaking the scratch
			// directory onto the shared account and reporting a timeout instead of the real failure; 300s
			// and then 480s held the brackets only by understating them, and 720s was derived when a create
			// attempt was pinned at 45s rather than at the measured cost of waiting out an orphaned lease.
			// What is left over above 728s is the test body's, and a body whose own pinned waits need more
			// says so with test.slow / test.setTimeout, where the cost is visible in the file.
			timeout: 900_000
		},
		// Serial lanes for the two surfaces that race THEMSELVES rather than the drive: notes against the
		// free plan's 10-note cap, chats against the conversation-create rate limiter. Neither takes the
		// drive lock, so neither is ordered after anything — but neither is it free of the lanes above:
		// they all draw on the one `workers` pool below, so on CI, where the read lane is capped under that
		// pool, these two share what the cap leaves with the write lane.
		// Both lanes below carry a derived ceiling for the same reason chromium-read and chromium-write
		// do: a test that outruns its budget is killed by the HARNESS, which names nothing and dies before
		// teardown — and here that strands notes against the free plan's 10-note cap. Their longest tests
		// declare far more than the 120s suite default: notes.spec's createAndOpenTestNote preamble alone
		// is ~175s of bounded waiting before a first assertion, and its history test pins ~555s on top.
		// Hence 600s, and the per-test test.setTimeout calls that papered over it can go.
		{
			name: `${browser}-notes`,
			timeout: 600_000,
			use,
			dependencies: ["fixtures-setup"],
			testMatch: NOTES_SPEC,
			metadata: { accountLock: "notes" },
			workers: 1,
			retries: 0
		},
		{
			name: `${browser}-chats`,
			timeout: 600_000,
			use,
			dependencies: ["fixtures-setup"],
			testMatch: CHATS_SPEC,
			metadata: { accountLock: "chats" },
			workers: 1,
			retries: 0
		}
	]
}

export default defineConfig({
	testDir: "./e2e",
	fullyParallel: true,
	// The OVERALL pool. On CI this is a 4-vCPU runner and every page carries a Chromium renderer plus
	// the SDK's own wasm thread pool (threadCount() = 2 there), so four pages already oversubscribe it.
	// A project's own `workers` is an UPPER BOUND inside this pool, not a reservation — hence the read
	// lanes' CI cap of 2 below, which leaves the serial write lanes a slot instead of starving them. One
	// more than a single browser needed: a writer waiting on another browser's account lock holds its slot
	// with no page open, so it costs the slot and nothing else.
	workers: process.env["CI"] ? 4 : 6,
	forbidOnly: Boolean(process.env["CI"]),
	// Set PER LANE, not globally — see the READ_SPECS note above for why a retry is safe on a lane that
	// cannot take the drive lock and actively harmful on one that can.
	retries: 0,
	// Unconditional: a wedged LOCAL run holds the same shared account as a CI one and poisons the next
	// run, so both get the backstop. Expiry is not a clean stop — Playwright abandons the phase loop and
	// hands the cleanup runner the SAME already-expired deadline, so fixtures-teardown never runs and
	// the fixture root is left behind on the live account. That leak is bounded and self-healing: the
	// root is ONE row named `e2e-fixtures-<runId>`, which isScratchDebrisName's anchored `^(e2e-|…)`
	// matches, so the next run's cleanup sweep drains it and its whole subtree in a single round.
	//
	// NOT derived from the lane ceilings below, and it cannot be: chromium-write alone is serial over
	// 14 spec files at 900s each, more declared ceiling than any run budget could hold. Those are
	// per-test worst cases a healthy run never spends; this is the outer bound on the run as a whole.
	// The mandatory serial chain under it IS additive, though — 600s webServer + 120s auth-setup (suite
	// default) + 600s cleanup-setup + 960s fixtures-setup + 420s fixtures-teardown = 45 min of budget
	// before and after any spec at all. WebKit's lanes run one test at a time (its storage lock), which is
	// most of a full run: this is sized for all three browsers (CI runs it nightly, not per push).
	globalTimeout: 300 * 60_000,
	// CI also writes the JSON report its job summary lists retried tests from (scripts/e2e-flaky-summary.ts): beside the
	// HTML report, whose folder that reporter clears.
	reporter: process.env["CI"]
		? [["github"], ["html", { open: "never" }], ["json", { outputFile: "e2e-results.json" }], ["list"]]
		: [["html", { open: "never" }], ["list"]],
	// Covers auth-setup only — every real lane below sets its own. Kept tight all the
	// same: a write that hangs holds its test open for the whole budget, and the kill at the end of it
	// orphans a `drive-write` lease that blocks every later test (see the READ_SPECS note), so a generous
	// default turns one stuck write into a cascade. A slow CI runner is answered with fewer workers.
	timeout: 120_000,
	// Governs UI responsiveness only — a live write opts into LIVE_WRITE_TIMEOUT_MS at its own call
	// site (helpers/listing.ts), so this budget never has to cover the network.
	expect: { timeout: 10_000 },
	// Traces record every call's arguments and results, the console, and with DOM snapshots every request
	// with its headers — the SDK's API key among them. So: no DOM snapshots (that is what records the
	// network), and the session blob never crosses as an argument or a result (fixtures.ts serves it
	// through a page binding, whose answer a trace does not keep). The one test that types the account
	// password and reads the blob back, auth-setup, traces nothing at all. The rest keep actions, aria
	// snapshots, console and sources, which is what a CI-only failure needs. Screenshots and video capture
	// pixels, never DOM values: the password input always renders masked.
	use: {
		baseURL: BASE_URL,
		// The specs read English copy; the app follows the browser's languages once catalogs ship.
		locale: "en-US",
		trace: process.env["CI"]
			? { mode: "retain-on-failure", snapshots: { dom: false, aria: true, screen: false }, screenshots: false, sources: true }
			: "off",
		screenshot: "only-on-failure",
		// Same reasoning as the screenshot above — pixels only, never DOM values or call arguments — and
		// far and away the best triage tool for a failure that only reproduces on CI.
		video: process.env["CI"] ? "retain-on-failure" : "off",
		// A cold authed boot is a wasm init + rayon pool spin-up + OPFS open + session resume; 30s is
		// several times the slowest observed CI boot, and bounded so a dead preview server says so.
		navigationTimeout: 30_000,
		// Bounded, not Playwright's unlimited default: an action whose target silently detaches
		// mid-interaction (a menu closed by a concurrent re-render) must FAIL with a diagnosable
		// actionability error, not absorb the whole test budget — a menu click once hung a 240s test
		// this way. Actionability is a LOCAL, in-page property: nothing legitimate waits a minute to
		// become clickable, and the old 60s only ever bought a slower path to the same error. Slow
		// STATE changes belong in expect polls / toPass envelopes, not action waits.
		actionTimeout: 15_000
	},
	projects: [
		// Types the account password and returns the session blob from an evaluate, so it never traces.
		{ name: "auth-setup", testMatch: /auth\.setup\.ts/, use: { trace: "off" } },
		// Self-cleaning sweep: removes every drive-root / trash / playlist item matching a retired e2e
		// scratch-name prefix before any spec project starts (see setup/cleanup.setup.ts). Depends on
		// auth-setup rather than duplicating its login, and every spec project below depends on THIS
		// instead of auth-setup directly — Playwright resolves the chain, so auth-setup still always runs
		// first. Generous timeout above even the suite default: a debris-heavy account is swept one item
		// per round across three surfaces, each with its own wall-clock budget — this is the outer bound
		// those budgets sit inside, not a target.
		{ name: "cleanup-setup", testMatch: /cleanup\.setup\.ts/, dependencies: ["auth-setup"], timeout: 600_000 },
		// Builds the ONE shared read-only fixture tree every non-provisioning spec reads from, and names
		// the project that removes it again (Playwright runs a `teardown` project after its owner AND
		// everything depending on that owner has finished, so nothing is still reading the tree when it
		// goes). Every lane of every browser depends on this — including the two that never touch the tree
		// (notes, chats), which costs them the setup's wall-clock but guarantees the teardown cannot fire
		// while any spec is still live on the account. Same generous timeout as cleanup-setup:
		// it does a dozen-odd creates and every upload the suite needs, serially, in one context.
		{
			name: "fixtures-setup",
			testMatch: /fixtures\.setup\.ts/,
			dependencies: ["cleanup-setup"],
			teardown: "fixtures-teardown",
			// Above cleanup-setup's own: this budget has to cover the root create's bounded retries (the
			// stale-lease case, see fixtures.setup.ts) AND the whole serial build after them (495s + the
			// 420s upload budget + 45s slack).
			timeout: 960_000
		},
		// Above what the single trash can actually burn, because a KILL here is the expensive outcome: it
		// orphans the `drive-write` lease the trash was holding AND skips the catch that names the leaked
		// root for the next run's sweep. The worst case is 30s goto + trashScratchDirectory (30s
		// overlay-reload fallback + 15s sidebar click + 30s settle + 15s row poll + 170s selectAndTrashRow,
		// whose confirm wait this caller widens to 120s for a root holding 13 subdirectories and 26 files)
		// = 290s. It runs once per run, so the headroom costs a healthy run nothing.
		{ name: "fixtures-teardown", testMatch: /fixtures\.teardown\.ts/, timeout: 420_000 },
		...selectedBrowsers().flatMap(lanes)
	],
	webServer: {
		// Build with the e2e hooks, then serve dist with the full COI + hardened-CSP header set. Dev
		// mode is CSP-exempt, so e2e always runs against preview.
		command: "pnpm run build && pnpm run preview",
		url: BASE_URL,
		reuseExistingServer: !process.env["CI"],
		// The command builds the app from scratch when no server is reused (always on CI) — a slow
		// runner needs real headroom for typecheck + vite build + preview boot before the first test.
		timeout: 600_000,
		env: {
			VITE_E2E: "1"
		}
	}
})

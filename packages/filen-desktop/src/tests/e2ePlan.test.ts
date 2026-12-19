import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { refusal } from "../../scripts/ci/e2e/context.ts"
import { SLOTS } from "../../scripts/ci/e2e/session.ts"
import {
	DEEP_READY,
	DEEP_TRIAL,
	JOB_MAX_MINUTES,
	jobMinutes,
	MAX_LOGINS_PER_RUN,
	plan,
	type PlanInput,
	previousVersion,
	SESSION_SLOTS,
	SETUP_MINUTES,
	STEP_MINUTES,
	UPDATE_FLOW_FORMATS
} from "../../scripts/ci/e2ePlan.ts"

const dispatch: PlanInput = {
	platforms: "windows,mac,linux",
	profile: "custom",
	eventName: "workflow_dispatch",
	signed: false,
	scenarios: "previous,legacy",
	legacy: true,
	formats: "",
	depth: "",
	spike: "none",
	signin: "",
	day: 0
}

const ids = (input: PlanInput) => plan(input).tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

describe("e2ePlan", () => {
	it("keeps N-1 below N for every version shape", () => {
		expect(previousVersion("4.0.1")).toBe("4.0.0")
		expect(previousVersion("4.1.0")).toBe("4.0.999")
		expect(previousVersion("4.0.0")).toBe("3.999.999")
		expect(previousVersion("4.0.0-alpha.0")).toBe("3.999.999")
		expect(() => previousVersion("0.0.0")).toThrow()
	})

	it("leaves macOS out of unsigned update runs and signs nothing", () => {
		const result = plan(dispatch)

		expect(result.builds.map(entry => entry.os)).toEqual(["windows", "linux"])
		expect(result.builds.every(entry => !entry.sign)).toBe(true)
		// Each entry's job, and chain L's own on the two deep entries (win-x64-nsis, linux-x64-deb).
		expect(result.tests).toHaveLength(10)
		expect(result.tests.every(entry => !entry.signed && entry.spike === "")).toBe(true)
		expect(result.tests.filter(entry => entry.lane === "").every(entry => entry.previous)).toBe(true)
		expect(result.tests.filter(entry => entry.legacy)).toHaveLength(8)
		expect(result.notices.filter(notice => notice.startsWith("macOS is not tested unsigned"))).toHaveLength(1)
	})

	it("tests every entry signed at release", () => {
		const result = plan({ ...dispatch, profile: "release", eventName: "push", signed: true })

		// Each entry's job, chain L's on the seven deep entries, and a third job on the three whose chains overrun two.
		expect(result.tests.filter(entry => entry.lane === "")).toHaveLength(10)
		expect(result.tests.filter(entry => entry.lane !== "")).toHaveLength(10)
		expect(result.builds.every(entry => entry.sign)).toBe(true)
	})

	it("runs every entry at night with macOS signed and Windows unsigned", () => {
		const result = plan({ ...dispatch, platforms: "", profile: "", eventName: "schedule", signed: true, scenarios: "", spike: "" })

		expect(result.profile).toBe("nightly")
		// Each entry's job, and chain L's (with chains K, D and O where listed) on the seven deep entries.
		expect(result.tests).toHaveLength(17)
		expect(Object.fromEntries(result.builds.map(entry => [entry.os, entry.sign]))).toEqual({ windows: false, mac: true, linux: false })
		expect(result.tests.filter(entry => entry.lane === "").every(entry => entry.previous)).toBe(true)
		expect(result.tests.filter(entry => entry.legacy)).toHaveLength(10)
	})

	it("narrows scenarios and formats, and validates both", () => {
		expect([...new Set(ids({ ...dispatch, formats: "win-x64-nsis,linux-x64-deb" }))]).toEqual(["win-x64-nsis", "linux-x64-deb"])
		expect(plan({ ...dispatch, scenarios: "previous" }).tests.every(entry => entry.previous && !entry.legacy)).toBe(true)
		expect(plan({ ...dispatch, legacy: false }).tests.every(entry => !entry.legacy)).toBe(true)
		expect(() => plan({ ...dispatch, formats: "win-x64-dmg" })).toThrow()
		expect(() => plan({ ...dispatch, profile: "nightly", formats: "win-x64-nsis" })).toThrow()
		expect(() => plan({ ...dispatch, scenarios: "previous,$(id)" })).toThrow()
		expect(() => plan({ ...dispatch, platforms: "beos" })).toThrow()
		expect(() => plan({ ...dispatch, scenarios: "legacy", legacy: false })).toThrow()
	})

	it("plans spikes on one entry per OS, without the update scenarios", () => {
		const s1 = plan({ ...dispatch, profile: "nightly", spike: "s1" })

		expect(s1.tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual([
			"win-x64-nsis",
			"mac-arm64-dmg",
			"linux-x64-deb"
		])
		expect(s1.tests.every(entry => entry.spike === "s1" && !entry.previous && !entry.legacy)).toBe(true)
		expect(ids({ ...dispatch, spike: "s1" })).toEqual(["win-x64-nsis", "linux-x64-deb"])
		expect(() => plan({ ...dispatch, spike: "s7" })).toThrow()
		expect(ids({ ...dispatch, profile: "nightly", spike: "s7" })).toEqual(["mac-arm64-dmg"])
		expect(plan({ ...dispatch, signed: true, spike: "s7" }).builds).toEqual([{ os: "mac", runner: "macos-26", sign: true }])
	})

	it("plans the offline spike as chain P at deep depth on one entry per OS, signed in once each", () => {
		const offline = plan({ ...dispatch, signed: true, spike: "offline" })

		expect(offline.tests.map(entry => [`${entry.platform}-${entry.arch}-${entry.format}`, entry.stagger])).toEqual([
			["win-x64-nsis", 0],
			["mac-arm64-dmg", 20],
			["linux-x64-deb", 40]
		])
		expect(offline.tests.every(entry => entry.spike === "offline" && entry.deep && entry.deepPrevious && !entry.deepLegacy)).toBe(true)
		expect(offline.tests.every(entry => !entry.previous && !entry.legacy)).toBe(true)
		// Both slots at worst, then 4.x on each OS through its form (the only deep entry of its OS).
		expect(offline.session).toBe(true)
		expect(offline.tests.every(entry => entry.signInPrevious === "real" && entry.signInLegacy === "")).toBe(true)
		expect(offline.logins).toBe(SESSION_SLOTS + 3)
	})
})

describe("e2ePlan depth", () => {
	const deep = (input: PlanInput) =>
		plan(input)
			.tests.filter(entry => entry.deep)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}@${String(entry.stagger)}`)

	it("makes the built deep entries deep, staggers them and asks for the harness sign-in", () => {
		const nightly = plan({ ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" })
		// Both chains of an entry, wherever its jobs run them.
		const chains = (os: string, arch: string, format?: string) => {
			const of = nightly.tests.filter(
				entry => entry.os === os && entry.arch === arch && (format === undefined || entry.format === format)
			)

			return [of.some(entry => entry.deepPrevious), of.some(entry => entry.deepLegacy)]
		}
		const mac = nightly.tests.find(entry => entry.platform === "mac")

		// Chain P's jobs (the 4.x form sign-ins spaced), then chain L's (the 3.0.55 ones after them).
		expect(deep({ ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" })).toEqual([
			"win-x64-nsis@0",
			"win-arm64-nsis@0",
			"mac-arm64-dmg@20",
			"linux-x64-deb@40",
			"linux-x64-AppImage@0",
			"linux-arm64-deb@0",
			"linux-arm64-AppImage@0",
			"win-x64-nsis@0",
			"win-arm64-nsis@60",
			"mac-arm64-dmg@80",
			"linux-x64-deb@0",
			"linux-x64-AppImage@100",
			"linux-arm64-deb@0",
			"linux-arm64-AppImage@0"
		])
		expect(nightly.session).toBe(true)
		expect(chains("windows", "x64")).toEqual([true, true])
		expect(chains("mac", "arm64")).toEqual([true, true])
		expect(chains("linux", "x64", "deb")).toEqual([true, true])
		// Both AppImages run both chains every night too.
		expect(chains("linux", "x64", "AppImage")).toEqual([true, true])
		expect(chains("linux", "arm64", "AppImage")).toEqual([true, true])
		// rpm and macOS x64 stay at install depth.
		expect(
			nightly.tests
				.filter(entry => entry.format === "rpm" || (entry.platform === "mac" && entry.arch === "x64"))
				.some(entry => entry.deep)
		).toBe(false)
		expect(nightly.tests.some(entry => entry.platform === "mac" && entry.arch === "x64")).toBe(true)
		// No rotation: every deep format every night, all of them deep.
		expect(nightly.notices.some(notice => notice.startsWith("Deep depth is not built yet"))).toBe(false)
		// Both slots at worst, then one 4.x and one 3.0.55 form sign-in per OS (the other chains are seeded), and the
		// cloud-full check's one on the quota account.
		expect(nightly.logins).toBe(SESSION_SLOTS + 6 + 1)
		expect(nightly.tests.filter(entry => entry.quota).map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual([
			"linux-x64-deb"
		])
		// Once every trial is promoted: both chains on seven entries, still one form sign-in per OS and chain.
		expect(
			plan(
				{ ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" },
				{
					ready: Object.fromEntries(
						[...new Set([...Object.keys(DEEP_READY), ...Object.keys(DEEP_TRIAL)])].map(id => [
							id,
							[...(DEEP_READY[id] ?? []), ...(DEEP_TRIAL[id] ?? [])]
						])
					),
					trial: {}
				}
			).logins
		).toBe(SESSION_SLOTS + 6 + 1)
		// The nightly macOS builds are Developer-ID signed (Squirrel.Mac needs it), Windows and Linux are not.
		expect(Object.fromEntries(nightly.builds.map(build => [build.os, build.sign]))).toEqual({ windows: false, mac: true, linux: false })
		expect(mac?.signed).toBe(true)
		// Then the further jobs (chain L and update-kill; 3.0.47, chains K, D and O): every real sign-in spaced.
		expect(deep({ ...dispatch, profile: "release", signed: true })).toEqual([
			"win-x64-nsis@0",
			"win-arm64-nsis@0",
			"mac-arm64-dmg@20",
			"linux-x64-deb@40",
			"linux-x64-AppImage@0",
			"linux-arm64-deb@0",
			"linux-arm64-AppImage@0",
			"win-x64-nsis@0",
			"win-x64-nsis@60",
			"win-arm64-nsis@80",
			"mac-arm64-dmg@100",
			"mac-arm64-dmg@0",
			"linux-x64-deb@0",
			"linux-x64-deb@0",
			"linux-x64-AppImage@120",
			"linux-arm64-deb@0",
			"linux-arm64-AppImage@0"
		])
		// A custom deep run without FORMATS takes the release's deep entries, with the same form sign-ins.
		expect(plan({ ...dispatch, signed: true, depth: "deep" }).logins).toBe(SESSION_SLOTS + 6 + 1)
	})

	it("runs a trial entry deep only when a custom deep run names it", () => {
		const readiness = { ready: { "linux-x64-deb": ["previous", "legacy"] as const }, trial: { "win-x64-nsis": ["previous"] as const } }
		const deepWith = (input: PlanInput) =>
			plan(input, readiness)
				.tests.filter(entry => entry.deep)
				.map(entry => `${entry.platform}-${entry.arch}-${entry.format}@${String(entry.stagger)}`)
		const named = plan({ ...dispatch, depth: "deep", formats: "win-x64-nsis,linux-x64-deb" }, readiness)
		const windows = named.tests.find(entry => entry.platform === "win")

		expect([windows?.deepPrevious, windows?.deepLegacy]).toEqual([true, false])
		// Windows' chain L stays at install depth, in a job of its own beside the deep chain P.
		expect(deepWith({ ...dispatch, depth: "deep", formats: "win-x64-nsis,linux-x64-deb" })).toEqual([
			"win-x64-nsis@0",
			"linux-x64-deb@20",
			"linux-x64-deb@40"
		])
		expect(deepWith({ ...dispatch, depth: "deep" })).toEqual(["linux-x64-deb@0", "linux-x64-deb@20"])
		expect(deepWith({ ...dispatch, formats: "win-x64-nsis" })).toEqual([])
		expect(deepWith({ ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" })).toEqual([
			"linux-x64-deb@0",
			"linux-x64-deb@20"
		])
		// Chains D, O and M are the only chains being brought up.
		expect(
			Object.values(DEEP_TRIAL)
				.flat()
				.every(chain => chain === "dragout" || chain === "openinapp" || chain === "macroframe")
		).toBe(true)

		// The real tables: a custom deep run naming Windows arm64 runs both chains on its own runner.
		const arm = plan({ ...dispatch, platforms: "windows", depth: "deep", formats: "win-arm64-nsis" })

		expect(arm.tests.map(entry => [entry.runner, entry.deepPrevious, entry.deepLegacy])).toEqual([
			["windows-11-arm", true, false],
			["windows-11-arm", false, true]
		])
		expect(arm.logins).toBe(SESSION_SLOTS + 2)

		// macOS chain P alone, named: one form sign-in.
		const mac = plan({ ...dispatch, platforms: "mac", signed: true, scenarios: "previous", depth: "deep", formats: "mac-arm64-dmg" })

		expect(mac.tests.map(entry => [entry.format, entry.deepPrevious, entry.deepLegacy])).toEqual([["dmg", true, false]])
		expect(mac.logins).toBe(SESSION_SLOTS + 1)

		// An AppImage named in a custom deep run: both chains.
		const appImage = plan({ ...dispatch, platforms: "linux", depth: "deep", formats: "linux-arm64-AppImage" })

		expect(appImage.tests.map(entry => [entry.runner, entry.deepPrevious, entry.deepLegacy])).toEqual([
			["ubuntu-24.04-arm", true, false],
			["ubuntu-24.04-arm", false, true]
		])
	})

	it("runs a trial entry outside the deep formats when a custom deep run names it", () => {
		const readiness = { ready: DEEP_READY, trial: { "linux-x64-rpm": ["previous"] as const } }
		const deepWith = (input: PlanInput) =>
			plan(input, readiness)
				.tests.filter(entry => entry.deep)
				.map(entry => `${entry.platform}-${entry.arch}-${entry.format}:${String(entry.deepPrevious)}:${String(entry.deepLegacy)}`)

		expect(deepWith({ ...dispatch, platforms: "linux", depth: "deep", formats: "linux-x64-rpm" })).toEqual(["linux-x64-rpm:true:false"])
		// Its legacy chain is not built: a notice, and install depth for it.
		expect(plan({ ...dispatch, platforms: "linux", depth: "deep", formats: "linux-x64-rpm" }, readiness).notices).toEqual([
			"Deep depth is not built yet for linux-x64-rpm legacy; they run at install depth."
		])
		// Named but not deep, or deep but not named: install depth.
		expect(deepWith({ ...dispatch, platforms: "linux", formats: "linux-x64-rpm" })).toEqual([])
		expect(deepWith({ ...dispatch, platforms: "linux", depth: "deep", formats: "linux-x64-deb" })).toEqual([
			"linux-x64-deb:true:false",
			"linux-x64-deb:false:true"
		])
		expect(deepWith({ ...dispatch, platforms: "linux", depth: "deep" }).some(entry => entry.includes("rpm"))).toBe(false)
		expect(
			deepWith({ ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" }).some(entry => entry.includes("rpm"))
		).toBe(false)
	})

	it("keeps install depth when asked and for spikes; legacy-only runs are deep too", () => {
		expect(plan({ ...dispatch, depth: "install" }).session).toBe(false)
		expect(deep({ ...dispatch, depth: "install" })).toEqual([])
		expect(deep({ ...dispatch, scenarios: "legacy" })).toEqual(["win-x64-nsis@0", "linux-x64-deb@20"])
		expect(deep({ ...dispatch, scenarios: "previous" })).toEqual(["win-x64-nsis@0", "linux-x64-deb@20"])
		expect(plan({ ...dispatch, scenarios: "legacy" }).tests.find(entry => entry.deep)?.previous).toBe(false)
		expect(plan({ ...dispatch, scenarios: "legacy" }).logins).toBe(SESSION_SLOTS + 2)
		expect(deep({ ...dispatch, spike: "s1" })).toEqual([])
		expect(deep({ ...dispatch, depth: "deep", formats: "linux-arm64-deb,linux-x64-rpm" })).toEqual([
			"linux-arm64-deb@0",
			"linux-arm64-deb@20"
		])
		expect(() => plan({ ...dispatch, depth: "deepest" })).toThrow()
	})

	it("plans the cloud self-test with no build, no app and the harness sign-in", () => {
		expect(plan({ ...dispatch, spike: "cloud" })).toEqual({
			profile: "custom",
			spike: "cloud",
			session: true,
			logins: SESSION_SLOTS,
			pins: "",
			builds: [],
			tests: [],
			notices: []
		})
	})
})

describe("e2ePlan sign-ins", () => {
	const nightly = { ...dispatch, platforms: "", profile: "", eventName: "schedule", spike: "" }
	const release = { ...dispatch, profile: "release", eventName: "workflow_call", signed: true }
	const idOf = (entry: { platform: string; arch: string; format: string }) => `${entry.platform}-${entry.arch}-${entry.format}`
	// Every job with a deep chain P or L (chain P's jobs first, then chain L's), how each signs in and its spacing.
	const signIns = (input: PlanInput) =>
		plan(input)
			.tests.filter(entry => entry.deepPrevious || entry.deepLegacy)
			.map(
				entry =>
					`${entry.platform}-${entry.arch}-${entry.format} ${entry.signInPrevious}/${entry.signInLegacy}@${String(entry.stagger)}`
			)

	it("signs in through a form once per OS and chain, on different entries, rotated by the day at night", () => {
		expect(signIns({ ...nightly, day: 0 })).toEqual([
			"win-x64-nsis real/@0",
			"win-arm64-nsis seeded/@0",
			"mac-arm64-dmg real/@20",
			"linux-x64-deb real/@40",
			"linux-x64-AppImage seeded/@0",
			"linux-arm64-deb seeded/@0",
			"linux-arm64-AppImage seeded/@0",
			"win-x64-nsis /seeded@0",
			"win-arm64-nsis /real@60",
			"mac-arm64-dmg /real@80",
			"linux-x64-deb /seeded@0",
			"linux-x64-AppImage /real@100",
			"linux-arm64-deb /seeded@0",
			"linux-arm64-AppImage /seeded@0"
		])
		expect(signIns({ ...nightly, day: 1 })).toEqual([
			"win-x64-nsis seeded/@0",
			"win-arm64-nsis real/@0",
			"mac-arm64-dmg real/@20",
			"linux-x64-deb seeded/@0",
			"linux-x64-AppImage real/@40",
			"linux-arm64-deb seeded/@0",
			"linux-arm64-AppImage seeded/@0",
			"win-x64-nsis /real@60",
			"win-arm64-nsis /seeded@0",
			"mac-arm64-dmg /real@80",
			"linux-x64-deb /seeded@0",
			"linux-x64-AppImage /seeded@0",
			"linux-arm64-deb /real@100",
			"linux-arm64-AppImage /seeded@0"
		])
		// Linux's four entries take four nights to come round, Windows' two; macOS's one entry signs both chains in every night.
		expect(signIns({ ...nightly, day: 4 })).toEqual(signIns({ ...nightly, day: 0 }))
		expect(signIns({ ...nightly, day: 2 })).not.toEqual(signIns({ ...nightly, day: 0 }))
	})

	it("gives every OS exactly one real chain of each kind on different entries, every chain of every entry within days", () => {
		const formed = new Set<string>()

		for (const [input, days] of [
			[nightly, [0, 1, 2, 3, 4, 5, 6, 7, 20_000, 20_001]],
			[release, [0, 3]],
			[{ ...dispatch, signed: true }, [0, 5]],
			[{ ...dispatch, signed: true, depth: "deep" }, [0, 5]]
		] as const) {
			for (const day of days) {
				const result = plan({ ...input, day })
				// Chain P's jobs and chain L's, on the same entries.
				const chainP = result.tests.filter(entry => entry.deepPrevious)
				const chainL = result.tests.filter(entry => entry.deepLegacy)

				expect(chainP.length).toBe(input === nightly || input === release || input.depth === "deep" ? 7 : 3)
				expect(chainL.map(idOf)).toEqual(chainP.map(idOf))

				for (const os of ["windows", "mac", "linux"] as const) {
					const previousOfOs = chainP.filter(entry => entry.os === os)
					const legacyOfOs = chainL.filter(entry => entry.os === os)
					const realPrevious = previousOfOs.filter(entry => entry.signInPrevious === "real").map(idOf)
					const realLegacy = legacyOfOs.filter(entry => entry.signInLegacy === "real").map(idOf)

					expect(realPrevious).toHaveLength(1)
					expect(realLegacy).toHaveLength(1)

					if (previousOfOs.length > 1) {
						expect(realPrevious[0]).not.toBe(realLegacy[0])
					}

					// Every other chain is seeded.
					expect(previousOfOs.filter(entry => entry.signInPrevious === "seeded")).toHaveLength(previousOfOs.length - 1)
					expect(legacyOfOs.filter(entry => entry.signInLegacy === "seeded")).toHaveLength(legacyOfOs.length - 1)
				}

				// A release also signs 3.0.47 in once (scripts/ci/olderPlan.ts); the quota account's sign-in on linux-x64-deb on top.
				expect(result.logins).toBe(SESSION_SLOTS + 6 + (input === release ? 1 : 0) + 1)
				expect(result.logins).toBeLessThanOrEqual(MAX_LOGINS_PER_RUN)

				if (input === nightly) {
					for (const entry of [...chainP, ...chainL]) {
						const id = `${entry.platform}-${entry.arch}-${entry.format}`

						if (entry.signInPrevious === "real") {
							formed.add(`${id} previous`)
						}

						if (entry.signInLegacy === "real") {
							formed.add(`${id} legacy`)
						}
					}
				}
			}
		}

		// Within the first four nights every deep entry's both forms have signed in.
		expect(formed.size).toBe(14)
	})

	it("keeps release and custom runs on one choice whatever the day", () => {
		// Which chain signs in where (a release's spacing also counts its real 3.0.47 sign-in).
		const choice = (input: PlanInput) => signIns(input).map(line => line.replace(/@\d+$/, ""))

		expect(signIns({ ...release, day: 1 })).toEqual(signIns({ ...release, day: 0 }))
		expect(choice({ ...nightly, day: 0 })).toEqual(choice({ ...release, day: 7 }))
		expect(signIns({ ...dispatch, day: 3 })).toEqual([
			"win-x64-nsis real/@0",
			"linux-x64-deb real/@20",
			"win-x64-nsis /real@40",
			"linux-x64-deb /real@60"
		])
	})

	it("spaces only the entries that sign in through a form", () => {
		expect(signIns({ ...nightly, scenarios: "previous" })).toEqual([
			"win-x64-nsis real/@0",
			"win-arm64-nsis seeded/@0",
			"mac-arm64-dmg real/@20",
			"linux-x64-deb real/@40",
			"linux-x64-AppImage seeded/@0",
			"linux-arm64-deb seeded/@0",
			"linux-arm64-AppImage seeded/@0"
		])
	})

	it("signs every deep chain in through its form only when a custom run asks, within the run's login cap", () => {
		const custom = { ...dispatch, platforms: "windows,mac", signed: true, depth: "deep", signin: "real" }

		expect(signIns(custom)).toEqual([
			"win-x64-nsis real/@0",
			"win-arm64-nsis real/@20",
			"mac-arm64-dmg real/@40",
			"win-x64-nsis /real@60",
			"win-arm64-nsis /real@80",
			"mac-arm64-dmg /real@100"
		])
		// Both slots, then six form sign-ins: Windows' two entries both chains, macOS's one both chains.
		expect(plan(custom).logins).toBe(SESSION_SLOTS + 6)
		expect(plan(custom).logins).toBeLessThanOrEqual(MAX_LOGINS_PER_RUN)
		// Linux's four deep entries alone sign in eight times through forms, at the cap; every OS is above it.
		expect(plan({ ...custom, platforms: "linux" }).logins).toBe(MAX_LOGINS_PER_RUN)
		expect(() => plan({ ...custom, platforms: "" })).toThrow(/MAX_LOGINS_PER_RUN/)
		expect(plan({ ...custom, platforms: "", signin: "auto" }).logins).toBe(SESSION_SLOTS + 6 + 1)
		expect(() => plan({ ...nightly, signin: "real" })).toThrow(/custom profile only/)
		expect(() => plan({ ...dispatch, signin: "seeded" })).toThrow(/SIGNIN/)
		expect(plan({ ...dispatch, profile: "nightly", spike: "s7" }).logins).toBe(1)
		expect(plan({ ...dispatch, depth: "install" }).logins).toBe(0)
	})

	it("runs chain K on linux-x64-deb every night and release, by hand when named, with no session or login", () => {
		const nightly = plan({ ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" })
		const keyring = (input: PlanInput) =>
			plan(input)
				.tests.filter(entry => entry.keyring)
				.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

		expect(keyring({ ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" })).toEqual([
			"linux-x64-deb"
		])
		expect(nightly.tests.find(entry => entry.keyring)?.deep).toBe(true)
		expect(keyring({ ...dispatch, profile: "release", eventName: "push", signed: true })).toEqual(["linux-x64-deb"])
		expect(keyring({ ...dispatch, profile: "release", eventName: "push", depth: "install" })).toEqual([])
		expect(keyring(dispatch)).toEqual([])
		expect(keyring({ ...dispatch, profile: "nightly", spike: "s1" })).toEqual([])

		// Alone by hand: one entry, deep for the harness, without the session job, a login or the update scenarios.
		const alone = plan({ ...dispatch, scenarios: "keyring" })

		expect(alone.tests.map(entry => [entry.platform, entry.arch, entry.format, entry.keyring, entry.deep])).toEqual([
			["linux", "x64", "deb", true, true]
		])
		expect(alone.tests[0]).toMatchObject({ previous: false, legacy: false, deepPrevious: false, deepLegacy: false, stagger: 0 })
		expect(alone.session).toBe(false)
		expect(alone.logins).toBe(0)
		expect(alone.builds.map(entry => entry.os)).toEqual(["linux"])
		expect(keyring({ ...dispatch, scenarios: "legacy,keyring", formats: "linux-x64-deb,win-x64-nsis" })).toEqual(["linux-x64-deb"])
		expect(() => plan({ ...dispatch, scenarios: "keyring", platforms: "windows" })).toThrow(/keyring runs on linux-x64-deb/)
		expect(() => plan({ ...dispatch, scenarios: "keyring", depth: "install" })).toThrow(/nothing to test/)
	})

	it("plans the keyring-mac spike on signed macOS arm64 only, with no session or login", () => {
		const spike = plan({ ...dispatch, profile: "nightly", spike: "keyring-mac" })

		expect(spike.tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual(["mac-arm64-dmg"])
		expect(spike.tests.every(entry => !entry.deep && !entry.keyring && entry.spike === "keyring-mac")).toBe(true)
		expect(spike.session).toBe(false)
		expect(spike.logins).toBe(0)
		expect(() => plan({ ...dispatch, spike: "keyring-mac" })).toThrow(/Developer-ID-signed/)
		expect(plan({ ...dispatch, signed: true, spike: "keyring-mac" }).tests).toHaveLength(1)
	})

	it("counts the session job's slots", () => {
		expect(SESSION_SLOTS).toBe(Object.keys(SLOTS).length)
	})
})

describe("e2ePlan chain D (drag-out)", () => {
	const DRAG_ENTRIES = ["win-x64-nsis", "win-arm64-nsis", "mac-arm64-dmg", "linux-x64-deb", "linux-arm64-deb"]
	// Passed there: in nightly and release runs. The rest stay in trial until they pass.
	const READY_ENTRIES = DRAG_ENTRIES
	const TRIAL_ENTRIES: string[] = []
	const nightly = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const promoted = {
		ready: Object.fromEntries(
			[...new Set([...Object.keys(DEEP_READY), ...Object.keys(DEEP_TRIAL)])].map(id => [
				id,
				[...(DEEP_READY[id] ?? []), ...(DEEP_TRIAL[id] ?? []).filter(chain => chain === "dragout")]
			])
		),
		trial: {}
	}
	const dragIds = (input: PlanInput, readiness = { ready: DEEP_READY, trial: DEEP_TRIAL }) =>
		plan(input, readiness)
			.tests.filter(entry => entry.dragout)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

	it("is ready on every main format it passed on, with no entry left in trial", () => {
		expect(Object.keys(DEEP_READY).filter(id => DEEP_READY[id]?.includes("dragout") === true)).toEqual(READY_ENTRIES)
		expect(Object.keys(DEEP_TRIAL).filter(id => DEEP_TRIAL[id]?.includes("dragout") === true)).toEqual(TRIAL_ENTRIES)

		const named = plan({ ...dispatch, signed: true, scenarios: "dragout", depth: "deep", formats: DRAG_ENTRIES.join(",") })

		expect(named.tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual(DRAG_ENTRIES)
		expect(named.tests.every(entry => entry.dragout && entry.deep && entry.stagger === 0)).toBe(true)
		expect(
			named.tests.some(
				entry => entry.previous || entry.legacy || entry.deepPrevious || entry.deepLegacy || entry.older || entry.keyring
			)
		).toBe(false)
		// Seeded with the run's session: the session job, and no form sign-in.
		expect(named.session).toBe(true)
		expect(named.logins).toBe(SESSION_SLOTS)
		expect(named.tests.every(entry => entry.timeout === jobMinutes(entry))).toBe(true)
		expect(named.notices).toEqual([])

		// Ready: named, it runs without depth deep; at install depth, alone, that is nothing to test.
		expect(dragIds({ ...dispatch, signed: true, scenarios: "dragout", formats: "win-arm64-nsis" })).toEqual(["win-arm64-nsis"])
		expect(() => plan({ ...dispatch, scenarios: "dragout", depth: "install" })).toThrow(/nothing to test/)

		const beside = plan({ ...dispatch, scenarios: "previous,dragout", depth: "deep", formats: "win-x64-nsis,linux-x64-deb" })

		// Beside chain P, in a job of its own (chain P's is the longest).
		expect(beside.tests.map(entry => [entry.format, entry.deepPrevious, entry.dragout, entry.lane])).toEqual([
			["nsis", true, false, ""],
			["deb", true, false, ""],
			["nsis", false, true, "dragout"],
			["deb", false, true, "dragout"]
		])

		const unnamed = plan({ ...dispatch, scenarios: "previous,dragout", depth: "deep", formats: "linux-x64-deb", platforms: "linux" })

		expect(unnamed.tests.map(entry => entry.dragout)).toEqual([false, true])
		expect(plan({ ...dispatch, scenarios: "previous,dragout" }).notices.some(notice => notice.startsWith("Chain D is in trial"))).toBe(
			false
		)
		// Unsigned, macOS drops out as for every scenario.
		expect(dragIds({ ...dispatch, scenarios: "dragout", depth: "deep", formats: DRAG_ENTRIES.join(",") })).toEqual(
			DRAG_ENTRIES.filter(id => !id.startsWith("mac"))
		)
	})

	it("runs in nightly and release runs only where ready, seeded, within the login cap and six hours", () => {
		expect(dragIds(nightly).sort()).toEqual([...READY_ENTRIES].sort())
		expect(dragIds({ ...dispatch, profile: "release", signed: true }).sort()).toEqual([...READY_ENTRIES].sort())

		for (const input of [
			...[0, 1, 2, 3, 4, 5, 6].map(day => ({ ...nightly, day })),
			{ ...dispatch, profile: "release", signed: true }
		]) {
			const before = plan(input)
			const after = plan(input, promoted)

			expect(dragIds(input, promoted).sort()).toEqual([...DRAG_ENTRIES].sort())
			expect(after.logins).toBe(before.logins)
			expect(after.tests.every(entry => entry.timeout <= JOB_MAX_MINUTES && entry.timeout === jobMinutes(entry))).toBe(true)
		}

		expect(dragIds({ ...dispatch, profile: "release", signed: true, depth: "install" }, promoted)).toEqual([])
		expect(dragIds({ ...nightly, spike: "s1", profile: "nightly" }, promoted)).toEqual([])
		// By hand, promoted: named, on the ready entries, at any depth but install.
		expect(dragIds({ ...dispatch, signed: true, scenarios: "dragout" }, promoted)).toEqual(DRAG_ENTRIES)
		expect(dragIds(dispatch, promoted)).toEqual([])
	})

	it("runs beside chain L where that fits six hours, else in a third job", () => {
		const release = plan({ ...dispatch, profile: "release", eventName: "workflow_call", signed: true }, promoted)
		const further = release.tests.filter(entry => entry.lane !== "")

		expect(further.every(entry => !entry.deepPrevious)).toBe(true)
		expect(further.filter(entry => entry.dragout).map(entry => `${entry.platform}-${entry.arch} ${entry.lane}`)).toEqual([
			"win-x64 older-dragout-openinapp-update-flow",
			"win-arm64 legacy-update-kill-dragout-openinapp-update-flow",
			"mac-arm64 older-dragout-openinapp-update-flow",
			"linux-x64 older-keyring-dragout",
			"linux-arm64 legacy-update-kill-dragout"
		])
	})
})

describe("e2ePlan chain O (open in default app)", () => {
	const OPEN_ENTRIES = ["win-x64-nsis", "win-arm64-nsis", "mac-arm64-dmg"]
	// Passed on every entry it can run on: in nightly and release runs, none left in trial.
	const READY_ENTRIES = OPEN_ENTRIES
	const nightly = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const openIds = (input: PlanInput) =>
		plan(input)
			.tests.filter(entry => entry.openinapp)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

	it("is ready on every Windows and macOS entry, never on Linux", () => {
		expect(Object.keys(DEEP_READY).filter(id => DEEP_READY[id]?.includes("openinapp") === true)).toEqual(READY_ENTRIES)
		expect(Object.keys(DEEP_TRIAL).filter(id => DEEP_TRIAL[id]?.includes("openinapp") === true)).toEqual([])

		const named = plan({ ...dispatch, signed: true, scenarios: "openinapp", depth: "deep", formats: OPEN_ENTRIES.join(",") })

		expect(named.tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual(OPEN_ENTRIES)
		expect(named.tests.every(entry => entry.openinapp && entry.deep && !entry.dragout && entry.stagger === 0)).toBe(true)
		// Seeded with the run's session: the session job, and no form sign-in.
		expect(named.session).toBe(true)
		expect(named.logins).toBe(SESSION_SLOTS)
		expect(named.tests.every(entry => entry.timeout === jobMinutes(entry))).toBe(true)
		expect(named.notices).toEqual([])

		// Nightly and release: the ready entries, seeded, within the login cap and six hours.
		expect(openIds(nightly).sort()).toEqual([...READY_ENTRIES].sort())
		expect(openIds({ ...dispatch, profile: "release", signed: true }).sort()).toEqual([...READY_ENTRIES].sort())
		for (const input of [
			...[0, 1, 2, 3, 4, 5, 6].map(day => ({ ...nightly, day })),
			{ ...dispatch, profile: "release", signed: true }
		]) {
			expect(plan(input).tests.every(entry => entry.timeout <= JOB_MAX_MINUTES && entry.timeout === jobMinutes(entry))).toBe(true)
		}
		expect(openIds({ ...dispatch, profile: "release", signed: true, depth: "install" })).toEqual([])

		// At install depth alone that is nothing to test.
		expect(() => plan({ ...dispatch, scenarios: "openinapp", depth: "install" })).toThrow(/nothing to test/)
		// By hand on a ready entry: named, at any depth but install.
		expect(openIds({ ...dispatch, signed: true, scenarios: "openinapp", formats: "win-x64-nsis" })).toEqual(["win-x64-nsis"])
		expect(openIds({ ...dispatch, signed: true, scenarios: "openinapp", formats: "win-arm64-nsis" })).toEqual(["win-arm64-nsis"])

		const linux = plan({ ...dispatch, scenarios: "previous,openinapp", depth: "deep", formats: "win-x64-nsis,linux-x64-deb" })

		expect(linux.tests.map(entry => [entry.format, entry.openinapp])).toEqual([
			["nsis", false],
			["deb", false],
			["nsis", true]
		])
		expect(linux.notices).toContain("Chain O skips Linux: the runners have no default app for xdg-open to open a file with.")
		// Unsigned, macOS drops out as for every scenario.
		expect(openIds({ ...dispatch, scenarios: "openinapp", depth: "deep", formats: OPEN_ENTRIES.join(",") })).toEqual(
			OPEN_ENTRIES.filter(id => !id.startsWith("mac"))
		)
	})

	it("joins the second job where an entry's chains overrun six hours", () => {
		const all = plan({
			...dispatch,
			signed: true,
			scenarios: "previous,legacy,older,update-kill,keyring,dragout,openinapp",
			depth: "deep",
			formats: OPEN_ENTRIES.join(",")
		})

		expect(all.tests.every(entry => entry.timeout <= JOB_MAX_MINUTES && entry.timeout === jobMinutes(entry))).toBe(true)
		expect(all.tests.filter(entry => entry.openinapp).every(entry => entry.lane.endsWith("openinapp"))).toBe(true)
		expect(all.tests.filter(entry => entry.openinapp)).toHaveLength(OPEN_ENTRIES.length)
	})
})

describe("e2ePlan chain M (macro sandbox)", () => {
	const TRIAL_ENTRIES = ["win-x64-nsis", "mac-arm64-dmg", "linux-x64-deb"]
	const nightly = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const macroIds = (input: PlanInput, readiness = { ready: DEEP_READY, trial: DEEP_TRIAL }) =>
		plan(input, readiness)
			.tests.filter(entry => entry.macroframe)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

	it("is in trial on one main format per OS: a custom deep run naming them, never at night or at release", () => {
		expect(Object.keys(DEEP_READY).filter(id => DEEP_READY[id]?.includes("macroframe") === true)).toEqual([])
		expect(Object.keys(DEEP_TRIAL).filter(id => DEEP_TRIAL[id]?.includes("macroframe") === true)).toEqual(TRIAL_ENTRIES)

		const named = plan({ ...dispatch, signed: true, scenarios: "macroframe", depth: "deep", formats: TRIAL_ENTRIES.join(",") })

		expect(named.tests.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)).toEqual(TRIAL_ENTRIES)
		expect(
			named.tests.every(entry => entry.macroframe && entry.deep && !entry.dragout && !entry.openinapp && entry.stagger === 0)
		).toBe(true)
		// Seeded with the run's session: the session job, and no form sign-in.
		expect(named.session).toBe(true)
		expect(named.logins).toBe(SESSION_SLOTS)
		expect(named.tests.every(entry => entry.timeout === jobMinutes(entry))).toBe(true)
		expect(named.notices).toEqual([])

		// Not yet in nightly or release runs, nor in a custom run that does not name the entry with depth deep.
		expect(macroIds(nightly)).toEqual([])
		expect(macroIds({ ...dispatch, profile: "release", signed: true })).toEqual([])
		expect(() => plan({ ...dispatch, signed: true, scenarios: "macroframe", formats: "win-x64-nsis" })).toThrow(/nothing to test/)
		expect(() => plan({ ...dispatch, scenarios: "macroframe", depth: "install" })).toThrow(/nothing to test/)

		const waiting = plan({ ...dispatch, scenarios: "previous,macroframe", formats: "win-x64-nsis" })

		expect(waiting.tests.some(entry => entry.macroframe)).toBe(false)
		expect(waiting.notices).toContain(
			"Chain M is in trial on win-x64-nsis: it runs there only with depth deep and the entry named in formats."
		)
	})

	it("runs at night and at release once promoted, within six hours, in a further job beside the other side chains", () => {
		const promoted = {
			ready: Object.fromEntries(
				[...new Set([...Object.keys(DEEP_READY), ...Object.keys(DEEP_TRIAL)])].map(id => [
					id,
					[...(DEEP_READY[id] ?? []), ...(DEEP_TRIAL[id] ?? [])]
				])
			),
			trial: {}
		}

		for (const input of [
			...[0, 1, 2, 3, 4, 5, 6].map(day => ({ ...nightly, day })),
			{ ...dispatch, profile: "release", signed: true }
		]) {
			const result = plan(input, promoted)

			expect(macroIds(input, promoted).sort()).toEqual([...TRIAL_ENTRIES].sort())
			expect(result.tests.every(entry => entry.timeout <= JOB_MAX_MINUTES && entry.timeout === jobMinutes(entry))).toBe(true)
			expect(
				result.tests.filter(entry => entry.macroframe).every(entry => entry.lane.includes("macroframe") && !entry.deepPrevious)
			).toBe(true)
		}
	})

	it("counts its step in the job's minutes", () => {
		const parts = {
			previous: false,
			legacy: false,
			deepPrevious: false,
			deepLegacy: false,
			older: false,
			deepOlder: false,
			keyring: false,
			dragout: false,
			openinapp: false,
			macroframe: true,
			updateKill: false,
			updateFlow: false,
			spike: "" as const
		}

		expect(STEP_MINUTES.macroframe).toBe(30)
		expect(jobMinutes(parts)).toBe(Math.max(90, SETUP_MINUTES + STEP_MINUTES.macroframe))
	})
})

describe("e2ePlan update-flow", () => {
	const release: PlanInput = { ...dispatch, profile: "release", eventName: "workflow_call", signed: true }
	const nightly: PlanInput = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const flows = (input: PlanInput) =>
		plan(input)
			.tests.filter(entry => entry.updateFlow)
			.map(entry => `${entry.platform}-${entry.arch}-${entry.format}`)

	it("update-flow runs on its four entries in a release", () => {
		expect(UPDATE_FLOW_FORMATS).toEqual(["win-x64-nsis", "win-arm64-nsis", "mac-arm64-dmg", "linux-x64-AppImage"])
		expect(flows(release)).toEqual(UPDATE_FLOW_FORMATS)
		// Install depth whatever the run's depth: alone in its job, nothing in it is deep.
		expect(flows({ ...release, depth: "install" })).toEqual(UPDATE_FLOW_FORMATS)
		expect(
			plan(release)
				.tests.filter(entry => entry.updateFlow && entry.lane === "update-flow")
				.every(entry => !entry.deep)
		).toBe(true)
	})

	it("one entry per night, rotated by day", () => {
		expect([0, 1, 2, 3, 4].map(day => flows({ ...nightly, day }))).toEqual([
			["win-x64-nsis"],
			["win-arm64-nsis"],
			["mac-arm64-dmg"],
			["linux-x64-AppImage"],
			["win-x64-nsis"]
		])
	})

	it("custom runs it only when named", () => {
		expect(flows({ ...dispatch, signed: true })).toEqual([])
		expect(flows({ ...dispatch, signed: true, scenarios: "update-kill" })).toEqual([])
		expect(ids({ ...dispatch, signed: true, scenarios: "update-flow" })).toEqual(UPDATE_FLOW_FORMATS)
		expect(flows({ ...dispatch, signed: true, scenarios: "previous,update-flow" }).sort()).toEqual([...UPDATE_FLOW_FORMATS].sort())
		// Unsigned: macOS is left out.
		expect(ids({ ...dispatch, scenarios: "update-flow" })).toEqual(["win-x64-nsis", "win-arm64-nsis", "linux-x64-AppImage"])
		expect(ids({ ...dispatch, signed: true, scenarios: "update-flow", formats: "linux-x64-AppImage,linux-x64-deb" })).toEqual([
			"linux-x64-AppImage"
		])
		expect(() => plan({ ...dispatch, scenarios: "update-flow", formats: "linux-x64-deb" })).toThrow(/nothing to test/)
	})

	it("it never runs inside a spike", () => {
		expect(flows({ ...nightly, spike: "s1" })).toEqual([])
		expect(flows({ ...release, spike: "offline" })).toEqual([])
		expect(flows({ ...dispatch, signed: true, scenarios: "update-flow", spike: "s1" })).toEqual([])
	})
})

describe("e2ePlan job timeouts", () => {
	const nightly = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const release = { ...dispatch, profile: "release", eventName: "workflow_call", signed: true }
	const text = readFileSync(fileURLToPath(new URL("../../../../.github/workflows/desktop-e2e.yml", import.meta.url)), "utf8")
	const stepTimeout = (name: string) => {
		const start = text.indexOf(`- name: ${name}\n`)

		expect(start).toBeGreaterThan(-1)

		return Number(/timeout-minutes: (\d+)/.exec(text.slice(start, text.indexOf("\n      - name:", start + 1)))?.[1])
	}
	const idOf = (entry: { platform: string; arch: string; format: string }) => `${entry.platform}-${entry.arch}-${entry.format}`
	// Every Wednesday-or-not night, a release, and dispatches asking for everything.
	const runs: PlanInput[] = [
		...[0, 1, 2, 3, 4, 5, 6].map(day => ({ ...nightly, day })),
		release,
		{ ...release, depth: "install" },
		dispatch,
		{ ...dispatch, signed: true, scenarios: "previous,legacy,older,update-kill,update-flow,keyring", depth: "deep" },
		{ ...dispatch, signed: true, scenarios: "older,update-kill,keyring" },
		{
			...release,
			scenarios: "previous,legacy,older,update-flow,keyring,dragout,openinapp",
			profile: "custom",
			depth: "deep",
			formats: ""
		}
	]

	it("counts each step at the workflow's timeout for it", () => {
		expect(stepTimeout("N-1 -> N, signed in")).toBe(STEP_MINUTES.previousDeep)
		expect(stepTimeout("3.0.55 -> N, signed in")).toBe(STEP_MINUTES.legacyDeep)
		expect(stepTimeout("3.0.47 -> N, signed in")).toBe(STEP_MINUTES.olderDeep)
		expect(stepTimeout("3.0.47 -> N")).toBe(STEP_MINUTES.olderInstall)
		expect(stepTimeout("N-1 -> N, installer killed")).toBe(STEP_MINUTES.updateKill)
		expect(stepTimeout("N-1 -> N, update flow")).toBe(STEP_MINUTES.updateFlow)
		expect(stepTimeout("Keyring chain K, no sign-in")).toBe(STEP_MINUTES.keyring)
		expect(stepTimeout("Drag-out chain D, seeded")).toBe(STEP_MINUTES.dragout)
		expect(stepTimeout("Open-in-app chain O, seeded")).toBe(STEP_MINUTES.openinapp)
		expect(stepTimeout("Macro sandbox chain M, seeded")).toBe(STEP_MINUTES.macroframe)
		expect(stepTimeout("Spike ${{ matrix.spike }}")).toBe(STEP_MINUTES.spike)
		expect(text).toContain("timeout-minutes: ${{ matrix.timeout }}")
		expect(text).toContain("${{ matrix.lane && format(' {0}', matrix.lane) || '' }}")
		expect(text).toContain("${{ matrix.format }}${{ matrix.lane && format('-{0}', matrix.lane) || '' }}-${{ github.run_attempt }}")
	})

	it("gives every job its setup and steps, within a hosted runner's six hours, running each chain once", () => {
		for (const input of runs) {
			const result = plan(input)

			for (const entry of result.tests) {
				expect(entry.timeout).toBe(jobMinutes(entry))
				expect(entry.timeout).toBeLessThanOrEqual(JOB_MAX_MINUTES)
				expect(entry.timeout).toBeGreaterThanOrEqual(
					SETUP_MINUTES +
						(entry.deepPrevious ? STEP_MINUTES.previousDeep : 0) +
						(entry.deepLegacy ? STEP_MINUTES.legacyDeep : 0) +
						(entry.deepOlder ? STEP_MINUTES.olderDeep : entry.older ? STEP_MINUTES.olderInstall : 0) +
						(entry.keyring ? STEP_MINUTES.keyring : 0) +
						(entry.dragout ? STEP_MINUTES.dragout : 0) +
						(entry.openinapp ? STEP_MINUTES.openinapp : 0) +
						(entry.macroframe ? STEP_MINUTES.macroframe : 0) +
						(entry.updateKill ? STEP_MINUTES.updateKill : 0) +
						(entry.updateFlow ? STEP_MINUTES.updateFlow : 0)
				)
			}

			for (const chain of [
				"deepPrevious",
				"deepLegacy",
				"older",
				"keyring",
				"dragout",
				"openinapp",
				"macroframe",
				"updateKill",
				"updateFlow",
				"quota"
			] as const) {
				const holders = result.tests.filter(entry => entry[chain]).map(idOf)

				expect(new Set(holders).size).toBe(holders.length)
			}
		}
	})

	it("runs chain P alone on a deep entry, and 3.0.47, chains K, D and O in a further job where they overrun six hours", () => {
		const lanes = (input: PlanInput) =>
			plan(input)
				.tests.filter(entry => entry.lane !== "")
				.map(entry => `${idOf(entry)} ${entry.lane}`)

		// Chain P alone on every deep entry; chain L and update-kill with what else fits six hours, the rest in a third.
		expect(lanes(release)).toEqual([
			"win-x64-nsis legacy-update-kill",
			"win-x64-nsis older-dragout-openinapp-update-flow",
			"win-arm64-nsis legacy-update-kill-dragout-openinapp-update-flow",
			"mac-arm64-dmg legacy-update-kill",
			"mac-arm64-dmg older-dragout-openinapp-update-flow",
			"linux-x64-deb legacy-update-kill",
			"linux-x64-deb older-keyring-dragout",
			"linux-x64-AppImage legacy-update-kill-update-flow",
			"linux-arm64-deb legacy-update-kill-dragout",
			"linux-arm64-AppImage legacy-update-kill"
		])
		// At night (no update-kill) chain L takes the side chains along: two jobs per deep entry.
		const night = (flow: string, older: boolean) => [
			`win-x64-nsis legacy${older ? "-older" : ""}-dragout-openinapp${flow === "win-x64-nsis" ? "-update-flow" : ""}`,
			`win-arm64-nsis legacy-dragout-openinapp${flow === "win-arm64-nsis" ? "-update-flow" : ""}`,
			`mac-arm64-dmg legacy-dragout-openinapp${flow === "mac-arm64-dmg" ? "-update-flow" : ""}`,
			`linux-x64-deb legacy${older ? "-older" : ""}-keyring-dragout`,
			`linux-x64-AppImage legacy${flow === "linux-x64-AppImage" ? "-update-flow" : ""}`,
			"linux-arm64-deb legacy-dragout",
			"linux-arm64-AppImage legacy"
		]

		// A Wednesday night: the install-depth 3.0.47 update beside chain L on Windows x64 and the deb.
		expect(lanes({ ...nightly, day: 6 })).toEqual(night("mac-arm64-dmg", true))
		expect(lanes({ ...nightly, day: 0 })).toEqual(night("win-x64-nsis", false))
		expect(lanes({ ...nightly, day: 1 })).toEqual(night("win-arm64-nsis", false))
		expect(lanes({ ...nightly, day: 2 })).toEqual(night("mac-arm64-dmg", false))
		expect(lanes({ ...nightly, day: 3 })).toEqual(night("linux-x64-AppImage", false))

		const second = plan(release).tests.find(entry => entry.lane === "older-keyring-dragout")

		expect(second).toMatchObject({
			previous: false,
			legacy: false,
			deepPrevious: false,
			deepLegacy: false,
			updateKill: false,
			updateFlow: false,
			quota: false,
			deep: true,
			older: true,
			deepOlder: true,
			keyring: true,
			dragout: true
		})
	})
})

describe("e2ePlan deep lanes and update faults", () => {
	const release: PlanInput = { ...dispatch, profile: "release", eventName: "workflow_call", signed: true }
	const nightly: PlanInput = { ...dispatch, platforms: "", profile: "", eventName: "schedule", scenarios: "", spike: "" }
	const idOf = (entry: { platform: string; arch: string; format: string }) => `${entry.platform}-${entry.arch}-${entry.format}`

	it("gives chain P a job of its own on every deep entry, chain L and update-kill a second", () => {
		for (const input of [release, ...[0, 1, 2, 3, 4, 5, 6].map(day => ({ ...nightly, day })), { ...dispatch, signed: true }]) {
			const result = plan(input)
			const chainP = result.tests.filter(entry => entry.deepPrevious)

			expect(chainP.length).toBeGreaterThan(0)

			for (const entry of chainP) {
				expect(entry).toMatchObject({
					lane: "",
					legacy: false,
					deepLegacy: false,
					older: false,
					keyring: false,
					dragout: false,
					openinapp: false,
					macroframe: false,
					updateKill: false,
					updateFlow: false
				})

				const second = result.tests.filter(other => idOf(other) === idOf(entry) && other.lane !== "")

				expect(second.find(other => other.deepLegacy)?.lane).toMatch(/^legacy/)
				expect(second.every(other => !other.previous && !other.deepPrevious && !other.quota)).toBe(true)

				if (input === release && entry.format !== "rpm") {
					expect(second.find(other => other.updateKill)?.deepLegacy).toBe(true)
				}
			}
		}
	})

	it("keeps a release at four macOS jobs at once", () => {
		expect(
			plan(release)
				.tests.filter(entry => entry.os === "mac")
				.map(entry => `${idOf(entry)} ${entry.lane}`.trim())
		).toEqual(["mac-arm64-dmg", "mac-x64-dmg", "mac-arm64-dmg legacy-update-kill", "mac-arm64-dmg older-dragout-openinapp-update-flow"])

		for (const day of [0, 1, 2, 3, 4, 5, 6]) {
			expect(plan({ ...nightly, day }).tests.filter(entry => entry.os === "mac").length).toBeLessThanOrEqual(4)
		}
	})

	it("runs the update faults on one deep chain P per OS's main format and on every install-depth N-1 -> N", () => {
		const faults = (input: PlanInput) =>
			plan(input)
				.tests.filter(entry => entry.updateFaults)
				.map(entry => `${idOf(entry)}${entry.deepPrevious ? " deep" : ""}`)

		// Install depth is the only place step 7 ends N-1 with a hard kill (a deep chain quits it gracefully).
		expect(faults(release)).toEqual([
			"win-x64-nsis deep",
			"mac-arm64-dmg deep",
			"mac-x64-dmg",
			"linux-x64-deb deep",
			"linux-x64-rpm",
			"linux-arm64-rpm"
		])

		for (const day of [0, 1, 2, 3]) {
			expect(faults({ ...nightly, day })).toEqual(faults(release))
		}

		// Every job that holds them runs N-1 -> N; none holds them twice.
		for (const input of [release, nightly, dispatch, { ...release, depth: "install" }]) {
			const result = plan(input)

			expect(result.tests.filter(entry => entry.updateFaults).every(entry => entry.previous || entry.deepPrevious)).toBe(true)
			expect(result.tests.filter(entry => entry.previous && !entry.deepPrevious).every(entry => entry.updateFaults)).toBe(true)

			for (const os of ["windows", "mac", "linux"] as const) {
				const deep = result.tests.filter(entry => entry.os === os && entry.deepPrevious)

				expect(deep.filter(entry => entry.updateFaults)).toHaveLength(deep.length > 0 ? 1 : 0)
			}
		}

		// Where the OS's main format is not in the run, its first deep chain P takes them.
		expect(faults({ ...dispatch, signed: true, depth: "deep", formats: "win-arm64-nsis,linux-arm64-AppImage" })).toEqual([
			"win-arm64-nsis deep",
			"linux-arm64-AppImage deep"
		])
		// The offline spike's chain P on each OS; none without an N-1 -> N.
		expect(faults({ ...dispatch, signed: true, spike: "offline" })).toEqual([
			"win-x64-nsis deep",
			"mac-arm64-dmg deep",
			"linux-x64-deb deep"
		])
		expect(faults({ ...dispatch, scenarios: "legacy" })).toEqual([])
		expect(faults({ ...dispatch, signed: true, scenarios: "update-flow" })).toEqual([])
	})
})

describe("disposable-machine guard", () => {
	it("runs on GitHub Actions, and elsewhere only on a marked machine without Filen", () => {
		expect(refusal({ githubActions: true, disposable: false, existing: ["/x"] })).toBeNull()
		expect(refusal({ githubActions: false, disposable: false, existing: [] })).toMatch(/outside GitHub Actions/)
		expect(refusal({ githubActions: false, disposable: true, existing: ["/Users/me/Library/Application Support/@filen"] })).toMatch(
			/has Filen data/
		)
		expect(refusal({ githubActions: false, disposable: true, existing: [] })).toBeNull()
	})
})

import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { releaseArtifactNames } from "../../scripts/releaseArtifacts.ts"

// What the e2e workflows may never do with the accounts: print them. GitHub prints a step's environment and a job's
// outputs with the step, so the sealed sessions travel as files only (cache and artifact), and the credentials and the
// sealing key only as secrets (which GitHub masks).
const workflow = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../.github/workflows/${name}`, import.meta.url)), "utf8")

describe("desktop e2e workflow secrets", () => {
	const text = workflow("desktop-e2e.yml")

	it("never puts the sealed session in an environment variable or a job output", () => {
		expect(text).not.toMatch(/FILEN_DESKTOP_E2E_SESSION\s*:/)
		expect(text).not.toMatch(/steps\.login\.outputs/)
		// The session job's one output: whether 3.0.47's signed-in chain was dropped for the account's auth version.
		expect([...new Set([...text.matchAll(/needs\.session\.outputs\.([\w-]+)/g)].map(match => match[1]))]).toEqual(["older"])
		expect(text).toContain("    outputs:\n      older: ${{ steps.pins.outputs.older }}\n")
		expect(text.match(/FILEN_DESKTOP_E2E_SESSION_DIR: \$\{\{ runner\.temp \}\}\/e2e-session\n/g)?.length).toBeGreaterThan(1)
		// The session job's step outputs: whether each slot minted, which gates saving it to the cache; nothing else.
		expect(
			[...new Set([...text.matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g)].map(match => `${match[1] ?? ""}.${match[2] ?? ""}`))]
				// The candidate's are the ids of the release run's artifacts; the Cloud Files helper action's, its directory.
				.filter(output => !output.startsWith("plan.") && output !== "candidate.artifacts" && output !== "helper.dir")
				.sort()
		).toEqual(["pins.older", "quota.minted", "test.minted"])
	})

	it("takes the accounts' emails and passwords and the sealing key from secrets only", () => {
		const assignments = [...text.matchAll(/FILEN_DESKTOP_E2E_TEST_(EMAIL|PASSWORD):\s*(.+)/g)].map(match => match[2]?.trim())

		expect(assignments.length).toBeGreaterThan(0)
		expect(
			assignments.every(value =>
				/^\$\{\{ (matrix\.spike == 's7' && )?secrets\.FILEN_DESKTOP_E2E_TEST_(EMAIL|PASSWORD)( \|\| '')? \}\}$/.test(value ?? "")
			)
		).toBe(true)

		for (const name of ["FILEN_DESKTOP_E2E_QUOTA_EMAIL", "FILEN_DESKTOP_E2E_QUOTA_PASSWORD", "FILEN_DESKTOP_E2E_SESSION_KEY"]) {
			const values = [...text.matchAll(new RegExp(`^\\s+${name}:\\s*(.+)$`, "gm"))].map(match => match[1]?.trim())

			expect(values.length).toBeGreaterThan(0)
			expect(values.every(value => value === `\${{ secrets.${name} }}`)).toBe(true)
		}
	})

	it("restores each slot's cached session and saves it only when that slot minted, under the run attempt's own key", () => {
		for (const slot of ["test", "quota"]) {
			const key = `key: desktop-e2e-session-v1-${slot}-\${{ github.run_id }}-\${{ github.run_attempt }}`

			expect(text).toContain(`restore-keys: desktop-e2e-session-v1-${slot}-\n`)
			expect(text).toContain(`run: node scripts/ci/e2eCloud.ts session --slot ${slot}\n`)
			expect(text).toMatch(
				new RegExp(
					`if: steps\\.${slot}\\.outputs\\.minted == 'true'\\n\\s+uses: actions/cache/save@[0-9a-f]{40} # v4\\n[\\s\\S]{0,120}${key.replace(/[$.{}|]/g, "\\$&")}`
				)
			)
			expect(text.split(key).length - 1).toBe(2)
		}
	})

	it("tells each deep chain how it signs in, and lets a custom run ask for real sign-ins", () => {
		expect(text).toContain("E2E_SIGN_IN: ${{ matrix.signInPrevious }}")
		expect(text).toContain("E2E_SIGN_IN: ${{ matrix.signInLegacy }}")
		expect(text).toContain("SIGNIN: ${{ inputs.signin }}")
		expect(text).toContain("MAX_OTHER_RUNS: 5")
		expect(text).not.toMatch(/at most 1[17]\b/)
		expect(text).toContain("per IP")
	})

	it("runs 3.0.47 -> N at install depth and deep, checks the account's auth version first and drops only its chain", () => {
		expect(text).toContain("pins: ${{ steps.plan.outputs.pins }}")
		expect(text).toMatch(
			/Check the test account against the old clients\n\s+id: pins\n\s+if: needs\.plan\.outputs\.pins != ''[\s\S]{0,400}E2E_SIGN_IN_PINS: \$\{\{ needs\.plan\.outputs\.pins \}\}\n\s+run: node scripts\/ci\/e2eCloud\.ts pins\n/
		)
		// Before the quota slot and the hand-off's upload, after the test session is written.
		expect(text.indexOf("Check the test account against the old clients")).toBeGreaterThan(text.indexOf("Cache the new test session"))
		expect(text.indexOf("Check the test account against the old clients")).toBeLessThan(text.indexOf("Hand the sealed sessions on"))
		expect(text).toContain(
			"if: ${{ !cancelled() && matrix.older && (!matrix.deepOlder || needs.session.outputs.older == 'dropped') }}\n        timeout-minutes: 30\n        run: node scripts/ci/e2e.ts --scenario older ${{ env.TEST_ARGS }}"
		)
		// An account 3.0.47 cannot sign in to drops its signed-in chain only: the install-only update runs in its place.
		expect(text).toContain("if: ${{ !cancelled() && matrix.deepOlder && needs.session.outputs.older != 'dropped' }}")
		expect(text).toContain("E2E_SIGN_IN: ${{ matrix.signInOlder }}")
		expect(text).toContain("bash scripts/ci/deepSession.sh --scenario older --depth deep")
	})

	it("runs a scale reseed alone, and never fails the session job on the scale tree", () => {
		expect(text).toMatch(
			/name: Run a scale reseed alone\n\s+if: inputs\.scale_reseed && github\.workflow == 'Desktop E2E'\n[\s\S]{0,400}if \[ "\$\{active\}" -gt 0 \]; then[\s\S]{0,160}exit 1/
		)
		expect(text).toMatch(/name: The scale fixture tree\n\s+continue-on-error: true\n/)
	})

	it("keeps the sealed session for the run's re-run window and never deletes it, so a re-run test job finds it", () => {
		expect(text).toMatch(
			/name: desktop-e2e-session\n\s+path: \$\{\{ runner\.temp \}\}\/e2e-session\n\s+if-no-files-found: error\n\s+retention-days: \$\{\{ inputs\.candidate-from-run && 7 \|\| 3 \}\}\n\s+overwrite: true\n/
		)
		expect(text).not.toContain("Delete the sealed session")
		expect(text).not.toMatch(/actions\/artifacts\/\$\{id\}|--method DELETE/)
		// Nothing here writes to Actions: no job is granted more than reading.
		expect(text).not.toContain("actions: write")
	})
})

// "Re-run failed jobs" re-runs a test job days later: everything it (or a re-run build) downloads from its own run lives
// as long as the window, a release's (7 days, its signed artifacts' retention) or another run's (3).
describe("desktop e2e workflow re-runs", () => {
	const text = workflow("desktop-e2e.yml")
	const upload = (name: string) => {
		const start = text.indexOf(`          name: ${name}\n`)

		return start === -1
			? ""
			: text.slice(start, text.indexOf("\n      - name:", start) === -1 ? undefined : text.indexOf("\n      - name:", start))
	}

	it("uploads every artifact a job of the run downloads for the re-run window", () => {
		for (const name of ["desktop-e2e-session", "desktop-e2e-releases-worker", "web-dist", "cloud-files-arm64"]) {
			expect(upload(name), name).toContain("retention-days: ${{ inputs.candidate-from-run && 7 || 3 }}\n")
		}

		// N and N-1, split per entry (scripts/releaseArtifacts.ts).
		for (const kind of ["desktop", "e2e-prev"]) {
			expect(text).toMatch(
				new RegExp(
					`uses: \\./\\.github/actions/release-artifacts\\n\\s+with:\\n\\s+kind: ${kind}\\n\\s+os: \\$\\{\\{ matrix\\.os \\}\\}\\n\\s+dir: packages/filen-desktop/release${kind === "desktop" ? "" : "-prev"}\\n\\s+retention-days: \\$\\{\\{ inputs\\.candidate-from-run && 7 \\|\\| 3 \\}\\}\\n`
				)
			)
		}

		expect(text).not.toMatch(/name: (desktop|e2e-prev)-\$\{\{ matrix\.os \}\}\n/)
	})
})

// Each test job runs what its plan entry names (scripts/ci/e2ePlan.ts): the update faults where `updateFaults` says, and
// N-1 only where a step installs it.
describe("desktop e2e workflow test jobs", () => {
	const text = workflow("desktop-e2e.yml")
	const step = (name: string) => {
		const start = text.indexOf(`- name: ${name}\n`)

		return start === -1 ? "" : text.slice(start, text.indexOf("\n      - name:", start + 1))
	}

	it("tells N-1 -> N whether it runs the update faults, in the Fedora container too", () => {
		expect(text).toContain("      E2E_UPDATE_FAULTS: ${{ matrix.updateFaults && '1' || '0' }}\n")
		expect(text.indexOf("E2E_UPDATE_FAULTS: ${{")).toBeGreaterThan(text.indexOf("\n  test:\n"))
		expect(text.indexOf("E2E_UPDATE_FAULTS: ${{")).toBeLessThan(text.indexOf("\n    steps:\n", text.indexOf("\n  test:\n")))
		expect(step("N-1 -> N (Fedora container)")).toContain(" -e E2E_UPDATE_FAULTS\n")
	})

	it("downloads N-1 only for a job that installs it", () => {
		expect(step("Download N-1")).toContain("if: matrix.previous || matrix.deepPrevious || matrix.updateKill || matrix.updateFlow\n")
	})
})

// A release's signed artifacts tested by main's harness without a rebuild (input candidate-run-id), and the record a
// green run of the release's whole plan leaves for release-desktop.yml's publish.
describe("desktop e2e workflow candidate runs", () => {
	const text = workflow("desktop-e2e.yml")
	const job = (name: string) => {
		const jobs = text.slice(text.indexOf("\njobs:\n"))
		const start = jobs.search(new RegExp(`^ {2}${name}:$`, "m"))
		const rest = jobs.slice(start + 1)
		const next = rest.search(/^ {2}[\w-]+:$/m)

		return start === -1 ? "" : next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next)
	}
	const step = (name: string) => {
		const start = text.indexOf(`- name: ${name}\n`)

		return start === -1 ? "" : text.slice(start, text.indexOf("\n      - name:", start + 1))
	}

	it("takes a release run's id by hand only", () => {
		expect(text).toMatch(/ {6}candidate-run-id:\n {8}description: .+\n {8}type: string\n {8}default: ''\n/)
		expect(text.indexOf("      candidate-run-id:")).toBeGreaterThan(text.indexOf("  workflow_dispatch:"))
	})

	it("plans N at the release's version and records the release run's artifact ids before any test", () => {
		const resolve = step("Take the candidate's version and artifacts")

		expect(resolve).toContain("id: candidate")
		expect(resolve).toContain("if: inputs.candidate-run-id != ''")
		expect(resolve).toContain("CANDIDATE: ${{ inputs.candidate-run-id }}")
		expect(resolve).toContain('[[ "${CANDIDATE}" =~ ^[0-9]+$ ]]')
		expect(resolve).toContain('"${path}" != .github/workflows/release-desktop.yml')
		expect(resolve).toContain('"${event}" != push')
		expect(resolve).toContain("^filen-desktop@([0-9]+\\.[0-9]+\\.[0-9]+)$")
		expect(resolve).toContain('bash scripts/candidateArtifacts.sh "${CANDIDATE}"')
		expect(text.indexOf("- name: Take the candidate's version and artifacts")).toBeLessThan(text.indexOf("- name: Plan\n"))
		expect(job("plan")).toContain("      candidate: ${{ steps.candidate.outputs.artifacts || '{}' }}\n")
	})

	it("builds nothing for a candidate run", () => {
		for (const name of ["web", "cloud-files-arm64", "build"]) {
			expect(/^ {4}if: \$\{\{ (.+) \}\}$/m.exec(job(name))?.[1], name).toContain("!inputs.candidate-run-id")
		}

		expect(job("test")).toContain(
			"if: ${{ !cancelled() && inputs.stage != 'prepare' && (needs.build.result == 'success' || ((inputs.candidate-run-id != '' || inputs.stage == 'test') && needs.build.result == 'skipped')) &&"
		)
	})

	it("downloads only its entry's N and N-1, by the recorded ids from the release run, reading that run's artifacts only", () => {
		for (const [name, artifact] of [
			["Download N", "desktop"],
			["Download N-1", "e2e-prev"]
		] as const) {
			const download = step(name)

			// The OS's rest and the entry's own (scripts/releaseArtifacts.ts), whichever of the two the kind has.
			expect(download, name).toContain(
				`pattern: \${{ !inputs.candidate-run-id && format('${artifact}-{{{0},{0}-{1}-{2}}}', matrix.os, matrix.arch, matrix.format) || '' }}`
			)
			expect(download, name).toContain(
				`artifact-ids: \${{ inputs.candidate-run-id && format('{0},{1}', fromJSON(needs.plan.outputs.candidate)[format('${artifact}-{0}', matrix.os)].id, fromJSON(needs.plan.outputs.candidate)[format('${artifact}-{0}-{1}-{2}', matrix.os, matrix.arch, matrix.format)].id) || '' }}`
			)
			expect(download, name).toContain("merge-multiple: true")
			expect(download, name).not.toMatch(/^ +name: /m)
			expect(download, name).toContain("run-id: ${{ inputs.candidate-run-id || github.run_id }}")
			expect(download, name).toContain("github-token: ${{ inputs.candidate-run-id && github.token || '' }}")
		}

		expect(job("test")).toContain("    permissions:\n      contents: read\n      actions: read\n")
	})

	it("records what a green run of the release's whole plan tested, for the release's publish", () => {
		const verdict = job("verdict")

		expect(verdict).toContain("needs: [plan, test]")

		for (const condition of [
			"inputs.candidate-run-id != ''",
			"needs.test.result == 'success'",
			"inputs.profile == 'release'",
			"inputs.signed",
			"inputs.platforms == 'windows,mac,linux'",
			"inputs.legacy",
			"inputs.scenarios == 'previous,legacy'",
			"inputs.formats == ''",
			"inputs.depth == 'auto'",
			"inputs.spike == 'none'",
			"inputs.signin == 'auto'",
			"inputs.names_check",
			"!inputs.scale_reseed"
		]) {
			expect(verdict, condition).toContain(condition)
		}

		expect(verdict).toContain("ARTIFACTS: ${{ needs.plan.outputs.candidate }}")
		expect(verdict).toContain("name: desktop-e2e-candidate-${{ inputs.candidate-run-id }}")
		expect(verdict).not.toContain("secrets.")
	})
})

// The record both workflows compare: the newest unexpired artifact of each name with its id and digest.
describe("candidateArtifacts.sh", () => {
	const script = fileURLToPath(new URL("../../scripts/candidateArtifacts.sh", import.meta.url))
	const run = (artifacts: object[]) => {
		const bin = mkdtempSync(path.join(os.tmpdir(), "candidate-"))

		writeFileSync(path.join(bin, "artifacts.json"), artifacts.map(artifact => JSON.stringify(artifact)).join("\n"))
		writeFileSync(path.join(bin, "gh"), `#!/bin/sh\ncat "${path.join(bin, "artifacts.json")}"\n`, { mode: 0o755 })

		return spawnSync("bash", [script, "42"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, GITHUB_REPOSITORY: "o/r" }
		})
	}
	const names = releaseArtifactNames()
	const artifact = (name: string, id: number, extra: object = {}) => ({
		name,
		id,
		digest: `sha256:${String(id)}`,
		expired: false,
		created_at: `2026-12-0${String(id % 10)}T00:00:00Z`,
		...extra
	})

	it.runIf(process.platform !== "win32")("prints the newest of each name, sorted, and nothing else", () => {
		const result = run([
			...names.map((name, index) => artifact(name, index + 1)),
			artifact("desktop-mac", 9),
			artifact("desktop-linux", 7, { expired: true }),
			artifact("desktop-e2e-session", 8)
		])

		expect(result.status, result.stderr).toBe(0)

		const held = JSON.parse(result.stdout) as Record<string, { id: number; digest: string }>

		expect(result.stdout).toBe(`${JSON.stringify(held)}\n`)
		expect(Object.keys(held)).toEqual(names)
		expect(held["desktop-mac"]).toEqual({ digest: "sha256:9", id: 9 })
		expect(held["desktop-linux"]).toEqual({ digest: "sha256:1", id: 1 })
		expect(held["e2e-prev-windows"]?.id).toBe(names.indexOf("e2e-prev-windows") + 1)
	})

	it.runIf(process.platform !== "win32")("fails when one is missing or expired", () => {
		const result = run(names.map((name, index) => artifact(name, index + 1, name === "e2e-prev-mac-x64-dmg" ? { expired: true } : {})))

		expect(result.status).not.toBe(0)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("e2e-prev-mac-x64-dmg")
	})
})

describe("desktop e2e workflow chain K", () => {
	const text = workflow("desktop-e2e.yml")
	const step = (name: string) => {
		const start = text.indexOf(`- name: ${name}\n`)

		return start === -1 ? "" : text.slice(start, text.indexOf("\n      - name:", start + 1))
	}

	it("runs chain K after chain L's steps with no secret and no session", () => {
		const chain = step("Keyring chain K, no sign-in")

		expect(chain).toContain("if: ${{ !cancelled() && matrix.keyring }}")
		expect(chain).toContain("run: node scripts/ci/e2e.ts --scenario keyring ${{ env.TEST_ARGS }} --artifacts e2e-artifacts")
		expect(chain).not.toMatch(/secrets\.|E2E_SIGN_IN|SESSION/)
		// A budget below the step's timeout, so an overrun keeps its evidence; the job's timeout (the plan's) counts it.
		expect(chain).toContain("timeout-minutes: 45")
		expect(chain).toContain("E2E_CHAIN_BUDGET_MINUTES: 40")
		expect(text.indexOf("- name: Keyring chain K, no sign-in")).toBeGreaterThan(text.indexOf("- name: 3.0.55 -> N, signed in"))
		expect(step("Prepare the keyring chain")).toContain("dbus-bin")
		// A keyring-only entry is deep (the harness) without a session to download.
		expect(text).toContain(
			"- name: Download the sealed session\n        if: matrix.deepPrevious || matrix.deepLegacy || matrix.deepOlder || matrix.dragout || matrix.openinapp || matrix.macroframe\n"
		)
		expect(text).not.toContain("if: matrix.deep\n")
	})

	it("runs chain D seeded in the deep desktop session, with the session but never a form sign-in", () => {
		const chain = step("Drag-out chain D, seeded")

		expect(chain).toContain("if: ${{ !cancelled() && matrix.dragout }}")
		expect(chain).toContain("E2E_SIGN_IN: seeded")
		expect(chain).not.toContain("E2E_STAGGER_SECONDS")
		expect(chain).toContain(
			"run: bash scripts/ci/deepSession.sh --scenario dragout --depth deep ${{ env.TEST_ARGS }} --artifacts e2e-artifacts"
		)
		// The budget and its watchdog's bounds end before the deadline (deepSession.sh), which ends before the timeout.
		expect(chain).toContain("timeout-minutes: 45")
		expect(chain).toContain("E2E_CHAIN_BUDGET_MINUTES: 38")
		expect(chain).toContain("E2E_STEP_DEADLINE_MINUTES: 43")
		expect(step("Prepare the Linux desktop")).toContain("DRAG_PACKAGES: ${{ matrix.dragout && 'thunar' || '' }}")
		expect(text.match(/description: Comma-separated subset of [a-z,-]*\bdragout\b/g)).toHaveLength(2)
	})

	it("runs chain O seeded in the deep desktop session, with the session but never a form sign-in", () => {
		const chain = step("Open-in-app chain O, seeded")

		expect(chain).toContain("if: ${{ !cancelled() && matrix.openinapp }}")
		expect(chain).toContain("E2E_SIGN_IN: seeded")
		expect(chain).not.toContain("E2E_STAGGER_SECONDS")
		expect(chain).toContain(
			"run: bash scripts/ci/deepSession.sh --scenario openinapp --depth deep ${{ env.TEST_ARGS }} --artifacts e2e-artifacts"
		)
		expect(chain).toContain("timeout-minutes: 45")
		expect(chain).toContain("E2E_CHAIN_BUDGET_MINUTES: 38")
		expect(chain).toContain("E2E_STEP_DEADLINE_MINUTES: 43")
		expect(text.match(/description: Comma-separated subset of [a-z,-]*\bopeninapp\b/g)).toHaveLength(2)
	})

	it("runs chain M seeded in the deep desktop session, with the session but never a form sign-in", () => {
		const chain = step("Macro sandbox chain M, seeded")

		expect(chain).toContain("if: ${{ !cancelled() && matrix.macroframe }}")
		expect(chain).toContain("E2E_SIGN_IN: seeded")
		expect(chain).not.toContain("E2E_STAGGER_SECONDS")
		expect(chain).toContain(
			"run: bash scripts/ci/deepSession.sh --scenario macroframe --depth deep ${{ env.TEST_ARGS }} --artifacts e2e-artifacts"
		)
		// The budget and its watchdog's bounds (one and two minutes) end before the deadline, which ends before the timeout.
		expect(chain).toContain("timeout-minutes: 30")
		expect(chain).toContain("E2E_CHAIN_BUDGET_MINUTES: 24")
		expect(chain).toContain("E2E_STEP_DEADLINE_MINUTES: 28")
		expect(text.match(/description: Comma-separated subset of [a-z,-]*\bmacroframe\b/g)).toHaveLength(2)
	})

	it("offers the keyring-mac spike and the keyring scenario by hand", () => {
		expect(text).toContain("          - keyring-mac\n")
		expect(text.match(/description: Comma-separated subset of [a-z,-]*\bkeyring\b/g)).toHaveLength(2)
	})
})

// The deep chains' desktop session (scripts/ci/deepSession.sh): Linux's keyring is proven before the chain starts.
describe("the deep chains' desktop session", () => {
	const file = fileURLToPath(new URL("../../scripts/ci/deepSession.sh", import.meta.url))
	const text = readFileSync(file, "utf8")
	const inner = /bash -ec '\n([\s\S]*)\n' e2e "\$@"\n$/.exec(text)?.[1] ?? ""

	it.runIf(process.platform !== "win32")("parses, the D-Bus session's script too", () => {
		expect(inner).not.toBe("")
		expect(spawnSync("bash", ["-n", file]).status).toBe(0)
		expect(spawnSync("bash", ["-n"], { input: inner }).status).toBe(0)
	})

	it("starts gnome-keyring on directories of its own, keeping its output, and never hands its password on", () => {
		expect(inner).toContain(
			'XDG_DATA_HOME="${KEYRING_HOME}/data" XDG_RUNTIME_DIR="${KEYRING_HOME}/run" \\\n\t\t\tgnome-keyring-daemon --foreground --unlock --components=secrets >> "${KEYRING_LOG}" 2>&1 &'
		)
		expect(inner.indexOf("unset KEYRING_PASSWORD")).toBeLessThan(inner.indexOf("exec node scripts/ci/e2e.ts"))
		expect(inner).not.toMatch(/export XDG_(DATA_HOME|RUNTIME_DIR)/)
	})

	it("fails before the chain unless the login collection is unlocked, the default, and stores without a prompt", () => {
		const start = inner.indexOf("exec node scripts/ci/e2e.ts")

		for (const step of [
			'*"boolean false"*) ;;',
			"org.freedesktop.Secret.Service.SetAlias string:default",
			"secret-tool store",
			'secret-tool lookup filen-e2e keyring-probe)" = "${probe}" ]'
		]) {
			expect(inner.indexOf(step)).toBeGreaterThan(-1)
			expect(inner.indexOf(step)).toBeLessThan(start)
		}
	})
})

// A release builds N-1 (stage prepare) alongside N and tests (stage test) once both are built; a scheduled or
// dispatched run does both in one call.
describe("desktop e2e workflow stages", () => {
	const text = workflow("desktop-e2e.yml")
	const release = workflow("release-desktop.yml")
	const job = (source: string, name: string) => {
		const jobs = source.slice(source.indexOf("\njobs:\n"))
		const start = jobs.search(new RegExp(`^ {2}${name}:$`, "m"))
		const rest = jobs.slice(start + 1)
		const next = rest.search(/^ {2}[\w-]+:$/m)

		return start === -1 ? "" : next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next)
	}
	const condition = (name: string) => /^ {4}if: (.+)$/m.exec(job(text, name))?.[1] ?? ""

	it("takes the stage from a caller only, both by default", () => {
		expect(text).toMatch(/ {6}stage:\n {8}description: .+\n {8}type: string\n {8}default: ''\n/)
		expect(text.indexOf("      stage:")).toBeLessThan(text.indexOf("  workflow_dispatch:"))
	})

	it("builds N-1 in stage prepare only, and tests in stage test only", () => {
		expect(condition("build")).toContain("inputs.stage != 'test'")

		for (const name of ["session", "releases-worker", "test"]) {
			expect(condition(name), name).toContain("inputs.stage != 'prepare'")
		}

		// The sweep and the verdict follow the session and the tests.
		expect(condition("sweep")).toContain("needs.session.result == 'success'")
		expect(job(text, "verdict")).toContain("needs: [plan, test]")
	})

	it("runs a release's prepare stage in a group of its own run, never behind another release's tests", () => {
		expect(text).toContain(
			"group: desktop-e2e-${{ github.workflow != 'Desktop E2E' && (inputs.stage == 'prepare' && format('release-prepare-{0}', github.run_id) || 'release') || github.event_name == 'schedule' && 'nightly' || format('dispatch-{0}', github.run_id) }}"
		)
	})

	it("starts the release's N-1 builds with its N builds, and its tests once both are done", () => {
		const prepare = job(release, "e2e-prev")
		const tests = job(release, "e2e")

		expect(prepare).toContain("    needs: [web, cloud-files-arm64]\n")
		expect(tests).toContain("    needs: [mac, windows, linux, e2e-prev]\n")

		for (const [stage, body] of [
			["prepare", prepare],
			["test", tests]
		] as const) {
			expect(body, stage).toContain("    uses: ./.github/workflows/desktop-e2e.yml\n")
			expect(body, stage).toContain(
				`    with:\n      candidate-from-run: true\n      signed: true\n      profile: release\n      stage: ${stage}\n    secrets: inherit\n`
			)
			expect(body, stage).toMatch(/ {4}permissions:\n {6}contents: read\n {6}actions: read\n/)
		}
	})
})

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { plan, type PlanInput } from "../../scripts/ci/e2ePlan.ts"
import {
	ARTIFACT_ENTRIES,
	ARTIFACT_OSES,
	expectedArtifacts,
	releaseArtifactNames,
	splitArtifacts,
	UPLOAD_SLOTS
} from "../../scripts/releaseArtifacts.ts"

const script = fileURLToPath(new URL("../../scripts/releaseArtifacts.ts", import.meta.url))
const action = readFileSync(fileURLToPath(new URL("../../../../.github/actions/release-artifacts/action.yml", import.meta.url)), "utf8")

// What each build writes at the top of its output directory, besides what is never uploaded.
const BUILT = {
	mac: [
		"Filen_mac_x64.dmg",
		"Filen_mac_x64.dmg.blockmap",
		"Filen_mac_x64.zip",
		"Filen_mac_x64.zip.blockmap",
		"Filen_mac_arm64.dmg",
		"Filen_mac_arm64.dmg.blockmap",
		"Filen_mac_arm64.zip",
		"Filen_mac_arm64.zip.blockmap",
		"latest-mac.yml",
		"builder-debug.yml"
	],
	windows: [
		"Filen_win.exe",
		"Filen_win.exe.blockmap",
		"Filen_win_x64.exe",
		"Filen_win_x64.exe.blockmap",
		"Filen_win_arm64.exe",
		"Filen_win_arm64.exe.blockmap",
		"Filen_win_x64.zip",
		"Filen_win_arm64.zip",
		"latest.yml",
		"builder-effective-config.yaml"
	],
	linux: [
		"Filen_linux_amd64.deb",
		"Filen_linux_arm64.deb",
		"Filen_linux_x86_64.rpm",
		"Filen_linux_aarch64.rpm",
		"Filen_linux_x86_64.AppImage",
		"Filen_linux_arm64.AppImage",
		"Filen_linux_x64.zip",
		"Filen_linux_arm64.zip",
		"latest-linux.yml",
		"latest-linux-arm64.yml"
	]
} as const

describe("release artifacts", () => {
	it("puts each entry's installer and update files in its own artifact and the rest in the OS's", () => {
		expect(Object.fromEntries(splitArtifacts("desktop", "mac", BUILT.mac))).toEqual({
			"desktop-mac": ["latest-mac.yml"],
			"desktop-mac-x64-dmg": ["Filen_mac_x64.dmg", "Filen_mac_x64.dmg.blockmap", "Filen_mac_x64.zip", "Filen_mac_x64.zip.blockmap"],
			"desktop-mac-arm64-dmg": [
				"Filen_mac_arm64.dmg",
				"Filen_mac_arm64.dmg.blockmap",
				"Filen_mac_arm64.zip",
				"Filen_mac_arm64.zip.blockmap"
			]
		})
		expect(Object.fromEntries(splitArtifacts("desktop", "windows", BUILT.windows))).toEqual({
			"desktop-windows": ["Filen_win.exe", "Filen_win.exe.blockmap", "Filen_win_arm64.zip", "Filen_win_x64.zip", "latest.yml"],
			"desktop-windows-x64-nsis": ["Filen_win_x64.exe", "Filen_win_x64.exe.blockmap"],
			"desktop-windows-arm64-nsis": ["Filen_win_arm64.exe", "Filen_win_arm64.exe.blockmap"]
		})
		expect(Object.fromEntries(splitArtifacts("desktop", "linux", BUILT.linux))).toEqual({
			"desktop-linux": ["Filen_linux_arm64.zip", "Filen_linux_x64.zip", "latest-linux-arm64.yml", "latest-linux.yml"],
			"desktop-linux-x64-deb": ["Filen_linux_amd64.deb"],
			"desktop-linux-x64-rpm": ["Filen_linux_x86_64.rpm"],
			"desktop-linux-x64-AppImage": ["Filen_linux_x86_64.AppImage"],
			"desktop-linux-arm64-deb": ["Filen_linux_arm64.deb"],
			"desktop-linux-arm64-rpm": ["Filen_linux_aarch64.rpm"],
			"desktop-linux-arm64-AppImage": ["Filen_linux_arm64.AppImage"]
		})
	})

	it("uploads N-1's installers only, Windows' universal one as one artifact", () => {
		expect(
			Object.fromEntries(splitArtifacts("e2e-prev", "windows", ["Filen_win.exe", "Filen_win.exe.blockmap", "latest.yml"]))
		).toEqual({
			"e2e-prev-windows": ["Filen_win.exe"]
		})
		expect([...splitArtifacts("e2e-prev", "mac", BUILT.mac).keys()]).toEqual(["e2e-prev-mac-x64-dmg", "e2e-prev-mac-arm64-dmg"])
		expect([...splitArtifacts("e2e-prev", "linux", BUILT.linux).values()].flat()).not.toContain("latest-linux.yml")
	})

	it("loses no uploaded file and puts none in two artifacts", () => {
		for (const os of ARTIFACT_OSES) {
			const placed = [...splitArtifacts("desktop", os, BUILT[os]).values()].flat()

			expect(new Set(placed).size).toBe(placed.length)
			expect(placed.sort()).toEqual(BUILT[os].filter(file => !file.startsWith("builder-")).sort())
		}
	})

	it("refuses a build missing an entry's files, or with a file no artifact of its kind takes", () => {
		expect(() =>
			splitArtifacts(
				"desktop",
				"mac",
				BUILT.mac.filter(file => !file.startsWith("Filen_mac_x64"))
			)
		).toThrow("desktop-mac-x64-dmg")
		expect(() => splitArtifacts("e2e-prev", "windows", ["Filen_win.exe", "Filen_win_x64.exe"])).toThrow("e2e-prev-windows-x64-nsis")
	})

	it("names one artifact per e2e entry, as the release's plan has them", () => {
		const release: PlanInput = {
			platforms: "windows,mac,linux",
			profile: "release",
			eventName: "push",
			signed: true,
			scenarios: "previous,legacy",
			legacy: true,
			formats: "",
			depth: "",
			spike: "none",
			signin: "",
			day: 0
		}
		const planned = new Set(plan(release).tests.map(entry => `${entry.os}-${entry.arch}-${entry.format}`))

		expect([...planned].sort()).toEqual(ARTIFACT_OSES.flatMap(os => ARTIFACT_ENTRIES[os].map(entry => `${os}-${entry}`)).sort())
		expect(releaseArtifactNames()).toHaveLength(22)
		expect(releaseArtifactNames()).toEqual([...releaseArtifactNames()].sort())
	})

	it("fits every split in the upload action's slots", () => {
		const most = Math.max(
			...ARTIFACT_OSES.flatMap(os => [expectedArtifacts("desktop", os).length, expectedArtifacts("e2e-prev", os).length])
		)

		expect(most).toBe(UPLOAD_SLOTS)

		for (let slot = 0; slot < UPLOAD_SLOTS; slot++) {
			expect(action).toContain(
				`      if: fromJSON(steps.split.outputs.count) > ${String(slot)}\n      uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f # v6\n      with:\n        name: \${{ fromJSON(steps.split.outputs.names)[${String(slot)}] }}\n        path: \${{ runner.temp }}/release-artifacts/\${{ inputs.kind }}/\${{ fromJSON(steps.split.outputs.names)[${String(slot)}] }}\n        if-no-files-found: error\n        retention-days: \${{ inputs.retention-days }}\n        compression-level: 0\n`
			)
		}

		expect(action.match(/uses: actions\/upload-artifact@/g)).toHaveLength(UPLOAD_SLOTS)
		expect(action).toContain(
			'run: node packages/filen-desktop/scripts/releaseArtifacts.ts split "${KIND}" "${OS}" "${DIR}" "${RUNNER_TEMP}/release-artifacts/${KIND}"'
		)
	})

	it.runIf(process.platform !== "win32")("links each artifact's files into a directory of its own and outputs the names", () => {
		const work = mkdtempSync(path.join(os.tmpdir(), "release-artifacts-"))
		const dir = path.join(work, "release")
		const out = path.join(work, "out")
		const outputs = path.join(work, "outputs")

		mkdirSync(dir)

		for (const file of BUILT.windows) {
			writeFileSync(path.join(dir, file), file)
		}

		mkdirSync(path.join(dir, "win-unpacked"))
		writeFileSync(outputs, "")

		const result = spawnSync(process.execPath, [script, "split", "desktop", "windows", dir, out], {
			encoding: "utf8",
			env: { ...process.env, GITHUB_OUTPUT: outputs }
		})

		expect(result.status, result.stderr).toBe(0)
		expect(readdirSync(out).sort()).toEqual(["desktop-windows", "desktop-windows-arm64-nsis", "desktop-windows-x64-nsis"])
		expect(readFileSync(path.join(out, "desktop-windows-x64-nsis", "Filen_win_x64.exe"), "utf8")).toBe("Filen_win_x64.exe")
		expect(readFileSync(outputs, "utf8")).toBe(
			'names=["desktop-windows","desktop-windows-x64-nsis","desktop-windows-arm64-nsis"]\ncount=3\n'
		)
	})
})

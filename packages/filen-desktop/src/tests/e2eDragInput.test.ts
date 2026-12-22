import { describe, expect, it } from "vitest"
import {
	dropPoint,
	durationMs,
	encodeSteps,
	FRAME_MS,
	gesture,
	macCovers,
	promptPids,
	sideBySide,
	toScreen,
	wslPriors,
	wslQuietScript,
	wslRestoreScript,
	xdotoolArgs
} from "../../scripts/ci/e2e/dragInput.ts"
import { awaitDragEnd, mainDragTimeline } from "../../scripts/ci/e2e/chains/dragOut.ts"

// Chain D's real input (scripts/ci/e2e/dragInput.ts): the gestures every OS helper replays, and where the windows go.
describe("drag gestures", () => {
	it("glides one whole-pixel move a frame and ends on the target", () => {
		const moves = gesture({ x: 0, y: 0 })
			.glide({ x: 100, y: 50 }, 80)
			.primitives()
			.filter(primitive => primitive.op === "move")

		expect(moves).toHaveLength(5)
		expect(moves.at(-1)).toEqual({ op: "move", at: { x: 100, y: 50 } })
		expect(moves.every(move => Number.isInteger(move.at.x) && Number.isInteger(move.at.y))).toBe(true)
	})

	it("holds with a jitter of one pixel and comes back where it was", () => {
		const held = gesture({ x: 10, y: 20 }).hold(FRAME_MS * 4)
		const moves = held.primitives().filter(primitive => primitive.op === "move")

		expect(moves.map(move => move.at.x)).toEqual([11, 10, 11, 10, 10])
		expect(held.point).toEqual({ x: 10, y: 20 })
		expect(durationMs(held.primitives())).toBe(FRAME_MS * 4)
	})

	it("encodes the steps the Windows and macOS helpers read", () => {
		const steps = gesture({ x: 1.4, y: 2.6 }).at({ x: 1.4, y: 2.6 }).press().wait(20).escape().release().wait(0).primitives()

		expect(encodeSteps(steps)).toBe("m 1 3;d;s 20;k esc;u")
	})

	it("says the button is still held from the last gesture, which X tracks itself", () => {
		const steps = gesture({ x: 5, y: 6 }).held().hold(FRAME_MS).release().primitives()

		expect(encodeSteps(steps)).toBe("h;m 6 6;s 16;m 5 6;u")
		expect(xdotoolArgs(steps)).toEqual(["mousemove", "6", "6", "sleep", "0.016", "mousemove", "5", "6", "mouseup", "1"])
	})

	it("chains the whole gesture into one xdotool command line", () => {
		const steps = gesture({ x: 5, y: 6 }).at({ x: 5, y: 6 }).press().wait(1500).escape().release().primitives()

		expect(xdotoolArgs(steps)).toEqual(["mousemove", "5", "6", "mousedown", "1", "sleep", "1.500", "key", "Escape", "mouseup", "1"])
	})

	it("maps a page point to the screen through the calibration", () => {
		expect(toScreen({ offset: { x: 10, y: 40 }, scale: 1.5 }, { x: 100, y: 20 })).toEqual({ x: 165, y: 90 })
	})
})

describe("drag window layout", () => {
	it("puts the app left and the file manager right, apart, within the insets", () => {
		const layout = sideBySide({ x: 0, y: 0, width: 1920, height: 1080 }, 800, { top: 0, bottom: 56 })

		expect(layout).not.toBeNull()

		const { app, target } = layout ?? { app: { x: 0, y: 0, width: 0, height: 0 }, target: { x: 0, y: 0, width: 0, height: 0 } }

		expect(app.width).toBeGreaterThanOrEqual(800)
		expect(target.x).toBeGreaterThan(app.x + app.width)
		expect(target.x + target.width).toBeLessThanOrEqual(1920)
		expect(app.y + app.height).toBeLessThanOrEqual(1080 - 56)

		const drop = dropPoint(target)

		expect(drop.x).toBeGreaterThan(target.x)
		expect(drop.x).toBeLessThan(target.x + target.width)
		expect(drop.y).toBeLessThan(target.y + target.height)
	})

	it("keeps the app at its minimum width and refuses a screen too narrow for both", () => {
		expect(sideBySide({ x: 0, y: 0, width: 1280, height: 1000 }, 800, { top: 0, bottom: 0 })?.app.width).toBe(800)
		expect(sideBySide({ x: 0, y: 0, width: 1024, height: 768 }, 800, { top: 0, bottom: 0 })).toBeNull()
	})
})

// macOS uncover (scripts/ci/e2e/dragDesktop.ts): what `dragInput covers` reads, and which processes it ends.
describe("macOS covers", () => {
	const read = (fields: object) => macCovers(JSON.stringify({ app: true, covers: [], prompts: [], ...fields }))

	it("ignores the Dock's and the menu bar's full-screen windows", () => {
		const covers = read({ covers: [{ pid: 682, owner: "Dock", layer: 20, bounds: "0,0 1920x1080" }] })

		expect(covers.covers).toEqual([])
		expect(promptPids(covers)).toEqual([])
	})

	it("ends sudo-prompt's applets first, then SecurityAgent over the app, each once", () => {
		const covers = read({
			covers: [
				{ pid: 900, owner: "SecurityAgent", layer: 1000, bounds: "382,155 260x310" },
				{ pid: 901, owner: "Finder", layer: 0, bounds: "1030,60 882x819" }
			],
			prompts: [
				{ pid: 700, name: "Filen Password Prompt" },
				{ pid: 701, name: "Filen Password Prompt" }
			]
		})

		expect(promptPids(covers)).toEqual([700, 701, 900])
	})

	it("names but never ends another app's window", () => {
		const covers = read({ covers: [{ pid: 901, owner: "Finder", layer: 0, bounds: "1030,60 882x819" }] })

		expect(covers.covers).toHaveLength(1)
		expect(promptPids(covers)).toEqual([])
	})
})

// windows-11-arm's WSL update prompt: wsl.exe pointed at a stub for the chain, put back as it was.
describe("the wsl.exe redirect", () => {
	it("sets the Debugger in both registry views, keeping a key that is there", () => {
		const script = wslQuietScript()

		expect(script).toContain("HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\wsl.exe")
		expect(script).toContain(
			"HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\wsl.exe"
		)
		expect(script.match(/Set-ItemProperty -Path \$k -Name Debugger -Value \$stub/g)).toHaveLength(2)
		expect(script).toContain("if (-not $e) { New-Item -Path $k | Out-Null }")
		expect(script).not.toContain("-Force")
	})

	it("reads what each view held and ignores anything else", () => {
		const priors = wslPriors("noise\r\nprior\tSOFTWARE\t0\t\r\nprior\tSOFTWARE\\WOW6432Node\t1\tC:\\x\\dbg.exe\r\nprior\tOTHER\t1\tz\n")

		expect(priors).toEqual([
			{ view: "SOFTWARE", existed: false, debugger: null },
			{ view: "SOFTWARE\\WOW6432Node", existed: true, debugger: "C:\\x\\dbg.exe" }
		])
	})

	it("removes only what it added and writes a prior Debugger back", () => {
		const script = wslRestoreScript([
			{ view: "SOFTWARE", existed: false, debugger: null },
			{ view: "SOFTWARE\\WOW6432Node", existed: true, debugger: null },
			{ view: "SOFTWARE", existed: true, debugger: "C:\\it's.exe" }
		]).split("\n")

		expect(script[0]).toMatch(/^Remove-Item -Path 'HKLM:\\SOFTWARE\\Microsoft\\.*wsl\.exe' -Recurse/)
		expect(script[1]).toMatch(/^Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\WOW6432Node\\.*wsl\.exe' -Name Debugger/)
		expect(script[2]).toMatch(/Set-ItemProperty .* -Name Debugger -Value 'C:\\it''s\.exe'$/)
	})
})

describe("drag-out: a release the OS drag missed", () => {
	// Answers the end once `after` releases were posted (null: never).
	const drag = (after: number | null) => {
		let releases = 1
		let polls = 0

		return {
			polls: () => polls,
			releases: () => releases,
			ended: () => {
				polls++

				return Promise.resolve(after !== null && releases >= after ? { outcome: "dropped" } : null)
			},
			releaseAgain: () => {
				releases++

				return Promise.resolve("")
			}
		}
	}

	it("posts no second release when the end came in time", async () => {
		const d = drag(1)

		expect(await awaitDragEnd({ timeoutMs: 200, retryAfterMs: 50, pollMs: 5, ...d })).toEqual({
			ended: { outcome: "dropped" },
			again: null
		})
		expect(d.releases()).toBe(1)
	})

	it("releases once more over the drop point when no end came, and takes the end that follows", async () => {
		const d = drag(2)

		expect(await awaitDragEnd({ timeoutMs: 200, retryAfterMs: 30, pollMs: 5, ...d })).toEqual({
			ended: { outcome: "dropped" },
			again: ""
		})
		expect(d.releases()).toBe(2)
	})

	it("still fails when the second release brings no end either", async () => {
		const d = drag(null)
		const started = Date.now()

		expect(await awaitDragEnd({ timeoutMs: 120, retryAfterMs: 30, pollMs: 5, ...d })).toEqual({ ended: null, again: "" })
		expect(d.releases()).toBe(2)
		expect(Date.now() - started).toBeGreaterThanOrEqual(110)
	})

	it("never releases again without a retry, or when the step had no drag to release", async () => {
		const once = drag(null)

		expect(await awaitDragEnd({ timeoutMs: 40, retryAfterMs: null, pollMs: 5, ...once })).toEqual({ ended: null, again: null })
		expect(once.releases()).toBe(1)
		expect(
			await awaitDragEnd({
				timeoutMs: 40,
				retryAfterMs: 10,
				pollMs: 5,
				ended: () => Promise.resolve(null),
				releaseAgain: () => Promise.resolve(null)
			})
		).toEqual({ ended: null, again: null })
	})

	it("places main's begin and end of the drag against the release", () => {
		const id = "6f1c-2a"
		const log = [
			"[2026-01-01T00:00:00.000Z] INFO dragOut: Finder drag other began at 900",
			`[2026-01-01T00:00:00.000Z] INFO dragOut: Finder drag ${id} began at 7700`,
			`[2026-01-01T00:00:00.000Z] INFO dragOut: Finder drag ${id} settled dropped at 16000`
		].join("\n")

		expect(mainDragTimeline(log, id, 10_000)).toBe("main: began 2.3 s before the release, settled dropped 6.0 s after the release")
		expect(mainDragTimeline(log.split("\n").slice(0, 2).join("\n"), id, 10_000)).toBe(
			"main: began 2.3 s before the release, not settled"
		)
		expect(mainDragTimeline("", id, 10_000)).toBe("main: no begin logged, not settled")
	})
})

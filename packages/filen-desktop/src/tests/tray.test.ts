import { existsSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import type { DesktopPlatform, DesktopSyncHostState } from "@filen/shared/desktop"
import type { NativeAggregate, NativeMountsStatus } from "../shared/nativeProtocol.ts"
import {
	attentionPair,
	attentionTransitions,
	INITIAL_TRAY_VIEW,
	mountsAggregate,
	nextTray,
	newlyFailedRoles,
	roleFailureMessage,
	trayIconFile,
	trayState,
	type TrayState,
	trayStatusLines,
	traySyncStatus,
	trayTooltip,
	trayUpdateLabel,
	type TrayInputs
} from "../main/tray.ts"

const RUNNING: DesktopSyncHostState = { state: "running" }

function status(roles: NativeMountsStatus["roles"], pending = 0): NativeMountsStatus {
	return { roles, uploads: { pending, errored: 0 } }
}

describe("tray", () => {
	it("attention wins over syncing", () => {
		expect(trayState("attention", "idle", RUNNING)).toBe("attention")
		expect(trayState("syncing", "idle", RUNNING)).toBe("syncing")
		expect(trayState("syncing", "idle", { state: "failed", reason: "crashLoop" })).toBe("attention")
		expect(trayState("syncing", "idle", { state: "restarting", retryAt: 1 })).toBe("idle")
		expect(trayState("attention", "idle", { state: "off" })).toBe("idle")
		expect(trayState("syncing", "attention", RUNNING)).toBe("attention")
	})

	it("uploading shows syncing", () => {
		const uploading = mountsAggregate(status([{ role: "drive", state: "running", error: null }], 3))

		expect(uploading).toBe("syncing")
		expect(trayState("idle", uploading, RUNNING)).toBe("syncing")
		expect(trayStatusLines("idle", uploading, RUNNING, "/Users/u/Filen", "running")).toEqual([
			"Sync up to date",
			"Uploading from the network drive…",
			"Network drive: mounted at /Users/u/Filen"
		])
		expect(mountsAggregate(null)).toBe("idle")
		expect(mountsAggregate({ roles: [], uploads: null })).toBe("idle")
	})

	it("role error shows attention", () => {
		const failed = status([
			{ role: "drive", state: "running", error: null },
			{ role: "webdav", state: "error", error: { code: "portInUse" } }
		])
		const aggregate = mountsAggregate(failed)

		expect(aggregate).toBe("attention")
		expect(trayState("syncing", aggregate, RUNNING)).toBe("attention")
		expect(trayTooltip(trayStatusLines("idle", aggregate, RUNNING, null, "running"))).toBe("Filen: Mounts need attention")
		// Sync's own attention stays first.
		expect(trayStatusLines("attention", aggregate, RUNNING, null, "running")).toEqual(["Sync needs attention", "Mounts need attention"])
		expect(newlyFailedRoles(null, failed)).toEqual(["webdav"])
		expect(newlyFailedRoles(failed, failed)).toEqual([])
		expect(roleFailureMessage(["webdav"])).toBe("The WebDAV server stopped. Open Filen to see why.")
		expect(roleFailureMessage(["drive", "s3"])).toBe("Mounts stopped. Open Filen to see why.")
	})

	it("notifies once per transition", () => {
		const aggregates: NativeAggregate[] = ["idle", "syncing", "attention", "attention", "syncing", "attention", "idle"]
		let previous: TrayState = "idle"
		let notified = 0

		for (const aggregate of aggregates) {
			const next = trayState(aggregate, "idle", RUNNING)

			if (attentionTransitions(previous, next)) {
				notified++
			}

			previous = next
		}

		expect(notified).toBe(2)
	})

	it("shows a status only while the host runs or failed", () => {
		expect(trayTooltip(trayStatusLines("idle", "idle", { state: "off" }, null, "running"))).toBe("Filen")
		expect(trayStatusLines("idle", "syncing", { state: "off" }, "/Users/u/Filen", "running")).toEqual([])
		expect(traySyncStatus("idle", RUNNING, "running")).toBe("Sync up to date")
		expect(trayTooltip(trayStatusLines("syncing", "idle", RUNNING, null, "running"))).toBe("Filen: Syncing…")
		expect(traySyncStatus("attention", { state: "failed", reason: "keychainLocked" }, "running")).toBe("Sync stopped")
	})

	it("every state has its icon on every platform", () => {
		const directory = path.join(import.meta.dirname, "..", "..", "build", "tray")

		for (const platform of ["darwin", "win32", "linux"] satisfies DesktopPlatform[]) {
			for (const state of ["idle", "syncing", "offline", "attention"] satisfies TrayState[]) {
				const file = trayIconFile(platform, state, false)

				expect(existsSync(path.join(directory, file)), file).toBe(true)

				if (platform === "darwin") {
					expect(file.endsWith("Template.png")).toBe(true)
					expect(existsSync(path.join(directory, file.replace(".png", "@2x.png")))).toBe(true)
				}
			}
		}
	})

	it("opens the pair that asked last", () => {
		expect(
			attentionPair(
				[
					{ pairId: "1", at: 1, kind: "conflict" },
					{ pairId: "2", at: 2, kind: "uploaded" }
				],
				null
			)
		).toBe("1")
		expect(attentionPair([{ pairId: "2", at: 2, kind: "passCompleted" }], "1")).toBe("1")
	})
})

describe("nextTray", () => {
	const quiet: TrayInputs = {
		syncAggregate: "idle",
		syncRunning: false,
		syncHeld: false,
		syncPairs: "running",
		host: RUNNING,
		mounts: { aggregate: "idle", mountPoint: null },
		mountsWanted: false,
		update: null
	}

	it("rebuilds only what changed", () => {
		const first = nextTray(INITIAL_TRAY_VIEW, quiet)

		expect(first).toMatchObject({ image: false, menu: true, notify: false })
		expect(first.view.lines).toEqual(trayStatusLines("idle", "idle", RUNNING, null, "running"))

		const same = nextTray(first.view, quiet)

		expect(same).toMatchObject({ image: false, menu: false, notify: false })
		expect(same.view.lines).toBe(first.view.lines)

		const syncing = nextTray(same.view, { ...quiet, syncAggregate: "syncing" })

		expect(syncing).toMatchObject({ image: true, menu: true, notify: false, view: { sync: "syncing", icon: "syncing" } })
	})

	it("rebuilds the menu when only the drive moves", () => {
		const mounted = nextTray(INITIAL_TRAY_VIEW, { ...quiet, mounts: { aggregate: "idle", mountPoint: "X:" } })
		const moved = nextTray(mounted.view, { ...quiet, mounts: { aggregate: "idle", mountPoint: "Y:" } })

		expect(moved).toMatchObject({ menu: true, view: { drive: "Y:" } })
	})

	it("notifies once per entry into attention and keeps the pair until it is over", () => {
		const syncing = nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncAggregate: "syncing" }).view
		const entered = nextTray({ ...syncing, attentionPair: "pair" }, { ...quiet, syncAggregate: "attention" })

		expect(entered).toMatchObject({ notify: true, image: true, view: { sync: "attention", attentionPair: "pair" } })

		const lasting = nextTray(entered.view, { ...quiet, syncHeld: true })

		expect(lasting).toMatchObject({ notify: false, view: { attentionPair: "pair" } })

		const over = nextTray(lasting.view, quiet)

		expect(over).toMatchObject({ notify: false, view: { sync: "idle", attentionPair: null } })
	})

	it("shows sync offline with its own icon and line, below attention", () => {
		expect(trayState("offline", "idle", RUNNING)).toBe("offline")
		expect(trayState("offline", "syncing", RUNNING)).toBe("offline")
		expect(trayState("offline", "attention", RUNNING)).toBe("attention")
		expect(trayState("offline", "idle", { state: "off" })).toBe("idle")
		expect(traySyncStatus("offline", RUNNING, "running")).toBe("Sync offline")
		expect(trayIconFile("darwin", "offline", false)).toBe("trayOfflineTemplate.png")
		expect(trayIconFile("win32", "offline", false)).toBe("tray-offline.ico")
		expect(trayIconFile("linux", "offline", false)).toBe("tray-offline.png")
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncAggregate: "offline" }).notify).toBe(false)
	})

	it("keeps sync's own state apart from a mount that needs the user", () => {
		const update = nextTray(INITIAL_TRAY_VIEW, { ...quiet, mounts: { aggregate: "attention", mountPoint: null } })

		expect(update).toMatchObject({ notify: false, image: true, view: { sync: "idle", icon: "attention" } })
	})

	it("every state has an update-ready variant on disk and the icon changes when the update flag flips", () => {
		const directory = path.join(import.meta.dirname, "..", "..", "build", "tray")

		for (const platform of ["darwin", "win32", "linux"] satisfies DesktopPlatform[]) {
			for (const state of ["idle", "syncing", "offline", "attention"] satisfies TrayState[]) {
				const file = trayIconFile(platform, state, true)

				expect(file).not.toBe(trayIconFile(platform, state, false))
				expect(existsSync(path.join(directory, file)), file).toBe(true)

				if (platform === "darwin") {
					expect(file.endsWith("Template.png")).toBe(true)
					expect(existsSync(path.join(directory, file.replace(".png", "@2x.png")))).toBe(true)
				}
			}
		}

		expect(trayIconFile("darwin", "idle", true)).toBe("trayUpdateTemplate.png")
		expect(trayIconFile("win32", "syncing", true)).toBe("tray-syncing-update.ico")
		expect(trayIconFile("linux", "attention", true)).toBe("tray-attention-update.png")

		const settled = nextTray(INITIAL_TRAY_VIEW, quiet).view
		const ready = nextTray(settled, { ...quiet, update: "4.0.1" })

		expect(ready).toMatchObject({ image: true, menu: true, view: { update: "4.0.1" } })
		expect(nextTray(ready.view, { ...quiet, update: "4.0.1" })).toMatchObject({ image: false, menu: false })
		expect(nextTray(ready.view, { ...quiet, update: "4.0.2" })).toMatchObject({ image: true, menu: true })
		expect(nextTray(ready.view, quiet)).toMatchObject({ image: true, menu: true, view: { update: null } })

		const attention = nextTray(ready.view, { ...quiet, syncAggregate: "attention", update: "4.0.1" })

		expect(attention.view.icon).toBe("attention")
		expect(trayIconFile("linux", attention.view.icon, attention.view.update !== null)).toBe("tray-attention-update.png")
	})

	it("says nothing of sync without a pair that runs, and rebuilds the menu as that changes", () => {
		const running = nextTray(INITIAL_TRAY_VIEW, quiet)

		expect(running.view.lines).toEqual(["Sync up to date"])

		for (const syncPairs of ["none", "stopped", null] as const) {
			const update = nextTray(running.view, { ...quiet, syncPairs })

			expect(update).toMatchObject({ menu: true, notify: false, view: { sync: "idle", icon: "idle", lines: [] } })
			expect(nextTray(update.view, quiet)).toMatchObject({ menu: true, view: { lines: ["Sync up to date"] } })
		}

		// What asks for the user, or is under way, still shows.
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncPairs: "stopped", syncHeld: true })).toMatchObject({
			notify: true,
			view: { icon: "attention", lines: ["Sync needs attention"] }
		})
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncPairs: "stopped", syncAggregate: "offline" }).view.lines).toEqual([
			"Sync offline"
		])
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncPairs: "stopped", syncAggregate: "syncing" }).view.lines).toEqual(["Syncing…"])
	})

	it("shows syncing, icon and line, while a pass waits to start, below attention and offline", () => {
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncRunning: true }).view).toMatchObject({
			sync: "syncing",
			icon: "syncing",
			lines: ["Syncing…"]
		})
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncRunning: true, syncAggregate: "offline" }).view.icon).toBe("offline")
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncRunning: true, syncAggregate: "attention" }).view.icon).toBe("attention")
		expect(nextTray(INITIAL_TRAY_VIEW, { ...quiet, syncRunning: true, syncHeld: true }).view.icon).toBe("attention")
	})

	it("tells of a failed host as sync's with a pair, as the mounts' with only those, and not at all with neither", () => {
		const failed = { ...quiet, host: { state: "failed", reason: "crashLoop" } } as const

		for (const syncPairs of ["running", "stopped"] as const) {
			expect(nextTray(INITIAL_TRAY_VIEW, { ...failed, syncPairs, mountsWanted: true })).toMatchObject({
				notify: true,
				notifyMounts: false,
				view: { sync: "attention", icon: "attention", lines: ["Sync stopped"] }
			})
		}

		// Not read yet: nothing is told until it is.
		for (const syncPairs of ["none", null] as const) {
			expect(nextTray(INITIAL_TRAY_VIEW, { ...failed, syncPairs })).toMatchObject({
				image: false,
				menu: false,
				notify: false,
				notifyMounts: false,
				view: { sync: "idle", icon: "idle", lines: [] }
			})
		}

		expect(nextTray(INITIAL_TRAY_VIEW, { ...failed, syncPairs: null, mountsWanted: true }).notifyMounts).toBe(false)

		const mounts = nextTray(INITIAL_TRAY_VIEW, { ...failed, syncPairs: "none", mountsWanted: true })

		expect(mounts).toMatchObject({
			notify: false,
			notifyMounts: true,
			view: { sync: "idle", icon: "attention", lines: ["Mounts need attention"] }
		})
		expect(nextTray(mounts.view, { ...failed, syncPairs: "none", mountsWanted: true })).toMatchObject({
			menu: false,
			notifyMounts: false
		})

		const back = nextTray(mounts.view, { ...quiet, syncPairs: "none", mountsWanted: true })

		expect(back).toMatchObject({ notifyMounts: false, view: { icon: "idle", lines: [] } })
		expect(nextTray(back.view, { ...failed, syncPairs: "none", mountsWanted: true }).notifyMounts).toBe(true)
		expect(roleFailureMessage([])).toBe("Mounts stopped. Open Filen to see why.")
	})

	it("tells of a locked keychain as sync's: it hides whether there is a pair", () => {
		const locked = { ...quiet, host: { state: "failed", reason: "keychainLocked" } } as const

		expect(nextTray(INITIAL_TRAY_VIEW, { ...locked, syncPairs: null })).toMatchObject({
			notify: true,
			view: { lines: ["Sync stopped"] }
		})
		expect(nextTray(INITIAL_TRAY_VIEW, { ...locked, syncPairs: "none" })).toMatchObject({ notify: false, view: { lines: [] } })
	})

	it("offers Restart to update only while an update waits and none installs", () => {
		expect(trayUpdateLabel("4.0.1", false)).toBe("Restart to update (4.0.1)")
		expect(trayUpdateLabel(null, false)).toBe(null)
		expect(trayUpdateLabel("4.0.1", true)).toBe(null)
	})
})

import type { DesktopMountsRole, DesktopPlatform, DesktopSyncActivityKind, DesktopSyncHostState } from "@filen/shared/desktop"
import type { DesktopShellStringKey } from "@filen/shared/desktopShellStrings"
import type { NativeActivity, NativeAggregate, NativeMountsStatus } from "../shared/nativeProtocol.ts"
import { shellText } from "./shellStrings.ts"

export type TrayState = "idle" | "syncing" | "offline" | "attention"

const RANK: Record<TrayState, number> = { idle: 0, syncing: 1, offline: 2, attention: 3 }

// What mounts add to the tray: a role that failed needs the user; uploads the drive still holds are work in progress.
export function mountsAggregate(status: NativeMountsStatus | null): NativeAggregate {
	if (status === null) {
		return "idle"
	}

	if (status.roles.some(role => role.state === "error")) {
		return "attention"
	}

	return (status.uploads?.pending ?? 0) > 0 ? "syncing" : "idle"
}

// A host that gave up needs the user as much as a pair or a mount does; one that is off or starting has nothing to
// show. Otherwise the more urgent of sync and mounts.
export function trayState(sync: NativeAggregate, mounts: NativeAggregate, host: DesktopSyncHostState): TrayState {
	if (host.state === "failed") {
		return "attention"
	}

	if (host.state !== "running") {
		return "idle"
	}

	return RANK[sync] >= RANK[mounts] ? sync : mounts
}

// Sync's line of the tray menu; null while sync is off.
export function traySyncStatus(state: TrayState, host: DesktopSyncHostState): string | null {
	if (state === "attention") {
		return shellText(host.state === "failed" ? "shellTraySyncStopped" : "shellTraySyncAttention")
	}

	if (state === "offline") {
		return shellText("shellTraySyncOffline")
	}

	if (state === "syncing") {
		return shellText("shellTraySyncing")
	}

	return host.state === "running" ? shellText("shellTraySyncUpToDate") : null
}

// The tray menu's status lines, the most urgent first: sync's, then what the mounts report. `mountPoint` is where the
// drive is mounted now, null while it is not.
export function trayStatusLines(
	sync: NativeAggregate,
	mounts: NativeAggregate,
	host: DesktopSyncHostState,
	mountPoint: string | null
): string[] {
	const running = host.state === "running"
	const syncState = trayState(sync, "idle", host)
	const syncLine = traySyncStatus(syncState, host)
	const mountsLine = running && mounts === "attention" ? shellText("shellTrayMountsAttention") : null
	const urgent = syncState === "attention" ? [syncLine, mountsLine] : [mountsLine, syncLine]

	return [
		...urgent,
		running && mounts === "syncing" ? shellText("shellTrayDriveUploading") : null,
		running && mountPoint !== null ? shellText("shellTrayDriveMounted", { path: mountPoint }) : null
	].filter(line => line !== null)
}

export function trayTooltip(lines: readonly string[]): string {
	return lines[0] === undefined ? "Filen" : `Filen: ${lines[0]}`
}

// macOS takes template images (a name ending in "Template"; the @2x sibling loads with it); Windows an icon; Linux
// a plain PNG. An update waiting to install adds its dot to whichever state shows.
export function trayIconFile(platform: DesktopPlatform, state: TrayState, update: boolean): string {
	if (platform === "darwin") {
		const name = state === "idle" ? "" : `${state.charAt(0).toUpperCase()}${state.slice(1)}`

		return `tray${name}${update ? "Update" : ""}Template.png`
	}

	const suffix = `${state === "idle" ? "" : `-${state}`}${update ? "-update" : ""}`

	return platform === "win32" ? `tray${suffix}.ico` : `tray${suffix}.png`
}

// The tray's top item while an update waits; hidden once it installs.
export function trayUpdateLabel(update: string | null, installing: boolean): string | null {
	return update === null || installing ? null : shellText("shellTrayRestartToUpdate", { version: update })
}

// A notification is due once per entry into attention, not for every change while it lasts.
export function attentionTransitions(prev: TrayState, next: TrayState): boolean {
	return next === "attention" && prev !== "attention"
}

const ATTENTION_KINDS: ReadonlySet<DesktopSyncActivityKind> = new Set(["conflict", "deletionsHeld", "passFailed", "failed"])

// The pair a notification opens: the last one whose activity asked for the user.
export function attentionPair(entries: readonly NativeActivity[], current: string | null): string | null {
	return entries.findLast(entry => ATTENTION_KINDS.has(entry.kind))?.pairId ?? current
}

// The roles that went into error between two statuses; a role already failing is not told again.
export function newlyFailedRoles(prev: NativeMountsStatus | null, next: NativeMountsStatus | null): DesktopMountsRole[] {
	const failed = new Set(prev?.roles.filter(role => role.state === "error").map(role => role.role))

	return (next?.roles ?? []).filter(role => role.state === "error" && !failed.has(role.role)).map(role => role.role)
}

const ROLE_FAILURES: Record<DesktopMountsRole, DesktopShellStringKey> = {
	drive: "shellNotifyDriveStopped",
	webdav: "shellNotifyWebdavStopped",
	s3: "shellNotifyS3Stopped",
	ftp: "shellNotifyFtpStopped",
	sftp: "shellNotifySftpStopped",
	http: "shellNotifyHttpStopped",
	restic: "shellNotifyResticStopped",
	nfs: "shellNotifyNfsStopped"
}

export function roleFailureMessage(roles: readonly DesktopMountsRole[]): string {
	const [first] = roles

	return shellText(first === undefined || roles.length > 1 ? "shellNotifyMountsStopped" : ROLE_FAILURES[first])
}

// What the tray last showed, and the pair a sync notification opens.
export interface TrayView {
	// Sync's own state, for its notification; the icon shows the more urgent of sync and mounts.
	sync: TrayState
	icon: TrayState
	lines: readonly string[]
	// Where the drive is mounted, for the menu's "Open network drive".
	drive: string | null
	attentionPair: string | null
	// The version waiting to install, null while none does.
	update: string | null
}

export const INITIAL_TRAY_VIEW: TrayView = { sync: "idle", icon: "idle", lines: [], drive: null, attentionPair: null, update: null }

export interface TrayInputs {
	syncAggregate: NativeAggregate
	// Sync holds changes until the user decides on them.
	syncHeld: boolean
	host: DesktopSyncHostState
	mounts: { aggregate: NativeAggregate; mountPoint: string | null }
	// The version waiting to install, null while none does.
	update: string | null
}

export interface TrayUpdate {
	view: TrayView
	// The icon or the waiting update changed.
	image: boolean
	// The status lines, the drive or the waiting update changed: the tooltip and the menu are rebuilt.
	menu: boolean
	// Sync just entered attention.
	notify: boolean
}

export function nextTray(view: TrayView, { syncAggregate, syncHeld, host, mounts, update }: TrayInputs): TrayUpdate {
	const sync = syncHeld ? "attention" : syncAggregate
	const nextSync = trayState(sync, "idle", host)
	const icon = trayState(sync, mounts.aggregate, host)
	const lines = trayStatusLines(sync, mounts.aggregate, host, mounts.mountPoint)
	const updated = update !== view.update
	const menu = updated || lines.join("\n") !== view.lines.join("\n") || mounts.mountPoint !== view.drive

	return {
		view: {
			sync: nextSync,
			icon,
			lines: menu ? lines : view.lines,
			drive: mounts.mountPoint,
			// Activity names the pair before the aggregate turns; it is forgotten once the attention is over.
			attentionPair: view.sync === "attention" && nextSync !== "attention" ? null : view.attentionPair,
			update
		},
		image: updated || icon !== view.icon,
		menu,
		notify: attentionTransitions(view.sync, nextSync)
	}
}

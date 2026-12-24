import { useEffect } from "react"
import { create } from "zustand"
import { useShallow } from "zustand/shallow"
import { toast } from "sonner"
import { replaceEqualDeep } from "@tanstack/react-query"
import type {
	DesktopFileProvider,
	DesktopFileProviderAbandoned,
	DesktopFileProviderErrorCode,
	DesktopFileProviderResult,
	DesktopFileProviderState
} from "@filen/shared/desktop"
import { desktopBridge, desktopPlatform } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"
import { log } from "@/lib/log"
import {
	FILE_PROVIDER_ERROR_KEY,
	fileProviderTextKey,
	type FileProviderPending,
	type FileProviderStatus,
	fileProviderStatus,
	fileProviderSwitchLocked
} from "@/features/mounts/lib/fileProviderStatus.logic"

interface FileProviderStoreState {
	// The shell's latest answer; null until it answered, and always where Filen in Finder is unsupported.
	state: DesktopFileProviderState | null
	pending: FileProviderPending
	// The last failure: a switch's lasts until the next switch succeeds, a read's until the next read does.
	failure: { code: DesktopFileProviderErrorCode; read: boolean } | null
}

export const useFileProviderStore = create<FileProviderStoreState>(() => ({ state: null, pending: null, failure: null }))

// What a card, sidebar row or switch draws: primitives only, so an unrelated change re-renders nothing. `openable` goes by
// the shell's state alone: after a switch that failed, the directory may still be served.
export function useFileProviderStatus(): { status: FileProviderStatus; enabled: boolean; locked: boolean; openable: boolean } {
	return useFileProviderStore(
		useShallow(({ state, pending, failure }) => ({
			status: fileProviderStatus(state, pending, failure?.code ?? null),
			enabled: state?.enabled ?? false,
			locked: fileProviderSwitchLocked(state, pending),
			openable: fileProviderStatus(state, pending, null) === "on"
		}))
	)
}

// The bridge's File Provider namespace, only where the shell supports it.
function fileProviderApi(): DesktopFileProvider | null {
	const fileProvider = desktopBridge()?.fileProvider

	return fileProvider?.supported === true ? fileProvider : null
}

function apply(state: DesktopFileProviderState): void {
	useFileProviderStore.setState(prev => ({ state: replaceEqualDeep(prev.state, state) }))
}

let reading: Promise<void> | null = null

// Reads the shell's state; a read already in flight is shared.
export function refreshFileProvider(): Promise<void> {
	const fileProvider = fileProviderApi()

	if (fileProvider === null) {
		return Promise.resolve()
	}

	reading ??= fileProvider
		.state()
		.then(
			state => {
				apply(state)

				if (useFileProviderStore.getState().failure?.read === true) {
					useFileProviderStore.setState({ failure: null })
				}
			},
			(error: unknown) => {
				log.warn("mounts", "file provider state could not be read", error)
				useFileProviderStore.setState(prev => ({ failure: prev.failure ?? { code: "unknown", read: true } }))
			}
		)
		.finally(() => {
			reading = null
		})

	return reading
}

function onFocus(): void {
	void refreshFileProvider()
}

// Follows the shell's state while the Mounts section is open: read on entry and whenever the window gains focus,
// which is when a switch flipped in System Settings can have changed. Nothing polls.
export function useFollowFileProvider(): void {
	useEffect(() => {
		if (fileProviderApi() === null) {
			return
		}

		void refreshFileProvider()
		window.addEventListener("focus", onFocus)

		return () => {
			window.removeEventListener("focus", onFocus)
		}
	}, [])
}

// A failed bridge call reads as `unknown`.
async function call<T>(run: () => Promise<DesktopFileProviderResult<T>>): Promise<DesktopFileProviderResult<T>> {
	try {
		return await run()
	} catch (error) {
		log.warn("mounts", "file provider bridge call failed", error)

		return { ok: false, error: { code: "unknown" } }
	}
}

export function fileProviderErrorLabel(code: DesktopFileProviderErrorCode): string {
	return i18n.t(`mounts:${fileProviderTextKey(FILE_PROVIDER_ERROR_KEY[code], desktopPlatform())}`)
}

// The one path every Filen in Finder switch takes. A failure stays on the card until the next switch succeeds; the
// state is read again after it, since the shell may have got halfway.
export async function setFileProviderEnabled(enabled: boolean): Promise<void> {
	const fileProvider = fileProviderApi()

	if (fileProvider === null || useFileProviderStore.getState().pending !== null) {
		return
	}

	useFileProviderStore.setState({ pending: enabled ? "enable" : "disable" })

	const result = await call(() => (enabled ? fileProvider.enable() : fileProvider.disable()))

	if (result.ok) {
		apply(result.value)
		useFileProviderStore.setState({ pending: null, failure: null })

		return
	}

	log.warn("mounts", "file provider could not be switched", result.error)
	useFileProviderStore.setState({ pending: null, failure: { code: result.error.code, read: false } })
	await refreshFileProvider()
}

// Opens the user's Filen directory in Finder; a failure is a toast.
export async function revealFileProvider(): Promise<void> {
	const fileProvider = fileProviderApi()

	if (fileProvider === null) {
		return
	}

	const result = await call(() => fileProvider.reveal())

	if (!result.ok) {
		toast.error(fileProviderErrorLabel(result.error.code))
	}
}

// What removing the held Filen directory anyway kept, in words: where, what was saved incomplete and the text file
// listing it, what went that the drive still has, and the changes that never reach it.
export function fileProviderAbandonedText(abandoned: DesktopFileProviderAbandoned): string {
	const list = abandoned.manifest === null ? null : abandoned.manifest.slice(abandoned.manifest.lastIndexOf("\\") + 1)
	const parts: string[] = [i18n.t("mounts:explorerAbandoned")]

	if (abandoned.keptIn !== null && abandoned.kept > 0) {
		parts.push(i18n.t("mounts:explorerAbandonedKept", { path: abandoned.keptIn }))
	}

	if (abandoned.incomplete !== null && abandoned.incomplete > 0 && list !== null) {
		parts.push(i18n.t("mounts:explorerAbandonedIncomplete", { count: abandoned.incomplete, list }))
	}

	if (abandoned.dropped > 0) {
		parts.push(i18n.t("mounts:explorerAbandonedDropped", { count: abandoned.dropped }))
	}

	if (abandoned.pendingOperations !== null && abandoned.pendingOperations > 0) {
		parts.push(i18n.t("mounts:explorerAbandonedPending", { count: abandoned.pendingOperations }))
	}

	return parts.join(" ")
}

// Whether the removal kept or lost anything, which its toast then tells.
function abandonedHasDetails({ kept, incomplete, dropped, pendingOperations }: DesktopFileProviderAbandoned): boolean {
	return kept > 0 || (incomplete ?? 0) > 0 || dropped > 0 || (pendingOperations ?? 0) > 0
}

// Whether the shell can remove a held Filen directory anyway (Windows).
export function fileProviderCanAbandon(): boolean {
	return fileProviderApi()?.abandon !== undefined
}

// Removes the Filen directory the shell holds from File Explorer anyway: only on the user's confirmation. What it kept is
// a toast, which stays until dismissed as it is told only once; a failure is told, and the directory stays held. The
// state is read again either way. True when it went.
export async function abandonFileProvider(): Promise<boolean> {
	const fileProvider = fileProviderApi()

	if (fileProvider?.abandon === undefined) {
		return false
	}

	const abandon = fileProvider.abandon.bind(fileProvider)
	const result = await call(() => abandon())

	await refreshFileProvider()

	if (!result.ok) {
		log.warn("mounts", "the held Filen directory could not be removed", result.error)
		toast.error(result.error.code === "unknown" ? i18n.t("mounts:explorerAbandonFailed") : fileProviderErrorLabel(result.error.code))

		return false
	}

	toast.success(fileProviderAbandonedText(result.value), abandonedHasDetails(result.value) ? { duration: Infinity } : undefined)

	return true
}

export function openFileProviderSettings(): void {
	fileProviderApi()
		?.openSettings()
		.catch((error: unknown) => {
			log.warn("mounts", "System Settings could not be opened", error)
		})
}

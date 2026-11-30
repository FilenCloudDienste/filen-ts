import { create } from "zustand"
import { toast } from "sonner"
import type { JobDestination } from "@filen/shared"
import type { DesktopOpenAttention, DesktopOpenEvent, DesktopTransferResult } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { toastNativeFailure } from "@/features/transfers/lib/nativeHost"
import { uploadParent } from "@/features/transfers/lib/nativeTransfers"

// The page's mirror of main's Needs attention list (edits of files opened in their default app that need the user),
// newest first, and the toasts of saves that reached Filen.

interface OpenInAppState {
	attention: readonly DesktopOpenAttention[]
}

// The transfers screen's Needs attention section: its element id, and the hash a notification's click opens it on.
export const NEEDS_ATTENTION_ID = "needs-attention"

const NONE: readonly DesktopOpenAttention[] = []

export const useOpenInAppStore = create<OpenInAppState>(() => ({ attention: NONE }))

let loaded = false

function apply(event: DesktopOpenEvent): void {
	if (event.t === "saved") {
		// One toast per name: repeated saves of one file replace it.
		toast.success(i18n.t("drive:driveOpenInAppSaved", { name: event.name }), { id: `open-in-app-saved:${event.name}` })

		return
	}

	// No toast: main's notification says it.
	useOpenInAppStore.setState({ attention: event.entries.length === 0 ? NONE : [...event.entries].sort((a, b) => b.at - a.at) })
}

// Starts following main's open copies, once per page; nothing in a browser.
export function loadOpenInApp(): void {
	const openInApp = desktopBridge()?.openInApp

	if (openInApp === undefined || loaded) {
		return
	}

	loaded = true
	openInApp.onEvents(apply)
}

export function useOpenAttention(): readonly DesktopOpenAttention[] {
	return useOpenInAppStore(state => state.attention)
}

// Runs an entry's action; a failure says why. The list itself follows main's next attention event.
async function act(run: () => Promise<DesktopTransferResult<null>>): Promise<void> {
	let result: DesktopTransferResult<null>

	try {
		result = await run()
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)
	}
}

// Upload to Filen…: the edited copy as a new file into the picked directory (null: the root).
export async function uploadAttentionTo(id: string, destination: JobDestination): Promise<void> {
	const openInApp = desktopBridge()?.openInApp
	const parent = openInApp === undefined ? null : uploadParent(destination.uuid)

	if (openInApp !== undefined && parent !== null) {
		await act(() => openInApp.uploadTo(id, parent))
	}
}

export async function retryAttention(id: string): Promise<void> {
	const openInApp = desktopBridge()?.openInApp

	if (openInApp !== undefined) {
		await act(() => openInApp.retry(id))
	}
}

export async function showAttention(id: string): Promise<void> {
	const openInApp = desktopBridge()?.openInApp

	if (openInApp !== undefined) {
		await act(() => openInApp.show(id))
	}
}

// Deletes the edited copy (confirmed first by the caller) or dismisses the notice of one already saved.
export async function discardAttention(id: string): Promise<void> {
	const openInApp = desktopBridge()?.openInApp

	if (openInApp !== undefined) {
		await act(() => openInApp.discard(id))
	}
}

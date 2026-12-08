import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core"
import { Platform } from "react-native"

// Android-only: pinned home screen shortcuts (modules/filen-home-screen/android/.../HomeScreenShortcuts.kt).
// Optional, not required: elsewhere, and in a binary built without this module, shortcuts are unsupported and
// every call is a no-op.

export type Tap = {
	target: string
	ageMs: number
}

type FilenHomeScreenNativeModule = {
	isSupported: () => boolean
	takeTap: () => Tap | null
	pin: (target: string, label: string) => Promise<boolean>
	setLabel: (target: string, label: string) => Promise<boolean>
	setLabelsByKind: (labels: Record<string, string>) => Promise<boolean>
	addListener: (event: "onShortcutTapped", listener: () => void) => EventSubscription
}

const native: FilenHomeScreenNativeModule | null =
	Platform.OS === "android" ? requireOptionalNativeModule<FilenHomeScreenNativeModule>("FilenHomeScreen") : null

/** Whether the launcher can pin shortcuts. Asks the system, so callers cache it. */
export function isSupported(): boolean {
	return native?.isSupported() ?? false
}

/** The last tapped shortcut's target and how long ago it was tapped, once: reading it clears it. */
export function takeTap(): Tap | null {
	return native?.takeTap() ?? null
}

/** Asks the launcher to pin a shortcut. False when it cannot; true says nothing about the user's answer. */
export async function pin(target: string, label: string): Promise<boolean> {
	return (await native?.pin(target, label)) ?? false
}

/** Relabels one shortcut, if it is pinned. False when the system refused. */
export async function setLabel(target: string, label: string): Promise<boolean> {
	return (await native?.setLabel(target, label)) ?? true
}

/** Relabels every pinned shortcut by its kind (a target's part before ":"). False when the system refused. */
export async function setLabelsByKind(labels: Record<string, string>): Promise<boolean> {
	return (await native?.setLabelsByKind(labels)) ?? true
}

export function onShortcutTapped(listener: () => void): { remove: () => void } {
	return native?.addListener("onShortcutTapped", listener) ?? { remove: () => undefined }
}

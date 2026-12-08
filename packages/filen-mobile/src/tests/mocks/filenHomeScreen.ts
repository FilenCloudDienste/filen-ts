import { vi } from "vitest"
import type { Tap } from "@/modules/filen-home-screen"

// Global mock for the native @/modules/filen-home-screen module (aliased in vitest.config.mts): its index
// imports expo-modules-core, which cannot load in Node. Defaults to a launcher that cannot pin shortcuts.
export const isSupported = vi.fn((): boolean => false)
export const takeTap = vi.fn((): Tap | null => null)
export const pin = vi.fn(async (_target: string, _label: string): Promise<boolean> => true)
export const setLabel = vi.fn(async (_target: string, _label: string): Promise<boolean> => true)
export const setLabelsByKind = vi.fn(async (_labels: Record<string, string>): Promise<boolean> => true)
export const onShortcutTapped = vi.fn((_listener: () => void): { remove: () => void } => ({ remove: () => undefined }))

import { vi } from "vitest"

// Global mock for the native @/modules/filen-media-trigger module (aliased in vitest.config.mts): its
// index imports expo-modules-core, which cannot load in Node. Defaults to a scheduled (not
// media-triggered) run.
export const enableMediaTrigger = vi.fn(
	(_params: { avoidCellular: boolean; pauseOnPowerSave: boolean; requireCharging: boolean; albumIds: string[]; configKey: string }): void => {}
)
export const currentMediaGeneration = vi.fn((): number | null => null)
export const commitMediaWatermark = vi.fn((_generation: number, _configKey: string): void => {})
export const disableMediaTrigger = vi.fn((): void => {})
export const requestBacklogFollowUp = vi.fn((): void => {})
export const requestMediaFollowUp = vi.fn((): void => {})
export const recordMediaRunOutcome = vi.fn((_params: { uploaded: boolean; mediaTriggered: boolean }): void => {})
export const consumeMediaTrigger = vi.fn((): boolean => false)

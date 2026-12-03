/**
 * Identifies every camera-upload setting that decides which photos a pass uploads, for the Android media
 * trigger's watermark (modules/filen-media-trigger): a pass's completion only vouches for photos under the
 * settings it ran with, so a change of albums, destination, activation cut-off or compression resets it.
 * The global HEIC-conversion setting is left out (this config cannot see it); toggling it is caught by
 * foreground and scheduled passes, which do not consult the watermark.
 */
export function mediaTriggerConfigKey(config: {
	albumIds: string[]
	afterActivation: boolean
	activationTimestamp: number
	compress: boolean
	remoteDir: { readonly inner: readonly { uuid: string }[] } | null
}): string {
	return JSON.stringify([
		[...config.albumIds].sort(),
		config.afterActivation ? config.activationTimestamp : null,
		config.compress,
		config.remoteDir?.inner[0]?.uuid ?? null
	])
}

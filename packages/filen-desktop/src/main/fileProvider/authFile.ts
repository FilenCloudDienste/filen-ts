import type { DesktopPlatform } from "@filen/shared/desktop"
import { parseSessionBlob } from "@filen/shared/session"

// The ceiling one thumbnail decode in the macOS extension may peak at, as on iOS (an extension is killed far below an
// app).
export const THUMBNAIL_MEM_BUDGET_BYTES = 12 * 1024 * 1024
// The Windows Cloud Files helper's: an ordinary process, with no extension's memory ceiling. The SDK charges an untiled
// HEIF or AVIF about 12 bytes per pixel (20 with deep chroma), so 12 MiB would shrink or refuse anything above about
// 0.7 MP. The same as the helper's own default on Windows (filen-rs's `DEFAULT_THUMBNAIL_MEM_BUDGET_FOR_TARGET`), which
// stays its fallback for a session without one.
export const WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES = 256 * 1024 * 1024

// The platforms with a file provider: the macOS extension and the Windows Cloud Files helper. Linux has none.
export type FileProviderPlatform = Exclude<DesktopPlatform, "linux">

// The thumbnail memory budget the session carries to the platform's file provider.
export function thumbnailMemBudgetBytes(platform: FileProviderPlatform): number {
	return platform === "win32" ? WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES : THUMBNAIL_MEM_BUDGET_BYTES
}

// One domain per account, so another account never reuses one.
export function domainIdentifier(userId: string): string {
	return `io.filen.drive.${userId}`
}

// What the extension, or on Windows the Cloud Files helper, gets for a session. `json` is the AuthFile (filen-types'
// FilenSDKConfig) and holds the keys: it is never logged and never put in an error.
export interface FileProviderAuth {
	userId: string
	// The domain's name; Finder names the CloudStorage directory after it, as other providers do with the account.
	displayName: string
	json: string
}

// The vault's session blob field by field; null when it is not a session. The extension never signs in, so the password
// and 2FA code are placeholders, and it keeps its own cache and socket settings. `platform` is the file provider's, which
// picks the thumbnail memory budget.
export function fileProviderAuth(blob: string, platform: FileProviderPlatform): FileProviderAuth | null {
	const session = parseSessionBlob(blob)

	if (session === null) {
		return null
	}

	return {
		userId: session.userId.toString(),
		displayName: session.email,
		json: JSON.stringify({
			providerEnabled: true,
			sdkConfig: {
				email: session.email,
				password: "redacted",
				twoFactorCode: "redacted",
				masterKeys: session.authInfo.split("|"),
				apiKey: session.apiKey,
				publicKey: "",
				privateKey: session.privateKey,
				authVersion: session.authVersion,
				baseFolderUUID: session.rootUuid,
				userId: Number(session.userId),
				metadataCache: false,
				tmpPath: "",
				connectToSocket: false
			},
			thumbnailMemBudget: thumbnailMemBudgetBytes(platform)
		})
	}
}

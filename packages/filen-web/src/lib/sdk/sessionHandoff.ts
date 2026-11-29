import type { JsClientConfig, StringifiedClient } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { getAppliedTransferConfig } from "@/features/settings/lib/transferConfig"

// What another SDK instance rebuilds this page's session from: the live client's StringifiedClient (decrypted key
// material, so it only ever crosses by postMessage, never a URL) and the transfer preset this page applied. The
// service worker's client (saveDownload.ts) and the thumbnail SDK (thumbnailSdk.ts) are both built from it.
export async function sessionHandoff(): Promise<{ blob: StringifiedClient; config: JsClientConfig }> {
	return { blob: await sdkApi.toStringified(), config: getAppliedTransferConfig() }
}

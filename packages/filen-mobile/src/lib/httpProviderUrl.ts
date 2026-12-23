const PROBE_TIMEOUT_MS = 2000

// The SDK's HTTP provider serves files as http://127.0.0.1:<port>/file?token=<token>. Tokens live in the
// provider's memory: one started later, also on the same port, answers 404 for them.
const HTTP_PROVIDER_URL = /^http:\/\/127\.0\.0\.1:\d+\/file\?token=/

export function isHttpProviderUrl(url: string): boolean {
	return HTTP_PROVIDER_URL.test(url)
}

// The provider's answer, or null when nothing answers (refused, reset or timed out). Bounded: a half-open
// socket right after an iOS resume could otherwise hang the request forever.
export async function probeHttpProvider(url: string, method: "GET" | "HEAD"): Promise<Response | null> {
	const abortController = new AbortController()
	const timeout = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS)

	try {
		return await fetch(url, {
			method,
			signal: abortController.signal
		})
	} catch {
		return null
	} finally {
		clearTimeout(timeout)
	}
}

// HEAD: the provider reads no file bytes for it.
export async function isHttpProviderUrlLive(url: string): Promise<boolean> {
	return (await probeHttpProvider(url, "HEAD"))?.ok === true
}

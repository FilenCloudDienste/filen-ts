// Runs only when no static asset matches (wrangler.jsonc's not_found_handling is "none"), and first for /sw/*. A
// run_worker_first list turns off Cloudflare's own navigation detection, under which the single-page fallback answered
// every miss with index.html; so the fallback is decided here. A page load (an app route such as /drive/...) gets
// index.html; any other miss gets a real 404 — typically an open tab from before a deploy asking for a worker file the
// new build no longer has, where index.html would come back as a 200 under /assets/*, which _headers marks immutable,
// and the browser would keep that HTML for a year.
// A Workers runtime global: a stream whose response declares exactly this many bytes.
declare const FixedLengthStream: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>

interface Env {
	ASSETS: { fetch(request: Request): Promise<Response> }
}

// The service worker serves /sw/ (src/lib/sw/protocol.ts's SW_DOWNLOAD_PREFIX); a request for it that
// reaches the server is one the service worker never saw, such as a browser download manager retrying a
// download (Firefox's retries bypass it). Firefox saves whatever body comes back, an error status
// included, so an empty 404 became a 0-byte "finished" file. A body that errors at once is a failed
// download in every browser.
function brokenDownload(): Response {
	// A body shorter than its declared length: the runtime can only cut the connection, which is what the
	// browser reports as a failed download (an error thrown from the body stream instead still ends the
	// response cleanly, as an empty file).
	const { readable, writable } = new FixedLengthStream(1)

	writable.close().catch(() => undefined)

	return new Response(readable, { status: 503, headers: { "Cache-Control": "no-store" } })
}

// The password autofill association the native apps declare for this host (webcredentials only, never applinks:
// a link must keep opening here). Byte for byte what the host served before this deployment; the Apple team and
// Android package are the mobile app's (filen-mobile src/lib/appIdentity.ts), the fingerprint its release signing key.
const WELL_KNOWN: Readonly<Record<string, string>> = {
	"/.well-known/apple-app-site-association": '{"webcredentials":{"apps":["7YTW5D2K7P.io.filen.app"]}}',
	"/.well-known/assetlinks.json":
		'[{"relation":["delegate_permission/common.get_login_creds"],"target":{"namespace":"android_app","package_name":"io.filen.app","sha256_cert_fingerprints":["2C:90:DF:59:1A:39:E0:8A:AD:E9:4F:72:80:D1:92:D3:34:47:F0:1E:1E:12:75:19:82:B8:AE:C3:F9:0F:AD:AB"]}}]'
}

// A navigation, by its Sec-Fetch-Mode. Without that header: a browser asking for HTML (Safari before 16.4), or any request
// for a public link, since link-preview fetchers and plain HTTP clients send Accept: */* or none.
function isPageLoad(request: Request, pathname: string): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return false
	}

	const mode = request.headers.get("Sec-Fetch-Mode")

	if (mode !== null) {
		return mode === "navigate"
	}

	return (request.headers.get("Accept") ?? "").includes("text/html") || pathname.startsWith("/f/") || pathname.startsWith("/d/")
}

export default {
	fetch(request: Request, env: Env): Promise<Response> | Response {
		const { pathname } = new URL(request.url)

		if (pathname.startsWith("/sw/")) {
			return brokenDownload()
		}

		const wellKnown = WELL_KNOWN[pathname]

		if (wellKnown !== undefined && (request.method === "GET" || request.method === "HEAD")) {
			return new Response(request.method === "HEAD" ? null : wellKnown, {
				headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" }
			})
		}

		// "/" resolves to index.html, and _headers still applies because the asset binding answers it.
		if (isPageLoad(request, pathname)) {
			return env.ASSETS.fetch(new Request(new URL("/", request.url), { method: request.method, headers: request.headers }))
		}

		return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
	}
}

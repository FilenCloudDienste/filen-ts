// The redirect Worker (wrangler.www.jsonc) on www.app.filen.io: a permanent redirect to the same path and query on
// app.filen.io. The browser carries the #fragment across, so a public link's key survives. A Worker of its own because
// the free edge certificate covers no second-level host, while a Worker custom domain gets one, and because the app's
// Worker answers only asset misses, so it could not redirect a host whose paths match an asset.
export const APP_HOST = "app.filen.io"

export default {
	fetch(request: Request): Response {
		const url = new URL(request.url)

		url.protocol = "https:"
		url.hostname = APP_HOST
		url.port = ""

		return Response.redirect(url.toString(), 301)
	}
}

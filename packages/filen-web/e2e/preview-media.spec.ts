import { test, expect } from "./fixtures"
import { SW_DOWNLOAD_PREFIX, SW_MSG_LOGOUT, SW_MSG_REREGISTER } from "@/lib/sw/protocol"
import { bootTo } from "./helpers/listing"
import { FIXTURE_FILES, openFixtureRows } from "./helpers/fixtures"
import { waitForSwReady } from "./helpers/sw"
import { trackCspViolations } from "./helpers/csp"
import { explainMediaFailure, recordPlayedMediaElements } from "./helpers/mediaProbe"

// The one live proof the streamed-preview architecture actually works: a service worker is PROD-only
// (never registered under `vite dev`), so this only ever runs against
// `pnpm run build && pnpm run preview` (playwright.config.ts's webServer). Proves, against the real SW
// route: an <img> is served by it (not the buffered blob: fallback), a <video> plays AND a mid-file
// seek gets answered with a fresh 206/Content-Range (proving Range/seek actually works, not just an
// initial full-file GET), a drive <audio> file hands off to the persistent player and streams over
// that same route, every one of those responses is INLINE (no
// Content-Disposition: attachment — this is a preview, never a download), and the whole run produces
// zero CSP console violations (media-src's own acceptance check). The mp4 fixture is a real,
// faststart-muxed H.264 clip large enough (moov ends ~3 KB in, ~110 KB of mdat follows) that an
// initial `preload="metadata"` fetch cannot plausibly cover the whole file — a mid-file seek is
// guaranteed to need bytes beyond it. Every fixture here is read from the shared read-only tree the
// fixtures-setup project builds (helpers/fixtures.ts), so this spec performs no drive writes at all.

interface SwResponseLog {
	// The registration id and the Range the element asked for: which stream a response belongs to.
	id: string
	range: string | null
	status: number
	contentType: string | null
	contentRange: string | null
	disposition: string | null
}

test("image/video/audio previews stream over the SW's inline route: range-seekable, inline, allowlisted Content-Type, zero CSP violations", async ({
	page
}, testInfo) => {
	// Destructured in the scenario's own nameAsc order (mp3 < mp4 < png) — that order is the reason the
	// video sits at the MIDDLE pager index, which the ArrowRight leg below depends on.
	const [nameAudio, nameVideo, nameImage] = FIXTURE_FILES["preview-media"]

	const swResponses: SwResponseLog[] = []

	page.on("response", res => {
		if (res.url().includes(SW_DOWNLOAD_PREFIX)) {
			const headers = res.headers()

			swResponses.push({
				id: res.url().slice(res.url().indexOf(SW_DOWNLOAD_PREFIX) + SW_DOWNLOAD_PREFIX.length),
				range: res.request().headers()["range"] ?? null,
				status: res.status(),
				contentType: headers["content-type"] ?? null,
				contentRange: headers["content-range"] ?? null,
				disposition: headers["content-disposition"] ?? null
			})
		}
	})
	const cspViolations = trackCspViolations(page)
	const swLines = () => ["-- service worker responses --", ...swResponses.map(r => JSON.stringify(r))]

	await page.addInitScript(recordPlayedMediaElements)
	await bootTo(page)

	const {
		rows: [rowAudio, rowVideo, rowImage]
	} = await openFixtureRows(page, "preview-media")
	await waitForSwReady(page)

	// ---- image leg: <img> served by the SW's inline route, not the buffered blob: fallback ----
	await rowImage.dblclick()
	const img = page.getByRole("img", { name: nameImage })
	await expect(img).toBeVisible({ timeout: 30_000 })

	const imgSrc = await img.getAttribute("src")
	expect(imgSrc).toMatch(new RegExp(`^${SW_DOWNLOAD_PREFIX}`))

	// swResponses is filled by an async `page.on("response")` handler, so the entry for the request the
	// <img> above already rendered from need not be in the array the moment it becomes visible. Polled
	// rather than read once — a one-shot find that loses that race asserts on `undefined`, and
	// `undefined?.status` reports "expected 200, received undefined" rather than "the response is not
	// logged yet".
	await expect.poll(() => swResponses.find(r => r.contentType === "image/png"), { timeout: 15_000 }).toBeDefined()

	const imageResponse = swResponses.find(r => r.contentType === "image/png")
	expect(imageResponse?.status).toBe(200)
	expect(imageResponse?.disposition).toBeNull()

	await page.keyboard.press("Escape")
	await expect(img).toHaveCount(0)

	// ---- video leg: <video> plays; the SW route answers an explicit mid-file Range with a matching
	// 206/Content-Range; inline, never attachment. The viewer autoplays on mount, and this fixture is
	// small enough that autoplay's own forward readahead can fully buffer the clip before the test
	// ever gets a turn — at that point ANY currentTime the test picks is already resident in the
	// element's own buffered ranges, so a currentTime-driven seek proves nothing about the network
	// layer (no request happens either way). A direct fetch() against the exact URL the <video> is
	// already using, with an explicit Range header, proves the SW route's Range/206 support
	// deterministically instead — same registration (the SW keeps a download registration alive
	// across multiple GETs, sw.ts's own registerPendingDownload comment: "the id must also survive
	// every GET"), so this is a realistic concurrent read against the same stream the element uses,
	// not a side channel. ----
	await rowVideo.dblclick()
	const video = page.locator("video")
	await expect(video).toBeVisible({ timeout: 30_000 })
	// Caught per attempt, the same way the remount leg below does it: expect.poll awaits its callback
	// OUTSIDE the try it retries on, so an element detached mid-poll (the viewer re-keys on its own
	// source resolving) throws straight out of the poll instead of being retried.
	await expect
		.poll(() => video.evaluate(el => (el as HTMLVideoElement).duration || 0).catch(() => 0), { timeout: 30_000 })
		.toBeGreaterThan(0)

	// currentSrc resolves to an absolute URL (unlike the image leg's raw src attribute above), so this
	// checks containment rather than an anchored prefix.
	const videoSrc = await video.evaluate(el => (el as HTMLVideoElement).currentSrc)
	expect(videoSrc).toContain(SW_DOWNLOAD_PREFIX)

	const rangeProbe = await page.evaluate(async url => {
		const res = await fetch(url, { headers: { Range: "bytes=65536-" } })

		return {
			status: res.status,
			contentRange: res.headers.get("content-range"),
			contentType: res.headers.get("content-type"),
			disposition: res.headers.get("content-disposition")
		}
	}, videoSrc)

	expect(rangeProbe.status).toBe(206)
	expect(rangeProbe.contentRange).toMatch(/^bytes 65536-/)
	expect(rangeProbe.disposition).toBeNull()
	expect(rangeProbe.contentType).toBe("video/mp4")

	await video.evaluate(el => {
		const videoEl = el as HTMLVideoElement

		videoEl.muted = true
		videoEl.currentTime = Math.max(1, (videoEl.duration || 2) / 2)
	})
	// Not awaited: play() settles only once playback starts, so a stream that stalls would hold this
	// step until the test's own timeout; the poll below bounds it instead.
	await video.evaluate(el => {
		void (el as HTMLVideoElement).play().catch(() => undefined)
	})
	// Playing with the mid-file seek landed. Linux WebKit's GStreamer backend loses a pause that arrives while
	// a seek is still in flight: the playhead then snaps to 0 on the next seek and playback resumes on its own,
	// so the pause below must not race this seek.
	await expect
		.poll(() => video.evaluate(el => !(el as HTMLVideoElement).paused && !(el as HTMLVideoElement).seeking), { timeout: 15_000 })
		.toBe(true)

	// ---- inside the focused player ArrowRight is a seek — the overlay's pager must not steal
	// it. nameAsc sort (mp3 < mp4 < png) puts the video at the MIDDLE pager index, so Next is enabled
	// and a real pager advance (a regression) would be observable as the heading switching to the
	// image. getByText (raw textContent) rather than getByRole("heading", {name}) — PreviewName
	// splits the filename across two sibling <span>s for its own ellipsis styling, and the
	// accessible-NAME computation (unlike textContent) joins separate elements with an inserted
	// space, breaking a name match right at the split point. ----
	await expect(page.getByRole("button", { name: "Next file" })).toBeEnabled()
	const heading = page.getByRole("dialog").getByText(nameVideo)
	await expect(heading).toBeVisible()
	// Paused first, and the seek asserted POSITIVELY: while the clip is playing currentTime climbs on its
	// own, so an advance would prove nothing, and "the heading is still there" is instantly true whether
	// the player consumed the key or nothing did at all. Paused, only a real seek moves the playhead.
	// At its start, too: the step is 10 s, and from past the middle of the 20 s clip it would land on the end.
	await video.evaluate(el => {
		const videoEl = el as HTMLVideoElement

		videoEl.pause()
		videoEl.currentTime = 0
		videoEl.focus()
	})
	await expect
		.poll(() => video.evaluate(el => (el as HTMLVideoElement).paused && !(el as HTMLVideoElement).seeking), { timeout: 15_000 })
		.toBe(true)

	const timeBeforeSeek = await video.evaluate(el => (el as HTMLVideoElement).currentTime)

	// The player handles the key itself (default prevented) and seeks on every engine.
	await video.evaluate(el => {
		el.addEventListener(
			"keydown",
			event => {
				Object.assign(window, { __videoKey: event })
			},
			{ once: true }
		)
	})
	await page.keyboard.press("ArrowRight")
	expect(
		await page.evaluate(() => {
			const event = (window as unknown as { __videoKey?: KeyboardEvent }).__videoKey

			return event === undefined ? null : { key: event.key, defaultPrevented: event.defaultPrevented }
		})
	).toEqual({ key: "ArrowRight", defaultPrevented: true })

	await explainMediaFailure(page, testInfo, swLines, async () => {
		await expect
			.poll(() => video.evaluate(el => (el as HTMLVideoElement).currentTime), { timeout: 15_000 })
			.toBeGreaterThan(timeBeforeSeek)
	})

	await expect(heading).toBeVisible()

	// ---- a resolved stream that fails MID-CONSUMPTION (network drop, an SW-side decrypt abort, a
	// lifecycle hiccup) — never just a registration failure — must still recover, not strand the
	// browser's own broken-media state on screen. A worker restart the page cannot heal reproduces exactly
	// that: the worker drops every registration (its logout message with refuse false; a plain logout
	// would also refuse this tab's session handover for a while, as after a real sign-out, and fail the
	// audio leg below), and this page answers the worker's re-register request for the video as one that
	// lost it too, so handleDownload (sw.ts) 404s the reloaded stream and the stream the element was given
	// is the one that fails, as in production. The player moves to MediaSource fed by the remux worker over
	// the SDK worker's range port (never a whole-file buffer), so the element's source becomes a
	// MediaSource object URL. ----
	await video.evaluate(
		async (el, { logoutType, reregisterType, prefix }) => {
			const controller = navigator.serviceWorker.controller

			if (controller === null) {
				throw new Error("no controlling service worker")
			}

			const videoEl = el as HTMLVideoElement
			const id = decodeURIComponent(new URL(videoEl.currentSrc).pathname.slice(prefix.length))

			// Ahead of the app's own listener (capture at the target): the page cannot register this id again.
			navigator.serviceWorker.addEventListener(
				"message",
				(event: MessageEvent) => {
					const data: unknown = event.data
					const port = event.ports[0]

					if (
						typeof data === "object" &&
						data !== null &&
						"type" in data &&
						data.type === reregisterType &&
						"id" in data &&
						data.id === id &&
						port !== undefined
					) {
						event.stopImmediatePropagation()
						port.postMessage({ state: "unknown" })
					}
				},
				{ capture: true }
			)

			const channel = new MessageChannel()
			const acked = new Promise(resolve => {
				channel.port1.onmessage = resolve
			})

			controller.postMessage({ type: logoutType, refuse: false }, [channel.port2])
			await acked

			// The same stream (the worker routes by path), past Chromium's media cache, which would otherwise
			// replay this small, fully buffered clip without asking the worker again.
			videoEl.src = `${videoEl.currentSrc}?reload`
			videoEl.load()
		},
		{ logoutType: SW_MSG_LOGOUT, reregisterType: SW_MSG_REREGISTER, prefix: SW_DOWNLOAD_PREFIX }
	)

	// Caught per attempt: expect.poll awaits its callback OUTSIDE the try it retries on, so an element
	// detached mid-poll throws straight out of the poll instead of being retried.
	await expect
		.poll(() => video.evaluate(el => (el as HTMLVideoElement).currentSrc).catch(() => null), { timeout: 30_000 })
		.toMatch(/^blob:/)
	await expect
		.poll(() => video.evaluate(el => (el as HTMLVideoElement).duration || 0).catch(() => 0), { timeout: 30_000 })
		.toBeGreaterThan(0)

	await page.keyboard.press("Escape")
	await expect(video).toHaveCount(0)

	// ---- audio leg: a drive audio double-click no longer opens the overlay — it hands off to the
	// persistent player, whose engine streams the file over the SAME SW inline route the overlay used.
	// That engine's <audio> element lives detached from the document (created in JS, never mounted in
	// JSX), so the proof shifts off the element and onto the docked player bar plus the SW response
	// itself: no dialog opens, the bar reaches a real playing state, and the route still serves
	// audio/mpeg INLINE (no attachment), exactly as the retired overlay arm did. ----
	const bar = page.getByRole("region", { name: "Audio player" })
	await expect(bar).toHaveCount(0)

	await rowAudio.dblclick()
	await expect(bar).toBeVisible({ timeout: 30_000 })
	await expect(page.getByRole("dialog")).toHaveCount(0)
	// [title=…]: the bar renders the track name middle-ellipsized into split spans, so the full
	// name is only reliably present on the title-attribute tooltip, never as one text node.
	await expect(bar.locator(`[title="${nameAudio}"]`)).toBeVisible()

	// A real playing state over the SW stream: the transport shows Pause and the seek slider advances as
	// the decoded file plays (dblclick is a user gesture, so play() is permitted — MP3 has no upfront
	// container metadata the way faststart mp4 does, so a playhead advance, not a Range-on-seek, is the
	// reliable playback signal here).
	await expect(bar.getByRole("button", { name: "Pause" })).toBeVisible({ timeout: 30_000 })
	const audioSeek = bar.getByRole("slider", { name: "Seek" })
	const audioStart = Number(await audioSeek.inputValue())
	await explainMediaFailure(page, testInfo, swLines, async () => {
		await expect.poll(async () => Number(await audioSeek.inputValue()), { timeout: 30_000 }).toBeGreaterThan(audioStart)
	})

	// Polled for the same reason the image leg's own find is — the response handler is async, and the
	// playhead advancing above does not prove its frame has been logged yet.
	await expect.poll(() => swResponses.find(r => r.contentType === "audio/mpeg"), { timeout: 15_000 }).toBeDefined()

	const audioResponse = swResponses.find(r => r.contentType === "audio/mpeg")
	expect(audioResponse?.disposition).toBeNull()

	// Clearing the queue retires the bar — the shell renders it only for a non-empty queue.
	await bar.getByRole("button", { name: "Show queue" }).click()
	await page.getByRole("button", { name: "Clear queue", exact: true }).click()
	await expect(bar).toHaveCount(0, { timeout: 15_000 })

	expect(cspViolations).toEqual([])
})

// The overlay is not a history entry, so the browser's Back used to move the listing underneath it while the
// preview stayed up. It now closes the preview and stays where the preview was opened.
test("the browser's Back closes a preview and stays on its listing", async ({ page }) => {
	await bootTo(page)

	const {
		rows: [rowImage]
	} = await openFixtureRows(page, "preview-image")

	const listingUrl = page.url()

	await rowImage.dblclick()
	await expect(page.getByRole("dialog")).toBeVisible()

	await page.goBack()

	await expect(page.getByRole("dialog")).toHaveCount(0)
	// A blocked Back moves the URL and is then put back, so this waits for it to settle.
	await expect(page).toHaveURL(listingUrl)
	await expect(rowImage).toBeVisible()
})

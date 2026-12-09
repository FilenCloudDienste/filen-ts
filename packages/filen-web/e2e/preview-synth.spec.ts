import type { Locator, Page } from "@playwright/test"
import { SW_DOWNLOAD_PREFIX } from "@/lib/sw/protocol"
import { test, expect, settleLeases } from "./fixtures"
import { bootTo, LAZY_VIEWER_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { closeLinkDialog, createLink, openLinkDialog } from "./helpers/publicLinks"
import { tinyMod } from "@/tests/support/trackerModules"
import { FIXTURE_FILES, openFixtureRows } from "./helpers/fixtures"
import { trackCspViolations } from "./helpers/csp"
import { trackForeignRequests } from "./helpers/requests"
import { waitForSwReady } from "./helpers/sw"

// Synthesized audio, from the shared read-only tree: tracker modules rendered by the libopenmpt build (a 15-sample MOD
// named by its row alone) and a MIDI song rendered with the bundled SoundFont, each opened from the drive into the
// persistent player (drive audio never opens the preview), and a `.mod` that is really an MPEG program stream opening
// in the preview as video once its head is read. A public link's page plays them as decoded WAV streams the service
// worker serves. Nothing is fetched from another host: the SoundFont comes from the app's own /assets/.

const SYNTH = FIXTURE_FILES["preview-synth"]
const [CAMCORDER] = FIXTURE_FILES["preview-mod-video"]

// `audio` plays the decoded WAV stream the service worker serves, a third of a second of it at least.
async function playsStream(audio: Locator): Promise<void> {
	await expect(audio).toHaveCount(1, { timeout: LAZY_VIEWER_TIMEOUT_MS })
	await expect
		.poll(() => audio.evaluate(el => (el as HTMLAudioElement).currentSrc), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		.toContain(SW_DOWNLOAD_PREFIX)
	await audio.evaluate(el => {
		const element = el as HTMLAudioElement

		element.muted = true
		void element.play().catch(() => undefined)
	})
	await expect
		.poll(() => audio.evaluate(el => (el as HTMLAudioElement).currentTime), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		.toBeGreaterThan(0.3)
}

// A MIDI song of `notes` piano notes, an eighth apart at 120 BPM.
function midiSong(notes: number): Buffer {
	const events = [0x00, 0xc0, 0x00]

	for (let i = 0; i < notes; i++) {
		events.push(...(i === 0 ? [0x00] : [0x01]), 0x90, 60 + (i % 12), 100, 0x81, 0x6f, 0x80, 60 + (i % 12), 0)
	}

	events.push(0x00, 0xff, 0x2f, 0x00)

	const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0, 0x4d, 0x54, 0x72, 0x6b]
	const length = [events.length >>> 24, (events.length >> 16) & 0xff, (events.length >> 8) & 0xff, events.length & 0xff]

	return Buffer.from([...header, ...length, ...events])
}

// The player's element is never in the DOM: an init script keeps the last audio element play() was called on.
function recordPlayedAudio(): void {
	const play: unknown = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "play")?.value

	if (typeof play !== "function") {
		return
	}

	HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
		if (this instanceof HTMLAudioElement) {
			Reflect.set(window, "__e2ePlayedAudio", this)
		}

		return Reflect.apply(play, this, []) as Promise<void>
	}
}

// The played element's states, for a failure's report.
function playedAudioState(page: Page): Promise<string> {
	return page
		.evaluate(() => {
			const audio: unknown = Reflect.get(window, "__e2ePlayedAudio")

			if (!(audio instanceof HTMLAudioElement)) {
				return "no audio element was played"
			}

			const buffered: string[] = []

			for (let index = 0; index < audio.buffered.length; index++) {
				buffered.push(`${audio.buffered.start(index).toFixed(2)}-${audio.buffered.end(index).toFixed(2)}`)
			}

			return JSON.stringify({
				readyState: audio.readyState,
				networkState: audio.networkState,
				currentTime: audio.currentTime,
				duration: audio.duration,
				paused: audio.paused,
				buffered: buffered.join(" "),
				error: audio.error?.code ?? null,
				src: audio.currentSrc
			})
		})
		.catch((error: unknown) => `unreadable: ${String(error)}`)
}

// Opening the drive row `name` hands it to the persistent player, which plays it: its seek position advances.
async function playsInPlayer(page: Page, row: Locator, name: string): Promise<void> {
	await row.dblclick()

	const bar = page.getByRole("region", { name: "Audio player" })

	await expect(bar.locator(`[title="${name}"]`)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })

	try {
		const pause = bar.getByRole("button", { name: "Pause" })

		await expect(pause).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		// "Pause" also labels the transport while it loads (a spinner in it): playing is its icon alone.
		await expect(pause.locator('[data-slot="spinner"]')).toHaveCount(0, { timeout: LAZY_VIEWER_TIMEOUT_MS })

		const seek = bar.getByRole("slider", { name: "Seek" })

		await expect(seek).toBeEnabled({ timeout: LAZY_VIEWER_TIMEOUT_MS })

		const start = Number(await seek.inputValue())

		await expect.poll(async () => Number(await seek.inputValue()), { timeout: LAZY_VIEWER_TIMEOUT_MS }).toBeGreaterThan(start)
	} catch (error) {
		await test.info().attach(`audio element (${name})`, { body: await playedAudioState(page), contentType: "text/plain" })

		throw error
	}

	await expect(page.getByRole("dialog")).toHaveCount(0)
}

test("tracker modules and a MIDI song play in the player, with nothing fetched from elsewhere", async ({ page, context, browserName }) => {
	const cspViolations = trackCspViolations(page)
	const { foreign, cspBlocked } = trackForeignRequests(context, { strictPreview: true })
	const soundFonts: string[] = []

	context.on("request", request => {
		if (request.url().endsWith(".sf3")) {
			soundFonts.push(request.url())
		}
	})

	await page.addInitScript(recordPlayedAudio)
	await bootTo(page)

	const { rows } = await openFixtureRows(page, "preview-synth")

	await waitForSwReady(page)

	for (const [index, name] of SYNTH.entries()) {
		const row = rows[index]

		if (row !== undefined) {
			await playsInPlayer(page, row, name)
		}
	}

	// The bank is the app's own. Chromium reports a nested worker's requests, so there it must have been seen; elsewhere
	// the engine may hide them, and the strict foreign-request check above stands in.
	if (browserName === "chromium") {
		expect(soundFonts.length).toBeGreaterThan(0)
	}

	for (const url of soundFonts) {
		expect(new URL(url).origin).toBe(new URL(page.url()).origin)
		expect(new URL(url).pathname).toMatch(/^\/assets\//)
	}

	expect(cspViolations).toEqual([])
	expect(foreign).toEqual([])
	expect(cspBlocked).toEqual([])
})

test("a .mod whose head is an MPEG program stream opens as video", async ({ page }) => {
	await bootTo(page)

	const {
		rows: [row]
	} = await openFixtureRows(page, "preview-mod-video")

	await row.dblclick()
	await expect(page.getByRole("dialog").locator("video")).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
	await expect(page.getByRole("dialog").getByText(CAMCORDER)).toBeVisible()
})

test.describe("public links", () => {
	test.skip(!process.env["E2E_PREMIUM"], "public links need a premium account (E2E_PREMIUM)")

	test("a link's MIDI song and tracker module play without a session, with nothing fetched from elsewhere", async ({ page, context }) => {
		test.slow()

		const cspViolations = trackCspViolations(page)

		await withScratchDirectory(page, "synth-links", async ({ listbox, runId }) => {
			const files = [
				{ name: `e2e-link-${runId}.mid`, mimeType: "audio/midi", buffer: midiSong(8) },
				{ name: `e2e-link-${runId}.mod`, mimeType: "audio/x-mod", buffer: Buffer.from(tinyMod(31, true)) }
			]

			await uploadFiles(page, files, listbox)

			const links: string[] = []

			for (const { name } of files) {
				const dialog = await openLinkDialog(page, listbox, name)

				links.push(await createLink(dialog))
				await closeLinkDialog(page, dialog)
			}

			// From here on only the link pages load: anything they fetch off the app's origin is a failure.
			const { foreign, cspBlocked } = trackForeignRequests(context, { strictPreview: true })

			try {
				for (const link of links) {
					await settleLeases(page)
					await page.goto(link)
					await waitForSwReady(page)
					await playsStream(page.locator("audio"))
				}
			} finally {
				// Back on the drive for the scratch directory's teardown (a link page has no sidebar).
				await bootTo(page)
			}

			expect(foreign).toEqual([])
			expect(cspBlocked).toEqual([])
		})

		expect(cspViolations).toEqual([])
	})
})

// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type SlideMediaInfo } from "@filen/office/core/presentation"
import type {
	CommandResult,
	OpenInfo,
	PresentationNotice,
	PresentationSessionApi,
	SlideLayer,
	SlideRender
} from "@filen/office/dom/presentation"
import { createShapeSelection, type PresentationStore } from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import { PresentationMediaFrames } from "@/features/presentation/components/mediaFrame"
import { insertMediaGroups } from "@/features/presentation/components/ribbon/insertMedia"
import { videoGroups } from "@/features/presentation/components/ribbon/video"
import { audioGroups } from "@/features/presentation/components/ribbon/audio"
import { presentationTabs, type PresentationGroups, type PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import { mediaBox, mediaStreams } from "@/features/presentation/hooks/useMediaInsert"
import "@/lib/i18n"

// Media on slides, the page's side: the play control over a medium fetches nothing until pressed; the Video and Audio
// tabs set playback as one op each on the selected medium and show what it has; Insert ▸ Media offers both sources.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))
// The service worker's registration, as far as the page's side goes: the open callback serves the port it is given;
// holds on the worker's life are counted.
const alive = vi.hoisted(() => ({ held: 0, released: 0 }))

vi.mock("@/features/preview/lib/previewStream", () => ({
	holdPreviewStreamAlive: () => {
		alive.held++

		return () => {
			alive.released++
		}
	},
	registerPortStream: async (id: string, open: (port: MessagePort) => Promise<unknown>) => {
		await open(new MessageChannel().port1)

		return `/sw/preview/${id}`
	},
	releasePreviewStream: () => undefined,
	previewStreamUrl: () => Promise.reject(new Error("no service worker")),
	previewStreamIdOf: (url: string) => url
}))
// The remux path's session, as far as the page's side goes: what the next one opened does.
const remux = vi.hoisted(() => ({ attach: (): Promise<void> => Promise.resolve(), disposed: 0, opened: 0 }))

vi.mock("@/lib/media/mseController", async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	openRemuxSession: () => {
		remux.opened++

		return Promise.resolve({
			attach: () => remux.attach(),
			play: () => Promise.resolve(),
			seek: () => undefined,
			dispose: () => {
				remux.disposed++
			}
		})
	}
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const EMU = 9525
const ref = slideRef(256)

function layerOf(id: number, media: SlideMediaInfo | undefined, alt?: string): SlideLayer {
	return {
		shape: { slide: ref, id },
		role: "picture",
		drawing: { width: 320, height: 180 },
		matrix: [1, 0, 0, 1, 40, 30],
		box: { id, xfrm: { x: 40 * EMU, y: 30 * EMU, cx: 320 * EMU, cy: 180 * EMU, rot: 0, flipH: false, flipV: false } },
		...(alt === undefined ? {} : { alt }),
		...(media === undefined ? {} : { media })
	} as unknown as SlideLayer
}

function renderOf(layers: readonly SlideLayer[]): SlideRender {
	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

const VIDEO: SlideMediaInfo = {
	kind: "video",
	part: "/ppt/media/media1.mp4",
	contentType: "video/mp4",
	playback: { volume: 50_000, loop: true }
}
const AUDIO: SlideMediaInfo = { kind: "audio", part: "/ppt/media/media2.mp3", contentType: "audio/mpeg" }

const INFO = {
	slides: [{ ref, hidden: false }],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	customShows: [],
	editable: true
} as unknown as OpenInfo

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("media frames over the slide", () => {
	it("puts a play control over a medium in a group, in the medium's own box", () => {
		const film = { id: 11, alt: "Grouped film", media: VIDEO, width: 160, height: 90, matrix: [1, 0, 0, 1, 200, 120] }

		render(
			<PresentationMediaFrames
				render={renderOf([{ ...layerOf(10, undefined), role: "group", clicks: [film] }])}
				session={{} as PresentationSessionApi}
				scale={1}
				notices={[]}
			/>
		)

		const frame = screen.getByRole("button", { name: "Play Grouped film" }).closest<HTMLElement>("[style*='width']")

		expect(frame?.style.width).toBe("160px")
		expect(frame?.style.height).toBe("90px")
		expect(frame?.style.transform.replace(/\s/gu, "")).toBe("matrix(1,0,0,1,200,120)")
	})

	it("shows a named play control and fetches nothing before it is pressed", async () => {
		const media = vi.fn(() => Promise.resolve({ kind: "refused" as const, reason: "notFound" as const }))
		const session = { media } as unknown as PresentationSessionApi

		render(
			<PresentationMediaFrames
				render={renderOf([layerOf(4, VIDEO, "Intro clip"), layerOf(5, undefined)])}
				session={session}
				scale={1}
				notices={[]}
			/>
		)

		const play = screen.getByRole("button", { name: "Play Intro clip" })

		expect(screen.getAllByRole("button")).toHaveLength(1)
		expect(media).not.toHaveBeenCalled()

		fireEvent.click(play)

		// The worker could not serve it: the frame says so.
		expect(await screen.findByText("This media isn't available.")).toBeTruthy()
		expect(media).toHaveBeenCalledTimes(1)
		// Nothing left to play: no control over the notice.
		expect(screen.queryByRole("button")).toBeNull()
	})

	it("takes the play control away from a medium no player can decode", async () => {
		remux.attach = () => Promise.reject(new Error("no playable video track"))

		const session = {
			media: () => Promise.resolve({ size: 1000, contentType: "video/x-msvideo", seekable: true })
		} as unknown as PresentationSessionApi

		vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("")
		render(
			<PresentationMediaFrames
				render={renderOf([layerOf(4, { ...VIDEO, contentType: "video/x-msvideo" }, "Intro clip")])}
				session={session}
				scale={1}
				notices={[]}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Play Intro clip" }))

		expect(await screen.findByText("This media can't be played in this browser.")).toBeTruthy()
		expect(screen.queryByRole("button")).toBeNull()
	})

	it("plays a clip already played with the settings it was given since, and keeps it for a change it does not use", async () => {
		const session = {
			media: () => Promise.resolve({ size: 1000, contentType: "video/mp4", seekable: true })
		} as unknown as PresentationSessionApi
		const frames = (media: SlideMediaInfo) => (
			<PresentationMediaFrames
				render={renderOf([layerOf(4, media, "Intro clip")])}
				session={session}
				scale={1}
				notices={[]}
			/>
		)
		const played = async (): Promise<HTMLVideoElement> => {
			fireEvent.click(screen.getByRole("button", { name: "Play Intro clip" }))

			return waitFor(() => {
				const video = document.querySelector("video")

				if (video === null) throw new Error("no player")

				return video
			})
		}

		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)

		const view = render(frames(VIDEO))
		const first = await played()

		expect([first.volume, first.muted]).toEqual([0.5, false])

		// Equal settings in a new render, and settings only the show and the triggers use.
		view.rerender(
			frames({
				...VIDEO,
				playback: { ...VIDEO.playback, fullScreen: true, hideWhenStopped: true },
				timing: { bookmarks: [{ name: "Half", timeMs: 500 }] }
			})
		)
		expect(document.querySelector("video")).toBe(first)

		const trim = { startMs: 5000, endMs: 0 }

		view.rerender(frames({ ...VIDEO, playback: { volume: 25_000, mute: true, loop: true }, timing: { trim } }))
		expect(first.isConnected).toBe(false)

		const second = await played()

		expect([second.volume, second.muted]).toEqual([0.25, true])

		view.rerender(frames({ ...VIDEO, playback: { volume: 25_000, mute: true, loop: true }, timing: { trim: { ...trim } } }))
		expect(document.querySelector("video")).toBe(second)

		view.rerender(
			frames({
				...VIDEO,
				playback: { volume: 25_000, mute: true, loop: true },
				timing: { trim, fade: { inMs: 200, outMs: 0 } }
			})
		)
		expect(second.isConnected).toBe(false)
	})

	it("puts the play control in the layer above the editor's selection layer, where a press reaches it", async () => {
		const media = vi.fn(() => Promise.resolve({ kind: "refused" as const, reason: "notFound" as const }))
		const session = { media } as unknown as PresentationSessionApi
		const above = document.createElement("div")
		const selection = document.createElement("div")

		document.body.append(selection, above)
		render(
			<PresentationMediaFrames
				render={renderOf([layerOf(4, VIDEO, "Intro clip")])}
				session={session}
				scale={0.5}
				notices={[]}
				controlsHost={above}
			/>
		)

		const play = within(above).getByRole("button", { name: "Play Intro clip" })

		fireEvent.click(play)

		expect(await screen.findByText("This media isn't available.")).toBeTruthy()
		// The medium itself stays under the selection layer, in place.
		expect(above.querySelector("[data-fo-media-box]")).toBeNull()
		above.remove()
		selection.remove()
	})

	it.each(["in place", "above the selection layer"])(
		"gives the slide the focus of a play control that goes away (%s), and no other focus",
		async place => {
			const session = {
				media: () => Promise.resolve({ kind: "refused" as const, reason: "notFound" as const })
			} as unknown as PresentationSessionApi

			function Slide({ id }: { id: number }) {
				const [above, setAbove] = useState<HTMLDivElement | null>(null)

				return (
					<>
						<div
							data-testid="slide"
							tabIndex={0}
						>
							<PresentationMediaFrames
								render={renderOf([layerOf(id, VIDEO, "Intro clip")])}
								session={session}
								scale={1}
								notices={[]}
								{...(place === "in place" ? {} : { controlsHost: above })}
							/>
							<div ref={setAbove} />
						</div>
						<input aria-label="Elsewhere" />
					</>
				)
			}

			const view = render(<Slide id={4} />)
			const slide = screen.getByTestId("slide")
			const play = (): HTMLElement => screen.getByRole("button", { name: "Play Intro clip" })

			// Another medium in view.
			play().focus()
			view.rerender(<Slide id={5} />)
			expect(document.activeElement).toBe(slide)

			// Nothing left to play.
			play().focus()
			fireEvent.click(play())
			await screen.findByText("This media isn't available.")
			expect(screen.queryByRole("button")).toBeNull()
			expect(document.activeElement).toBe(slide)

			view.rerender(<Slide id={6} />)
			fireEvent.click(play())
			screen.getByLabelText("Elsewhere").focus()
			await screen.findByText("This media isn't available.")
			expect(screen.queryByRole("button")).toBeNull()
			expect(document.activeElement).toBe(screen.getByLabelText("Elsewhere"))
		}
	)

	it("offers a linked web video as a link through the deck's activator, never fetching it", () => {
		const media = vi.fn()
		const action = vi.fn(() => "confirming" as const)
		const linked: SlideMediaInfo = { kind: "video", external: "https://example.com/talk", contentType: "video/unknown" }

		render(
			<PresentationMediaFrames
				render={renderOf([layerOf(4, linked, "Talk")])}
				session={{ media } as unknown as PresentationSessionApi}
				scale={1}
				notices={[]}
				actions={{ action, link: () => "inert" }}
			/>
		)

		expect(screen.queryByRole("button", { name: "Play Talk" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Open link" }))

		expect(action).toHaveBeenCalledWith(
			{ kind: "url", href: "https://example.com/talk" },
			{ via: "click", mode: "view", modifier: false, shape: { slide: ref, id: 4 } }
		)
		expect(media).not.toHaveBeenCalled()
	})

	it("shows the preparation's progress of a deflated medium", async () => {
		const session = { media: () => Promise.resolve({ kind: "refused", reason: "preparing" }) } as unknown as PresentationSessionApi

		render(
			<PresentationMediaFrames
				render={renderOf([layerOf(4, VIDEO, "Intro clip")])}
				session={session}
				scale={1}
				notices={[{ kind: "media", part: "/ppt/media/media1.mp4", reason: "preparing", progress: 0.4 }]}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Play Intro clip" }))

		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toMatch(/Preparing media/u)
		})
		// Said once, beside the control that asks again.
		expect(await screen.findByText("Preparing media… 40%")).toBe(screen.getByRole("status"))
		expect(screen.getByRole("button", { name: "Play Intro clip" })).toBeTruthy()
	})

	it.each(["stopped", "unplayable"] as const)(
		"says a preparation that ended without the medium (%s), and Play asks again",
		async reason => {
			const media = vi.fn(() => Promise.resolve({ kind: "refused" as const, reason: "preparing" as const }))
			const part = "/ppt/media/media1.mp4"
			const frames = (notices: readonly PresentationNotice[]) => (
				<PresentationMediaFrames
					render={renderOf([layerOf(4, VIDEO, "Intro clip")])}
					session={{ media } as unknown as PresentationSessionApi}
					scale={1}
					notices={notices}
				/>
			)
			const first: PresentationNotice[] = [
				{ kind: "media", part, reason: "preparing", progress: 0, build: 1 },
				{ kind: "media", part, reason: "preparing", progress: 0.4, build: 1 }
			]
			const ended: PresentationNotice[] = [...first, { kind: "media", part, reason, build: 1 }]
			const again: PresentationNotice[] = [...ended, { kind: "media", part, reason: "preparing", progress: 0, build: 2 }]
			const view = render(frames(first))

			fireEvent.click(screen.getByRole("button", { name: "Play Intro clip" }))
			expect(await screen.findByText("Preparing media… 40%")).toBeTruthy()

			view.rerender(frames(ended))
			expect(screen.getByRole("status").textContent).toBe("This media isn't available.")
			expect(media).toHaveBeenCalledOnce()

			// A build something else started since does not play it.
			view.rerender(frames([...again, { kind: "media", part, reason: "preparing", progress: 1, build: 2 }]))
			expect(media).toHaveBeenCalledOnce()

			view.rerender(frames(again))
			fireEvent.click(screen.getByRole("button", { name: "Play Intro clip" }))
			expect(await screen.findByText("Preparing media… 0%")).toBeTruthy()
			expect(media).toHaveBeenCalledTimes(2)
		}
	)
})

function ribbon(groups: PresentationGroups, layers: readonly SlideLayer[] | undefined, selected: readonly number[]): DeckOp[] {
	const ops: DeckOp[] = []
	const selection = createShapeSelection()

	selection.show(ref)
	selection.set(selected)

	const context: PresentationRibbonContext = {
		editable: true,
		phone: false,
		selection: new Set(["video"]),
		t: i18n.t.bind(i18n),
		editor: {
			info: INFO,
			render: layers === undefined ? undefined : renderOf(layers),
			selection,
			session: {} as PresentationSessionApi,
			command: (op: DeckOp): Promise<CommandResult> => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true })
			}
		}
	}

	render(
		<OfficeRibbon
			label="Ribbon"
			commandsLabel="Commands"
			tabs={[{ id: "video", label: "Video" }]}
			tab="video"
			onTab={() => undefined}
			file={null}
			groups={groups(context)}
		/>
	)

	return ops
}

describe("media streams", () => {
	it("keeps the service worker alive while a medium's stream is registered", async () => {
		alive.held = 0
		alive.released = 0

		const session = {
			media: () => Promise.resolve({ size: 1000, contentType: "video/mp4", seekable: true })
		} as unknown as PresentationSessionApi
		const stream = await mediaStreams(undefined, undefined).url(session, VIDEO)

		expect(stream.kind).toBe("url")
		expect(alive).toEqual({ held: 1, released: 0 })

		if (stream.kind === "url") stream.release()

		expect(alive).toEqual({ held: 1, released: 1 })

		// A refused stream lets go of its hold at once.
		const refused = { media: () => Promise.resolve({ kind: "refused", reason: "preparing" }) } as unknown as PresentationSessionApi

		expect(await mediaStreams(undefined, undefined).url(refused, VIDEO)).toEqual({ kind: "refused", reason: "preparing" })
		expect(alive).toEqual({ held: 2, released: 2 })
	})

	it("lets go of a remux session whose attach fails", async () => {
		remux.attach = () => Promise.reject(new Error("no playable video track"))
		remux.disposed = 0
		remux.opened = 0

		const session = {
			media: () => Promise.resolve({ size: 1000, contentType: "video/x-msvideo", seekable: true })
		} as unknown as PresentationSessionApi
		const remuxed = mediaStreams(undefined, undefined).remux?.(session, VIDEO, document.createElement("video"))

		await expect(remuxed).rejects.toThrow("no playable video track")
		expect(remux).toMatchObject({ opened: 1, disposed: 1 })
	})

	it("closes the remux path's port when the deck's worker fails to serve the medium", async () => {
		const close = vi.fn()

		vi.stubGlobal(
			"MessageChannel",
			class {
				readonly port1 = { close }
				readonly port2 = {}
			}
		)

		try {
			const session = { media: () => Promise.reject(new Error("worker gone")) } as unknown as PresentationSessionApi

			await expect(mediaStreams(undefined, undefined).remux?.(session, VIDEO, document.createElement("video"))).rejects.toThrow(
				"worker gone"
			)
			expect(close).toHaveBeenCalledTimes(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("follows a preparing medium's progress through the deck's store", () => {
		const listeners = new Set<() => void>()
		let notices: unknown[] = [{ kind: "media", part: "/ppt/media/media1.mp4", reason: "preparing", progress: 0.3 }]
		const store = {
			getSnapshot: () => ({ notices }),
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => listeners.delete(listener)
			}
		} as unknown as PresentationStore
		const seen: number[] = []
		const off = mediaStreams(undefined, undefined, store).prepared?.(VIDEO, progress => seen.push(progress))

		notices = [...notices, { kind: "media", part: "/ppt/media/media1.mp4", reason: "preparing", progress: 1 }]

		for (const listener of listeners) listener()

		expect(seen).toEqual([0.3, 1])

		off?.()

		expect(listeners.size).toBe(0)
	})

	it("follows only a medium's latest preparation, telling its end without the medium", () => {
		const part = "/ppt/media/media1.mp4"
		const listeners = new Set<() => void>()
		let notices: PresentationNotice[] = [
			{ kind: "media", part, reason: "preparing", progress: 1, build: 1 },
			{ kind: "media", part, reason: "preparing", progress: 0, build: 2 }
		]
		const store = {
			getSnapshot: () => ({ notices }),
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => listeners.delete(listener)
			}
		} as unknown as PresentationStore
		const add = (notice: PresentationNotice): void => {
			notices = [...notices, notice]

			for (const listener of listeners) listener()
		}
		const seen: (number | string)[] = []

		mediaStreams(undefined, undefined, store).prepared?.(
			VIDEO,
			progress => seen.push(progress),
			() => seen.push("stopped")
		)
		add({ kind: "media", part, reason: "stopped", build: 2 })
		add({ kind: "media", part, reason: "preparing", progress: 0, build: 3 })
		add({ kind: "media", part, reason: "unplayable", build: 3 })

		expect(seen).toEqual([0, "stopped", 0, "stopped"])
	})
})

describe("the Video and Audio tabs", () => {
	it("sets looping, hiding and full screen of the selected video as one op each, showing what it has", () => {
		const ops = ribbon(videoGroups, [layerOf(4, VIDEO)], [4])
		const commands = screen.getByRole("toolbar", { name: "Commands" })
		const loop = within(commands).getByRole("button", { name: "Loop until stopped" })

		expect(loop.getAttribute("aria-pressed")).toBe("true")

		fireEvent.click(loop)
		fireEvent.click(within(commands).getByRole("button", { name: "Hide while not playing" }))
		fireEvent.click(within(commands).getByRole("button", { name: "Play full screen" }))

		expect(ops).toEqual([
			{ family: "media", kind: "setPlayback", target: { slide: ref, id: 4 }, playback: { loop: false } },
			{ family: "media", kind: "setPlayback", target: { slide: ref, id: 4 }, playback: { hideWhenStopped: true } },
			{ family: "media", kind: "setPlayback", target: { slide: ref, id: 4 }, playback: { fullScreen: true } }
		])
	})

	it("sets the volume from its menu", async () => {
		const ops = ribbon(videoGroups, [layerOf(4, VIDEO)], [4])

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Volume" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Mute" }))

		expect(ops).toEqual([{ family: "media", kind: "setPlayback", target: { slide: ref, id: 4 }, playback: { mute: true } }])
	})

	it("has no full screen for audio, and nothing to act on when the selection is no medium", () => {
		ribbon(audioGroups, [layerOf(4, AUDIO)], [4])

		const commands = screen.getByRole("toolbar", { name: "Commands" })

		expect(within(commands).queryByRole("button", { name: "Play full screen" })).toBeNull()
		expect(within(commands).getByRole("button", { name: "Loop until stopped" }).hasAttribute("disabled")).toBe(false)

		cleanup()
		ribbon(audioGroups, [layerOf(4, undefined)], [4])
		expect(
			within(screen.getByRole("toolbar", { name: "Commands" }))
				.getByRole("button", { name: "Loop until stopped" })
				.hasAttribute("disabled")
		).toBe(true)
	})

	it("is shown for a selected video or audio clip", () => {
		const base = { editable: true, phone: false, t: i18n.t.bind(i18n) }

		expect(presentationTabs({ ...base, selection: new Set(["video"]) }).map(tab => tab.id)).toContain("video")
		expect(presentationTabs({ ...base, selection: new Set(["audio"]) }).map(tab => tab.id)).toContain("audio")
		expect(presentationTabs({ ...base, selection: new Set(["picture"]) }).map(tab => tab.id)).not.toContain("video")
	})
})

describe("Insert ▸ Media", () => {
	it("offers video and audio from this device and from the drive", async () => {
		ribbon(insertMediaGroups, [], [])

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Video" }))

		expect(await screen.findByRole("menuitem", { name: "From this device…" })).toBeTruthy()
		expect(screen.getByRole("menuitem", { name: "From Filen…" })).toBeTruthy()
	})

	it("offers video and audio with nothing selected, onto the slide in view", async () => {
		// The ribbon's render reaches it only while shapes are selected; the slide in view is the selection store's.
		ribbon(insertMediaGroups, undefined, [])

		const video = within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Video" })

		expect(video.hasAttribute("disabled") || video.getAttribute("aria-disabled") === "true").toBe(false)
		fireEvent.click(video)
		expect(await screen.findByRole("menuitem", { name: "From this device…" })).toBeTruthy()
	})

	it("places a new video within 60% of the slide at its aspect, centred, and audio as a half-inch icon", () => {
		const slide = { cx: 960 * EMU, cy: 540 * EMU }

		expect(mediaBox(slide, "video", 1920, 1080)).toEqual({
			x: 192 * EMU,
			y: 108 * EMU,
			cx: 576 * EMU,
			cy: 324 * EMU,
			rot: 0,
			flipH: false,
			flipV: false
		})
		expect(mediaBox(slide, "audio", 256, 256)).toMatchObject({ cx: 457_200, cy: 457_200 })
	})
})

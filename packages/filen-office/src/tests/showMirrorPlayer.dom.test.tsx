// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { drawingDataOf } from "../core/drawingml/data"
import { DrawingList } from "../core/drawingml/index"
import { slideRef } from "../core/presentation/model"
import type { SlideRender } from "../dom/presentation/protocol"
import { DEFAULT_SHOW_BINDINGS } from "../react/presentation/presenter/keys"
import type { ShowController } from "../react/presentation/show/controller"
import { ShowMirrorLink, StageMirror } from "../react/presentation/show/mirror"
import { ShowMirrorView } from "../react/presentation/show/mirrorView"
import { SlideShow } from "../react/presentation/show/player"
import type { SlidePainter } from "../react/presentation/SlideView"

// The presenter's copy on the real player, whose page passes a new ref callback on every render.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const SIZE = { cx: 12_192_000, cy: 6_858_000 }
const slides = [0, 1].map(n => ({ ref: slideRef(500 + n), hidden: false }))

function drawing(): ReturnType<typeof drawingDataOf> {
	const list = new DrawingList()

	list.width = 1280
	list.height = 720

	return drawingDataOf(list)
}

const renders = new Map(
	slides.map((slide, index): [typeof slide.ref, SlideRender] => [
		slide.ref,
		{ ref: slide.ref, index, revision: 0, hidden: false, background: drawing(), layers: [], notesText: "", animated: false }
	])
)

const painter: SlidePainter = (_render, context) => ({ root: context.document.createElement("div"), release: () => undefined })

let host: HTMLDivElement
let root: Root

beforeEach(() => {
	host = document.createElement("div")
	document.body.appendChild(host)
	root = createRoot(host)
})

afterEach(() => {
	act(() => root.unmount())
	host.remove()
	vi.restoreAllMocks()
})

function Page({ link, attached }: { readonly link: ShowMirrorLink; readonly attached?: (controller: ShowController) => void }): ReactNode {
	return (
		<>
			<SlideShow
				slides={slides}
				customShows={[]}
				bindings={DEFAULT_SHOW_BINDINGS}
				renders={renders}
				size={SIZE}
				painter={painter}
				onEnd={() => undefined}
				label="Slide show"
				slideLabel={() => ""}
				autoHidePointer={false}
				ref={controller => {
					if (controller === null) return undefined

					attached?.(controller)
					link.connect(controller)

					return () => {
						link.disconnect(controller)
					}
				}}
			/>
			<ShowMirrorView
				link={link}
				size={SIZE}
				label="Current slide"
				screen="slide"
			/>
		</>
	)
}

async function render(node: ReactNode): Promise<void> {
	act(() => root.render(node))
	await act(async () => {
		for (let k = 0; k < 10; k++) await Promise.resolve()
	})
}

const copied = (): number => host.querySelectorAll("[data-fo-show-mirror] [data-fo-show-slide]").length

describe("the presenter's copy of the player's stage", () => {
	it("is kept however often the page renders, on one controller, until the show goes away", async () => {
		const release = vi.spyOn(StageMirror.prototype, "release")
		const link = new ShowMirrorLink()
		const attached: ShowController[] = []
		const page = (): ReactNode => (
			<Page
				link={link}
				attached={controller => attached.push(controller)}
			/>
		)

		await render(page())
		expect(copied()).toBe(1)

		for (let k = 0; k < 5; k++) await render(page())

		expect(attached.length).toBeGreaterThan(1)
		expect(new Set(attached).size).toBe(1)
		expect(release).not.toHaveBeenCalled()
		expect(copied()).toBe(1)

		await render(null)
		expect(release).toHaveBeenCalled()
		expect(copied()).toBe(0)
	})

	it("is the current player's when strict mode runs the effects twice", async () => {
		const link = new ShowMirrorLink()
		let controller: ShowController | undefined
		const page = (shown: boolean): ReactNode => (
			<StrictMode>
				{shown ? (
					<Page
						link={link}
						attached={value => {
							controller = value
						}}
					/>
				) : null}
			</StrictMode>
		)

		await render(page(false))
		await render(page(true))
		expect(copied()).toBe(1)

		act(() => controller?.black())
		await render(page(true))
		expect(host.querySelector<HTMLElement>("[data-fo-show-mirror] .fo-show-host")?.style.visibility).toBe("hidden")
	})
})

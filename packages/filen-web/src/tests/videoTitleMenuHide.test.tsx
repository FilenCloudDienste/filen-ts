// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { activeLibraryOverrides, emptyLibraryConfig, withLibraryOverride, type LibraryConfigDoc, type Stamp } from "@filen/shared/videos"
import "@/lib/i18n"
import type { CorrectionSubject } from "@/features/videos/lib/corrections.logic"
import type { VideoTitleView } from "@/workers/videoIndex/view.logic"

// Hide and Unhide in a title page's More menu.

const { online, editLibraryConfig } = vi.hoisted(() => ({
	online: { value: true },
	editLibraryConfig: vi.fn<(edit: (doc: LibraryConfigDoc, stamp: Stamp) => LibraryConfigDoc) => Promise<unknown>>(() => Promise.resolve())
}))

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.value }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))
vi.mock("@/features/videos/lib/titleActions", () => ({ downloadVideoFile: vi.fn(), revealVideoFile: vi.fn() }))
vi.mock("@/features/videos/queries/library", () => ({ editLibraryConfig }))

const { TitleMenu } = await import("@/features/videos/components/detail/titleMenu")

const TITLE: VideoTitleView = {
	id: "new",
	kind: "movie",
	title: "Arrival",
	sortName: "Arrival",
	year: 2016,
	mergeKey: "",
	roots: [],
	dateAdded: 0,
	poster: null,
	backdrop: null,
	logo: null,
	primary: null,
	container: "mkv",
	height: 0,
	unsupported: false,
	disc: false,
	versionCount: 2,
	extraCount: 0,
	seasonCount: 0,
	episodeCount: 0
}

const SUBJECT: CorrectionSubject = {
	key: "s:new",
	original: { kind: "movie", title: "Arrival", year: 2016, season: 0, episode: 0, episodeEnd: 0, seriesKey: "", otherKeys: ["s:old"] },
	seriesId: "",
	mergeKey: "",
	autoMergedRoots: 1
}

function stored(overrides: Record<string, Record<string, unknown>>): LibraryConfigDoc {
	let doc = emptyLibraryConfig()

	for (const [key, override] of Object.entries(overrides)) {
		doc = withLibraryOverride({ doc, key, override, stamp: { t: 1, d: "w" }, at: 1 })
	}

	return doc
}

async function choose({
	title,
	item,
	doc,
	subject = SUBJECT
}: {
	title: VideoTitleView
	item: string
	doc: LibraryConfigDoc
	subject?: CorrectionSubject
}): Promise<unknown> {
	render(
		<TitleMenu
			title={title}
			subject={subject}
			fileStableUuid={null}
			versions={null}
			version=""
			onVersion={() => undefined}
			onEdit={() => undefined}
		/>
	)
	fireEvent.click(screen.getByRole("button"))
	fireEvent.click(await screen.findByRole("menuitem", { name: item }))

	const edited = editLibraryConfig.mock.calls[0]?.[0](doc, { t: 2, d: "w" })

	return edited === undefined ? null : activeLibraryOverrides(edited)
}

afterEach(() => {
	cleanup()
	online.value = true
})

describe("TitleMenu hiding", () => {
	it("shows a title hidden under two of its files with one edit", async () => {
		const doc = stored({ "s:new": { hidden: true }, "s:old": { hidden: true, title: "Old" } })

		expect(await choose({ title: { ...TITLE, hidden: true }, item: "Show in Videos again", doc })).toEqual({})
	})

	it("keeps the rest of the correction it shows the title from", async () => {
		const doc = stored({ "s:new": { hidden: true, title: "The Arrival" } })

		expect(await choose({ title: { ...TITLE, hidden: true }, item: "Show in Videos again", doc })).toEqual({
			"s:new": { title: "The Arrival" }
		})
	})

	it("hides under the key in effect", async () => {
		expect(await choose({ title: TITLE, item: "Hide from Videos", doc: stored({}) })).toEqual({ "s:new": { hidden: true } })
	})

	it("hides a show made of season packs under every pack's key", async () => {
		const subject = { ...SUBJECT, key: "d:p1", keys: ["d:p1", "d:p2"] }

		expect(await choose({ title: TITLE, item: "Hide from Videos", doc: stored({}), subject })).toEqual({
			"d:p1": { hidden: true },
			"d:p2": { hidden: true }
		})
	})
})

describe("TitleMenu offline", () => {
	it("turns off what changes the library, and keeps Edit details", async () => {
		online.value = false

		render(
			<TitleMenu
				title={TITLE}
				subject={SUBJECT}
				fileStableUuid={null}
				versions={null}
				version=""
				onVersion={() => undefined}
				onEdit={() => undefined}
				onSetAs={() => undefined}
			/>
		)
		fireEvent.click(screen.getByRole("button"))

		const hide = await screen.findByRole("menuitem", { name: "Hide from Videos" })
		const setAs = screen.getByRole("menuitem", { name: "Set as" })

		for (const item of [hide, setAs]) {
			expect(item.getAttribute("aria-disabled")).toBe("true")
			expect(item.title).toBe("Unavailable while offline")
		}

		expect(screen.getByRole("menuitem", { name: "Edit details…" }).getAttribute("aria-disabled")).not.toBe("true")

		fireEvent.click(hide)

		expect(editLibraryConfig).not.toHaveBeenCalled()
	})
})

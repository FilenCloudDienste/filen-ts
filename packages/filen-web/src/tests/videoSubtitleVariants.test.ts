// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import i18n from "i18next"
import "@/lib/i18n"
import type { VideoProbe } from "@filen/shared/videos"

const { sdkApi, library } = vi.hoisted(() => ({
	sdkApi: { downloadFileBytes: vi.fn(), cancelPreviewDownload: vi.fn() },
	library: { playableFiles: vi.fn() }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: library }))
vi.mock("@/lib/media/playback/useTranscodedTracks", () => ({ useTranscodedTracks: () => new Set() }))

import {
	decodeRememberedSubtitle,
	encodeRememberedSubtitle,
	resolveSubtitleChoice,
	restoreSubtitleTrack,
	subtitleTracksOf
} from "@/features/videos/lib/player/subtitles.logic"
import { subtitleTrackName } from "@/features/videos/lib/player/trackLabels.logic"
import { SidecarReader } from "@/features/videos/lib/player/sidecarReader"
import { TracksMenu } from "@/features/preview/components/videoTrackMenus"
import type { VideoPartView } from "@/workers/videoIndex/view.logic"

// Two written variants of one language beside or inside a video (Simplified and Traditional Chinese, Brazilian and
// European Portuguese): told apart by name, chosen by the reader's variant and remembered as picked.

const t = i18n.getFixedT("en", "videos")

function part(subtitles: [name: string, language: string | null, format?: "srt" | "smi"][]): VideoPartView {
	return {
		file: { stableUuid: "v", uuid: "v-u", name: "Show.mkv", size: 1000 },
		container: "mkv",
		unsupported: false,
		height: 1080,
		subtitles: subtitles.map(([name, language, format]) => ({
			file: { stableUuid: name, uuid: `${name}-u`, name, size: 100 },
			format: format ?? "srt",
			language,
			forced: false,
			sdh: false,
			isDefault: false,
			title: ""
		})),
		nfo: null,
		thumb: null,
		edl: null
	}
}

const CHINESE = part([
	["Show.zh-Hans.srt", "zh"],
	["Show.zh-Hant.srt", "zh"]
])

function embedded(...langs: string[]): VideoProbe {
	return {
		v: 1,
		container: "mkv",
		durationSec: 60,
		index: "cues",
		video: null,
		audio: [],
		subs: langs.map((lang, index) => ({
			id: index + 1,
			codecId: "S_TEXT/UTF8",
			lang,
			name: null,
			def: false,
			forced: false,
			hi: false
		})),
		chapters: [],
		cover: null,
		coverLand: null,
		partial: false
	}
}

afterEach(cleanup)

describe("labels", () => {
	it("names the variant when two tracks share a language", () => {
		expect(subtitleTracksOf(CHINESE, null).map(track => subtitleTrackName(track, t))).toEqual([
			"Simplified Chinese",
			"Traditional Chinese"
		])
		expect(subtitleTracksOf(part([]), embedded("pt-PT", "pt-BR", "en-US")).map(track => subtitleTrackName(track, t))).toEqual([
			"European Portuguese",
			"Brazilian Portuguese",
			"English"
		])
	})

	it("leaves a lone variant, and two tracks of one variant, as the plain language", () => {
		const tracks = subtitleTracksOf(
			part([
				["Show.en-US.srt", "en"],
				["Show.en-US.sdh.srt", "en"]
			]),
			embedded("zh-Hant")
		)

		expect(tracks.map(track => subtitleTrackName(track, t))).toEqual(["English", "English", "Chinese"])
	})

	it("names it in the preview's menu too", async () => {
		const option = { title: "", forced: false, sdh: false, embedded: false, unplayable: false }

		render(
			createElement(TracksMenu, {
				subtitles: {
					options: [
						{ ...option, id: "s:1", lang: "zh-hans" },
						{ ...option, id: "s:2", lang: "zh-hant" },
						{ ...option, id: "s:3", lang: "en-us" }
					],
					selected: "off",
					select: () => undefined,
					cues: null,
					failed: false
				},
				probe: null,
				nativeAudio: null,
				decision: null,
				audioIndex: 0,
				onAudio: () => undefined,
				size: 0,
				container: null,
				tooltipContainer: null,
				onOpenChange: () => undefined
			})
		)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Subtitles" }))
			await Promise.resolve()
		})

		expect(await screen.findByText("Simplified Chinese")).toBeTruthy()
		expect(screen.getByText("Traditional Chinese")).toBeTruthy()
		expect(screen.getByText("English")).toBeTruthy()
	})
})

describe("choice", () => {
	const auto = { choice: { kind: "auto" } as const, audioLang: "eng" }

	it("Smart follows the browser's variant", () => {
		const tracks = subtitleTracksOf(CHINESE, null)

		expect(resolveSubtitleChoice({ ...auto, tracks, userLanguages: ["zh-TW", "zh"], remembered: null })?.id).toBe("s:Show.zh-Hant.srt")
		expect(resolveSubtitleChoice({ ...auto, tracks, userLanguages: ["zh-CN", "zh"], remembered: null })?.id).toBe("s:Show.zh-Hans.srt")
	})

	it("a picked variant holds for the series' next item, as a tag older clients read as its language", () => {
		const tracks = subtitleTracksOf(CHINESE, null)
		const picked = tracks[1] ?? null
		const stored = encodeRememberedSubtitle(picked)

		expect(stored).toBe("zh-hant")
		expect(encodeRememberedSubtitle(picked === null ? null : { ...picked, forced: true })).toBe("zh-hant|f")
		expect(decodeRememberedSubtitle("zh-hant|f")).toEqual({ lang: "zh-hant", forced: true, hi: false })
		expect(resolveSubtitleChoice({ ...auto, tracks, userLanguages: ["en"], remembered: decodeRememberedSubtitle(stored) })?.id).toBe(
			"s:Show.zh-Hant.srt"
		)
		// A value stored before variants were kept matches whichever is there.
		expect(
			resolveSubtitleChoice({ ...auto, tracks: tracks.slice(1), userLanguages: ["en"], remembered: decodeRememberedSubtitle("zh") })
				?.id
		).toBe("s:Show.zh-Hant.srt")
	})

	it("a series remembered as the bare language follows the browser's variant; a bare file picked beside a variant holds", () => {
		const tracks = subtitleTracksOf(
			part([
				["Show.pt-BR.srt", "pt"],
				["Show.pt.srt", "pt"]
			]),
			null
		)
		const params = { ...auto, tracks, userLanguages: ["pt-BR", "pt", "en"] }
		const stored = encodeRememberedSubtitle(tracks[1] ?? null)

		expect(resolveSubtitleChoice({ ...params, remembered: decodeRememberedSubtitle("pt") })?.id).toBe("s:Show.pt-BR.srt")
		// Older clients skip the flag they don't know.
		expect(stored).toBe("pt|b")
		expect(decodeRememberedSubtitle(stored)).toEqual({ lang: "pt", forced: false, hi: false, bare: true })
		expect(resolveSubtitleChoice({ ...params, remembered: decodeRememberedSubtitle(stored) })?.id).toBe("s:Show.pt.srt")
		// Alone, it is any variant.
		expect(encodeRememberedSubtitle(subtitleTracksOf(part([["Show.pt.srt", "pt"]]), null)[0] ?? null)).toBe("pt")
	})

	it("C brings the variant back on another item", () => {
		const last = subtitleTracksOf(part([["Other.zh-Hant.srt", "zh"]]), null)[0] ?? null

		expect(restoreSubtitleTrack(subtitleTracksOf(CHINESE, null), last)?.id).toBe("s:Show.zh-Hant.srt")
		expect(restoreSubtitleTrack(subtitleTracksOf(CHINESE, null).slice(0, 1), last)?.id).toBe("s:Show.zh-Hans.srt")
	})
})

describe("SidecarReader", () => {
	// 中文 in Big5.
	const BIG5 = [0xa4, 0xa4, 0xa4, 0xe5]

	beforeEach(() => {
		sdkApi.downloadFileBytes.mockReset()
		library.playableFiles.mockReset().mockResolvedValue([{ uuid: "u", size: 100n }])
	})

	it("reads a Traditional Chinese file in its legacy encoding", async () => {
		sdkApi.downloadFileBytes.mockResolvedValue(
			new Uint8Array([...new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n"), ...BIG5, 10])
		)

		const track = subtitleTracksOf(CHINESE, null)[1]
		const result = track === undefined ? null : await new SidecarReader().subtitle(track, null)

		expect(result?.status === "ok" ? result.cues.texts[0] : null).toBe("中文")
	})

	it("reads a SAMI file's classes, and each class's cues, in the encoding its name states", async () => {
		const encoder = new TextEncoder()

		sdkApi.downloadFileBytes.mockResolvedValue(
			new Uint8Array([
				...encoder.encode(
					"<SAMI><HEAD><STYLE><!--\n.ZHCC { Name: Chinese; lang: zh; }\n.ENCC { Name: English; lang: en; }\n--></STYLE></HEAD><BODY>\n<SYNC Start=1000><P Class=ZHCC>"
				),
				...BIG5,
				...encoder.encode("\n<P Class=ENCC>Hello\n<SYNC Start=3000><P Class=ZHCC>&nbsp;\n<P Class=ENCC>&nbsp;\n</BODY></SAMI>")
			])
		)

		const smi = part([["Show.zh-Hant.smi", "zh", "smi"]])
		const reader = new SidecarReader()
		const file = smi.subtitles[0]?.file
		const classes = file === undefined ? null : await reader.smiClasses(file, "zh")
		const [chinese] = subtitleTracksOf(smi, null, new Map([[file?.uuid ?? "", classes ?? []]]))
		const parsed = vi.mocked(sdkApi.downloadFileBytes).mock.calls.length
		const result = chinese === undefined ? null : await reader.subtitle(chinese, null)

		expect(classes?.map(entry => entry.className)).toEqual(["ZHCC", "ENCC"])
		expect(parsed).toBe(1)
		expect((reader as unknown as { smi: Map<string, unknown> }).smi.size).toBe(1)
		expect(result?.status === "ok" ? result.cues.texts[0] : null).toBe("中文")
	})
})

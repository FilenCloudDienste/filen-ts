// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { DesktopMountsOverview, DesktopMountsStats, DesktopServe } from "@filen/shared/desktop"
import { common } from "@/locales/en/common"
import { mounts } from "@/locales/en/mounts"
import { transfers } from "@/locales/en/transfers"
import "@/lib/i18n"

const host = vi.hoisted((): { stats: DesktopMountsStats } => ({ stats: { transfers: [], uploadsInProgress: 0, uploadsQueued: 0 } }))

vi.mock("@/lib/desktop", () => ({
	desktopPlatform: () => "darwin",
	desktopBridge: () => ({
		fileProvider: { supported: false },
		mounts: {
			stats: () => Promise.resolve(host.stats),
			onStats: () => () => undefined,
			listenAddresses: () => Promise.resolve([])
		}
	})
}))
vi.mock("@/features/mounts/components/driveHero", () => ({ DriveHero: () => null }))
vi.mock("@/features/mounts/components/serveHero", () => ({ ServeHero: () => null }))
vi.mock("@/features/mounts/components/serveCredentials", () => ({ ServeCredentials: () => null }))
vi.mock("@/features/mounts/components/fuseCallout", () => ({ FuseCallout: () => null }))
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children }))

const { useMountsStore } = await import("@/features/mounts/lib/mountsStore")
const { DrivePage } = await import("@/features/mounts/components/drivePage")
const { ServePage } = await import("@/features/mounts/components/servePage")
const { ExternalTransferRowView } = await import("@/features/transfers/components/externalTransferRow")
const { TRANSFER_GROUP } = await import("@/features/transfers/lib/order")

const SERVE: DesktopServe = {
	protocol: "ftp",
	enabled: true,
	state: "running",
	address: "192.168.1.5",
	addressKind: "lan",
	port: 2121,
	httpsCapable: false,
	https: false,
	readOnly: false,
	authenticated: true,
	url: null,
	tlsFingerprint: null,
	error: null
}

const VIDEO = { name: "Movies/video.mkv", bytes: 1024, total: 4096, speed: 512 }

function show(serves: DesktopServe[]): void {
	const overview: DesktopMountsOverview = {
		host: { state: "running" },
		available: true,
		fuse: { state: "ready", provider: "macFuse" },
		fuseGap: null,
		drive: { enabled: true, state: "running", mountPoint: "/Users/a/Filen", driveLetter: null, readOnly: false, error: null },
		serves,
		protocols: ["ftp", "sftp", "webdav"],
		cache: { usedBytes: 0, freeBytes: 0, pendingUploads: 0, erroredFiles: 0 },
		tuning: { cacheMaxGiB: 32, cacheMinFreeGiB: 16, cacheMaxAgeHours: 720, dirCacheSeconds: 15 },
		notices: []
	}

	useMountsStore.setState({ overview })
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve()
	})
}

beforeEach(() => {
	useMountsStore.setState({ overview: null })
})

afterEach(() => {
	cleanup()
})

describe("the drive page's transfers", () => {
	it("calls a file being read neither an upload nor counts uploads", async () => {
		host.stats = { transfers: [VIDEO], uploadsInProgress: 0, uploadsQueued: 0 }
		show([])
		render(createElement(DrivePage))
		await flush()

		expect(screen.getByRole("heading", { name: common.moduleTransfers })).toBeTruthy()
		expect(screen.getAllByTitle(VIDEO.name).length).toBeGreaterThan(0)
		expect(screen.queryByText(/uploading/i)).toBeNull()
	})

	it.each([
		[1, 0, "1 uploading, 0 waiting"],
		[0, 2, "0 uploading, 2 waiting"]
	])("counts %i running and %i waiting uploads", async (uploadsInProgress, uploadsQueued, text) => {
		host.stats = { transfers: [VIDEO], uploadsInProgress, uploadsQueued }
		show([])
		render(createElement(DrivePage))
		await flush()

		expect(screen.getByText(text)).toBeTruthy()
	})
})

describe("a mounts row on the transfers screen", () => {
	it.each([
		["download", transfers.transfersStatusDownloading],
		[null, transfers.transfersScreenSectionActive]
	] as const)("words direction %s", (direction, text) => {
		render(
			createElement(ExternalTransferRowView, {
				row: {
					kind: "transfer",
					id: "mounts:a",
					path: VIDEO.name,
					direction,
					bytes: VIDEO.bytes,
					total: VIDEO.total,
					speed: VIDEO.speed,
					retry: null,
					source: { kind: "mounts", role: "drive" }
				},
				group: TRANSFER_GROUP.active
			})
		)

		expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(text)
	})
})

describe("a server page on the network", () => {
	it("warns that ftp is not encrypted, without offering https", async () => {
		show([SERVE])
		render(createElement(ServePage, { protocol: "ftp" }))
		await flush()

		expect(screen.getByText(/FTP isn't encrypted/)).toBeTruthy()
		expect(screen.queryByText(mounts.servePlainText)).toBeNull()
		expect(screen.queryByText(/HTTPS/)).toBeNull()
	})

	it("warns of missing https where the server offers it, and not at all for sftp", async () => {
		show([
			{ ...SERVE, protocol: "webdav", httpsCapable: true },
			{ ...SERVE, protocol: "sftp" }
		])
		render(createElement(ServePage, { protocol: "webdav" }))
		await flush()
		expect(screen.getByText(mounts.servePlainText)).toBeTruthy()

		cleanup()
		render(createElement(ServePage, { protocol: "sftp" }))
		await flush()
		expect(screen.queryByText(/plain text/)).toBeNull()
	})
})

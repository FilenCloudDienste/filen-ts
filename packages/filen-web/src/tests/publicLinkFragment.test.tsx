// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
	createBrowserHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
	useBlocker
} from "@tanstack/react-router"
import "@/lib/i18n"

// A changed fragment on an open public link page is a same-document navigation: the browser loads nothing and the
// route's params stay the same, so the view itself has to follow the address. Runs under the real router.

const { blocking } = vi.hoisted(() => ({ blocking: { current: false } }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { hasClient: () => Promise.resolve(false) }, threadCount: () => 1 }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }))
// Shows the key it was given and holds state of its own, like the typed password of the real view. An open preview
// blocks Back.
vi.mock("@/features/publicLinks/components/fileLinkView", () => ({
	FileLinkView: ({ linkKey }: { linkKey: string }) => {
		const [password, setPassword] = useState("no password")

		useBlocker({ shouldBlockFn: () => blocking.current, enableBeforeUnload: false })

		return createElement(
			"button",
			{
				type: "button",
				onClick: () => {
					setPassword("typed password")
				}
			},
			`file ${linkKey} ${password}`
		)
	}
}))

import { queryClient } from "@/queries/client"
import { PublicLinkView } from "@/features/publicLinks/components/publicLinkView"
import { clearPreviewCache, getPreviewBytes, loadPreviewBytes } from "@/features/preview/lib/previewCache"

const UUID = "bbbbbbbb-0000-4000-8000-000000000002"
// Raw keys, so not all hex.
const KEY = "zQ7kLmN2".repeat(4)
const OTHER_KEY = "yR8jKnP3".repeat(4)
const INCOMPLETE = "This link is incomplete"
const SCOPE = "anon:link-fingerprint"
const FILE = "aaaaaaaa-0000-0000-0000-000000000001"

let leave: () => void = () => undefined

function renderAt(path: string) {
	window.history.replaceState(null, "", path)

	const root = createRootRoute({ component: Outlet })
	const link = createRoute({
		getParentRoute: () => root,
		path: "/f/$uuid",
		component: function Page() {
			const { uuid } = link.useParams()

			return createElement(PublicLinkView, { kind: "file", uuid })
		}
	})
	// Its guard is still running while the link page is mounted.
	const home = createRoute({
		getParentRoute: () => root,
		path: "/",
		beforeLoad: () =>
			new Promise<void>(resolve => {
				leave = resolve
			}),
		component: () => createElement("p", null, "home")
	})
	const router = createRouter({ routeTree: root.addChildren([home, link]), history: createBrowserHistory() })

	render(createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router } as never)))

	return router
}

// What entering an address that differs only in its fragment does.
async function enterFragment(key: string): Promise<void> {
	await popped(() => {
		window.location.hash = `#${key}`
	})
}

async function popped(move: () => void): Promise<void> {
	await act(async () => {
		const settled = new Promise(resolve => {
			window.addEventListener("popstate", resolve, { once: true })
		})

		move()
		await settled
	})
}

beforeEach(() => {
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
	blocking.current = false
	clearPreviewCache()
	queryClient.clear()
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("the public link page follows its address's fragment", () => {
	it("opens a cut-off link once the full one is entered in the same tab", async () => {
		renderAt(`/f/${UUID}`)
		expect(await screen.findByText(INCOMPLETE)).toBeDefined()

		await enterFragment(KEY)

		expect(await screen.findByText(`file ${KEY} no password`)).toBeDefined()
		expect(screen.queryByText(INCOMPLETE)).toBeNull()
	})

	it("opens a link whose route letter is upper-case, which the router matches too", async () => {
		renderAt(`/F/${UUID}#${KEY}`)

		expect(await screen.findByText(`file ${KEY} no password`)).toBeDefined()
	})

	it("starts over with a corrected key: the password and the preview buffers of the old one are gone", async () => {
		renderAt(`/f/${UUID}#${KEY}`)
		fireEvent.click(await screen.findByText(`file ${KEY} no password`))
		expect(screen.getByText(`file ${KEY} typed password`)).toBeDefined()
		await loadPreviewBytes(SCOPE, FILE, 3, () => Promise.resolve(new Uint8Array(3)))

		await enterFragment(OTHER_KEY)

		expect(await screen.findByText(`file ${OTHER_KEY} no password`)).toBeDefined()
		expect(getPreviewBytes(SCOPE, FILE)).toBeUndefined()
	})

	it("keeps the open link up while the page it leaves for is still loading", async () => {
		const router = renderAt(`/f/${UUID}#${KEY}`)

		fireEvent.click(await screen.findByText(`file ${KEY} no password`))

		await act(async () => {
			void router.navigate({ to: "/" } as never)
			await waitFor(() => {
				expect(router.state.location.pathname).toBe("/")
			})
		})

		expect(screen.getByText(`file ${KEY} typed password`)).toBeDefined()
		expect(screen.queryByText(INCOMPLETE)).toBeNull()

		leave()
		expect(await screen.findByText("home")).toBeDefined()
	})

	it("keeps the open link up when a blocked Back moves the address for a moment", async () => {
		const router = renderAt(`/f/${UUID}`)

		await screen.findByText(INCOMPLETE)
		await act(async () => {
			await router.navigate({ to: "/f/$uuid", params: { uuid: UUID }, hash: KEY } as never)
		})
		fireEvent.click(await screen.findByText(`file ${KEY} no password`))
		blocking.current = true

		const hashes: string[] = []
		const record = (): void => {
			hashes.push(window.location.hash)
		}

		window.addEventListener("hashchange", record)
		await act(async () => {
			window.history.back()
			await waitFor(() => {
				expect(hashes).toEqual(["", `#${KEY}`])
			})
		})
		window.removeEventListener("hashchange", record)

		expect(screen.getByText(`file ${KEY} typed password`)).toBeDefined()
	})

	// The router cannot number the entry the browser made for the entered fragment, so it reports this Back as no Back
	// and a preview does not block it.
	it("keeps the open link and its key when Back returns to the cut-off address", async () => {
		renderAt(`/f/${UUID}`)
		await screen.findByText(INCOMPLETE)
		await enterFragment(KEY)
		fireEvent.click(await screen.findByText(`file ${KEY} no password`))

		await popped(() => {
			window.history.back()
		})

		await waitFor(() => {
			expect(window.location.hash).toBe(`#${KEY}`)
		})
		expect(window.location.pathname).toBe(`/f/${UUID}`)
		expect(screen.getByText(`file ${KEY} typed password`)).toBeDefined()
		expect(screen.queryByText(INCOMPLETE)).toBeNull()
	})

	it("follows Back from an unusable fragment to a link with its key in the path", async () => {
		renderAt(`/f/${UUID}%23${KEY}`)
		expect(await screen.findByText(`file ${KEY} no password`)).toBeDefined()
		await enterFragment("cut-off")
		expect(screen.queryByText(`file ${KEY} no password`)).toBeNull()

		await popped(() => {
			window.history.back()
		})

		expect(await screen.findByText(`file ${KEY} no password`)).toBeDefined()
		expect(window.location.hash).toBe("")
	})
})

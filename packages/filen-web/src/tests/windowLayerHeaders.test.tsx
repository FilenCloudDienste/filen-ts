// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactNode } from "react"
import { cleanup, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import "@/lib/i18n"

const { hasClient, ownsItem } = vi.hoisted(() => ({
	hasClient: vi.fn<() => Promise<boolean>>(),
	ownsItem: vi.fn<(kind: "file" | "directory", uuid: string) => Promise<boolean>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { hasClient, ownsItem } }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }) }))
vi.mock("@tanstack/react-router", async () => {
	const { createElement: element, forwardRef } = await import("react")

	return {
		Link: forwardRef<HTMLAnchorElement, { to: string; params?: Record<string, string>; children?: ReactNode }>(
			({ to, params, children, ...rest }, ref) =>
				element("a", { ...rest, ref, href: to.replace("$", params?.["_splat"] ?? "") }, children)
		)
	}
})
vi.mock("@/lib/useWindowLayer", () => ({ useWindowLayer: vi.fn() }))

import { queryClient } from "@/queries/client"
import { PublicLinkShell } from "@/features/publicLinks/components/publicLinkShell"
import { useWindowLayer } from "@/lib/useWindowLayer"

function renderShell() {
	hasClient.mockResolvedValue(false)

	return render(createElement(QueryClientProvider, { client: queryClient }, createElement(PublicLinkShell, null, "content")))
}

afterEach(() => {
	cleanup()
	queryClient.clear()
})

describe("full-window layer headers", () => {
	it("the public link header takes the window-button row", () => {
		renderShell()

		const header = screen.getByRole("banner")

		expect(header.className).toContain("h-14")
		expect(header.className).toContain("pl-(--layer-inset-left)")
		expect(header.className).toContain("pr-(--layer-inset-right)")
		expect(header.className).toContain("app-region-chrome")
		expect(header.className).not.toContain("--window-inset-top")
	})

	it("the public link shell registers a canvas layer", () => {
		renderShell()

		expect(useWindowLayer).toHaveBeenCalledWith({ background: "--canvas", dark: false })
	})
})

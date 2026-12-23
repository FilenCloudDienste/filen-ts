// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"
import { createElement } from "react"
import { act, cleanup, render } from "@testing-library/react"

type ImageProps = {
	source: { uri: string; cacheKey?: string }
	style: { width: number; height: number }
	onLoad: (e: { source: { width: number; height: number } }) => void
}

const { native, layouts } = vi.hoisted(() => ({
	native: { image: null as unknown },
	layouts: new Map<string, { width: number; height: number }>()
}))

vi.mock("@filen/shared", () => ({ cn: (...parts: unknown[]) => parts.filter(Boolean).join(" ") }))
vi.mock("@/lib/cache", () => ({ default: { chatAttachmentLayouts: layouts } }))
vi.mock("@/features/chats/utils", () => ({ openAttachmentPreview: vi.fn() }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: (props: { children?: unknown }) => props.children }))

vi.mock("@/components/ui/image", () => ({
	default: (props: ImageProps) => {
		native.image = props

		return null
	}
}))

vi.mock("@shopify/flash-list", async () => {
	const { useState } = await import("react")

	return { useRecyclingState: (initial: unknown) => useState(initial) }
})

import ImageAttachment from "@/features/chats/components/chat/message/imageAttachment"

const image = () => native.image as ImageProps

function renderAttachment(url: string, uuid?: string) {
	return render(
		createElement(ImageAttachment, {
			url,
			name: "photo.jpg",
			maxWidth: 200,
			...(uuid === undefined ? {} : { linked: { type: "file", file: { uuid } } as never })
		})
	)
}

describe("ImageAttachment", () => {
	beforeEach(() => {
		layouts.clear()
	})

	it("keeps a linked file's cached bytes and size across the URLs of two provider starts", () => {
		renderAttachment("http://127.0.0.1:4000/file?token=a", "uuid")

		expect(image().source.cacheKey).toBe("full:uuid")
		expect(image().style).toEqual({ width: 1, height: 1 })

		act(() => image().onLoad({ source: { width: 100, height: 50 } }))
		cleanup()
		renderAttachment("http://127.0.0.1:4000/file?token=b", "uuid")

		expect(image().source).toEqual({ uri: "http://127.0.0.1:4000/file?token=b", cacheKey: "full:uuid" })
		expect(image().style).toEqual({ width: 100, height: 50 })
	})

	it("keys an external image by its URL", () => {
		renderAttachment("https://example.com/a.png")

		expect(image().source.cacheKey).toBeUndefined()

		act(() => image().onLoad({ source: { width: 100, height: 50 } }))

		expect([...layouts.keys()]).toEqual(["https://example.com/a.png"])
	})
})

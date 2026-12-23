// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import type { ReactNode } from "react"

const h = vi.hoisted(() => ({
	query: { status: "pending", data: undefined } as { status: string; data: string | undefined },
	queryOptions: undefined as { enabled?: boolean } | undefined,
	refetch: vi.fn(),
	parse: vi.fn()
}))

vi.mock("react-native", () => ({ useWindowDimensions: () => ({ width: 320, height: 640 }) }))
vi.mock("react-native-reanimated", () => ({}))
vi.mock("react-native-svg", () => ({
	parse: h.parse,
	SvgAst: ({ ast, override }: { ast: { id: string } | null; override?: object }) => (
		<div
			data-testid="svg"
			data-ast={ast?.id}
			data-override={JSON.stringify(override)}
		/>
	)
}))
vi.mock("@/components/ui/zoomableView", () => ({
	default: ({ children }: { children?: ReactNode }) => <div data-testid="zoomable">{children}</div>
}))
vi.mock("@/components/drivePreview/previewLoadingOverlay", () => ({
	default: ({ status, onRetry }: { status: string; onRetry?: () => void }) => (
		<div data-testid={`overlay-${status}`}>
			{onRetry && (
				<button
					data-testid="retry"
					onClick={onRetry}
				/>
			)}
		</div>
	)
}))
vi.mock("@/queries/useFileText.query", () => ({
	default: (_source: unknown, options?: { enabled?: boolean }) => {
		h.queryOptions = options

		return { ...h.query, refetch: h.refetch }
	}
}))
vi.mock("@/components/drivePreview/gallery", () => ({ galleryItemKey: () => "item" }))
vi.mock("@/components/drivePreview/galleryRenderName", () => ({ galleryItemFileSource: () => ({}) }))
vi.mock("@/components/drivePreview/unavailableOfflineNotice", () => ({ default: () => <div data-testid="offline" /> }))
vi.mock("@/components/drivePreview/previewAvailability", () => ({ isUnavailableOffline: () => false }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))

import PreviewSvg from "@/components/drivePreview/previewSvg"
import type { GalleryItemTagged } from "@/components/drivePreview/gallery"
import type { SharedValue } from "react-native-reanimated"
import type { Middleware, XmlAST } from "react-native-svg"

function renderPreview(item = {} as GalleryItemTagged) {
	return render(
		<PreviewSvg
			item={item}
			zoomScale={{} as SharedValue<number>}
			onPinchDismiss={() => {}}
		/>
	)
}

function driveItem(size: number): GalleryItemTagged {
	return { type: "drive", data: { data: { decryptedMeta: { size: BigInt(size) } } } } as unknown as GalleryItemTagged
}

function loaded(xml: string): void {
	h.query = { status: "success", data: xml }
}

beforeEach(() => {
	h.parse.mockReset()
	h.refetch.mockReset()
	h.queryOptions = undefined
	h.query = { status: "pending", data: undefined }
})

afterEach(() => {
	cleanup()
})

describe("PreviewSvg", () => {
	it("parses the document once and renders that AST at window size", () => {
		loaded("<svg/>")
		h.parse.mockReturnValue({ id: "root" })

		const { getByTestId } = renderPreview()
		const svg = getByTestId("svg")

		expect(h.parse).toHaveBeenCalledOnce()
		expect(h.parse).toHaveBeenCalledWith("<svg/>", expect.any(Function))
		expect(svg.getAttribute("data-ast")).toBe("root")
		expect(JSON.parse(svg.getAttribute("data-override") ?? "null")).toEqual({
			width: 320,
			height: 640,
			preserveAspectRatio: "xMidYMid meet"
		})
	})

	it("scales a document without a viewBox by its declared size", () => {
		loaded("<svg/>")
		h.parse.mockReturnValue({ id: "root", props: { width: 24, height: 24 } })

		const { getByTestId } = renderPreview()

		expect(JSON.parse(getByTestId("svg").getAttribute("data-override") ?? "null")).toMatchObject({ width: 320, viewBox: "0 0 24 24" })
	})

	it("refuses a document that refers to itself", () => {
		loaded("<svg/>")
		h.parse.mockImplementation((_xml: string, middleware: Middleware) => {
			const group = { tag: "g", props: { id: "a" }, children: [{ tag: "use", props: { href: "#a" }, children: [] }] }

			return middleware({ tag: "svg", props: {}, children: [group] } as unknown as XmlAST)
		})

		const { queryByTestId } = renderPreview()

		expect(queryByTestId("svg")).toBeNull()
		expect(queryByTestId("overlay-error")).not.toBeNull()
	})

	it("shows the error overlay when the document does not parse", () => {
		loaded("<svg")
		h.parse.mockImplementation(() => {
			throw new Error("malformed")
		})

		const { queryByTestId } = renderPreview()

		expect(queryByTestId("svg")).toBeNull()
		expect(queryByTestId("overlay-error")).not.toBeNull()
		expect(queryByTestId("retry")).toBeNull()
	})

	it("shows the error overlay for a document without an svg root", () => {
		loaded("<!-- empty -->")
		h.parse.mockReturnValue(null)

		const { queryByTestId } = renderPreview()

		expect(queryByTestId("svg")).toBeNull()
		expect(queryByTestId("overlay-error")).not.toBeNull()
	})

	it("refuses an oversized document without parsing it", () => {
		loaded("x".repeat(8 * 1024 * 1024 + 1))

		const { queryByTestId } = renderPreview()

		expect(h.parse).not.toHaveBeenCalled()
		expect(queryByTestId("overlay-error")).not.toBeNull()
	})

	it("never fetches a drive file whose size already refuses it", () => {
		const { queryByTestId } = renderPreview(driveItem(3 * 8 * 1024 * 1024 + 1))

		expect(h.queryOptions).toEqual({ enabled: false })
		expect(queryByTestId("overlay-loading")).toBeNull()
		expect(queryByTestId("overlay-error")).not.toBeNull()
		expect(queryByTestId("retry")).toBeNull()
	})

	it("fetches a drive file that may still decode to an accepted length", () => {
		const { queryByTestId } = renderPreview(driveItem(3 * 8 * 1024 * 1024))

		expect(h.queryOptions).toEqual({ enabled: true })
		expect(queryByTestId("overlay-loading")).not.toBeNull()
	})

	it("offers a retry when the file could not be fetched", () => {
		h.query = { status: "error", data: undefined }

		const { getByTestId, queryByTestId } = renderPreview()

		expect(queryByTestId("overlay-error")).not.toBeNull()
		fireEvent.click(getByTestId("retry"))
		expect(h.refetch).toHaveBeenCalledOnce()
	})

	it("keeps the page's gestures when the file could not be fetched", () => {
		h.query = { status: "error", data: undefined }

		expect(renderPreview().queryByTestId("zoomable")).not.toBeNull()
	})

	it("shows the loading overlay until the document arrives", () => {
		const { queryByTestId } = renderPreview()

		expect(h.parse).not.toHaveBeenCalled()
		expect(queryByTestId("svg")).toBeNull()
		expect(queryByTestId("overlay-loading")).not.toBeNull()
	})
})

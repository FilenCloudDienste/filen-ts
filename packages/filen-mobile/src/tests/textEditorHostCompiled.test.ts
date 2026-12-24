// @vitest-environment happy-dom

// The compiled host, as Metro ships it. expo/dom re-sends every prop, a note's whole seed included, whenever the DOM
// element changes, so a host re-render with nothing but fresh callbacks must hand React the same element.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { compileFunction } from "node:vm"
import * as React from "react"
import * as jsxRuntime from "react/jsx-runtime"
import * as compilerRuntime from "react/compiler-runtime"
import { act, cleanup, render } from "@testing-library/react"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

import * as reactNative from "react-native"
import * as logger from "@/lib/logger"
import * as nativeDomEvents from "@/hooks/useDomEvents/useNativeDomEvents"
import * as chunkedWriteTarget from "@/hooks/useChunkedWriteTarget"
import * as host from "@/tests/mocks/textEditorHost"
import * as i18n from "@/tests/mocks/i18n"
import { compileWithReactCompiler, compilerFailures, requireFromBabelPreset } from "@/tests/compileWithReactCompiler"

type DomProps = {
	initialValue: string
	onValueChange: (value: string) => void
	dom: Record<string, (event?: unknown) => void>
}

type HostProps = {
	type: "markdown" | "richtext"
	initialValue: string
	onValueChange: (value: string) => void
	onRendererDied: (info: { written: boolean }) => void
	onReadyChange?: (ready: boolean) => void
}

const domRender = vi.fn<(props: DomProps) => void>()

function DomComponent(props: DomProps) {
	domRender(props)

	return null
}

const classNames = host.uniwind.useResolveClassNames()
const navigation = { addListener: () => () => {} }
const markdownPreview = [{}, () => {}]
const openExternalLink = async () => {}

const modules: Record<string, object> = {
	react: React,
	"react/jsx-runtime": jsxRuntime,
	"react/compiler-runtime": compilerRuntime,
	"react-native": reactNative,
	"expo-router": { useNavigation: () => navigation },
	uniwind: host.uniwind,
	"@/components/textEditor/dom": { default: DomComponent },
	"@/components/textEditor/richText/dom": { default: DomComponent },
	"@/components/textEditor/initialValueCodec": host.initialValueCodec,
	"@/components/textEditor/markdownPreviewButton": host.markdownPreviewButton,
	"@/components/textEditor/markdownPreviewPreference": { useTextEditorMarkdownPreviewActive: () => markdownPreview },
	"@/components/textEditor/constants": { MAX_TEXT_BYTES: 1024 },
	"@/components/ui/view": host.uiView,
	"@/components/domKeyboardHost": { default: host.uiView.default, DOM_HOST_WEBVIEW_PROPS: {} },
	"@/hooks/useDomEvents/useNativeDomEvents": nativeDomEvents,
	"@/hooks/useResolveClassNames": { useResolveClassNames: () => classNames },
	"@/hooks/useOpenExternalLink": { default: () => openExternalLink },
	"@/hooks/useChunkedWriteTarget": chunkedWriteTarget,
	"@/stores/useRichtext.store": host.richtextStore,
	"@/stores/useTextEditor.store": host.textEditorStore,
	"@/lib/logger": logger,
	"@/lib/i18n": i18n
}

const { events, code } = compileWithReactCompiler("components/textEditor/index.tsx")
const compiled = { exports: {} as { default: React.ComponentType<HostProps> } }

compileFunction(code, ["require", "module", "exports"])(
	(id: string): unknown => {
		if (id in modules) {
			// ES module namespaces carry no marker for the output's CommonJS interop.
			return { __esModule: true, ...modules[id] }
		}

		if (id.startsWith("@babel/runtime/")) {
			return requireFromBabelPreset(id)
		}

		throw new Error(`The compiled TextEditor imports ${id}, which this test doesn't stub`)
	},
	compiled,
	compiled.exports
)

const TextEditor = compiled.exports.default

beforeEach(() => {
	domRender.mockClear()
})

afterEach(cleanup)

describe("the compiled TextEditor", () => {
	it("compiles", () => {
		expect(compilerFailures(events)).toEqual([])
	})

	it.each(["markdown", "richtext"] as const)("sends the %s seed once while its host re-renders with fresh callbacks", type => {
		const fresh = () =>
			React.createElement(TextEditor, {
				type,
				initialValue: "# note",
				onValueChange: () => {},
				onRendererDied: () => {}
			})
		const { rerender } = render(fresh())

		for (let i = 0; i < 5; i++) {
			rerender(fresh())
		}

		expect(domRender).toHaveBeenCalledOnce()
	})

	it("reports its page loading and loaded, without sending the seed again", () => {
		const onReadyChange = vi.fn()

		render(
			React.createElement(TextEditor, {
				type: "markdown",
				initialValue: "# note",
				onValueChange: () => {},
				onRendererDied: () => {},
				onReadyChange
			})
		)

		expect(onReadyChange.mock.calls).toEqual([[false]])

		act(() => domRender.mock.calls[0]?.[0].dom["onMessage"]?.({ nativeEvent: { data: JSON.stringify({ type: "ready" }) } }))

		expect(onReadyChange.mock.calls).toEqual([[false], [true]])
		expect(domRender).toHaveBeenCalledOnce()
	})

	it.each(["onContentProcessDidTerminate", "onRenderProcessGone"])("tells the latest callback that the renderer died: %s", event => {
		const first = vi.fn()
		const latest = vi.fn()
		const element = (onRendererDied: HostProps["onRendererDied"]) =>
			React.createElement(TextEditor, { type: "markdown", initialValue: "# note", onValueChange: () => {}, onRendererDied })
		const { rerender } = render(element(first))

		rerender(element(latest))
		domRender.mock.calls[0]?.[0].dom[event]?.()

		expect(first).not.toHaveBeenCalled()
		expect(latest).toHaveBeenCalledExactlyOnceWith({ written: false })
	})
})

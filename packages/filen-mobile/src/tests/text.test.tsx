// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { type TextProps } from "react-native"

const m = vi.hoisted(() => ({
	platform: { OS: "ios" },
	hostProps: [] as TextProps[]
}))

vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") }))
vi.mock("react-native", () => ({ Platform: m.platform }))
vi.mock("uniwind", () => ({ withUniwind: <T,>(component: T) => component }))
vi.mock("react-native-boost/runtime", () => ({
	NativeText: (props: TextProps) => {
		m.hostProps.push(props)

		return null
	}
}))

import Text from "@/components/ui/text"

function hostPropsOf(props: TextProps): TextProps | undefined {
	render(<Text {...props}>Recovery key</Text>)

	return m.hostProps.at(-1)
}

beforeEach(() => {
	m.platform.OS = "ios"
	m.hostProps.length = 0
})

afterEach(() => {
	cleanup()
})

describe("Text", () => {
	it("is an accessibility element on iOS, where the bare host text is not", () => {
		expect(hostPropsOf({})?.accessible).toBe(true)
		expect(hostPropsOf({ accessible: undefined })?.accessible).toBe(true)
	})

	it("leaves accessible unset on Android, where a text view is reachable as it is", () => {
		m.platform.OS = "android"

		expect(hostPropsOf({})?.accessible).toBeUndefined()
	})

	it("truncates with a tail ellipsis by default", () => {
		expect(hostPropsOf({ numberOfLines: 1 })?.ellipsizeMode).toBe("tail")
		expect(hostPropsOf({ numberOfLines: 1, ellipsizeMode: undefined })?.ellipsizeMode).toBe("tail")
	})

	it("keeps explicit values", () => {
		const props = hostPropsOf({ accessible: false, ellipsizeMode: "middle", className: "text-xs" })

		expect(props?.accessible).toBe(false)
		expect(props?.ellipsizeMode).toBe("middle")
		expect(props?.className).toBe("text-foreground text-xs")
	})
})

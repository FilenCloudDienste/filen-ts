// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest"
import { renderHook, render, act, fireEvent, screen, cleanup } from "@testing-library/react"
import { createElement, forwardRef, useImperativeHandle, useRef, type ReactNode } from "react"

const rn = vi.hoisted(() => ({
	keyboardListeners: new Set<() => void>(),
	signedIn: true,
	platform: { OS: "android" }
}))

vi.mock("react-native", () => {
	// A text field that, like the native one, reports blur only while it is focused.
	const TextInput = forwardRef(
		(
			props: {
				value: string
				accessibilityLabel: string
				inputAccessoryViewID?: string
				onChangeText: (text: string) => void
				onBlur: () => void
			},
			ref
		) => {
			const focused = useRef(false)
			const blur = (): void => {
				if (focused.current) {
					focused.current = false
					props.onBlur()
				}
			}

			useImperativeHandle(ref, () => ({
				focus: () => {
					focused.current = true
				},
				blur,
				isFocused: () => focused.current
			}))

			return createElement("input", {
				"aria-label": props.accessibilityLabel,
				"data-accessory-id": props.inputAccessoryViewID,
				value: props.value,
				onFocus: () => {
					focused.current = true
				},
				onChange: (event: { target: { value: string } }) => {
					focused.current = true
					props.onChangeText(event.target.value)
				},
				onBlur: blur
			})
		}
	)

	return {
		TextInput,
		Platform: rn.platform,
		InputAccessoryView: ({ nativeID, children }: { nativeID: string; children?: ReactNode }) =>
			createElement("div", { "data-testid": "accessory", "data-native-id": nativeID }, children),
		Pressable: ({ onPress, children }: { onPress: () => void; children: (state: { pressed: boolean }) => ReactNode }) =>
			createElement("button", { onClick: onPress }, children({ pressed: false })),
		Keyboard: {
			addListener: (_event: string, listener: () => void) => {
				rn.keyboardListeners.add(listener)

				return {
					remove: () => {
						rn.keyboardListeners.delete(listener)
					}
				}
			}
		}
	}
})
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("div", null, children) }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@/lib/auth", () => ({ default: { isSessionActive: () => rn.signedIn } }))

import { isFilesAtOncePreset, isTransferLimitPreset, parseFilesAtOnceInput } from "@filen/shared"
import { useCustomChoice, CustomNumberField } from "@/features/settings/components/customNumberField"

function renderField(shown = "7", label = "files") {
	const onValue = vi.fn()
	const onLeave = vi.fn()
	const rendered = render(
		createElement(CustomNumberField, {
			label,
			unitFor: value => (value === 1 ? "file" : "files"),
			shown,
			placeholder: "1–100",
			keyboardType: "number-pad",
			focusRequest: 0,
			parse: parseFilesAtOnceInput,
			onValue,
			onLeave
		})
	)
	const input = screen.getByLabelText<HTMLInputElement>(label)

	return { onValue, onLeave, input, rendered }
}

describe("CustomNumberField", () => {
	afterEach(() => {
		cleanup()
	})

	it("commits a typed value on blur, never per keystroke", () => {
		const { onValue, input } = renderField()

		fireEvent.change(input, { target: { value: "4" } })
		fireEvent.change(input, { target: { value: "42" } })

		expect(onValue).not.toHaveBeenCalled()

		fireEvent.blur(input)

		expect(onValue).toHaveBeenCalledExactlyOnceWith(42)
	})

	it("clamps a typed value and shows the unit for what it holds", () => {
		const { onValue, input } = renderField("1")

		expect(screen.getByText("file")).toBeTruthy()

		fireEvent.change(input, { target: { value: "500" } })

		expect(screen.getByText("files")).toBeTruthy()

		fireEvent.blur(input)

		expect(onValue).toHaveBeenCalledExactlyOnceWith(100)
	})

	it("reverts an invalid entry to what it showed", () => {
		const { onValue, onLeave, input } = renderField()

		fireEvent.change(input, { target: { value: "abc" } })
		fireEvent.blur(input)

		expect(onValue).not.toHaveBeenCalled()
		expect(onLeave).toHaveBeenCalledOnce()
		expect(input.value).toBe("7")
	})

	it("blurs and commits when the keyboard closes (Android back key)", () => {
		const { onValue, input } = renderField()

		fireEvent.change(input, { target: { value: "12" } })

		act(() => {
			for (const listener of rn.keyboardListeners) {
				listener()
			}
		})

		expect(onValue).toHaveBeenCalledExactlyOnceWith(12)
	})

	it("commits exactly once across blur, a later keyboard close and unmount", () => {
		const { onValue, onLeave, input, rendered } = renderField()

		fireEvent.change(input, { target: { value: "9" } })
		fireEvent.blur(input)

		act(() => {
			for (const listener of rn.keyboardListeners) {
				listener()
			}
		})

		rendered.unmount()

		expect(onValue).toHaveBeenCalledExactlyOnceWith(9)
		expect(onLeave).not.toHaveBeenCalled()
		expect(rn.keyboardListeners.size).toBe(0)
	})

	it("commits a pending value exactly once when the screen closes first", () => {
		const { onValue, input, rendered } = renderField()

		fireEvent.change(input, { target: { value: "30" } })

		rendered.unmount()

		expect(onValue).toHaveBeenCalledExactlyOnceWith(30)
	})

	it("on iOS, links each field to its own Done bar, and Done commits", () => {
		rn.platform.OS = "ios"

		try {
			const first = renderField("7", "first")
			const second = renderField("8", "second")
			const accessories = screen.getAllByTestId("accessory")
			const ids = accessories.map(accessory => accessory.getAttribute("data-native-id"))

			expect(ids).toHaveLength(2)
			expect(ids[0]).toBeTruthy()
			expect(ids[0]).not.toBe(ids[1])
			expect(first.input.getAttribute("data-accessory-id")).toBe(ids[0])
			expect(second.input.getAttribute("data-accessory-id")).toBe(ids[1])

			fireEvent.change(first.input, { target: { value: "15" } })
			fireEvent.click(screen.getAllByText("transfer_field_done")[0] as HTMLElement)

			expect(first.onValue).toHaveBeenCalledExactlyOnceWith(15)
			expect(second.onValue).not.toHaveBeenCalled()
		} finally {
			rn.platform.OS = "android"
		}
	})

	it("renders no Done bar on Android", () => {
		const { input } = renderField()

		expect(screen.queryByTestId("accessory")).toBeNull()
		expect(input.getAttribute("data-accessory-id")).toBeNull()
	})

	it("drops a pending value when the screen closes during a logout", () => {
		const { onValue, input, rendered } = renderField()

		fireEvent.change(input, { target: { value: "30" } })

		rn.signedIn = false

		try {
			rendered.unmount()
		} finally {
			rn.signedIn = true
		}

		expect(onValue).not.toHaveBeenCalled()
	})
})

describe("useCustomChoice", () => {
	it("shows a stored files-at-once value off the segments as Custom, and a segment value as not", () => {
		expect(renderHook(() => useCustomChoice(7, isFilesAtOncePreset)).result.current).toMatchObject({ active: true, custom: 7 })
		expect(renderHook(() => useCustomChoice(5, isFilesAtOncePreset)).result.current).toMatchObject({ active: false, custom: undefined })
		expect(renderHook(() => useCustomChoice(undefined, isFilesAtOncePreset)).result.current.active).toBe(false)
	})

	it("shows an off-list stored limit as Custom; unlimited (0) and listed limits are not", () => {
		expect(renderHook(() => useCustomChoice(1500, isTransferLimitPreset)).result.current).toMatchObject({ active: true, custom: 1500 })
		expect(renderHook(() => useCustomChoice(0, isTransferLimitPreset)).result.current.active).toBe(false)
		expect(renderHook(() => useCustomChoice(5120, isTransferLimitPreset)).result.current.active).toBe(false)
	})

	it("opens an empty field with a focus request, and closes it again when left without a value", () => {
		const { result } = renderHook(() => useCustomChoice(undefined, isFilesAtOncePreset))

		let remembered: number | undefined = 0

		act(() => {
			remembered = result.current.open()
		})

		expect(remembered).toBeUndefined()
		expect(result.current.active).toBe(true)
		expect(result.current.focusRequest).toBe(1)

		act(() => {
			result.current.left()
		})

		expect(result.current.active).toBe(false)
	})

	it("keeps the field open after an off-list commit and closes it after a listed one", () => {
		const { result } = renderHook(() => useCustomChoice(undefined, isFilesAtOncePreset))

		act(() => {
			result.current.open()
		})
		act(() => {
			result.current.committed(42)
		})

		expect(result.current).toMatchObject({ active: true, custom: 42 })

		act(() => {
			result.current.committed(5)
		})

		expect(result.current.active).toBe(false)
	})

	it("remembers a stored custom value when a preset is picked, and offers it back on Custom", () => {
		const { result, rerender } = renderHook(({ stored }: { stored: number | undefined }) => useCustomChoice(stored, isTransferLimitPreset), {
			initialProps: { stored: 1536 as number | undefined }
		})

		act(() => {
			result.current.close()
		})

		rerender({ stored: 5120 })

		expect(result.current.active).toBe(false)

		let remembered: number | undefined

		act(() => {
			remembered = result.current.open()
		})

		expect(remembered).toBe(1536)
		expect(result.current.focusRequest).toBe(0)
	})
})

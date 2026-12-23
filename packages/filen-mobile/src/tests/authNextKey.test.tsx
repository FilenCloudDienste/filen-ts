// @vitest-environment happy-dom
import { Module } from "node:module"
import { vi, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { type KeyboardEvent, type ReactNode, type Ref } from "react"

const mocks = vi.hoisted(() => ({
	login: vi.fn(async () => {}),
	register: vi.fn(async () => {})
}))

vi.mock("react-native", () => ({
	Platform: { OS: "ios" },
	Image: () => null,
	// Return submits, then ends editing unless submitBehavior is "submit": the native default of a single-line field.
	TextInput: ({
		ref,
		placeholder,
		value,
		onChangeText,
		onSubmitEditing,
		submitBehavior = "blurAndSubmit"
	}: {
		ref?: Ref<HTMLInputElement>
		placeholder: string
		value: string
		onChangeText: (text: string) => void
		onSubmitEditing?: () => void
		submitBehavior?: "submit" | "blurAndSubmit"
	}) => (
		<input
			ref={ref}
			aria-label={placeholder}
			value={value}
			onChange={event => {
				onChangeText(event.target.value)
			}}
			onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
				if (event.key !== "Enter") {
					return
				}

				onSubmitEditing?.()

				if (submitBehavior === "blurAndSubmit") {
					event.currentTarget.blur()
				}
			}}
		/>
	)
}))
vi.mock("react-i18next", async () => ({ ...(await import("@/tests/mocks/reactI18next")), Trans: () => null }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@filen/sdk-rs", async () => {
	const { ErrorKind, FilenSdkError } = await import("@/tests/mocks/sdkErrors")

	return { ErrorKind, FilenSdkError }
})
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/components/ui/view", () => ({
	default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
	KeyboardAwareScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: () => null }))
vi.mock("@/components/ui/header", () => ({ default: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("uniwind", () => ({ useUniwind: () => ({ theme: "dark" }), useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("expo", () => ({ reloadAppAsync: vi.fn(async () => {}) }))
vi.mock("@/lib/auth", () => ({ default: { login: mocks.login, register: mocks.register, prepareForReload: vi.fn() } }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: vi.fn(async () => null) }))
vi.mock("@/lib/openTrustedUrl", () => ({ openTrustedUrl: vi.fn() }))
vi.mock("@/features/auth/promptEmailAndRun", () => ({ promptEmailAndRun: vi.fn(async () => {}) }))
vi.mock("@/features/auth/queries/useRegisterCheck.query", () => ({ default: () => ({ status: "pending" }) }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => vi.fn() }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))

import Login from "@/features/auth/screens/login"
import Register from "@/features/auth/screens/register"

const PASSWORD = "Correct-Horse-Battery-9"

// Node cannot resolve the image assets that Metro turns into module ids.
const moduleInternals = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown }
const originalLoad = moduleInternals._load

function fill(label: string, value: string): HTMLElement {
	const input = screen.getByLabelText(label)

	input.focus()
	fireEvent.change(input, { target: { value } })

	return input
}

function pressReturn(input: HTMLElement): void {
	fireEvent.keyDown(input, { key: "Enter" })
}

beforeAll(() => {
	moduleInternals._load = function (request, ...rest) {
		return request.endsWith(".png") ? 1 : originalLoad.call(this, request, ...rest)
	}
})

afterAll(() => {
	moduleInternals._load = originalLoad
})

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
})

describe("return key on the auth forms", () => {
	it("moves from email to password on login, then signs in", async () => {
		render(<Login />)

		pressReturn(fill("email", "user@example.com"))

		expect(document.activeElement).toBe(screen.getByLabelText("password"))
		expect(mocks.login).not.toHaveBeenCalled()

		pressReturn(fill("password", PASSWORD))

		await vi.waitFor(() => {
			expect(mocks.login).toHaveBeenCalledExactlyOnceWith({
				email: "user@example.com",
				password: PASSWORD,
				twoFactorCode: undefined
			})
		})
	})

	it("moves from email to password to confirm password on register, then creates the account", async () => {
		render(<Register />)

		pressReturn(fill("email", "user@example.com"))

		expect(document.activeElement).toBe(screen.getByLabelText("password"))

		pressReturn(fill("password", PASSWORD))

		expect(document.activeElement).toBe(screen.getByLabelText("confirm_password"))
		expect(mocks.register).not.toHaveBeenCalled()

		pressReturn(fill("confirm_password", PASSWORD))

		await vi.waitFor(() => {
			expect(mocks.register).toHaveBeenCalledOnce()
		})
	})
})

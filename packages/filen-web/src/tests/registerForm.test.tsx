// @vitest-environment jsdom

// Register warns up front that a forgotten password means unrecoverable data, announces the password requirement, and
// keeps keyboard focus on something useful once a submit settles.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"

const { register, resend } = vi.hoisted(() => ({ register: vi.fn(), resend: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { register, resendRegistrationConfirmation: resend } }))
vi.mock("@/features/auth/queries/registerCheck", () => ({ useRegisterCheckQuery: () => ({ data: undefined }) }))
vi.mock("@/features/auth/lib/referral", () => ({ getReferral: () => ({}) }))

import { RegisterForm } from "@/features/auth/components/registerForm"

beforeEach(() => {
	register.mockReset()
	resend.mockReset()
})

afterEach(() => {
	cleanup()
})

// length>=10 with two character classes: the lowest tier that can submit.
const STRONG_ENOUGH_PASSWORD = "abcdefgh!!"

// Submits from the confirm field and drops its focus as a browser does once the field is disabled; jsdom keeps it.
function submitFromConfirmField(): void {
	render(<RegisterForm />)
	const confirm = screen.getByLabelText("Confirm password")

	fireEvent.change(screen.getByLabelText("Email"), { target: { value: "user@example.com" } })
	fireEvent.change(screen.getByLabelText("Password"), { target: { value: STRONG_ENOUGH_PASSWORD } })
	fireEvent.change(confirm, { target: { value: STRONG_ENOUGH_PASSWORD } })
	act(() => {
		confirm.focus()
	})
	fireEvent.submit(confirm)
	act(() => {
		confirm.blur()
	})

	expect(document.activeElement).toBe(document.body)
}

describe("RegisterForm", () => {
	it("shows the unrecoverable-password note after the password field", () => {
		render(<RegisterForm />)
		const note = screen.getByText("Filen can't reset your password. If you forget it, your data can't be recovered.")
		const password = screen.getByLabelText("Password", { exact: true })

		expect(note.className).toContain("text-muted-foreground")
		expect(password.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it("announces the requirement from a live region that is there before the first character", () => {
		const { container } = render(<RegisterForm />)
		const password = screen.getByLabelText("Password", { exact: true })
		const region = container.querySelector("[aria-live]")

		expect(region?.textContent).toBe("")

		fireEvent.change(password, { target: { value: "a" } })

		expect(region?.isConnected).toBe(true)
		expect(region?.textContent).toContain("Use at least 10 characters")
	})

	it("describes the password field by the requirement only while the password is too weak", () => {
		render(<RegisterForm />)
		const password = screen.getByLabelText("Password", { exact: true })

		expect(password.hasAttribute("aria-describedby")).toBe(false)

		fireEvent.change(password, { target: { value: "a" } })

		expect(document.getElementById(password.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
			"Use at least 10 characters"
		)

		fireEvent.change(password, { target: { value: STRONG_ENOUGH_PASSWORD } })

		expect(password.hasAttribute("aria-describedby")).toBe(false)
	})

	it("focuses the email field when a refused submit left the focus nowhere", async () => {
		const attempt = Promise.withResolvers<undefined>()
		register.mockReturnValue(attempt.promise)
		submitFromConfirmField()

		attempt.reject(new Error("refused"))

		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getByLabelText("Email"))
		})
	})

	it("leaves the focus where the user moved it during a refused submit", async () => {
		const attempt = Promise.withResolvers<undefined>()
		register.mockReturnValue(attempt.promise)
		render(<button type="button">Elsewhere</button>)
		submitFromConfirmField()
		const elsewhere = screen.getByRole("button", { name: "Elsewhere" })
		act(() => {
			elsewhere.focus()
		})

		attempt.reject(new Error("refused"))

		await waitFor(() => {
			expect(screen.getByLabelText("Email").hasAttribute("disabled")).toBe(false)
		})
		expect(document.activeElement).toBe(elsewhere)
	})

	it("focuses the confirmation message once the account exists, and keeps the resend button focusable while it sends", async () => {
		register.mockResolvedValue(undefined)
		resend.mockReturnValue(new Promise<void>(() => undefined))
		submitFromConfirmField()

		const message = await screen.findByText("Account created. Please check your email to confirm your address.")

		expect(document.activeElement).toBe(message)

		const button = screen.getByRole("button", { name: "Resend confirmation email" })
		fireEvent.click(button)
		fireEvent.click(button)

		expect(resend).toHaveBeenCalledTimes(1)
		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(button.hasAttribute("disabled")).toBe(false)
	})
})

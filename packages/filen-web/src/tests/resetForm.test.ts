// @vitest-environment jsdom

// The reset form's two-factor surface: there is no code field — the SDK cannot forward one — so a
// two-factor account always ends on the terminal "sign in to continue" panel that replaces the form.
// That panel is deliberately terminal: completePasswordReset posts the reset BEFORE its auto-login,
// so resubmitting would re-post with an already-spent token.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react"
import { createElement } from "react"
import "@/lib/i18n"

const { completePasswordReset, navigate } = vi.hoisted(() => ({ completePasswordReset: vi.fn(), navigate: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { completePasswordReset } }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("@/lib/sdk/session", () => ({ persistSession: vi.fn(), clearSession: vi.fn(), broadcastAuth: vi.fn() }))
vi.mock("@/lib/sdk/boot", () => ({ whenBootReady: vi.fn() }))

const { ResetForm } = await import("@/features/auth/components/resetForm")
const { rememberReturnTarget, takeSignInTarget } = await import("@/features/settings/lib/pendingPlans")

// length>=10 with lowercase+special only — ratePasswordStrength's "normal" tier, enough to submit.
const STRONG_ENOUGH_PASSWORD = "abcdefgh!!"

// Choosing a master-keys file takes submit down the DIRECT path, skipping the 4-stage skip-keys
// ceremony.
function fillForm(): void {
	fireEvent.change(screen.getByLabelText("Email"), { target: { value: "user@example.com" } })
	fireEvent.change(screen.getByLabelText("New password"), { target: { value: STRONG_ENOUGH_PASSWORD } })
	fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: STRONG_ENOUGH_PASSWORD } })
	fireEvent.change(screen.getByLabelText("Master keys file"), { target: { files: [new File(["k"], "k.txt")] } })
}

function sdkDto(kind: string): Record<string, string> {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

beforeEach(() => {
	vi.clearAllMocks()
	sessionStorage.clear()
	completePasswordReset.mockImplementation(() => new Promise(() => undefined))
})

afterEach(() => {
	cleanup()
})

describe("ResetForm — password requirement", () => {
	it("announces it from a live region that is there before the first character", () => {
		const { container } = render(createElement(ResetForm, { token: "reset-token" }))
		const password = screen.getByLabelText("New password")
		const region = container.querySelector("[aria-live]")

		expect(region?.textContent).toBe("")

		fireEvent.change(password, { target: { value: "a" } })

		expect(region?.isConnected).toBe(true)
		expect(region?.textContent).toContain("Use at least 10 characters")
		expect(region?.contains(document.getElementById(password.getAttribute("aria-describedby") ?? ""))).toBe(true)
	})
})

describe("ResetForm — terminal sign-in-required panel", () => {
	async function submitAndRejectWith(kind: string): Promise<void> {
		completePasswordReset.mockRejectedValue(sdkDto(kind))

		render(createElement(ResetForm, { token: "reset-token" }))

		fillForm()
		await waitFor(() => {
			expect(screen.getByText("Master keys imported (k.txt)")).toBeTruthy()
		})
		fireEvent.click(screen.getByRole("button", { name: "Reset password" }))

		await waitFor(() => {
			expect(screen.getByText("Password reset submitted — sign in to continue")).toBeTruthy()
		})
	}

	// The focused element holds both paragraphs, so a screen reader reads the outcome and the next step.
	function expectFocusOnOutcome(): void {
		expect(document.activeElement).not.toBe(document.body)
		expect(document.activeElement?.contains(screen.getByText("Password reset submitted — sign in to continue"))).toBe(true)
		expect(document.activeElement?.contains(screen.getByText(/could not sign you in automatically/))).toBe(true)
	}

	it("offers no code field: the SDK has no param to forward one under", () => {
		render(createElement(ResetForm, { token: "reset-token" }))

		expect(screen.queryByLabelText("Authenticator code")).toBeNull()
	})

	it("replaces the form when a two-factor account blocks the automatic sign-in", async () => {
		await submitAndRejectWith("Enter2fa")

		expect(screen.getByText(/could not sign you in automatically/)).toBeTruthy()
		// The form is gone: resubmitting would re-post the reset with an already-spent token.
		expect(screen.queryByRole("button", { name: "Reset password" })).toBeNull()
	})

	it("shows the same panel whichever two-factor kind the backend answers with", async () => {
		await submitAndRejectWith("Wrong2fa")

		expect(screen.getByText(/could not sign you in automatically/)).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Reset password" })).toBeNull()
	})

	it("moves the focus to what became of the reset", async () => {
		await submitAndRejectWith("Enter2fa")

		expectFocusOnOutcome()
	})

	it("moves the focus there from the ceremony's last dialog too", async () => {
		completePasswordReset.mockRejectedValue(sdkDto("Enter2fa"))
		render(createElement(ResetForm, { token: "reset-token" }))
		fireEvent.change(screen.getByLabelText("Email"), { target: { value: "user@example.com" } })
		fireEvent.change(screen.getByLabelText("New password"), { target: { value: STRONG_ENOUGH_PASSWORD } })
		fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: STRONG_ENOUGH_PASSWORD } })

		const submit = screen.getByRole("button", { name: "Reset password" })
		submit.focus()
		fireEvent.click(submit)
		for (const name of ["Continue", "Yes, I'm sure", "I understand"]) {
			fireEvent.click(await screen.findByRole("button", { name }))
		}
		const phrase = await screen.findByRole("textbox")
		fireEvent.change(phrase, { target: { value: "DELETE ALL MY DATA" } })
		fireEvent.click(screen.getByRole("button", { name: "Reset password and delete my data" }))

		await screen.findByText("Password reset submitted — sign in to continue")
		// Past the closing dialog's own focus return, which runs in a later task.
		await new Promise(resolve => setTimeout(resolve, 50))

		expectFocusOnOutcome()
	})

	it("sends the user to sign in with their new password", async () => {
		await submitAndRejectWith("Enter2fa")

		fireEvent.click(screen.getByRole("button", { name: "Go to sign in" }))

		expect(navigate).toHaveBeenCalledWith({ to: "/login" })
	})
})

// A refused reset only shows a toast, so the button that was pressed has to keep the focus for the retry.
describe("ResetForm — while the reset runs", () => {
	async function submitWithKeysFile(): Promise<HTMLElement> {
		render(createElement(ResetForm, { token: "reset-token" }))

		fillForm()
		await screen.findByText("Master keys imported (k.txt)")
		const submit = screen.getByRole("button", { name: "Reset password" })
		submit.focus()
		fireEvent.click(submit)

		return submit
	}

	it("keeps the submit button focusable, and usable again after a refusal", async () => {
		let refuse: (reason: unknown) => void = () => undefined
		completePasswordReset.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					refuse = reject
				})
		)
		const submit = await submitWithKeysFile()

		expect(submit.getAttribute("aria-disabled")).toBe("true")
		expect(submit.hasAttribute("disabled")).toBe(false)

		refuse(sdkDto("Server"))
		await waitFor(() => {
			expect(submit.getAttribute("aria-disabled")).not.toBe("true")
		})

		expect(submit.isConnected).toBe(true)
		expect(submit.hasAttribute("disabled")).toBe(false)
		expect(document.activeElement).toBe(submit)

		fireEvent.click(submit)

		expect(completePasswordReset).toHaveBeenCalledTimes(2)
	})

	it("starts no second attempt from the button or from Enter in a field", async () => {
		const submit = await submitWithKeysFile()

		fireEvent.click(submit)
		// What Enter in a field ends in when the submit button is not natively disabled.
		fireEvent.submit(screen.getByLabelText("Email"))

		expect(completePasswordReset).toHaveBeenCalledTimes(1)
	})

	it("stays natively disabled while the form is incomplete", () => {
		render(createElement(ResetForm, { token: "reset-token" }))

		expect(screen.getByRole("button", { name: "Reset password" }).hasAttribute("disabled")).toBe(true)
	})
})

// The automatic sign-in after a reset goes where a form sign-in goes: the page a signed-out visit asked for, else the
// configured start screen ("/" resolves it). Taking the target clears it, so it never reaches a later sign-in.
describe("ResetForm — landing after the automatic sign-in", () => {
	async function submitSuccessfully(): Promise<void> {
		completePasswordReset.mockResolvedValue("client-blob")

		render(createElement(ResetForm, { token: "reset-token" }))

		fillForm()
		await waitFor(() => {
			expect(screen.getByText("Master keys imported (k.txt)")).toBeTruthy()
		})
		fireEvent.click(screen.getByRole("button", { name: "Reset password" }))

		await waitFor(() => {
			expect(navigate).toHaveBeenCalledTimes(1)
		})
	}

	it("lands on the start screen when nothing was asked for", async () => {
		await submitSuccessfully()

		expect(navigate).toHaveBeenCalledWith({ to: "/" })
	})

	it("lands on the page a signed-out visit asked for and clears it", async () => {
		rememberReturnTarget("/notes/x")

		await submitSuccessfully()

		expect(navigate).toHaveBeenCalledWith({ href: "/notes/x" })
		expect(takeSignInTarget()).toBeNull()
	})
})

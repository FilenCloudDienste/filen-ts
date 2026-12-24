import { useEffect, useRef, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { cn, isPasswordStrongEnough, isValidEmail, ratePasswordStrength } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { getReferral } from "@/features/auth/lib/referral"
import { useRegisterCheckQuery } from "@/features/auth/queries/registerCheck"
import { useIsOnline } from "@/lib/useIsOnline"
import { Button, EXPLAINED_DISABLED_CLASS } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { StrengthMeter } from "@/features/auth/components/strengthMeter"
import { PasswordInput } from "@/features/auth/components/passwordInput"

const REGISTER_CHECK_LEARN_MORE_URL = "https://filen.io/hub/free-10-gb-at-signup-eligibility-check-before-creating-an-account/"

// Self-contained: decides on its own whether it has anything to show, so the form never needs to
// know the query exists. Renders only on POSITIVE eligibility — a failed check and a genuine
// ineligible result collapse to the same "show nothing" outcome (see registerCheck.ts), so this
// never asserts a negative the check couldn't actually confirm.
function EligibilityBanner() {
	const { t } = useTranslation("auth")
	const registerCheckQuery = useRegisterCheckQuery()

	if (!registerCheckQuery.data?.ok) {
		return null
	}

	return (
		<div className="flex items-center gap-3 rounded-2xl bg-muted px-3 py-2 text-sm">
			<p className="flex-1">{t("registerCheckEligible")}</p>
			<a
				href={REGISTER_CHECK_LEARN_MORE_URL}
				target="_blank"
				rel="noreferrer"
				className="shrink-0 text-primary underline-offset-4 hover:underline"
			>
				{t("registerCheckLearnMore")}
			</a>
		</div>
	)
}

function RegisterForm() {
	const { t } = useTranslation(["auth", "common"])
	const isOnline = useIsOnline()
	const [email, setEmail] = useState("")
	const [password, setPassword] = useState("")
	const [confirmPassword, setConfirmPassword] = useState("")
	const [pending, setPending] = useState(false)
	const [resendPending, setResendPending] = useState(false)
	const [registered, setRegistered] = useState(false)
	const [failedAttempts, setFailedAttempts] = useState(0)
	const emailRef = useRef<HTMLInputElement>(null)
	const registeredRef = useRef<HTMLParagraphElement>(null)

	// Disabling the form while a submit runs drops the focus to the page. After a failure, once the fields are enabled
	// again, it goes to the email (a refusal is mostly about the address), unless the user moved it elsewhere meanwhile.
	useEffect(() => {
		if (failedAttempts > 0 && (document.activeElement === null || document.activeElement === document.body)) {
			emailRef.current?.focus()
		}
	}, [failedAttempts])

	// The message replaces the form and names the next step; focused, it is read out.
	useEffect(() => {
		if (registered) {
			registeredRef.current?.focus()
		}
	}, [registered])

	const emailValid = isValidEmail(email)
	const passwordStrength = password.length > 0 ? ratePasswordStrength(password) : null
	const passwordsMatch = password.length > 0 && password === confirmPassword
	// Inline, non-blocking feedback for why the submit button below is disabled — gated on the
	// confirm field actually having content so an untouched empty form never shows red text.
	const passwordsMismatched = confirmPassword.length > 0 && !passwordsMatch
	// Minimum-strength gate, shared with the reset form via isPasswordStrongEnough (weak is the only
	// blocked tier — the meter's weak state explains why). isOnline proactively disables the button
	// rather than leaving a real network failure to surface only as the SDK's own error toast.
	const canSubmit = emailValid && passwordsMatch && isPasswordStrongEnough(passwordStrength) && isOnline

	async function handleSubmit(e: SubmitEvent): Promise<void> {
		e.preventDefault()

		if (!canSubmit) {
			return
		}

		setPending(true)

		try {
			await sdkApi.register({
				email: email.trim(),
				password,
				...getReferral()
			})
			setRegistered(true)
		} catch (err) {
			setFailedAttempts(prev => prev + 1)
			toast.error(errorLabel(err))
		} finally {
			setPending(false)
		}
	}

	async function handleResend(): Promise<void> {
		setResendPending(true)

		try {
			await sdkApi.resendRegistrationConfirmation(email.trim())
			// Non-revealing by design: fires on ANY resolve, never confirming account existence or
			// confirmation status.
			toast.success(t("resendConfirmationSent"))
		} catch (err) {
			// A network/server failure is not "email sent" — LABEL-FIRST.
			toast.error(errorLabel(err))
		} finally {
			setResendPending(false)
		}
	}

	if (registered) {
		return (
			<div className="flex flex-col items-center gap-4 text-center">
				<p
					ref={registeredRef}
					tabIndex={-1}
					className="text-sm text-muted-foreground outline-none"
				>
					{t("accountCreatedCheckEmail")}
				</p>
				<Button
					type="button"
					variant="outline"
					className={cn("w-full", EXPLAINED_DISABLED_CLASS)}
					disabled={resendPending}
					// Natively disabled it would drop the focus while it sends.
					focusableWhenDisabled
					onClick={() => {
						void handleResend()
					}}
				>
					{resendPending && <Spinner data-icon="inline-start" />}
					{t("resendConfirmation")}
				</Button>
			</div>
		)
	}

	return (
		<div className="flex flex-col gap-6">
			<form
				onSubmit={e => {
					void handleSubmit(e)
				}}
				className="flex flex-col gap-6"
			>
				<FieldGroup>
					<Field>
						<FieldLabel htmlFor="register-email">{t("registerEmail")}</FieldLabel>
						<Input
							id="register-email"
							ref={emailRef}
							type="email"
							autoComplete="email"
							placeholder={t("registerEmailPlaceholder")}
							value={email}
							disabled={pending}
							onChange={e => {
								setEmail(e.target.value)
							}}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor="register-password">{t("registerPassword")}</FieldLabel>
						<PasswordInput
							id="register-password"
							aria-describedby={passwordStrength === "weak" ? "register-password-requirement" : undefined}
							autoComplete="new-password"
							value={password}
							disabled={pending}
							onChange={e => {
								setPassword(e.target.value)
							}}
						>
							<StrengthMeter
								tier={passwordStrength}
								requirementId="register-password-requirement"
							/>
						</PasswordInput>
						<p className="text-xs text-muted-foreground">{t("registerPasswordWarning")}</p>
					</Field>
					<Field>
						<FieldLabel htmlFor="register-confirm-password">{t("registerConfirmPassword")}</FieldLabel>
						<PasswordInput
							id="register-confirm-password"
							error={passwordsMismatched && t("passwordsDoNotMatch")}
							autoComplete="new-password"
							value={confirmPassword}
							disabled={pending}
							onChange={e => {
								setConfirmPassword(e.target.value)
							}}
						/>
					</Field>
				</FieldGroup>
				<Button
					type="submit"
					className="w-full"
					disabled={!canSubmit || pending}
					title={!isOnline ? t("common:offlineActionDisabled") : undefined}
				>
					{pending && <Spinner data-icon="inline-start" />}
					{t("registerSubmit")}
				</Button>
			</form>
			<EligibilityBanner />
		</div>
	)
}

export { RegisterForm }

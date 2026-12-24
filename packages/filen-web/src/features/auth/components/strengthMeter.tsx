import { useTranslation } from "react-i18next"
import { cn, PASSWORD_LONG_LENGTH, PASSWORD_MIN_LENGTH, type PasswordStrength } from "@filen/shared"

const STRENGTH_STEP: Record<PasswordStrength, number> = {
	weak: 1,
	normal: 2,
	strong: 3,
	best: 4
}

// Four distinct hues, one per tier — destructive flags weak (consistent with how destructive
// already marks invalid state everywhere else in this app), the rest borrow the same default
// Tailwind palette entries already used for non-semantic accents elsewhere in this app (e.g.
// driveRow.tsx's amber-500 favorite star).
const STRENGTH_FILL_CLASS: Record<PasswordStrength, string> = {
	weak: "bg-destructive",
	normal: "bg-yellow-500",
	strong: "bg-blue-500",
	best: "bg-green-500"
}

// The label is the only text naming the tier, so each shade clears 4.5:1 on the card in both themes; the
// bar keeps its 500 fills. destructive is already a per-theme token. The 500 shades fall to ~1.9-3.8:1 on
// the light card, so light goes darker: yellow-700 4.9:1, blue-600 5.3:1, green-700 4.9:1; dark keeps a
// lighter shade: yellow-500 9.3:1, blue-400 6.7:1, green-500 8.0:1.
const STRENGTH_TEXT_CLASS: Record<PasswordStrength, string> = {
	weak: "text-destructive",
	normal: "text-yellow-700 dark:text-yellow-500",
	strong: "text-blue-600 dark:text-blue-400",
	best: "text-green-700 dark:text-green-500"
}

const STRENGTH_LABEL_KEY = {
	weak: "passwordStrengthWeak",
	normal: "passwordStrengthNormal",
	strong: "passwordStrengthStrong",
	best: "passwordStrengthBest"
} as const satisfies Record<PasswordStrength, string>

// Live strength feedback shared by the register, reset and change-password forms. Width steps in quarters
// rather than a continuous scale, per a simple width-stepped bar. The forms gate their submit on
// isPasswordStrongEnough (weak is the only blocked tier), so the weak tier also renders the
// minimum-requirement helper here — the gate's explanation lives in one place and the forms cannot diverge.
//
// Rendered unconditionally, with a null tier while the password is empty: the first character already rates
// weak, and a live region inserted together with its text is commonly missed by screen readers. While empty it
// is zero-height but still a flex item, so the enclosing Field's gap-3 is cancelled.
function StrengthMeter({
	tier,
	requirementId
}: {
	tier: PasswordStrength | null
	// The id the requirement carries, for the input's aria-describedby; it exists only while the tier is weak.
	requirementId?: string
}) {
	const { t } = useTranslation("auth")

	return (
		<div className={cn("flex flex-col gap-1", tier === null && "-mt-3")}>
			{tier !== null && (
				<div className="h-1 w-full overflow-hidden rounded-full bg-muted">
					<div
						className={cn("h-full rounded-full transition-all", STRENGTH_FILL_CLASS[tier])}
						style={{ width: `${String((STRENGTH_STEP[tier] / 4) * 100)}%` }}
					/>
				</div>
			)}
			{tier !== null && <p className={cn("text-xs font-medium", STRENGTH_TEXT_CLASS[tier])}>{t(STRENGTH_LABEL_KEY[tier])}</p>}
			<div aria-live="polite">
				{tier === "weak" && (
					<p
						id={requirementId}
						className="text-xs text-destructive"
					>
						{t("passwordStrengthTooWeak", { min: PASSWORD_MIN_LENGTH, long: PASSWORD_LONG_LENGTH })}
					</p>
				)}
			</div>
		</div>
	)
}

export { StrengthMeter }

import { useTranslation } from "react-i18next"
import { cn } from "@filen/shared"

// The caps-lock hint under a password field (useCapsLock drives `active`), shared by every
// account-password field in the app, settings included.
//
// Rendered unconditionally with only its TEXT toggled: a live region must already be in the a11y tree
// when its content changes, so an already-populated role=status inserted on demand is commonly missed by
// screen readers. While empty it is zero-height but still a flex item, so the enclosing Field's gap-3 is
// cancelled — otherwise every password field would permanently carry one extra line of space.
//
// yellow-500 sits at ~1.9:1 on the light theme's card and yellow-600 at 2.9:1, so light takes yellow-700 (4.9:1), as the
// strength meter's label does.
function CapsLockWarning({ active }: { active: boolean }) {
	const { t } = useTranslation("auth")

	return (
		<p
			role="status"
			className={cn("text-xs text-yellow-700 dark:text-yellow-500", !active && "-mt-3")}
		>
			{active ? t("capsLockOn") : ""}
		</p>
	)
}

export { CapsLockWarning }

import type { UserAccountSubs } from "@filen/sdk-rs"
import { eligibleWithdrawals } from "@/features/settings/lib/billing"
import { useBillingClock } from "@/features/settings/hooks/useBillingClock"

// The account menu's withdrawal entry: the contract whose window closes first, present while any window is open and
// gone the moment the last one closes.
export function useWithdrawalNotice(subs: readonly UserAccountSubs[]): { now: number; sub: UserAccountSubs | undefined } {
	const now = useBillingClock(subs)

	return { now, sub: eligibleWithdrawals(subs, now)[0] }
}

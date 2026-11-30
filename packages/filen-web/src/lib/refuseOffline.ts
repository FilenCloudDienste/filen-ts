import { toast } from "sonner"
import { onlineManager } from "@tanstack/react-query"
import { i18n } from "@/lib/i18n"

// The library gate of an action that needs the network (a job, a transfer, a retry): true, after the offline toast,
// when it must not start. Each user action passes it once, at the entry point its handler calls.
export function refuseOffline(): boolean {
	if (onlineManager.isOnline()) {
		return false
	}

	toast.error(i18n.t("common:offlineActionDisabled"))

	return true
}

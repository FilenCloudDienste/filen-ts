import { toast } from "sonner"
import { desktopPlatform } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import type { AnonDownloadOutcome } from "@/features/publicLinks/lib/download"

export type FailedAnonDownload = Extract<AnonDownloadOutcome, { status: "too-large" | "error" }>

export type DownloadSubject = "file" | "directory" | "selection"

export const TOO_LARGE_KEYS = {
	file: "downloadTooLarge",
	directory: "downloadDirectoryTooLarge",
	selection: "downloadSelectionTooLarge"
} as const satisfies Record<DownloadSubject, string>

// The way out (another browser or the desktop app) is advice for a browser only.
export function withTooLargeAdvice(message: string, advice: string): string {
	return desktopPlatform() === undefined ? `${message} ${advice}` : message
}

// A public-link download that failed with its inline notice's place no longer on screen: nothing else on the page
// tells of it (there is no transfers row). `name` is what was being saved.
export function toastAnonDownloadFailed(name: string, outcome: FailedAnonDownload, subject: DownloadSubject): void {
	toast.error(i18n.t("transfers:transfersDownloadFailed", { name }), {
		description:
			outcome.status === "error"
				? errorLabel(outcome.dto)
				: withTooLargeAdvice(i18n.t(`publicLinks:${TOO_LARGE_KEYS[subject]}`), i18n.t("publicLinks:downloadTooLargeAdvice"))
	})
}

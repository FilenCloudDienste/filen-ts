import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { useDismissBootSplash } from "@/lib/bootSplash"
import { reloadToCapabilityReturn } from "@/lib/capabilityReturn"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"

// Full-screen centred notice for the terminal/capability pages and the router's not-found page. Must
// stay free of SDK imports: /no-coi and /no-opfs render when the SDK never booted.
export function FullScreenNotice({
	icon,
	destructive,
	title,
	description,
	children
}: {
	icon: ReactNode
	destructive?: boolean
	title: ReactNode
	description?: ReactNode
	children: ReactNode
}) {
	// The first screen of a boot that never reaches the app: a capability page, the boot error or a 404.
	useDismissBootSplash()

	return (
		// Desktop: the bare canvas moves the window and keeps clear of the Windows/Linux controls band.
		<div className="flex min-h-svh items-center justify-center bg-canvas p-6 pt-[max(1.5rem,var(--window-inset-top))] text-foreground app-region-chrome">
			<Empty className="max-w-md app-region-no-drag">
				<EmptyHeader>
					<EmptyMedia className={cn(destructive && "bg-destructive/10 text-destructive")}>{icon}</EmptyMedia>
					<EmptyTitle>{title}</EmptyTitle>
					{description ? <EmptyDescription>{description}</EmptyDescription> : null}
				</EmptyHeader>
				<EmptyContent>{children}</EmptyContent>
			</Empty>
		</div>
	)
}

// On a capability page, loads the URL that page replaced; elsewhere a plain reload.
export function ReloadButton() {
	const { t } = useTranslation()

	return <Button onClick={reloadToCapabilityReturn}>{t("reload")}</Button>
}

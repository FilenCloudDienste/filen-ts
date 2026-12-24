import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { ExternalLinkIcon } from "lucide-react"
import { useShallow } from "zustand/shallow"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Switch } from "@/components/ui/switch"
import { ActionRow } from "@/features/desktop/components/actionRow"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"
import {
	abandonFileProvider,
	fileProviderCanAbandon,
	fileProviderErrorLabel,
	openFileProviderSettings,
	revealFileProvider,
	setFileProviderEnabled,
	useFileProviderStatus,
	useFileProviderStore
} from "@/features/mounts/lib/fileProviderStore"
import {
	FILE_PROVIDER_CALLOUT_KEY,
	FILE_PROVIDER_CALLOUT_TONE,
	FILE_PROVIDER_STATUS_KEY,
	FILE_PROVIDER_STATUS_TONE,
	fileProviderCallouts,
	fileProviderTextKey
} from "@/features/mounts/lib/fileProviderStatus.logic"
import { FINDER_ROLE } from "@/features/mounts/lib/mountsRoles"
import { RoleHero } from "@/features/mounts/components/roleHero"
import { RoleStatusDot } from "@/features/mounts/components/roleStatus"
import { desktopPlatform } from "@/lib/desktop"
import type { MountsKey } from "@/lib/i18n"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"

// A Filen in Finder text in the platform's wording (Filen in File Explorer on Windows).
function useFileProviderText(): (key: MountsKey) => string {
	const { t } = useTranslation("mounts")
	const platform = desktopPlatform()

	return key => t(fileProviderTextKey(key, platform))
}

// Filen in Finder at a glance: its state and switch, and Open in Finder while it shows there. In the overview its title
// links to its page; on the page the title is its state, over what it does.
export function FinderHero({ overview }: { overview: boolean }) {
	const { t } = useTranslation("mounts")
	const text = useFileProviderText()
	const { status, enabled, locked, openable } = useFileProviderStatus()
	const tone = FILE_PROVIDER_STATUS_TONE[status]
	const statusLabel = t(FILE_PROVIDER_STATUS_KEY[status])

	// Def in features/mounts/lib/keymap.ts: the switch, on its own page, under the switch's own gate.
	useAction(
		"mounts.toggleRole",
		event => {
			event.preventDefault()

			if (!locked) {
				void setFileProviderEnabled(!enabled)
			}
		},
		{ ...OUTSIDE_OVERLAYS, enabled: !overview },
		[locked, enabled]
	)

	return (
		<RoleHero
			role={FINDER_ROLE}
			tone={tone}
			title={
				overview ? (
					<Link
						to="/mounts/$role"
						params={{ role: FINDER_ROLE }}
						className="rounded-md focus-ring outline-none hover:underline hover:underline-offset-4"
					>
						{text("mountsFinder")}
					</Link>
				) : (
					statusLabel
				)
			}
			status={
				overview ? (
					<>
						<RoleStatusDot tone={tone} />
						<span className="truncate">{statusLabel}</span>
					</>
				) : (
					<span className="line-clamp-2">{text("finderDescription")}</span>
				)
			}
			control={
				<Switch
					checked={enabled}
					disabled={locked}
					aria-label={text("finderEnable")}
					onCheckedChange={next => {
						void setFileProviderEnabled(next)
					}}
				/>
			}
		>
			<ActionRow
				label={text("finderOpen")}
				description={text("finderOpenDescription")}
				action={t("finderOpenAction")}
				disabled={!openable}
				icon={<ExternalLinkIcon data-icon="inline-start" />}
				run={revealFileProvider}
			/>
		</RoleHero>
	)
}

// Windows: removes the Filen directory the shell holds from File Explorer anyway, only once the user confirmed what that
// keeps and loses; the button and the dialog wait while the removal runs.
function RemoveHeldRoot() {
	const { t } = useTranslation(["mounts", "common"])
	const [confirming, setConfirming] = useState(false)
	const [removing, setRemoving] = useState(false)

	if (!fileProviderCanAbandon()) {
		return null
	}

	const remove = async (): Promise<void> => {
		setRemoving(true)

		try {
			await abandonFileProvider()
		} finally {
			setRemoving(false)
			setConfirming(false)
		}
	}

	return (
		<>
			<Button
				variant="outline"
				size="xs"
				disabled={removing}
				onClick={() => {
					setConfirming(true)
				}}
			>
				{t("explorerRemoveAnyway")}
			</Button>
			<ConfirmDialog
				open={confirming}
				pending={removing}
				destructive
				title={t("explorerAbandonTitle")}
				body={t("explorerAbandonBody")}
				confirmLabel={t("explorerRemoveAnyway")}
				cancelLabel={t("common:cancel")}
				onOpenChange={next => {
					if (!next) {
						setConfirming(false)
					}
				}}
				onConfirm={() => {
					void remove()
				}}
			/>
		</>
	)
}

// Why Filen in Finder is off or not showing, and what to do: move the app, the app lock, the System Settings switch,
// a failed registration, the failure the shell tells (Windows), or the last failure.
export function FinderCallouts() {
	const { t } = useTranslation("mounts")
	const text = useFileProviderText()
	const callouts = useFileProviderStore(
		useShallow(({ state, pending, failure }) => fileProviderCallouts(state, pending, failure?.code ?? null))
	)
	const error = useFileProviderStore(state => state.failure?.code ?? null)
	const stateFailure = useFileProviderStore(state => state.state?.failure ?? null)

	return callouts.map(callout => (
		<DesktopCallout
			key={callout}
			tone={FILE_PROVIDER_CALLOUT_TONE[callout]}
			action={
				callout === "needsEnabling" ? (
					<Button
						variant="outline"
						size="xs"
						onClick={openFileProviderSettings}
					>
						{t("finderOpenSettings")}
					</Button>
				) : callout === "rootHeld" ? (
					<RemoveHeldRoot />
				) : undefined
			}
		>
			{callout === "error"
				? fileProviderErrorLabel(error ?? "unknown")
				: callout === "failed"
					? fileProviderErrorLabel(stateFailure ?? "unknown")
					: text(FILE_PROVIDER_CALLOUT_KEY[callout])}
		</DesktopCallout>
	))
}

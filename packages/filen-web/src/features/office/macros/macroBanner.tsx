import { Fragment } from "react"
import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import { sanitizeDisplay } from "@filen/office/core/macros/display"
import type { MacroDisplayField } from "@filen/office/core/macros/limits"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { EXPLAINED_DISABLED_CLASS } from "@/components/ui/tooltipIconButton"
import { MACRO_STOMPING_WARNING, macroBannerModel, type MacroBannerConsent } from "@/features/office/macros/macroUi.logic"

// The macro banner of the sheet, docx and deck chrome.
//
// - It shows that the file has macros, which language, and the signature state, never a certificate's name: anyone can
//   put any name in a self-made certificate, so names appear only in View code's details panel, labelled unverified.
// - The stomping warning is shown together with the signature state, never instead of it.
// - A project that cannot be read still says the file contains macros.
// - Consent enables, it never runs: the enabled banner offers [Run macro…], nothing starts on its own.
//
// Every attacker string anywhere in the macro UI goes through MacroText: the one sanitizer (display.ts) and a <bdi>, so
// it cannot reorder the fixed text around it. In a translated sentence it is a component of <Trans>, never one of its
// values, so the markup Trans parses never holds attacker text.

// An attacker string as text: sanitized for its field and isolated in a <bdi>.
export function MacroText({ text, field, className }: { text: string; field: MacroDisplayField; className?: string }) {
	return <bdi className={className}>{sanitizeDisplay(text, field)}</bdi>
}

// A dotted name (Module.Proc, Library.Module.Proc): each part is its own name, sanitized and capped on its own,
// joined by a fixed ".", so a long module name never hides the procedure's.
export function MacroQualifiedName({ parts, className, id }: { parts: readonly string[]; className?: string; id?: string }) {
	return (
		<span
			id={id}
			className={className}
		>
			{parts.map((part, index) => (
				<Fragment
					// The parts are positional and never reorder.
					key={index}
				>
					{index > 0 && "."}
					<MacroText
						text={part}
						field="name"
					/>
				</Fragment>
			))}
		</span>
	)
}

export interface MacroBannerProps {
	inspection: MacroInspection
	consent: MacroBannerConsent
	onViewCode: () => void
	onEnable: () => void
	onRunMacro: () => void
	onDisable: () => void
	// A run or its prompt is in progress: [Run macro…] and [Disable] wait for it.
	busy?: boolean
	// The project is read again before consent is asked: [Enable…] waits for it.
	enablePending?: boolean
	// Macros can run where the document is shown (false in a read-only view: View code only). Default true.
	runnable?: boolean
	className?: string
}

export function MacroBanner({
	inspection,
	consent,
	onViewCode,
	onEnable,
	onRunMacro,
	onDisable,
	busy,
	enablePending,
	runnable,
	className
}: MacroBannerProps) {
	const { t } = useTranslation("preview")
	const model = macroBannerModel(t, inspection, consent)

	if (model === null) {
		return null
	}

	const enabled = runnable !== false && (model.state === "enabledSession" || model.state === "enabledRemembered")
	const isBusy = busy === true
	const Icon = enabled ? ShieldCheckIcon : ShieldAlertIcon

	return (
		<div
			role="region"
			aria-label={t("previewOfficeMacroBannerLabel")}
			data-state={model.state}
			className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted/50 px-3 py-2 text-sm", className)}
		>
			<Icon
				aria-hidden
				className={cn("size-4 shrink-0", model.warning ? "text-destructive" : "text-muted-foreground")}
			/>
			<p className="min-w-0 flex-1 basis-64">
				<span data-slot="macro-banner-message">{model.message}</span>
				{model.stomped && (
					<>
						{" "}
						<span
							data-slot="macro-banner-stomping"
							className="font-medium text-destructive"
						>
							{t(MACRO_STOMPING_WARNING)}
						</span>
					</>
				)}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				{enabled && (
					<Button
						size="sm"
						disabled={isBusy}
						onClick={onRunMacro}
					>
						{t("previewOfficeMacroRunMacro")}
					</Button>
				)}
				{model.viewable && (
					<Button
						size="sm"
						variant="outline"
						onClick={onViewCode}
					>
						{t("previewOfficeMacroViewCode")}
					</Button>
				)}
				{model.state === "disabled" && runnable !== false && (
					<Button
						size="sm"
						variant="outline"
						disabled={enablePending === true}
						focusableWhenDisabled
						aria-busy={enablePending === true}
						className={EXPLAINED_DISABLED_CLASS}
						onClick={onEnable}
					>
						{enablePending === true && (
							<Spinner
								data-icon="inline-start"
								aria-hidden
							/>
						)}
						{t("previewOfficeMacroEnable")}
					</Button>
				)}
				{enabled && (
					<Button
						size="sm"
						variant="ghost"
						disabled={isBusy}
						onClick={onDisable}
					>
						{t("previewOfficeMacroDisable")}
					</Button>
				)}
			</div>
		</div>
	)
}

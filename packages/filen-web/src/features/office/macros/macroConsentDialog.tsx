import { useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import type { MacroFinding, MacroRefusalKind } from "@filen/office/core/macros/lang/bytecode"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { MacroText } from "@/features/office/macros/macroBanner"
import { MACRO_REFUSAL_LABELS } from "@/features/office/macros/macroUi.logic"

// The consent dialog behind the banner's [Enable…]. It explains the
// sandbox, lists what the code tries to do that the sandbox refuses (found at parse time, before anything runs), and
// offers "remember for this file" only when the file has a uuid to bind to (consent.ts canRemember). Enabling never
// runs anything.

// Findings listed per kind; the project keeps at most MACRO_MAX_REFUSALS distinct ones, this only bounds the DOM.
const MAX_NAMES_PER_KIND = 20

interface FindingGroup {
	readonly kind: MacroRefusalKind
	readonly count: number
	readonly findings: MacroFinding[]
}

function groupFindings(findings: readonly MacroFinding[]): FindingGroup[] {
	const groups = new Map<MacroRefusalKind, { count: number; findings: MacroFinding[] }>()

	for (const finding of findings) {
		let group = groups.get(finding.kind)

		if (group === undefined) {
			group = { count: 0, findings: [] }
			groups.set(finding.kind, group)
		}

		group.count += finding.count

		if (group.findings.length < MAX_NAMES_PER_KIND) {
			group.findings.push(finding)
		}
	}

	return Array.from(groups, ([kind, group]) => ({ kind, count: group.count, findings: group.findings }))
}

export interface MacroConsentDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	fileName: string
	// consent.ts canRemember: false without a uuid (the switch is not shown at all).
	canRemember: boolean
	// Refused constructs found without running the code; undefined while they are still being found, null when they
	// could not be found.
	findings: readonly MacroFinding[] | null | undefined
	onEnable: (remember: boolean) => void
	pending?: boolean
}

export function MacroConsentDialog({ open, onOpenChange, fileName, canRemember, findings, onEnable, pending }: MacroConsentDialogProps) {
	const { t } = useTranslation("preview")
	const [remember, setRemember] = useState(false)
	// Each opening, and each file, starts with remember off: a choice left from a cancelled opening never turns a
	// session-only consent into a remembered one.
	const session = `${String(open)}\u0000${fileName}`
	const [rememberSession, setRememberSession] = useState(session)

	if (rememberSession !== session) {
		setRememberSession(session)
		setRemember(false)
	}

	const isPending = pending === true
	const groups = findings === undefined || findings === null ? [] : groupFindings(findings)

	return (
		<Dialog
			open={open}
			onOpenChange={next => {
				if (!isPending || next) {
					onOpenChange(next)
				}
			}}
		>
			<DialogContent
				className="sm:max-w-lg"
				closeButtonDisabled={isPending}
			>
				<DialogHeader>
					<DialogTitle>
						<Trans
							t={t}
							i18nKey="previewOfficeMacroConsentTitle"
							components={{
								name: (
									<MacroText
										text={fileName}
										field="fileName"
									/>
								)
							}}
						/>
					</DialogTitle>
					<DialogDescription>{t("previewOfficeMacroConsentBody")}</DialogDescription>
				</DialogHeader>
				{findings === undefined ? (
					<p className="flex items-center gap-2 text-muted-foreground">
						<Spinner />
						{t("previewOfficeMacroConsentChecking")}
					</p>
				) : findings === null ? (
					<p
						data-slot="macro-consent-findings"
						className="text-muted-foreground"
					>
						{t("previewOfficeMacroConsentUnchecked")}
					</p>
				) : groups.length === 0 ? (
					<p
						data-slot="macro-consent-findings"
						className="text-muted-foreground"
					>
						{t("previewOfficeMacroConsentNothingBlocked")}
					</p>
				) : (
					<div
						data-slot="macro-consent-findings"
						className="flex max-h-60 flex-col gap-2 overflow-y-auto"
					>
						<p>{t("previewOfficeMacroConsentBlockedIntro")}</p>
						<ul className="flex flex-col gap-1.5">
							{groups.map(group => (
								<li key={group.kind}>
									<span className="font-medium">{t(MACRO_REFUSAL_LABELS[group.kind])}</span>
									<span className="text-muted-foreground">{` (${String(group.count)})`}</span>
									<ul className="ml-4 text-muted-foreground">
										{group.findings.map(finding => (
											<li
												key={`${finding.module}\u0000${finding.name}\u0000${String(finding.line)}\u0000${String(finding.col)}`}
											>
												<Trans
													t={t}
													i18nKey="previewOfficeMacroConsentFinding"
													values={{ line: finding.line }}
													components={{
														name: (
															<MacroText
																text={finding.name}
																field="name"
															/>
														),
														module: (
															<MacroText
																text={finding.module}
																field="name"
															/>
														)
													}}
												/>
											</li>
										))}
									</ul>
								</li>
							))}
						</ul>
					</div>
				)}
				{canRemember && (
					<Label>
						<Switch
							checked={remember}
							disabled={isPending}
							onCheckedChange={setRemember}
						/>
						{t("previewOfficeMacroConsentRemember")}
					</Label>
				)}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={isPending}
						onClick={() => {
							onOpenChange(false)
						}}
					>
						{t("previewOfficeMacroCancel")}
					</Button>
					<Button
						disabled={isPending}
						onClick={() => {
							onEnable(canRemember && remember)
						}}
					>
						{isPending && <Spinner data-icon="inline-start" />}
						{t("previewOfficeMacroConsentEnable")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

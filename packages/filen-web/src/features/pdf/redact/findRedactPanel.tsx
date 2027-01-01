import { useId, useState, type Ref } from "react"
import { useTranslation } from "react-i18next"
import { useVirtualList } from "@/lib/virtualList"
import { XIcon } from "lucide-react"
import {
	REDACTION_PRESETS,
	type RedactionFinding,
	type RedactionPreset,
	type RedactionQuery
} from "@filen/office/core/pdfedit/redactVerify"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { addTerm, canSearch, DEFAULT_FIND_FORM, findQuery, togglePreset, type FindRedactForm } from "@/features/pdf/redact/redaction.logic"

// Find & redact: literal words or phrases and custom patterns ("#" digit, "@" letter, "?" letter or digit), with case
// and whole-word options, and ready-made searches for email addresses, phone numbers, card numbers, IBANs, US Social
// Security numbers and dates. The results arrive from the engine as a review list, all selected; the
// selected ones are marked for redaction (nothing is removed until the marks are applied). A search may find hundreds
// of thousands (a one-letter term, a preset over a long document): the list is a window over fixed-height rows, and
// the selection is kept as the few unselected ids.

export interface FindRedactPanelProps {
	// The last search's results; null before any search.
	findings: readonly RedactionFinding[] | null
	searching: boolean
	// The last search failed: said so (its findings are null), never shown as no matches.
	failed: boolean
	// The document changed since the results that were to be marked: nothing was, and `findings` are the new ones.
	changed?: boolean | undefined
	// Nothing may be marked now (the document is changing).
	markDisabled?: boolean | undefined
	// The search's outcome below the form (its status and results).
	outcomeRef?: Ref<HTMLDivElement> | undefined
	onSearch: (query: RedactionQuery, form: FindRedactForm) => void
	onMark: (findings: readonly RedactionFinding[]) => void
	onClose: () => void
}

const PRESET_LABELS: Readonly<
	Record<
		RedactionPreset,
		| "previewPdfFindRedactEmails"
		| "previewPdfFindRedactPhones"
		| "previewPdfFindRedactCards"
		| "previewPdfFindRedactIbans"
		| "previewPdfFindRedactSsns"
		| "previewPdfFindRedactDates"
	>
> = {
	emails: "previewPdfFindRedactEmails",
	phoneNumbers: "previewPdfFindRedactPhones",
	creditCards: "previewPdfFindRedactCards",
	ibans: "previewPdfFindRedactIbans",
	ssns: "previewPdfFindRedactSsns",
	dates: "previewPdfFindRedactDates"
}

// A result row: its text and its page, one line each (py-1, a 20px and a 16px line).
const ROW_HEIGHT = 44
const OVERSCAN = 10

export function FindRedactPanel({
	findings,
	searching,
	failed,
	changed,
	markDisabled,
	outcomeRef,
	onSearch,
	onMark,
	onClose
}: FindRedactPanelProps) {
	const { t } = useTranslation("preview")
	const id = useId()
	const [form, setForm] = useState<FindRedactForm>(DEFAULT_FIND_FORM)
	const [typed, setTyped] = useState("")
	const [typedPattern, setTypedPattern] = useState("")
	// Ids of unselected findings: a new search starts with every result selected.
	const [unselected, setUnselected] = useState<ReadonlySet<string>>(new Set())
	const [shown, setShown] = useState<readonly RedactionFinding[] | null>(null)

	if (findings !== shown) {
		setShown(findings)
		setUnselected(new Set())
	}

	const results = findings ?? []
	// Every unselected id is one of the results (the set starts empty with each search).
	const chosenCount = results.length - unselected.size
	const withTyped: FindRedactForm = { ...form, terms: addTerm(form.terms, typed), patterns: addTerm(form.patterns, typedPattern) }
	const ready = canSearch(withTyped) && !searching

	const search = (): void => {
		setForm(withTyped)
		setTyped("")
		setTypedPattern("")
		onSearch(findQuery(withTyped), withTyped)
	}

	const toggle = (finding: RedactionFinding, on: boolean): void => {
		const next = new Set(unselected)

		if (on) next.delete(finding.id)
		else next.add(finding.id)

		setUnselected(next)
	}

	return (
		<section
			aria-labelledby={`${id}-title`}
			className="flex flex-col gap-3 p-3"
		>
			<header className="flex items-center justify-between gap-2">
				<h2
					id={`${id}-title`}
					className="text-sm font-semibold"
				>
					{t("previewPdfRedactFind")}
				</h2>
				<TooltipIconButton
					label={t("previewPdfFindRedactClose")}
					onClick={onClose}
				>
					<XIcon aria-hidden />
				</TooltipIconButton>
			</header>
			<ItemsField
				id={`${id}-term`}
				// What is typed once the panel opens is a word to find, never the pages' single-letter keys.
				autoFocus
				label={t("previewPdfFindRedactTermLabel")}
				placeholder={t("previewPdfFindRedactTermPlaceholder")}
				typed={typed}
				items={form.terms}
				removeLabel={term => t("previewPdfFindRedactRemoveTerm", { term })}
				onTyped={setTyped}
				onAdd={() => {
					setForm({ ...form, terms: addTerm(form.terms, typed) })
					setTyped("")
				}}
				onRemove={term => {
					setForm({ ...form, terms: form.terms.filter(item => item !== term) })
				}}
				onSubmitEmpty={() => {
					if (ready) search()
				}}
			/>
			<ItemsField
				id={`${id}-pattern`}
				label={t("previewPdfFindRedactPatternLabel")}
				placeholder={t("previewPdfFindRedactPatternPlaceholder")}
				hint={t("previewPdfFindRedactPatternHint")}
				typed={typedPattern}
				items={form.patterns}
				removeLabel={pattern => t("previewPdfFindRedactRemovePattern", { pattern })}
				onTyped={setTypedPattern}
				onAdd={() => {
					setForm({ ...form, patterns: addTerm(form.patterns, typedPattern) })
					setTypedPattern("")
				}}
				onRemove={pattern => {
					setForm({ ...form, patterns: form.patterns.filter(item => item !== pattern) })
				}}
				onSubmitEmpty={() => {
					if (ready) search()
				}}
			/>
			<div className="flex flex-col gap-1.5">
				<Option
					id={`${id}-case`}
					checked={form.matchCase}
					label={t("previewPdfFindRedactMatchCase")}
					onChange={on => {
						setForm({ ...form, matchCase: on })
					}}
				/>
				<Option
					id={`${id}-whole`}
					checked={form.wholeWord}
					label={t("previewPdfFindRedactWholeWords")}
					onChange={on => {
						setForm({ ...form, wholeWord: on })
					}}
				/>
			</div>
			<fieldset className="flex flex-col gap-1.5">
				<legend className="mb-1 text-sm font-medium">{t("previewPdfFindRedactPresets")}</legend>
				{REDACTION_PRESETS.map(preset => (
					<Option
						key={preset}
						id={`${id}-${preset}`}
						checked={form.presets.includes(preset)}
						label={t(PRESET_LABELS[preset])}
						onChange={on => {
							setForm({ ...form, presets: togglePreset(form.presets, preset, on) })
						}}
					/>
				))}
			</fieldset>
			<Button
				disabled={!ready}
				onClick={search}
			>
				{searching ? t("previewPdfFindRedactSearching") : t("previewPdfFindRedactSearch")}
			</Button>
			<div
				ref={outcomeRef}
				className="flex flex-col gap-3"
			>
				{/* Mounted empty, so the outcome of each search is announced when it is set. */}
				<div
					role="status"
					className={failed ? "text-sm text-destructive" : "flex flex-col gap-1 text-sm empty:hidden"}
				>
					{changed === true ? <p className="text-destructive">{t("previewPdfFindRedactChanged")}</p> : null}
					{failed
						? t("previewPdfFindRedactFailed")
						: findings === null
							? ""
							: results.length === 0
								? t("previewPdfFindRedactNoResults")
								: t("previewPdfFindRedactResults", { count: results.length })}
				</div>
				{findings === null || results.length === 0 ? null : (
					<div className="flex flex-col gap-2">
						<Option
							id={`${id}-all`}
							checked={unselected.size === 0}
							label={t("previewPdfFindRedactSelectAll")}
							onChange={on => {
								setUnselected(on ? new Set() : new Set(results.map(finding => finding.id)))
							}}
						/>
						<FindingRows
							id={id}
							findings={results}
							unselected={unselected}
							onToggle={toggle}
						/>
						<Button
							disabled={chosenCount === 0 || markDisabled === true}
							onClick={() => {
								onMark(results.filter(finding => !unselected.has(finding.id)))
							}}
						>
							{t("previewPdfFindRedactMark", { count: chosenCount })}
						</Button>
					</div>
				)}
			</div>
		</section>
	)
}

// An input adding words (or patterns) to a list shown as removable chips. Enter adds the typed text, or runs
// `onSubmitEmpty` when nothing is typed.
function ItemsField({
	id,
	autoFocus,
	label,
	placeholder,
	hint,
	typed,
	items,
	removeLabel,
	onTyped,
	onAdd,
	onRemove,
	onSubmitEmpty
}: {
	id: string
	autoFocus?: boolean
	label: string
	placeholder: string
	hint?: string
	typed: string
	items: readonly string[]
	removeLabel: (item: string) => string
	onTyped: (value: string) => void
	onAdd: () => void
	onRemove: (item: string) => void
	onSubmitEmpty: () => void
}) {
	const { t } = useTranslation("preview")

	return (
		<form
			className="flex flex-col gap-2"
			onSubmit={event => {
				event.preventDefault()

				if (typed.trim().length > 0) onAdd()
				else onSubmitEmpty()
			}}
		>
			<Label htmlFor={id}>{label}</Label>
			<div className="flex gap-2">
				<Input
					id={id}
					autoFocus={autoFocus}
					value={typed}
					placeholder={placeholder}
					autoComplete="off"
					spellCheck={false}
					aria-describedby={hint === undefined ? undefined : `${id}-hint`}
					className="leading-5"
					onChange={event => {
						onTyped(event.target.value)
					}}
				/>
				{/* Not the form's submit button: a disabled one would keep Enter in the empty field from submitting. */}
				<Button
					type="button"
					variant="outline"
					disabled={typed.trim().length === 0}
					onClick={onAdd}
				>
					{t("previewPdfFindRedactAddTerm")}
				</Button>
			</div>
			{hint === undefined ? null : (
				<p
					id={`${id}-hint`}
					className="text-xs text-muted-foreground"
				>
					{hint}
				</p>
			)}
			{items.length > 0 ? (
				<ul className="flex flex-wrap gap-1">
					{items.map(item => (
						<li
							key={item}
							className="flex items-center gap-1 rounded-2xl bg-secondary py-0.5 pr-0.5 pl-2.5 text-xs"
						>
							<span className="max-w-48 truncate">{item}</span>
							<TooltipIconButton
								size="icon-xs"
								label={removeLabel(item)}
								onClick={() => {
									onRemove(item)
								}}
							>
								<XIcon aria-hidden />
							</TooltipIconButton>
						</li>
					))}
				</ul>
			) : null}
		</form>
	)
}

// The results as a window over fixed-height rows, in a scroller of bounded height (the form around it scrolls with its
// content, so an unbounded one would mount every row). Its own component, so a scroll step re-renders only this.
function FindingRows({
	id,
	findings,
	unselected,
	onToggle
}: {
	id: string
	findings: readonly RedactionFinding[]
	unselected: ReadonlySet<string>
	onToggle: (finding: RedactionFinding, on: boolean) => void
}) {
	const { t } = useTranslation("preview")
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const list = useVirtualList({
		count: findings.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN
	})

	return (
		<div
			ref={setScrollElement}
			className="max-h-48 shrink-0 scrollbar-gutter-stable overflow-y-auto sm:max-h-64"
		>
			<ul
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const finding = findings[row.index]

					if (finding === undefined) return null

					return (
						<li
							key={finding.id}
							className="absolute top-0 left-0 flex w-full items-start gap-2 py-1"
							style={{ height: ROW_HEIGHT, transform: `translateY(${String(row.start)}px)` }}
						>
							<input
								id={`${id}-f-${finding.id}`}
								type="checkbox"
								className="mt-0.5 size-4 shrink-0 accent-primary"
								checked={!unselected.has(finding.id)}
								onChange={event => {
									onToggle(finding, event.target.checked)
								}}
							/>
							<Label
								htmlFor={`${id}-f-${finding.id}`}
								className="flex min-w-0 flex-col items-start gap-0 font-normal"
							>
								<span className="max-w-full truncate">{finding.text}</span>
								<span className="text-xs text-muted-foreground">
									{t("previewPdfPageNumber", { page: finding.page + 1 })}
								</span>
							</Label>
						</li>
					)
				})}
			</ul>
		</div>
	)
}

function Option({ id, checked, label, onChange }: { id: string; checked: boolean; label: string; onChange: (on: boolean) => void }) {
	return (
		<div className="flex items-center gap-2">
			<input
				id={id}
				type="checkbox"
				className="size-4 accent-primary"
				checked={checked}
				onChange={event => {
					onChange(event.target.checked)
				}}
			/>
			<Label htmlFor={id}>{label}</Label>
		</div>
	)
}

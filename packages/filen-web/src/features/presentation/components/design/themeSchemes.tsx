import { useRef, useState, type ReactNode, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { PaintBucketIcon, TypeIcon } from "lucide-react"
import {
	DEFAULT_THEME_COLORS,
	THEME_SCHEME_SLOTS,
	themeColorsOp,
	themeFontsOp,
	type DesignThemeInfo,
	type ThemeColorScheme,
	type ThemeSchemeSlot
} from "@filen/office/core/presentation"
import { DOCX_COMMON_FONTS } from "@filen/office/core/docx/edit"
import { FILEN_THEMES } from "@filen/office/core/templates"
import { FormDialog } from "@/components/dialogs/formDialog"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { THEME_NAME_KEYS, previewFont } from "@/features/presentation/components/design/design.logic"
import { designState } from "@/features/presentation/components/design/designState"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import type { PreviewKey } from "@/lib/i18n"

// Design > Variants > Colors and Fonts: the current slide's theme recoloured with a Filen palette or the user's own
// (Customize Colors), its heading and body fonts set from a Filen pair or the user's (Customize Fonts), and either
// back to the theme's own. Every slide on the theme follows. Pptx only: ODF has no theme part.

const SLOT_LABELS: Readonly<Record<ThemeSchemeSlot, PreviewKey>> = {
	dk1: "previewPptxDesignColorsSlot_dk1",
	lt1: "previewPptxDesignColorsSlot_lt1",
	dk2: "previewPptxDesignColorsSlot_dk2",
	lt2: "previewPptxDesignColorsSlot_lt2",
	accent1: "previewPptxDesignColorsSlot_accent1",
	accent2: "previewPptxDesignColorsSlot_accent2",
	accent3: "previewPptxDesignColorsSlot_accent3",
	accent4: "previewPptxDesignColorsSlot_accent4",
	accent5: "previewPptxDesignColorsSlot_accent5",
	accent6: "previewPptxDesignColorsSlot_accent6",
	hlink: "previewPptxDesignColorsSlot_hlink",
	folHlink: "previewPptxDesignColorsSlot_folHlink"
}

// The slots a palette shows, as PowerPoint's Colors menu does: text and background 2, then the six accents.
const SHOWN: readonly ThemeSchemeSlot[] = ["dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"]

// The heading and body pairs the Filen themes use, once each.
const FONT_PAIRS: readonly { readonly major: string; readonly minor: string }[] = FILEN_THEMES.reduce<{ major: string; minor: string }[]>(
	(pairs, theme) =>
		pairs.some(pair => pair.major === theme.major && pair.minor === theme.minor)
			? pairs
			: [...pairs, { major: theme.major, minor: theme.minor }],
	[]
)

function Palette({ colors }: { colors: Readonly<Partial<Record<ThemeSchemeSlot, string>>> }) {
	return (
		<span
			aria-hidden
			className="flex shrink-0 gap-px"
		>
			{SHOWN.map(slot => (
				<span
					key={slot}
					className="size-3.5 border border-border"
					style={{ background: `#${colors[slot] ?? "FFFFFF"}` }}
				/>
			))}
		</span>
	)
}

// A slot the theme lacks (or holds a colour that cannot be read) starts as the default theme's, never as black.
function currentScheme(current: DesignThemeInfo | undefined): Record<ThemeSchemeSlot, string> {
	const out = {} as Record<ThemeSchemeSlot, string>

	for (const slot of THEME_SCHEME_SLOTS) out[slot] = (current?.scheme?.[slot] ?? DEFAULT_THEME_COLORS[slot]).toUpperCase()

	return out
}

export function ThemeColorsDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const editor = usePresentationEditor()?.editor
	const { master, current } = designState(editor)
	const [name, setName] = useState(() => current?.custom?.colors ?? t("previewPptxDesignSchemeCustomName", { n: 1 }))
	const [colors, setColors] = useState(() => currentScheme(current))
	const [pending, setPending] = useState(false)

	return (
		<FormDialog
			open
			pending={pending}
			title={t("previewPptxDesignColorsTitle")}
			description={t("previewPptxDesignColorsBody")}
			submitLabel={t("previewPptxDesignSchemeSave")}
			cancelLabel={t("common:cancel")}
			canSubmit={editor?.editable === true && master !== undefined && name.trim() !== ""}
			onOpenChange={onOpenChange}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (editor === undefined || master === undefined) return

				setPending(true)
				void editor.command(themeColorsOp(master, { name: name.trim(), colors })).then(result => {
					setPending(false)

					if (result.ok) onOpenChange(false)
				})
			}}
		>
			<FieldGroup>
				<div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
					{THEME_SCHEME_SLOTS.map(slot => (
						<label
							key={slot}
							className="flex items-center justify-between gap-3 text-sm"
						>
							<span className="min-w-0 truncate">{t(SLOT_LABELS[slot])}</span>
							<input
								type="color"
								value={`#${colors[slot].toLowerCase()}`}
								className="h-8 w-10 shrink-0 cursor-pointer rounded-md border border-border bg-transparent"
								onChange={event => {
									const value = event.target.value.slice(1).toUpperCase()

									setColors(previous => ({ ...previous, [slot]: value }))
								}}
							/>
						</label>
					))}
				</div>
				<Field>
					<FieldLabel htmlFor="pptx-theme-colors-name">{t("previewPptxDesignSchemeName")}</FieldLabel>
					<Input
						id="pptx-theme-colors-name"
						value={name}
						maxLength={256}
						onChange={event => {
							setName(event.target.value)
						}}
					/>
				</Field>
			</FieldGroup>
		</FormDialog>
	)
}

export function ThemeFontsDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const editor = usePresentationEditor()?.editor
	const { master, current } = designState(editor)
	const [name, setName] = useState(() => current?.custom?.fonts ?? t("previewPptxDesignSchemeCustomName", { n: 1 }))
	const [major, setMajor] = useState(() => current?.fonts?.major ?? "Calibri Light")
	const [minor, setMinor] = useState(() => current?.fonts?.minor ?? "Calibri")
	const [pending, setPending] = useState(false)
	const fonts = [...new Set([major, minor, ...FONT_PAIRS.flatMap(pair => [pair.major, pair.minor]), ...DOCX_COMMON_FONTS])]
		.filter(font => font !== "")
		.sort((a, b) => a.localeCompare(b))
		.map(font => ({ value: font, label: font }))

	return (
		<FormDialog
			open
			pending={pending}
			title={t("previewPptxDesignFontsTitle")}
			description={t("previewPptxDesignFontsBody")}
			submitLabel={t("previewPptxDesignSchemeSave")}
			cancelLabel={t("common:cancel")}
			canSubmit={editor?.editable === true && master !== undefined && name.trim() !== ""}
			onOpenChange={onOpenChange}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (editor === undefined || master === undefined) return

				setPending(true)
				void editor.command(themeFontsOp(master, { name: name.trim(), major, minor })).then(result => {
					setPending(false)

					if (result.ok) onOpenChange(false)
				})
			}}
		>
			<FieldGroup>
				<DocxChoiceField
					label={t("previewPptxDesignFontsHeading")}
					value={major}
					items={fonts}
					onChange={setMajor}
				/>
				<DocxChoiceField
					label={t("previewPptxDesignFontsBodyFont")}
					value={minor}
					items={fonts}
					onChange={setMinor}
				/>
				<div className="rounded-md border border-border p-3">
					<p
						className="text-lg"
						style={{ fontFamily: previewFont(major) }}
					>
						{t("previewPptxDesignFontsHeading")}
					</p>
					<p
						className="text-sm"
						style={{ fontFamily: previewFont(minor) }}
					>
						{t("previewPptxDesignFontsBodyFont")}
					</p>
				</div>
				<Field>
					<FieldLabel htmlFor="pptx-theme-fonts-name">{t("previewPptxDesignSchemeName")}</FieldLabel>
					<Input
						id="pptx-theme-fonts-name"
						value={name}
						maxLength={256}
						onChange={event => {
							setName(event.target.value)
						}}
					/>
				</Field>
			</FieldGroup>
		</FormDialog>
	)
}

// A menu whose items run a command (`kept`: focus goes back to where it was when the menu opened) or open a dialog
// (which takes focus, so the closing menu leaves it there).
function useMenuDialog(ribbon: PresentationRibbonEditor) {
	const chose = useRef(false)
	const dialog = useRibbonDialog(ribbon)
	const focus = useCommandMenuFocus()

	return {
		view: dialog.view,
		opened: focus.opened,
		kept: focus.kept,
		finalFocus: (): HTMLElement | boolean => {
			const leave = chose.current

			chose.current = false

			return leave ? false : focus.finalFocus()
		},
		open: (render: (close: () => void) => ReactNode): void => {
			chose.current = true
			dialog.open((_live, close) => render(close))
		}
	}
}

export function ThemeColorsControl({ ribbon }: { ribbon: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const editor = usePresentationEditor()?.editor
	const { master, current } = designState(editor)
	const disabled = editor?.editable !== true || master === undefined || current === undefined
	const menu = useMenuDialog(ribbon)
	const pick = (colors: ThemeColorScheme | "theme"): void => {
		menu.kept()

		if (editor !== undefined && master !== undefined) void editor.command(themeColorsOp(master, colors))
	}

	return (
		<>
			<DropdownMenu onOpenChange={menu.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxDesignColors")}
					text={t("previewPptxDesignColors")}
					icon={<PaintBucketIcon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={menu.finalFocus}
					data-preview-surface
					className="max-h-96 w-[min(20rem,calc(100vw-2rem))]"
				>
					<DropdownMenuGroup>
						<DropdownMenuLabel>{t("previewPptxDesignFilenThemes")}</DropdownMenuLabel>
						{FILEN_THEMES.flatMap(theme =>
							theme.variants.map((variant, index) => {
								const label = t("previewPptxDesignThemeVariantName", {
									name: t(THEME_NAME_KEYS[theme.id] ?? "previewPptxDesignTheme_filen"),
									n: index + 1
								})

								return (
									<DropdownMenuItem
										key={`${theme.id}-${String(index)}`}
										className="gap-3"
										onClick={() => {
											pick({ name: label, colors: variant.colors })
										}}
									>
										<Palette colors={variant.colors} />
										<span className="min-w-0 truncate">{label}</span>
									</DropdownMenuItem>
								)
							})
						)}
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							menu.open(close => (
								<ThemeColorsDialog
									onOpenChange={next => {
										if (!next) close()
									}}
								/>
							))
						}}
					>
						{t("previewPptxDesignColorsCustomize")}
					</DropdownMenuItem>
					{current?.custom?.colors === undefined ? null : (
						<DropdownMenuItem
							onClick={() => {
								pick("theme")
							}}
						>
							{t("previewPptxDesignColorsReset")}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{menu.view}
		</>
	)
}

export function ThemeFontsControl({ ribbon }: { ribbon: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const editor = usePresentationEditor()?.editor
	const { master, current } = designState(editor)
	const disabled = editor?.editable !== true || master === undefined || current === undefined
	const menu = useMenuDialog(ribbon)
	const pick = (fonts: Parameters<typeof themeFontsOp>[1]): void => {
		menu.kept()

		if (editor !== undefined && master !== undefined) void editor.command(themeFontsOp(master, fonts))
	}

	return (
		<>
			<DropdownMenu onOpenChange={menu.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxDesignFonts")}
					text={t("previewPptxDesignFonts")}
					icon={<TypeIcon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={menu.finalFocus}
					data-preview-surface
					className="max-h-96 w-[min(18rem,calc(100vw-2rem))]"
				>
					<DropdownMenuGroup>
						<DropdownMenuLabel>{t("previewPptxDesignFilenThemes")}</DropdownMenuLabel>
						{FONT_PAIRS.map(pair => {
							const label = t("previewPptxDesignFontsPair", { major: pair.major, minor: pair.minor })
							const chosen = current?.fonts?.major === pair.major && current.fonts.minor === pair.minor

							return (
								<DropdownMenuItem
									key={label}
									aria-label={label}
									className={chosen ? "flex-col items-start gap-0 bg-accent/60" : "flex-col items-start gap-0"}
									onClick={() => {
										pick({ name: label, ...pair })
									}}
								>
									<span
										className="text-base"
										style={{ fontFamily: previewFont(pair.major) }}
									>
										{pair.major}
									</span>
									<span
										className="text-xs text-muted-foreground"
										style={{ fontFamily: previewFont(pair.minor) }}
									>
										{pair.minor}
									</span>
								</DropdownMenuItem>
							)
						})}
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							menu.open(close => (
								<ThemeFontsDialog
									onOpenChange={next => {
										if (!next) close()
									}}
								/>
							))
						}}
					>
						{t("previewPptxDesignFontsCustomize")}
					</DropdownMenuItem>
					{current?.custom?.fonts === undefined ? null : (
						<DropdownMenuItem
							onClick={() => {
								pick("theme")
							}}
						>
							{t("previewPptxDesignFontsReset")}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{menu.view}
		</>
	)
}

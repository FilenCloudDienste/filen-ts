import { useEffect, useId, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { SigmaIcon } from "lucide-react"
import type { LatexError } from "@filen/office/core/docx/edit"
import type { MathElement } from "@filen/office/core/math"
import {
	bodyEquation,
	insertEquation,
	insertEquationOp,
	latexEquation,
	latexMathTree,
	ommlLatex,
	selectedEquation,
	withEquation,
	type InsertDeck,
	type MathRun,
	type ShapeRef
} from "@filen/office/core/presentation"
import { paintMath } from "@filen/office/react/docx/editor"
import { useTextEditing, type TextEditController, type TextEditing } from "@filen/office/react/presentation"
import { isImeKeydown, isMacPlatform, matchesCombo } from "@filen/shared/keymap"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { RibbonButton } from "@/features/office/components/ribbon/ribbonControls"
import { latexErrorMessage } from "@/features/preview/lib/latexError"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { insertObject, useSlideInView } from "@/features/presentation/components/ribbon/insertObjects"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"

// Insert ▸ Equation: an equation typed as LaTeX with a live preview. In text being edited it goes in at the caret (an
// equation selected there is edited in place); with one shape selected whose text holds one equation, that equation
// is edited; else a text box of its own holds it, as PowerPoint inserts one. An OpenDocument deck holds formulas as
// objects of their own, not in text (Impress's Insert ▸ Object ▸ Formula): there a new equation always takes a box of
// its own, saved as a formula object.

const IS_MAC = isMacPlatform()

const FIELD_CLASS =
	"min-h-20 w-full resize-y rounded-xl border border-border bg-background px-2 py-1.5 font-mono text-xs leading-5 outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30"

// Where the typed equation goes.
type Target =
	| { readonly kind: "caret"; readonly controller: TextEditController; readonly replacing?: MathRun }
	| { readonly kind: "shape"; readonly shape: ShapeRef; readonly at: NonNullable<ReturnType<typeof bodyEquation>> }
	| { readonly kind: "box" }

interface Opened {
	readonly target: Target
	readonly latex: string
	readonly lossy: boolean
	readonly display: boolean
}

// The equation `target` edits, as the dialog opens on it.
function openedOn(target: Target): Opened {
	const replacing = target.kind === "caret" ? target.replacing : target.kind === "shape" ? target.at.equation : undefined

	if (replacing === undefined) return { target, latex: "", lossy: false, display: target.kind === "box" }

	const read = ommlLatex(replacing.omml)

	return { target, latex: read.latex, lossy: read.lossy, display: read.display }
}

// The one shape selected, when its text holds one equation (the body read from the session).
async function selectedShapeEquation(editor: PresentationRibbonEditor): Promise<Target | undefined> {
	const state = editor.selection.getSnapshot()
	const id = state.ids.length === 1 ? state.ids[0] : undefined

	if (state.slide === undefined || id === undefined) return undefined

	const shape: ShapeRef = { slide: state.slide, id }
	const seed = await editor.session.textSeed(shape).catch(() => undefined)
	const at = seed === undefined ? undefined : bodyEquation(seed.body)

	return at === undefined ? undefined : { kind: "shape", shape, at }
}

// An equation's preview painted, or nothing when it cannot be (kept outside the component: the React Compiler
// compiles no value blocks inside a try/catch).
function paintedPreview(tree: MathElement | null, document: Document): Element | undefined {
	if (tree === null) return undefined

	try {
		return paintMath(tree, document)
	} catch {
		return undefined
	}
}

function sameError(a: LatexError | null, b: LatexError | null): boolean {
	return a === b || (a !== null && b !== null && a.code === b.code && a.offset === b.offset && a.token === b.token)
}

async function applyEquation(editor: PresentationRibbonEditor, opened: Opened, latex: string, display: boolean): Promise<void> {
	const target = opened.target
	const replacing = target.kind === "caret" ? target.replacing : target.kind === "shape" ? target.at.equation : undefined
	const read = latexEquation(latex, replacing === undefined ? display : opened.display, replacing)

	if (!read.ok) return

	switch (target.kind) {
		case "caret":
			target.controller.run(insertEquation(read.run))

			return
		case "shape": {
			const seed = await editor.session.textSeed(target.shape).catch(() => undefined)
			const at = seed === undefined ? undefined : bodyEquation(seed.body)

			// The text changed since the dialog opened on it: nothing to put the edit in.
			if (seed === undefined || at === undefined || at.equation.omml !== target.at.equation.omml) return

			await editor.command({ family: "text", kind: "setText", target: target.shape, body: withEquation(seed.body, at, read.run) })

			return
		}
		case "box": {
			const deck: InsertDeck = { size: editor.info.size, format: editor.info.format }

			await insertObject(editor, (slide, id) => insertEquationOp(deck, slide, id, read.run))
		}
	}
}

function EquationDialog({ editor, opened, onClose }: { editor: PresentationRibbonEditor; opened: Opened; onClose: () => void }) {
	const { t } = useTranslation("preview")
	const fieldId = useId()
	const [latex, setLatex] = useState(opened.latex)
	const [display, setDisplay] = useState(opened.display)
	const [checked, setChecked] = useState<{ readonly error: LatexError | null; readonly empty: boolean }>({
		error: null,
		empty: opened.latex.trim() === ""
	})
	const [preview, setPreview] = useState<HTMLDivElement | null>(null)
	const editing = opened.target.kind === "shape" || (opened.target.kind === "caret" && opened.target.replacing !== undefined)
	// A new equation in text being edited chooses its line; a new text box's and an edited one's is set.
	const choosesLine = opened.target.kind === "caret" && !editing
	const shownDisplay = choosesLine ? display : opened.display

	// The preview of what is typed, once per frame however fast it is typed.
	useEffect(() => {
		if (preview === null) return

		const frame = requestAnimationFrame(() => {
			const shown = latexMathTree(latex, shownDisplay)
			const painted = paintedPreview(shown.tree, preview.ownerDocument)

			preview.replaceChildren(...(painted === undefined ? [] : [painted]))
			setChecked(previous =>
				sameError(previous.error, shown.error) && previous.empty === (shown.tree === null)
					? previous
					: { error: shown.error, empty: shown.tree === null }
			)
		})

		return () => {
			cancelAnimationFrame(frame)
		}
	}, [preview, latex, shownDisplay])

	const submit = (): void => {
		const read = latexEquation(latex, shownDisplay)

		if (!read.ok) {
			setChecked({ error: read.error, empty: read.error === null })

			return
		}

		onClose()

		if (!editing || latex !== opened.latex) void applyEquation(editor, opened, latex, display)
	}
	// Mod+Enter submits, as in the other LaTeX fields; an input method's keys are its own.
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		if (isImeKeydown(event.nativeEvent)) return

		if (matchesCombo(event, "mod+enter", IS_MAC)) {
			event.preventDefault()
			submit()
		}
	}

	return (
		<FormDialog
			open
			pending={false}
			title={t(editing ? "previewPptxEquationEditTitle" : "previewPptxEquationInsertTitle")}
			submitLabel={t(editing ? "previewDocxEquationUpdateAction" : "previewDocxEquationInsertAction")}
			cancelLabel={t("previewDocxEquationCancel")}
			canSubmit={checked.error === null && latex.trim() !== ""}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()
				submit()
			}}
		>
			<Field data-invalid={checked.error !== null}>
				<FieldLabel htmlFor={fieldId}>{t("previewDocxEquationLatex")}</FieldLabel>
				<textarea
					id={fieldId}
					value={latex}
					autoFocus
					spellCheck={false}
					autoCapitalize="off"
					autoCorrect="off"
					rows={3}
					placeholder={t("previewDocxEquationPlaceholder")}
					aria-invalid={checked.error !== null}
					className={FIELD_CLASS}
					onChange={event => {
						setLatex(event.target.value)
					}}
					onKeyDown={onKeyDown}
				/>
				{checked.error === null ? null : <FieldError>{latexErrorMessage(t, checked.error)}</FieldError>}
			</Field>
			<div
				ref={setPreview}
				role="img"
				aria-label={t("previewDocxEquationPreview")}
				className="flex min-h-16 items-center justify-center overflow-x-auto rounded-xl bg-white px-2 py-1.5 text-xl text-black"
			/>
			{editing && opened.lossy ? <p className="text-xs text-muted-foreground">{t("previewDocxEquationLossy")}</p> : null}
			{choosesLine ? (
				<div className="flex items-center gap-2 text-sm">
					<Switch
						id={`${fieldId}-display`}
						checked={display}
						onCheckedChange={next => {
							setDisplay(next)
						}}
					/>
					<label htmlFor={`${fieldId}-display`}>{t("previewDocxEquationDisplay")}</label>
				</div>
			) : null}
		</FormDialog>
	)
}

function EquationButton({ editor, text }: { editor: PresentationRibbonEditor; text: TextEditing }) {
	const { t } = useTranslation("preview")
	const slide = useSlideInView(editor)
	const controller = useTextEditing(text)
	const dialog = useRibbonDialog(editor)
	// Text being edited takes a new equation unless the deck holds formulas only as objects of their own.
	const inText = editor.info.format !== "odp"

	return (
		<>
			<RibbonButton
				label={t("previewPptxInsertEquation")}
				icon={<SigmaIcon />}
				disabled={slide === undefined && controller === undefined}
				onClick={() => {
					const open = (target: Target): void => {
						const opened = openedOn(target)

						dialog.open((live, close) => (
							<EquationDialog
								editor={live}
								opened={opened}
								onClose={close}
							/>
						))
					}

					const replacing = controller === undefined ? undefined : selectedEquation(controller.state)

					if (controller !== undefined && (inText || replacing !== undefined)) {
						open(replacing === undefined ? { kind: "caret", controller } : { kind: "caret", controller, replacing })

						return
					}

					void selectedShapeEquation(editor).then(target => {
						open(target ?? { kind: "box" })
					})
				}}
			/>
			{dialog.view}
		</>
	)
}

export const insertEquationGroups: PresentationGroups = context => {
	const editor = context.editor
	const text = editor?.text

	if (editor === undefined || text === undefined || !context.editable || context.masterView === true) return []

	return [
		{
			id: "equation",
			label: context.t("previewPptxInsertEquation", { ns: "preview" }),
			icon: SigmaIcon,
			width: 52,
			priority: 2,
			single: true,
			content: (
				<EquationButton
					editor={editor}
					text={text}
				/>
			)
		}
	]
}

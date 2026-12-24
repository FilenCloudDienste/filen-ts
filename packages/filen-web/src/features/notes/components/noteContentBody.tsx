import { useTranslation } from "react-i18next"
import type { Note } from "@filen/sdk-rs"
import { useNoteEditor, type NoteEditorController } from "@/features/notes/hooks/useNoteEditor"
import { NoteTextCodeEditor } from "@/features/notes/components/noteTextCodeEditor"
import { NoteMarkdownEditor } from "@/features/notes/components/noteMarkdownEditor"
import { RichTextEditor } from "@/features/notes/components/editor/richTextEditor"
import { ChecklistEditor } from "@/features/notes/components/editor/checklistEditor"
import { NoteRenderBoundary } from "@/features/notes/components/noteRenderBoundary"
import { NoteReaderByType } from "@/features/notes/components/reader/noteReaderByType"
import { noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { queryClient } from "@/queries/client"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { PendingState } from "@/components/pendingState"
import { CannotDecryptState } from "@/components/cannotDecryptState"
import { Button } from "@/components/ui/button"

// Per-type dispatch, once the editor controller has a seed to render. `noteType` is the wasm STRING
// union (never the uniffi enum object) — exhaustive over its 5 members so a future variant fails to
// compile until mapped. Every writable type has a live editor (CodeMirror for text/code/md, Quill for
// rich, the custom widget for checklist); a trashed / non-writable note (deriveEditorReadOnly) stays on
// its read-only reader. Each branch is keyed on remountKey so a real reseed remounts the editor/reader
// fresh — the EDITOR INVARIANT the seed-at-mount surfaces rely on.
function BodyByType({
	note,
	controller,
	hideCompletedChecklist
}: {
	note: Note
	controller: NoteEditorController
	hideCompletedChecklist: boolean
}) {
	if (controller.readOnly) {
		return (
			<NoteReaderByType
				key={controller.remountKey}
				note={note}
				content={controller.seed}
			/>
		)
	}

	switch (note.noteType) {
		case "text":
		case "code":
			return (
				<NoteTextCodeEditor
					key={controller.remountKey}
					note={note}
					controller={controller}
				/>
			)
		case "md":
			return (
				<NoteMarkdownEditor
					key={controller.remountKey}
					note={note}
					controller={controller}
				/>
			)
		case "rich":
			return (
				<RichTextEditor
					key={controller.remountKey}
					note={note}
					controller={controller}
				/>
			)
		case "checklist":
			return (
				<ChecklistEditor
					key={controller.remountKey}
					note={note}
					controller={controller}
					hideCompleted={hideCompletedChecklist}
				/>
			)
	}
}

// Content body for the editor card — mounted below noteEditorPane's title header. Owns the
// loading/error states derived by useNoteEditor (which itself decouples them from the deliberately
// disabled-while-inflight content query) and, once ready, dispatches to the matching editor/reader.
// Keyed by the caller on `note.uuid` (noteEditorPane.tsx) so switching notes rebuilds the controller.
export function NoteContentBody({
	note,
	currentUserId,
	hideCompletedChecklist: hideCompletedChecklistProp
}: {
	note: Note
	// Threaded as a prop rather than read from the account query here, matching NoteRow and
	// NoteDropdownMenuContent — the pane already holds it.
	currentUserId: bigint | undefined
	// The editor header's persisted per-note "hide completed items" preference (noteEditorPane.tsx),
	// threaded down to the checklist branch only; every other type ignores it.
	hideCompletedChecklist?: boolean
}) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const hideCompletedChecklist = hideCompletedChecklistProp ?? false
	const { t } = useTranslation(["notes", "common"])
	const controller = useNoteEditor(note, currentUserId)

	if (controller.status === "pending") {
		return (
			<PendingState
				fetchStatus={controller.fetchStatus}
				size="lg"
			/>
		)
	}

	if (controller.status === "undecryptable") {
		return <CannotDecryptState className="min-h-0 flex-1" />
	}

	if (controller.status === "error") {
		return (
			<div
				role="alert"
				className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
			>
				<div className="flex flex-col gap-1">
					<p className="text-sm font-medium">{t("notesContentLoadError")}</p>
					{controller.errorDto !== undefined ? (
						<p className="text-sm text-muted-foreground">{errorLabel(controller.errorDto)}</p>
					) : null}
				</div>
				<Button
					size="sm"
					variant="outline"
					disabled={controller.fetchStatus === "fetching"}
					onClick={() => {
						void queryClient.refetchQueries({ queryKey: noteContentQueryKey(note.uuid), exact: true })
					}}
				>
					{t("common:tryAgain")}
				</Button>
			</div>
		)
	}

	// Text and code share one editor, which keeps its text, undo history and scroll position when one becomes the other.
	const surface = note.noteType === "code" ? "text" : note.noteType

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{controller.sizeReached ? (
				<p
					role="status"
					className="shrink-0 border-b border-border/50 bg-destructive/10 px-5 py-2 text-sm text-destructive"
				>
					{t("noteSizeLimitReached")}
				</p>
			) : null}
			<NoteRenderBoundary key={`${surface}:${controller.remountKey}`}>
				<BodyByType
					note={note}
					controller={controller}
					hideCompletedChecklist={hideCompletedChecklist}
				/>
			</NoteRenderBoundary>
		</div>
	)
}

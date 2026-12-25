import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
	copyLayoutName,
	insertPlaceholderOp,
	newLayoutName,
	toggleFootersOps,
	toggleTextOp,
	toggleTitleOp,
	type SlideRef
} from "@filen/office/core/presentation"
import type { PresentationDocument, PresentationStore } from "@filen/office/react/presentation"
import type { PresentationEditor, PresentationMasterView } from "@/features/presentation/hooks/usePresentationSession"
import { layoutNames, masterLevels, openingLevel, type MasterLevel } from "@/features/presentation/lib/masterView"

// The Slide Master view's state and commands: the layout or master shown (kept by ref, so an edit that reorders the
// list keeps it; one the deck no longer has gives way to the item at its place), its render kept by the store with
// the slides' window, and the Slide Master tab's commands as ops. A layout a command adds is shown once the deck lists
// it (the session's "changed" event comes before the command's answer).

// A field's {GUID} (a:fld@id, ECMA-376 Part 1 §21.1.2.2.4).
function fieldId(): string {
	return `{${crypto.randomUUID().toUpperCase()}}`
}

export function useMasterView({
	store,
	document: deck,
	editor,
	slideLayout,
	onRename
}: {
	store: PresentationStore
	document: PresentationDocument
	editor: PresentationEditor
	// The layout of the slide in view (the view opens on it).
	slideLayout: SlideRef | undefined
	onRename: () => void
}): PresentationMasterView & { readonly levels: readonly MasterLevel[]; readonly level: MasterLevel | undefined } {
	const { t } = useTranslation("preview")
	const [state, setState] = useState<{ readonly ref: SlideRef | undefined; readonly index: number }>({ ref: undefined, index: 0 })
	const info = deck.info
	const levels = masterLevels(info)
	const available = info?.format === "pptx" && levels.length > 0
	const found = state.ref === undefined ? -1 : levels.findIndex(level => level.ref === state.ref)

	// The shown level went (deleted, an undo of its add): the one at its place, else the view closes.
	if (state.ref !== undefined && found < 0) {
		const next = levels[Math.min(state.index, levels.length - 1)]

		setState({ ref: next?.ref, index: Math.min(state.index, levels.length - 1) })
	} else if (found >= 0 && found !== state.index) {
		setState({ ref: state.ref, index: found })
	}

	const level = found < 0 ? undefined : levels[found]
	const ref = level?.ref

	useEffect(() => {
		store.setLevel(ref)
	}, [store, ref])

	useEffect(
		() => () => {
			store.setLevel(undefined)
		},
		[store]
	)

	const show = (next: SlideRef): void => {
		const index = levels.findIndex(each => each.ref === next)

		if (index >= 0) setState({ ref: next, index })
	}
	// After a command that added a layout: the one the deck lists now that it did not before.
	const showAdded = (before: ReadonlySet<SlideRef>): void => {
		const added = (store.getSnapshot().info?.layouts ?? []).find(layout => !before.has(layout.ref))

		if (added === undefined) return

		const now = masterLevels(store.getSnapshot().info)
		const index = now.findIndex(each => each.ref === added.ref)

		setState({ ref: added.ref, index: Math.max(0, index) })
	}
	const known = (): ReadonlySet<SlideRef> => new Set((info?.layouts ?? []).map(layout => layout.ref))
	const render = ref === undefined ? undefined : deck.renders.get(ref)

	return {
		ref,
		level,
		levels,
		available,
		open: () => {
			const opening = openingLevel(levels, slideLayout)

			if (opening !== undefined) show(opening)
		},
		close: () => {
			setState({ ref: undefined, index: 0 })
		},
		show,
		insertLayout: () => {
			if (level === undefined) return

			const before = known()

			void editor
				.command({
					family: "slide",
					kind: "addLayout",
					master: level.master,
					name: newLayoutName(t("previewPptxMasterNewLayoutName"), layoutNames(levels, level.master)),
					...(level.kind === "layout" ? { after: level.ref } : {})
				})
				.then(result => {
					if (result.ok) showAdded(before)
				})
		},
		duplicateLayout: () => {
			if (level?.kind !== "layout") return

			const before = known()

			void editor
				.command({
					family: "slide",
					kind: "duplicateLayout",
					layout: level.ref,
					name: copyLayoutName(level.name ?? t("previewPptxMasterNewLayoutName"), layoutNames(levels, level.master))
				})
				.then(result => {
					if (result.ok) showAdded(before)
				})
		},
		deleteLayout: () => {
			if (level?.kind !== "layout") return

			void editor.command({ family: "slide", kind: "deleteLayout", layout: level.ref }, "previewPptxMasterDeleteRefused")
		},
		askRename: () => {
			if (level !== undefined) onRename()
		},
		insertPlaceholder: kind => {
			if (level?.kind !== "layout" || render === undefined || info === undefined) return

			void editor.command(insertPlaceholderOp(info, render, kind))
		},
		// A master's placeholders take the default master's boxes (they inherit none), a layout's where its master has none.
		toggleTitle: () => {
			if (level === undefined || render === undefined || info === undefined) return

			void editor.command(toggleTitleOp(render, level.kind === "master" ? info : undefined, info))
		},
		toggleText: () => {
			if (level?.kind !== "master" || render === undefined || info === undefined) return

			void editor.command(toggleTextOp(render, info))
		},
		toggleFooters: () => {
			if (level === undefined || render === undefined || info === undefined) return

			void editor.run(toggleFootersOps(render, fieldId, level.kind === "master" ? info : undefined, info))
		}
	}
}

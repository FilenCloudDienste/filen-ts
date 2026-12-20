import { createContext, type RefObject } from "react"
import { toast } from "sonner"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import { trashItems } from "@/features/drive/lib/actions"
import type { DriveItem } from "@/features/drive/lib/item"
import { itemTypeExtension } from "@/features/drive/lib/preview.logic"
import type { LegacySaveCopy } from "@/features/presentation/components/legacyView"
import { presentationFileKind } from "@/features/presentation/lib/fileKind"
import { saveConvertedCopy } from "@/features/presentation/lib/presentationConvert"
import { i18n } from "@/lib/i18n"
import { log } from "@/lib/log"

// The save of a PowerPoint 97–2003 deck (.ppt, .pps, .pot). No writer exists for that format: a save writes the
// PresentationML package the deck was converted to, uploaded beside the file under a free name and opened. The user
// picks once per open session whether the original stays ("keep") or goes to the Trash ("replace"). The original is
// trashed only after the new file is uploaded, and only once the copy is the one on screen.

export type LegacySaveChoice = "keep" | "replace"

const choices = new WeakMap<PresentationSessionApi, LegacySaveChoice>()

// The preview host's save key's hold on the deck's Save as .pptx: filled by the legacy bar while a deck that may be
// saved beside its file is on screen, null otherwise. Under it the save key saves the deck instead of downloading it.
export type LegacySaveKey = RefObject<(() => void) | null>

export const LegacySaveKeyContext = createContext<LegacySaveKey | null>(null)

// The choice a save of this session already made; undefined until one succeeded (a cancel or a failed save asks again).
export function legacySaveChoice(session: PresentationSessionApi): LegacySaveChoice | undefined {
	return choices.get(session)
}

// The legacy extension the file is saved from, as the save dialog names it: the kind the deck opened as (its name,
// stored MIME type or an earlier content read), "ppt" for one known by its MIME type alone.
export function legacyExtension(item: DriveItem): string {
	const extension = itemTypeExtension(item)

	return presentationFileKind(extension)?.format === "ppt" ? extension : "ppt"
}

async function trashOriginal(session: PresentationSessionApi, original: DriveItem): Promise<void> {
	const outcome = await trashItems([original]).catch((e: unknown) => {
		log.error("presentation", "moving the replaced deck to the trash failed", e)

		return null
	})

	if (outcome === null || outcome.failed.length > 0) {
		if (outcome !== null) log.error("presentation", "moving the replaced deck to the trash failed", outcome.failed[0]?.error)

		toast.error(i18n.t("preview:previewPptxLegacyReplaceTrashFailed"))

		return
	}

	// The original is gone: a later save of this session has nothing left to replace.
	choices.set(session, "keep")
}

// Writes the deck as PresentationML beside the file; "replace" then moves the original to the Trash. Replace needs
// the copy opened in the original's place (copy.onOpenFile). Resolves once done or told; never rejects.
export async function saveLegacyDeck(copy: LegacySaveCopy, choice: LegacySaveChoice): Promise<void> {
	const replacing = choice === "replace" && copy.onOpenFile !== undefined
	const saved = await saveConvertedCopy(
		copy,
		"pptx",
		replacing
			? {
					replace: original => trashOriginal(copy.session, original),
					// Kept after what the copy holds differently was shown: the next save asks again.
					keepOriginal: () => {
						choices.delete(copy.session)
					}
				}
			: {}
	)

	if (saved && !choices.has(copy.session)) choices.set(copy.session, replacing ? "replace" : "keep")
}

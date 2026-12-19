import type { TFunction } from "i18next"
import type { OutlineShape } from "@filen/office/core/presentation"
import type { PreviewKey } from "@/lib/i18n"

// The names the Selection Pane and the Accessibility pane give a slide's objects.

const ROLE_KEYS: Readonly<Record<OutlineShape["role"], PreviewKey>> = {
	placeholder: "previewPptxObjectPlaceholder",
	shape: "previewPptxObjectShape",
	picture: "previewPptxObjectPicture",
	table: "previewPptxObjectTable",
	chart: "previewPptxObjectChart",
	smartart: "previewPptxObjectSmartArt",
	media: "previewPptxObjectMedia",
	ole: "previewPptxObjectEmbedded",
	ink: "previewPptxObjectInk",
	group: "previewPptxObjectGroup"
}

// The name a row shows: the file's, else what the object is with its id (PowerPoint names every object).
export function outlineName(t: TFunction<"preview">, shape: Pick<OutlineShape, "id" | "name" | "role" | "media">): string {
	if (shape.name.trim() !== "") return shape.name

	const kind =
		shape.media === undefined
			? t(ROLE_KEYS[shape.role])
			: t(shape.media === "audio" ? "previewPptxObjectAudio" : "previewPptxObjectVideo")

	return t("previewPptxSelectionUnnamed", { kind, id: shape.id })
}

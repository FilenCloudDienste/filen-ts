import { PaletteIcon, SlidersHorizontalIcon, SwatchBookIcon } from "lucide-react"
import { BackgroundControl } from "@/features/presentation/components/design/backgroundDialog"
import { SlideSizeControl } from "@/features/presentation/components/design/slideSizeDialog"
import { ThemesControl, VariantsControl } from "@/features/presentation/components/design/themeGallery"
import { ThemeColorsControl, ThemeFontsControl } from "@/features/presentation/components/design/themeSchemes"
import type { PresentationGroups } from "@/features/presentation/components/ribbon/tabs"

// The presentation ribbon's Design tab: Themes (the presentation's own and Filen's), Variants (the colour variants of
// the current slide's Filen theme, and its theme colours and fonts in a pptx deck), and Customize (slide size, Format Background). Only in an editable deck.

// Widths with their gaps, as the browsers lay the controls out (ribbonFit's estimates).
const THEMES = 96
const VARIANTS = 4 * 46
const COLORS = 84
const FONTS = 76
const SLIDE_SIZE = 108
const BACKGROUND = 168

export const designGroups: PresentationGroups = context =>
	!context.editable || context.editor === undefined
		? []
		: [
				{
					id: "themes",
					label: context.t("previewPptxDesignThemesGroup", { ns: "preview" }),
					icon: PaletteIcon,
					width: THEMES,
					priority: 3,
					single: true,
					content: <ThemesControl />
				},
				{
					id: "variants",
					label: context.t("previewPptxDesignVariantsGroup", { ns: "preview" }),
					icon: SwatchBookIcon,
					width: VARIANTS + (context.editor.info.format === "odp" ? 0 : COLORS + FONTS),
					priority: 1,
					content:
						context.editor.info.format === "odp" ? (
							<VariantsControl />
						) : (
							<>
								<VariantsControl />
								<ThemeColorsControl ribbon={context.editor} />
								<ThemeFontsControl ribbon={context.editor} />
							</>
						)
				},
				{
					id: "customize",
					label: context.t("previewPptxDesignCustomizeGroup", { ns: "preview" }),
					icon: SlidersHorizontalIcon,
					width: SLIDE_SIZE + BACKGROUND,
					priority: 2,
					content: (
						<>
							<SlideSizeControl ribbon={context.editor} />
							<BackgroundControl ribbon={context.editor} />
						</>
					)
				}
			]

import {
	bindEditor,
	canEditHeader,
	canLink,
	canToggleTitlePage,
	canRemove,
	editHeader,
	removeHeader,
	toggleEvenAndOdd,
	toggleLink,
	toggleTitlePage
} from "../../stories/headers"
import { canBreak, deleteSectionBreak, insertSectionBreak, pageSetup, setPageColor } from "../../stories/sections"
import { applyWatermark } from "../../stories/watermark"
import { settleMedia } from "../../objects/edit"
import { pageDesignSupported, pageSetupSupport, sectionChangeHeld } from "../formatSupport"
import type { DocumentCommandContext, DocumentHandlers, FeatureHandlers } from "../registry"

// Section breaks, page setup, headers and footers (document commands: they change the body's section
// properties and the stories sections refer to). Enablement is decided per snapshot: it looks at the caret and
// the sections as laid out, never through the document.

function bound(context: DocumentCommandContext): DocumentCommandContext {
	bindEditor(context.context, context.editor)

	return context
}

const writable = (context: DocumentCommandContext): boolean => !bound(context).editor.body.session.readOnly
// Header and footer options act on the header or footer being edited: not where none is shown (Mobile view),
// nor while the pages rest.
const headerWritable = (context: DocumentCommandContext): boolean =>
	writable(context) && context.editor.headersShown && !context.editor.suspended

const document: DocumentHandlers = {
	"insert.sectionBreak": {
		enabled: context => canBreak(bound(context).editor),
		run: (context, command) => insertSectionBreak(bound(context).editor, command.kind)
	},
	"section.deleteBreak": {
		// Exact at run time (the break of the caret's section): here, whether there is a break at all.
		enabled: context => writable(context) && sectionChangeHeld(context.context) && context.editor.edits.model.sections.length > 1,
		run: context => deleteSectionBreak(bound(context).editor)
	},
	"page.setup": {
		// Mirror margins are the document's, no change of its sections.
		enabled: context => {
			const support = pageSetupSupport(context.context)

			return writable(context) && (support.page || support.mirrorMargins)
		},
		run: (context, command) => pageSetup(bound(context).editor, command)
	},
	"page.color": {
		enabled: context => writable(context) && pageDesignSupported(context.context),
		run: (context, command) => setPageColor(bound(context).editor, command.color)
	},
	"page.watermark": {
		enabled: context => writable(context) && pageDesignSupported(context.context),
		run: (context, command) => {
			// Used or not, a picture is no longer on its way in: the next save may release what nothing uses.
			if (command.watermark?.kind === "picture") settleMedia(context.context, [command.watermark.media])

			return applyWatermark(bound(context).editor, command.watermark)
		}
	},
	"header.edit": {
		enabled: context => canEditHeader(bound(context).editor, "header"),
		run: context => editHeader(bound(context).editor, "header")
	},
	"footer.edit": {
		enabled: context => canEditHeader(bound(context).editor, "footer"),
		run: context => editHeader(bound(context).editor, "footer")
	},
	"header.differentFirst": {
		enabled: context => canToggleTitlePage(bound(context).editor),
		run: context => toggleTitlePage(bound(context).editor)
	},
	"header.differentOddEven": {
		enabled: headerWritable,
		run: context => toggleEvenAndOdd(bound(context).editor)
	},
	"header.linkToPrevious": {
		enabled: context => canLink(bound(context).editor),
		run: context => toggleLink(bound(context).editor)
	},
	"header.remove": {
		enabled: context => canRemove(bound(context).editor, "header"),
		run: context => removeHeader(bound(context).editor, "header")
	},
	"footer.remove": {
		enabled: context => canRemove(bound(context).editor, "footer"),
		run: context => removeHeader(bound(context).editor, "footer")
	}
}

export const SECTION_HANDLERS: FeatureHandlers = { document }

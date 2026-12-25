import type { Action, ShapeNode, SlideZoom } from "../../presentation/model"
import { NodeKind } from "../../xml/index"
import { G, type PartReader } from "./xml"

// PowerPoint's Zoom objects (MS-PPTX: pslz:sldZm, psez:sectionZm, psuz:summaryZm), each an mc:AlternateContent whose
// Choice is a graphic frame of zoom objects and whose Fallback is a picture per object with a slide jump
// (ppaction://hlinksldjump) to the zoom's slide, or its section's first slide. The Fallback stays what is drawn and
// written (its pictures are the Choice's); the Choice gives the jumps their zoom: the section shown and whether the
// show returns.

const ZOOM_URIS: ReadonlySet<string> = new Set([
	"http://schemas.microsoft.com/office/powerpoint/2016/slidezoom",
	"http://schemas.microsoft.com/office/powerpoint/2016/sectionzoom",
	"http://schemas.microsoft.com/office/powerpoint/2016/summaryzoom"
])

const ZOOM_OBJECTS: ReadonlySet<string> = new Set(["sldZmObj", "sectionZmObj", "summaryZmObj"])

function zoomOf(r: PartReader, object: number): SlideZoom {
	// returnToParent defaults to true (CT_ZoomObjectProperties).
	let returnAfter = true

	for (let child = r.first(object); child >= 0; child = r.next(child)) {
		if (r.local(child) !== "zmPr") continue

		returnAfter = r.bool(child, "returnToParent") ?? true

		break
	}

	const section = r.local(object) === "sldZmObj" ? undefined : r.attr(object, "sectionId")?.trim()

	return section === undefined || section === "" ? { returnAfter } : { section, returnAfter }
}

// The zoom objects of the first mc:Choice of `alternate` that holds any, in document order.
export function zoomObjects(r: PartReader, alternate: number): SlideZoom[] {
	const document = r.document

	for (let choice = r.first(alternate); choice >= 0; choice = r.next(choice)) {
		if (!r.is(choice, G.MC, "Choice")) continue

		const out: SlideZoom[] = []
		const end = document.end(choice)

		for (let at = choice + 1; at < document.count && document.start(at) < end; at++) {
			if (document.kind(at) !== NodeKind.Element || !ZOOM_OBJECTS.has(r.local(at))) continue
			if (!ZOOM_URIS.has(r.namespaces.elementUri(at) ?? "")) continue

			out.push(zoomOf(r, at))
		}

		if (out.length > 0) return out
	}

	return []
}

// The shapes of a Fallback whose click is a slide jump, in document order (a summary zoom's are a group's pictures);
// one whose slide was deleted since jumps to the next slide and keeps its place among them.
function jumps(shapes: readonly ShapeNode[], out: ShapeNode[]): ShapeNode[] {
	for (const shape of shapes) {
		const click = shape.actions?.click

		if (click?.kind === "slide" || (click?.kind === "internal" && click.jump === "next")) out.push(shape)
		else if (shape.children !== undefined) jumps(shape.children, out)
	}

	return out
}

// Gives the slide jumps of a zoom's Fallback `shapes` the zoom objects of its Choice, one each in order; nothing when
// the counts differ (a Fallback that is not PowerPoint's picture per object keeps its plain jumps).
export function applyZooms(shapes: readonly ShapeNode[], zooms: readonly SlideZoom[]): void {
	if (zooms.length === 0) return

	const targets = jumps(shapes, [])

	if (targets.length !== zooms.length) return

	targets.forEach((shape, index) => {
		const click = shape.actions?.click
		const zoom = zooms[index]

		if (click?.kind !== "slide" || zoom === undefined || shape.actions === undefined) return

		const action: Action = { ...click, zoom }

		shape.actions.click = action
	})
}

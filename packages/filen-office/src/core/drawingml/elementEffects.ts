import { ItemInt, type DrawingList } from "./displayList"
import { styleRef, type ShapeEffect } from "./fill"
import { D, type DrawingReader } from "./reader"
import { ownEffects, propertiesOf, type ShapeContext } from "./shape"

// What a host draws around a whole drawing (a Word or Excel drawing's element), beyond the shadows its items carry.

// Whether any item of `list` draws a shadow.
export function carriesShadow(list: DrawingList): boolean {
	for (let item = 0; item < list.itemCount; item++) if (list.itemInt(item, ItemInt.SHADOW) >= 0) return true

	return false
}

export interface OuterEffects {
	// Drawn around the whole drawing; undefined for none.
	readonly effects: ShapeEffect[] | undefined
	// Effects that are not drawn (an effect DAG, as one).
	readonly lost: number
}

// The effects of a drawing's element (a picture, shape or group: §20.1.8 glow, soft edge, blur, reflection, inner and
// further outer shadows) that its list does not carry. A picture's or shape's first outer shadow is drawn by its items
// when `carried` (the list drew a shadow; a picture's style shadow and a shape without fill or line draw none); a
// group's (grpSpPr) effects are all drawn around it.
export function elementEffects(context: ShapeContext, reader: DrawingReader, element: number, carried: boolean): OuterEffects {
	if (element < 0) return { effects: undefined, lost: 0 }

	const shape = propertiesOf(reader, element, "spPr")
	const group = shape < 0
	const properties = group ? propertiesOf(reader, element, "grpSpPr") : shape

	if (properties < 0) return { effects: undefined, lost: 0 }

	const effectRef = group
		? undefined
		: styleRef(context, reader, reader.child(propertiesOf(reader, element, "style"), D.A, "effectRef"), "effect")
	const own = ownEffects(context, reader, properties, effectRef, carried && !group)

	return { effects: own.effects, lost: own.dag ? 1 : 0 }
}

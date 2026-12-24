import type * as Mupdf from "mupdf"
import type { MupdfModule } from "./protocol"

// MuPDF.js 1.28.6 hands a device's fillShade a Shade wrapping the interpreter's shading without taking a reference,
// yet registers it for dropping when collected: dropped then, the shading is released once too often and the heap is
// corrupted. A fillShade handler detaches the wrapper from its finalizer as soon as it has read it.
export function forgetBorrowed(mupdf: MupdfModule, shade: Mupdf.Shade): void {
	const registry: unknown = Reflect.get(mupdf.Shade, "_finalizer")

	if (registry instanceof FinalizationRegistry) registry.unregister(shade)

	Reflect.set(shade, "pointer", 0)
}

import { BLOCK_BYTES } from "@filen/shared/videos"
import { headedRange } from "@/features/preview/lib/origin/headedRange"
import { sniffEps } from "@/features/preview/lib/imageSniff/eps"
import { EPSI_MAX_HEX_DIGITS, epsiHexDigits, packEpsi } from "@/features/preview/lib/rasterCodecs/epsi"

// The preview picture an EPS file carries, read by range from its head: a DOS EPS's TIFF section, or the lines of an
// EPSI preview (packed with the size its %%BeginPreview line declares). Its PostScript is never read.

export type EpsPreview =
	// Perhaps a view of a larger buffer.
	| { readonly kind: "tiff"; readonly bytes: Uint8Array }
	| { readonly kind: "epsi"; readonly bytes: Uint8Array }
	// A WMF preview (nothing here draws one), or none.
	| { readonly kind: "none" }
	// A TIFF section larger than the reader holds whole, or an EPSI preview with more hex than one may hold.
	| { readonly kind: "tooLarge" }
	// Not an EPS file.
	| { readonly kind: "unreadable" }

export interface EpsRangeReader {
	readonly size: number
	read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>
}

// Where the binary header, an EPSI preview's line and (usually) its start sit.
const EPS_HEAD_BYTES = 64 * 1024
// The most of a TIFF section read; the engine holds it whole.
export const EPS_TIFF_MAX_BYTES = 64 * 1024 * 1024
// What an EPSI preview line adds to its hex: its "%", a space and a CR LF.
const EPSI_LINE_OVERHEAD = 4

export async function epsPreview(reader: EpsRangeReader, signal: AbortSignal, maxTiffBytes = EPS_TIFF_MAX_BYTES): Promise<EpsPreview> {
	// The whole first block, which any read of the head fetches: a preview starting in it is taken from there.
	const head = await reader.read(0, BLOCK_BYTES, signal)
	const eps = sniffEps(head.subarray(0, EPS_HEAD_BYTES), reader.size)
	const section = (offset: number, length: number): Promise<Uint8Array> =>
		headedRange(head, offset, offset + length, (start, end) => reader.read(start, end - start, signal))

	if (eps === null) {
		return { kind: "unreadable" }
	}

	switch (eps.kind) {
		case "dos":
			if (eps.tiff === null) {
				return { kind: "none" }
			}

			return eps.tiff.length > maxTiffBytes
				? { kind: "tooLarge" }
				: { kind: "tiff", bytes: await section(eps.tiff.offset, eps.tiff.length) }
		case "epsi": {
			const { preview } = eps
			const digits = epsiHexDigits(preview)

			if (digits > EPSI_MAX_HEX_DIGITS) {
				return { kind: "tooLarge" }
			}

			// What the rows' hex needs and no more: the PostScript after the preview is never read.
			const length = Math.min(digits + preview.lines * EPSI_LINE_OVERHEAD, reader.size - preview.dataStart)

			return { kind: "epsi", bytes: packEpsi(preview, await section(preview.dataStart, length)) }
		}
		case "plain":
			return { kind: "none" }
	}
}

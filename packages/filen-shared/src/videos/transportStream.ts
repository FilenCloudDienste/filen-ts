import { TS_MIN_PACKETS, TS_PACKET_BYTES } from "./transportStreamHead"

// Fewer bytes than the packets a sniff needs hold no transport stream, and a declaration file (`lib.d.ts`) is always TypeScript.
export const MIN_TRANSPORT_STREAM_BYTES = TS_MIN_PACKETS * TS_PACKET_BYTES

// The Videos library lists an unread `.ts` only from this size: below it, TypeScript sources would crowd it.
export const MIN_LIBRARY_TRANSPORT_STREAM_BYTES = 1024 * 1024

// Whether a `.ts` / `.mts` file of this size and lowercase stem (name without extension) could be a transport stream.
export function mayBeTransportStream(size: number, lowerStem: string, minBytes = MIN_TRANSPORT_STREAM_BYTES): boolean {
	return size >= minBytes && !lowerStem.endsWith(".d")
}

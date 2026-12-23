// The expo-image cache key of a full-size image the local HTTP provider serves. Its URLs carry a token minted
// anew on every provider start, while a file uuid always names the same bytes. The prefix keeps the key apart
// from anything smaller cached for the same file. Undefined for a local copy or an unknown file: the URL is the key.
export function providerImageCacheKey(uuid: string | undefined, url: string): string | undefined {
	return uuid !== undefined && url.startsWith("http://") ? `full:${uuid}` : undefined
}

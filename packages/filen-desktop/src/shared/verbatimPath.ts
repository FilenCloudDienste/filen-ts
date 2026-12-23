// A Windows path as the engine canonicalizes it may carry the verbatim prefix (\\?\C:\…, \\?\UNC\server\share).
export function stripVerbatim(localRoot: string): string {
	if (localRoot.startsWith("\\\\?\\UNC\\")) {
		return `\\\\${localRoot.slice(8)}`
	}

	return localRoot.startsWith("\\\\?\\") ? localRoot.slice(4) : localRoot
}

// Text from the engine (an error, a detail) with every verbatim path in it spelled as Windows shows it. For display
// and logs only: matching and the engine keep the engine's spelling. A watcher error quotes its paths with doubled
// backslashes; that prefix holds the plain one, so it goes first, and the path keeps its escaping.
export function stripVerbatimIn(text: string): string {
	return text
		.replaceAll("\\\\\\\\?\\\\UNC\\\\", "\\\\\\\\")
		.replaceAll("\\\\\\\\?\\\\", "")
		.replaceAll("\\\\?\\UNC\\", "\\\\")
		.replaceAll("\\\\?\\", "")
}

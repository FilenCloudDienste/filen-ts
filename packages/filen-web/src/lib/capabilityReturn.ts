// The URL a capability page (/no-coi, /no-opfs) replaced, kept on that history entry's state: per tab,
// it survives a reload and never reaches a server. A query param would send a public link's fragment
// key to one. SDK-free, like the pages that read it.
declare module "@tanstack/react-router" {
	interface HistoryState {
		capabilityReturn?: string
	}
}

export function currentHref(location: Pick<Location, "pathname" | "search" | "hash"> = window.location): string {
	return location.pathname + location.search + location.hash
}

// Same-origin paths only: anything else is not ours to navigate to.
export function capabilityReturnHref(state: unknown = window.history.state): string | undefined {
	if (typeof state !== "object" || state === null || !("capabilityReturn" in state)) {
		return undefined
	}

	const href = state.capabilityReturn

	return typeof href === "string" && href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\") ? href : undefined
}

// Full load: cross-origin isolation and storage are fixed per document.
export function reloadToCapabilityReturn(): void {
	const href = capabilityReturnHref()

	if (href === undefined) {
		window.location.reload()

		return
	}

	window.location.replace(href)
}

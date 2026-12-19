// Shared memory out of the sandbox. The frame's `allow=""` withholds the
// cross-origin-isolated permission only where the browser implements that permission (Chromium). Firefox and WebKit
// make the opaque frame and its worker cross-origin isolated whenever the page is (e2e/macro-frame.spec.ts),
// and so give both SharedArrayBuffer, the high-resolution timer a Spectre gadget needs. Both are removed here, in the
// frame and, through the prelude, in the worker, before anything else runs; WebAssembly (shared memories) is already
// gone with the lockdown.

export const MACRO_SHARED_MEMORY_GLOBALS: readonly string[] = Object.freeze(["SharedArrayBuffer", "Atomics"])

// Replaces each name on scope with a fixed undefined that can neither be written nor reconfigured. Returns the names
// that could not be (the caller refuses to start).
export function removeSharedMemory(scope: object): string[] {
	const failed: string[] = []

	for (const name of MACRO_SHARED_MEMORY_GLOBALS) {
		try {
			Object.defineProperty(scope, name, { value: undefined, writable: false, enumerable: false, configurable: false })
		} catch {
			failed.push(name)
		}
	}

	return failed
}

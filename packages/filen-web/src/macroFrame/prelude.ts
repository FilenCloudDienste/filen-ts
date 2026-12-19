import { lockDownGlobals } from "virtual:macro-lockdown"
import { removeSharedMemory } from "@/macroFrame/sharedMemory"

// The first code the engine's worker runs: the frame builds the
// worker from this prelude and the engine's source as ONE script, so the network, storage, worker, scheduling and
// WebRTC globals, shared memory (sharedMemory.ts) and every way to compile a string are gone before the engine evaluates its first line. Built on its
// own by vite/macro-frame-plugin.ts and embedded in the frame's script, so an engine script can never leave it out.
//
// A name that cannot be blocked stops the worker here: the exception ends the one script, so the engine never runs,
// and the frame's relay sees the error and closes the channel.

const failed = [...lockDownGlobals(globalThis, { webRtc: true }), ...removeSharedMemory(globalThis)]

if (failed.length > 0) {
	globalThis.close()

	throw new Error(`macro sandbox: could not block ${failed.join(", ")}`)
}

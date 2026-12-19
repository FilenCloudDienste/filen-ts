import { MacroSandboxDriver } from "./driver"

// The sandbox worker's entry: the engine script the frame starts after the prelude's lockdown. It binds the driver to
// the worker's own message channel with its parent frame, which relays the page's port verbatim.
//
// Slices are scheduled through a MessageChannel of the worker's own: a posted message runs as a new task, after the
// messages already queued (a stop among them), without the minimum delay nested timers get. setTimeout is the
// fallback where there is none.

interface WorkerScope {
	postMessage(message: unknown): void
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
}

interface ChannelPort {
	onmessage: (() => void) | null
	postMessage(message: unknown): void
}

type ChannelConstructor = new () => { readonly port1: ChannelPort; readonly port2: ChannelPort }

type TimerFunction = (handler: () => void, delay: number) => unknown

function scheduler(): (fn: () => void) => void {
	const Channel: unknown = Reflect.get(globalThis, "MessageChannel")

	if (typeof Channel === "function") {
		const channel = new (Channel as ChannelConstructor)()
		const queue: (() => void)[] = []

		channel.port1.onmessage = () => {
			queue.shift()?.()
		}

		return fn => {
			queue.push(fn)
			channel.port2.postMessage(null)
		}
	}

	const timer = Reflect.get(globalThis, "setTimeout") as TimerFunction

	return fn => {
		timer(fn, 0)
	}
}

const scope = globalThis as unknown as WorkerScope
const driver = new MacroSandboxDriver({
	post: message => {
		scope.postMessage(message)
	},
	schedule: scheduler(),
	now: () => Date.now()
})

scope.addEventListener("message", event => {
	driver.receive(event.data)
})

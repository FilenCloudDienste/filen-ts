import type { Page } from "playwright-core"
import { fail, onTimeout, waitFor } from "../../support.ts"

// Source text evaluated in a sandboxed frame of the page or in a dedicated worker it started, through raw CDP
// Runtime.evaluate on the browser endpoint of --remote-debugging-port. Playwright's Frame.evaluate and Worker.evaluate
// cannot reach such a scope: they run every expression through a helper built on the scope's globalThis that reads
// setInterval and calls eval, which a locked-down scope turns into throwing accessors. Runtime.evaluate uses neither,
// and the scope's CSP does not apply to it. One connection per evaluation, with flat sessions: an in-process frame is
// reached through the page's target and its execution context, an out-of-process frame through its own target, a
// dedicated worker through the target auto-attached to its frame's.

export interface ScopeTarget {
	// The app's --remote-debugging-port.
	port: number
	page: Page
	// The frame's element in the page's document; exactly one must match.
	frameSelector: string
	// The worker target's URL prefix.
	workerUrlPrefix: string
	// How long the worker's target may take to show.
	workerTimeoutMs: number
}

type Params = Record<string, unknown>

interface Incoming {
	id?: number
	method?: string
	params?: Params
	result?: Params
	error?: { message?: string }
	sessionId?: string
}

interface Attached {
	sessionId: string
	type: string
	targetId: string
	url: string
}

interface Context {
	sessionId: string | undefined
	id: number
	frameId: string | undefined
	isDefault: boolean
}

interface FlatCdp {
	send(method: string, params?: Params, sessionId?: string): Promise<Params>
	readonly attached: readonly Attached[]
	readonly contexts: readonly Context[]
	close(): void
}

const CALL_TIMEOUT_MS = 30_000

async function connectBrowser(port: number): Promise<FlatCdp> {
	const version = await fetch(`http://127.0.0.1:${String(port)}/json/version`, { signal: AbortSignal.timeout(5000) })
	const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl?: unknown }

	if (typeof webSocketDebuggerUrl !== "string") {
		fail(`the debugging port ${String(port)} names no browser endpoint`)
	}

	const socket = new WebSocket(webSocketDebuggerUrl)
	const pending = new Map<number, { sessionId: string | undefined; resolve(value: Params): void; reject(error: Error): void }>()
	const attached: Attached[] = []
	const contexts: Context[] = []
	let next = 0

	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true })
		socket.addEventListener("error", () => reject(new Error("cannot connect to the browser endpoint")), { once: true })
	})

	const send = (method: string, params: Params = {}, sessionId?: string) =>
		new Promise<Params>((resolve, reject) => {
			const id = ++next
			const timer = setTimeout(() => {
				pending.delete(id)
				reject(new Error(`${method}: no answer in ${String(CALL_TIMEOUT_MS / 1000)} s`))
			}, CALL_TIMEOUT_MS)

			pending.set(id, {
				sessionId,
				resolve: value => {
					clearTimeout(timer)
					resolve(value)
				},
				reject: error => {
					clearTimeout(timer)
					reject(error)
				}
			})
			socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
		})

	socket.addEventListener("message", event => {
		const message = JSON.parse(String(event.data)) as Incoming
		const params = message.params ?? {}

		if (message.method === "Target.attachedToTarget") {
			const info = (params["targetInfo"] ?? {}) as { type?: unknown; targetId?: unknown; url?: unknown }
			const child = {
				sessionId: String(params["sessionId"]),
				type: String(info.type),
				targetId: String(info.targetId),
				url: String(info.url)
			}

			attached.push(child)

			// An out-of-process frame's own workers attach to its target, not the page's.
			if (child.type === "iframe") {
				send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, child.sessionId).catch(
					() => undefined
				)
			}

			return
		}

		if (message.method === "Target.detachedFromTarget") {
			for (const [id, call] of pending) {
				if (call.sessionId !== undefined && call.sessionId === params["sessionId"]) {
					pending.delete(id)
					call.reject(new Error("the target detached"))
				}
			}

			return
		}

		if (message.method === "Runtime.executionContextCreated") {
			const context = (params["context"] ?? {}) as { id?: unknown; auxData?: { frameId?: unknown; isDefault?: unknown } }

			if (typeof context.id === "number") {
				contexts.push({
					sessionId: message.sessionId,
					id: context.id,
					frameId: typeof context.auxData?.frameId === "string" ? context.auxData.frameId : undefined,
					isDefault: context.auxData?.isDefault === true
				})
			}

			return
		}

		const call = message.id === undefined ? undefined : pending.get(message.id)

		if (call === undefined || message.id === undefined) {
			return
		}

		pending.delete(message.id)

		if (message.error) {
			call.reject(new Error(message.error.message ?? "CDP error"))
		} else {
			call.resolve(message.result ?? {})
		}
	})
	socket.addEventListener("close", () => {
		for (const call of pending.values()) {
			call.reject(new Error("the CDP connection closed"))
		}

		pending.clear()
	})

	return { send, attached, contexts, close: () => socket.close() }
}

// The page's own target id, from a session Playwright opens on it.
async function pageTargetId(page: Page): Promise<string> {
	const session = await page.context().newCDPSession(page)

	try {
		return (await session.send("Target.getTargetInfo")).targetInfo.targetId
	} finally {
		await session.detach().catch(() => undefined)
	}
}

interface Scope {
	sessionId: string
	contextId?: number
}

// The frame's default execution context: on its own target when it is out of process, else on the page's.
async function frameScope(cdp: FlatCdp, pageSession: string, target: ScopeTarget): Promise<Scope> {
	const { root } = (await cdp.send("DOM.getDocument", { depth: 0 }, pageSession)) as { root: { nodeId: number } }
	const { nodeIds } = (await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: target.frameSelector }, pageSession)) as {
		nodeIds: number[]
	}
	const [nodeId] = nodeIds

	if (nodeIds.length !== 1 || nodeId === undefined) {
		fail(`${String(nodeIds.length)} elements match ${target.frameSelector}`)
	}

	const { node } = (await cdp.send("DOM.describeNode", { nodeId }, pageSession)) as { node: { frameId?: unknown } }
	const frameId = node.frameId

	if (typeof frameId !== "string") {
		fail("the frame's element names no frame")
	}

	const sessionId = cdp.attached.find(item => item.type === "iframe" && item.targetId === frameId)?.sessionId ?? pageSession

	// Runtime.enable reports every existing context before it answers.
	await cdp.send("Runtime.enable", {}, sessionId)

	const context = cdp.contexts.find(item => item.sessionId === sessionId && item.frameId === frameId && item.isDefault)

	if (context === undefined) {
		fail("the frame has no default execution context")
	}

	return { sessionId, contextId: context.id }
}

async function workerScope(cdp: FlatCdp, target: ScopeTarget): Promise<Scope> {
	const worker = await waitFor(
		"the worker's target",
		target.workerTimeoutMs,
		() => cdp.attached.find(item => item.type === "worker" && item.url.startsWith(target.workerUrlPrefix)) ?? null,
		250
	).catch(onTimeout<Attached | null>(null))

	if (worker === null) {
		const workers = cdp.attached.filter(item => item.type === "worker").map(item => item.url)

		fail(`no ${target.workerUrlPrefix} worker; workers: ${workers.join(", ") || "none"}`)
	}

	return { sessionId: worker.sessionId }
}

// `expression`'s value (by value) in the frame or its worker. An exception in the scope rejects with its description;
// a scope gone under the evaluation rejects with CDP's error or "the target detached".
export async function evaluateInScope(target: ScopeTarget, scope: "frame" | "worker", expression: string): Promise<unknown> {
	const targetId = await pageTargetId(target.page)
	const cdp = await connectBrowser(target.port)

	try {
		const { sessionId: pageSession } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string }

		await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSession)

		const { sessionId, contextId } = scope === "frame" ? await frameScope(cdp, pageSession, target) : await workerScope(cdp, target)
		const result = (await cdp.send(
			"Runtime.evaluate",
			{ expression, returnByValue: true, awaitPromise: false, ...(contextId === undefined ? {} : { contextId }) },
			sessionId
		)) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }

		if (result.exceptionDetails) {
			throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "the evaluation threw")
		}

		return result.result?.value
	} finally {
		cdp.close()
	}
}

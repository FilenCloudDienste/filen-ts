// The macro sandbox frame as the page creates it: its attributes, its document and
// policy, and the handshake both sides follow. No side effects: the page's host imports it, and so does the frame's
// script (relay.ts) for the handshake.
//
// The frame is sandboxed with scripts only, so its origin is opaque: no storage of the app's, no access to the page,
// no popups, no top navigation, no forms, no modal dialogs. `allow=""` delegates no permission, the
// cross-origin-isolated one included, so neither the frame nor its worker is cross-origin isolated (no
// SharedArrayBuffer) although the page is. Its own policy admits the frame's script and the engine's alone, and
// workers from blob: URLs; it is intersected with the page's, which the srcdoc document inherits. Nothing else is
// fetched, by the frame or by its worker, which inherits the frame's policy.

// The sandbox tokens. Never allow-same-origin (the frame would share the app's storage), allow-popups,
// allow-top-navigation*, allow-forms or allow-modals: the desktop shell opens popups and top navigations in the
// system browser, so this attribute is what keeps a macro from reaching it.
export const MACRO_FRAME_SANDBOX = "allow-scripts"

// The permissions delegated to the frame: none.
export const MACRO_FRAME_ALLOW = ""

// Off screen, never painted, focused, hit or read out.
export const MACRO_FRAME_STYLE = "position:fixed;left:-10000px;top:0;width:1px;height:1px;border:0;visibility:hidden;pointer-events:none"

// Every attribute the frame element carries but its document.
export const MACRO_FRAME_ATTRIBUTES: Readonly<Record<string, string>> = Object.freeze({
	sandbox: MACRO_FRAME_SANDBOX,
	allow: MACRO_FRAME_ALLOW,
	"aria-hidden": "true",
	tabindex: "-1",
	style: MACRO_FRAME_STYLE
})

// The handshake: the frame posts READY to its parent once its script and the engine's source are loaded; the page
// answers once, with CONNECT and the one MessagePort everything else goes over. The frame ignores every other window
// message.
export const MACRO_FRAME_READY = Object.freeze({ ready: true })
export const MACRO_FRAME_CONNECT = Object.freeze({ connect: true })

// What the engine's script (macro-frame-engine-<hash>.js) defines on the frame's global: the worker's source, as one
// string. The frame reads it once and deletes it.
export const MACRO_ENGINE_GLOBAL = "__filenMacroEngine"

// The attribute of the frame's script tag that names the engine's script.
export const MACRO_ENGINE_ATTRIBUTE = "data-engine"

// The schemes the app's own assets are served from: the web app's https (http on the dev and preview servers), and the
// desktop shell's privileged `filen:` scheme (filen://app, filen-desktop/src/main/index.ts), which the page's
// `new URL(script, location.href)` yields there. Never blob:, data:, javascript: or file:.
const ASSET_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "http:", "filen:"])

// An asset URL as it may appear in the policy and the markup: absolute, on one of ASSET_PROTOCOLS with a host, no
// credentials, query or fragment, already normalized, and none of the characters that would end a policy source, a
// directive, or an attribute. Anything else throws: the URLs are the app's own, so a mismatch is a bug, never input.
function assetUrl(value: string): string {
	let url: URL

	try {
		url = new URL(value)
	} catch {
		throw new Error("macro frame: an asset URL must be absolute")
	}

	if (
		!ASSET_PROTOCOLS.has(url.protocol) ||
		url.host === "" ||
		url.username !== "" ||
		url.password !== "" ||
		url.search !== "" ||
		url.hash !== "" ||
		url.href !== value ||
		/[\s;,'"<>&\\]/.test(value)
	) {
		throw new Error("macro frame: refused asset URL")
	}

	return value
}

// The frame's policy: its two scripts by URL, blob: workers, nothing else.
export function macroFramePolicy(frameUrl: string, engineUrl: string): string {
	return `default-src 'none'; script-src ${assetUrl(frameUrl)} ${assetUrl(engineUrl)}; worker-src blob:`
}

// The frame's whole document: the policy, then the frame's script, which names the engine's.
export function macroFrameDocument(frameUrl: string, engineUrl: string): string {
	return (
		`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${macroFramePolicy(frameUrl, engineUrl)}">` +
		`<script src="${assetUrl(frameUrl)}" ${MACRO_ENGINE_ATTRIBUTE}="${assetUrl(engineUrl)}"></script></head><body></body></html>`
	)
}

// A new frame element, not yet in the document: the caller attaches its listeners, then appends it.
export function createMacroFrame(frameUrl: string, engineUrl: string, owner: Document = document): HTMLIFrameElement {
	const element = owner.createElement("iframe")

	for (const [name, value] of Object.entries(MACRO_FRAME_ATTRIBUTES)) {
		element.setAttribute(name, value)
	}

	element.srcdoc = macroFrameDocument(frameUrl, engineUrl)

	return element
}

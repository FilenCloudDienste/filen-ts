import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, extname, join } from "node:path"
import type { Plugin } from "vite"
import { COI_HEADERS, serveListedFiles, sha256 } from "./shared.ts"

// The 3D viewer's decoders, served from 'self': Draco (compressed glTF geometry) and Basis Universal (KTX2 textures),
// the wasm builds three ships. Their loaders ask for them by directory URL plus file name, so they cannot be
// content-hashed one by one: the directory carries the pinned three version instead, with a hash of the rewritten Basis
// transcoder (below), and everything under /assets/ is cached as immutable. The development server serves the same paths.
// meshopt is inlined in its decoder module. The licence texts ship in the third-party notices.
//   virtual:three-assets   the base and each decoder directory (the 3D worker: threeAssets({ emit: false })).
const REQUIRE = createRequire(import.meta.url)
// three exports no package.json: its CommonJS build sits in build/ under the package root.
const THREE_DIR = dirname(dirname(REQUIRE.resolve("three")))
const LIBS_DIR = join(THREE_DIR, "examples/jsm/libs")
const VERSION = String((JSON.parse(readFileSync(join(THREE_DIR, "package.json"), "utf8")) as { version?: unknown }).version)

// The Basis transcoder's embind glue builds its call wrappers with `new Function`, which the CSP refuses ('wasm-unsafe-eval'
// only, inherited by KTX2Loader's blob: worker). Both places become closures that do what the built code did.
const TRANSCODER = "basis/basis_transcoder.js"
const TRANSCODER_CLOSURES: readonly (readonly [built: string, closure: string])[] = [
	// A call from JS into the wasm: arguments converted, their destructors run, the result converted back.
	[
		"let[args,invokerFnBody]=createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync);args.push(invokerFnBody);var invokerFn=newFunc(Function,args)(...closureArgs);",
		`var invokerFn=function(...args){
	if(args.length!==argCount-2)throwBindingError("function "+humanName+" called with "+args.length+" arguments, expected "+(argCount-2));
	var destructors=needsDestructorStack?[]:null;
	var wiredTypes=argTypes.slice(isClassMethodFunc?1:2);
	var wired=(isClassMethodFunc?[this,...args]:args).map((arg,i)=>wiredTypes[i].toWireType(destructors,arg));
	var rv=cppInvokerFunc(cppTargetFunc,...wired);
	if(needsDestructorStack)runDestructors(destructors);
	else wired.forEach((arg,i)=>{wiredTypes[i].destructorFunction?.(arg)});
	if(returns)return argTypes[0].fromWireType(rv);
};`
	],
	// A call from the wasm to a JS function, constructor or method: arguments read from wasm memory.
	[
		"var invokerFunction=newFunc(Function,params)(...args);",
		`var invokerFunction=(obj,func,destructorsRef,argsPtr)=>{
	var read=types.map(type=>{var arg=type.readValueFromPointer(argsPtr);argsPtr+=type.argPackAdvance;return arg});
	var rv=kind===1?new func(...read):func.call(obj,...read);
	if(!retType.isVoid)return emval_returnValue(retType,destructorsRef,rv);
};`
	]
]
// KTX2Loader's worker waits for onRuntimeInitialized alone and never answers when the module fails to start. A failed
// start is reported as started, with a KTX2File that throws the reason: the worker answers each texture with an error.
const TRANSCODER_START = `
BASIS=(create=>module=>new Promise(resolve=>{resolve(create(module))}).catch(error=>{
	module.initializeBasis=()=>{};
	module.KTX2File=class{constructor(){throw error}};
	module.onRuntimeInitialized();
}))(BASIS);
`

function transcoderSource(): string {
	let source = readFileSync(join(LIBS_DIR, TRANSCODER), "utf8")

	for (const [built, closure] of TRANSCODER_CLOSURES) {
		const parts = source.split(built)

		if (parts.length !== 2) throw new Error(`${TRANSCODER} of three ${VERSION} has ${String(parts.length - 1)} of "${built}", not one`)

		source = parts.join(closure)
	}

	if (source.includes("newFunc(Function")) throw new Error(`${TRANSCODER} of three ${VERSION} still builds functions from strings`)

	return source + TRANSCODER_START
}

const TRANSCODER_SOURCE = Buffer.from(transcoderSource())

export const THREE_ASSETS_BASE = `/assets/three-${VERSION}-${sha256(TRANSCODER_SOURCE).slice(0, 8)}/`

const VIRTUAL_ID = "virtual:three-assets"
const RESOLVED_ID = `\0${VIRTUAL_ID}`

// Paths under THREE_ASSETS_BASE, the same as under three's examples/jsm/libs: what DRACOLoader (its glTF build, wasm
// with the JS wrapper) and KTX2Loader fetch from a decoder path (src/tests/threeAssets.test.ts reads both loaders).
export const THREE_ASSET_FILES = [
	"draco/gltf/draco_wasm_wrapper.js",
	"draco/gltf/draco_decoder.wasm",
	TRANSCODER,
	"basis/basis_transcoder.wasm"
]

const MIME: Record<string, string> = {
	".wasm": "application/wasm",
	".js": "text/javascript; charset=utf-8"
}

export function threeAssets(options: { readonly emit?: boolean } = {}): Plugin {
	const served = new Set(THREE_ASSET_FILES)
	const urls = {
		base: THREE_ASSETS_BASE,
		draco: `${THREE_ASSETS_BASE}draco/gltf/`,
		basis: `${THREE_ASSETS_BASE}basis/`
	}
	const plugin: Plugin = {
		name: options.emit === false ? "filen:three-assets-modules" : "filen:three-assets",
		resolveId(id) {
			return id === VIRTUAL_ID ? RESOLVED_ID : null
		},
		load(id) {
			return id === RESOLVED_ID ? `export const THREE_ASSETS = Object.freeze(${JSON.stringify(urls)})\n` : null
		}
	}

	if (options.emit === false) return plugin

	return {
		...plugin,
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				if ((req.url ?? "").split("?")[0] !== THREE_ASSETS_BASE + TRANSCODER) {
					next()

					return
				}

				res.setHeader("Content-Type", MIME[".js"] ?? "")

				for (const [name, value] of Object.entries(COI_HEADERS)) res.setHeader(name, value)

				res.end(TRANSCODER_SOURCE)
			})
			serveListedFiles(server, {
				base: THREE_ASSETS_BASE,
				dir: LIBS_DIR,
				served,
				mime: rel => MIME[extname(rel)] ?? "application/octet-stream"
			})
		},
		generateBundle() {
			for (const file of THREE_ASSET_FILES) {
				this.emitFile({
					type: "asset",
					fileName: THREE_ASSETS_BASE.slice(1) + file,
					source: file === TRANSCODER ? TRANSCODER_SOURCE : readFileSync(join(LIBS_DIR, file))
				})
			}
		}
	}
}

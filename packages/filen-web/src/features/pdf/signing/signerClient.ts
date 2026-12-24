import * as Comlink from "comlink"
import type { AnyFile } from "@filen/sdk-rs"
import { isAbortError } from "@filen/shared"
import PdfSignerWorker from "@/features/pdf/workers/pdfSigner.worker.ts?worker"
import PdfSignerLegacyWorker from "@/features/pdf/workers/pdfSignerLegacy.worker.ts?worker"
import type { PdfSignerApi, PdfSignerLoadFailure, PdfSignerUnlock } from "@/features/pdf/workers/pdfSignerCore"
import { sdkApi } from "@/lib/sdk/client"
import { trackWorkerCalls } from "@/e2e-hooks/sdkCalls"
import { createOwnedWorker } from "@/lib/workers/ownedWorker"
import { log } from "@/lib/log"

// The page side of the certificate signer: one signer worker per signing. The container goes from the drive (the SDK
// worker's range port) or from the picked device file straight into the worker, never through the page; the key is
// made and used there, and terminate() ends the worker, which is the only way the key goes away. Terminate after the
// signature is made or when the signing is cancelled. A container the signer cannot decrypt without node-forge's legacy
// ciphers (it answers "algorithm") is read again by the legacy signer, which then takes the first one's place.

export type PdfSignerFileSource = { readonly kind: "drive"; readonly file: AnyFile } | { readonly kind: "device"; readonly file: File }

export interface PdfSigner {
	// Never rejects: a signer that died answers "readFailed".
	unlock(password: string): Promise<PdfSignerUnlock>
	// The CMS over `digest`; rejects once the signer is terminated or died.
	sign(digest: Uint8Array): Promise<Uint8Array>
	terminate(): void
}

export type OpenPdfSignerResult =
	| { readonly ok: true; readonly signer: PdfSigner }
	| { readonly ok: false; readonly reason: PdfSignerLoadFailure }

type PdfSignerLoad = Awaited<ReturnType<PdfSignerApi["load"]>>

interface SignerWorker {
	// A call that rejects once the worker is gone (it broke, or was stopped) instead of hanging.
	run<R>(call: (remote: Comlink.Remote<PdfSignerApi>) => Promise<R>): Promise<R>
	stop(): void
}

function startSigner(legacy: boolean): SignerWorker {
	const name = legacy ? "pdf-signer-legacy" : "pdf-signer"
	const owned = createOwnedWorker<PdfSignerApi>(
		() => (legacy ? new PdfSignerLegacyWorker({ name }) : new PdfSignerWorker({ name })),
		name
	)
	// E2E builds count its calls in flight (e2e-hooks/sdkCalls.ts); a normal build drops the branch.
	const remote = import.meta.env.VITE_E2E === "1" ? trackWorkerCalls(owned.remote, name) : owned.remote

	return {
		run: call => owned.run(() => call(remote)),
		stop: () => {
			owned.terminate()
		}
	}
}

// A call of a signer that was stopped while it ran is no failure to report.
function warnFailed(message: string, error: unknown): void {
	if (!isAbortError(error)) {
		log.warn("preview", message, error)
	}
}

async function loadSigner(signer: SignerWorker, source: PdfSignerFileSource, token: string): Promise<PdfSignerLoad> {
	try {
		if (source.kind === "drive") {
			const { port1, port2 } = new MessageChannel()

			await sdkApi.openRangePort(Comlink.transfer(port1, [port1]), source.file, token)

			return await signer.run<PdfSignerLoad>(remote =>
				remote.load(Comlink.transfer({ kind: "port", port: port2, size: Number(source.file.size) }, [port2]))
			)
		}

		return await signer.run<PdfSignerLoad>(remote => remote.load({ kind: "file", file: source.file }))
	} catch (error) {
		warnFailed("pdf signer load failed", error)

		return { ok: false, reason: "readFailed" }
	}
}

function unlockSigner(signer: SignerWorker, password: string): Promise<PdfSignerUnlock> {
	return signer
		.run<PdfSignerUnlock>(remote => remote.unlock(password))
		.catch((error: unknown) => {
			warnFailed("pdf signer unlock failed", error)

			return { ok: false, reason: "readFailed" } as const
		})
}

export async function openPdfSigner(source: PdfSignerFileSource): Promise<OpenPdfSignerResult> {
	const token = crypto.randomUUID()
	let active = startSigner(false)
	// The legacy signer while it reads the container, before it takes over.
	let loading: SignerWorker | null = null
	let legacyTried = false
	let terminated = false
	const terminate = (): void => {
		if (terminated) {
			return
		}

		terminated = true
		active.stop()
		loading?.stop()

		if (source.kind === "drive") {
			void sdkApi.cancelPreviewDownload(token)
		}
	}

	// Read through a call: terminate() may run while an unlock awaits.
	const stopped = (): boolean => terminated
	const loaded = await loadSigner(active, source, token)

	if (!loaded.ok) {
		terminate()

		return loaded
	}

	const unlock = async (password: string): Promise<PdfSignerUnlock> => {
		const result = await unlockSigner(active, password)

		if (result.ok || result.reason !== "algorithm" || legacyTried || stopped()) {
			return result
		}

		// Either a legacy container or a key type no signer takes (then the legacy signer answers "algorithm" too).
		const legacy = startSigner(true)

		loading = legacy

		const reloaded = await loadSigner(legacy, source, token)

		loading = null

		if (stopped() || !reloaded.ok) {
			legacy.stop()

			return { ok: false, reason: "readFailed" }
		}

		legacyTried = true
		active.stop()
		active = legacy

		return unlockSigner(active, password)
	}

	return {
		ok: true,
		signer: {
			unlock,
			sign: digest => active.run(remote => remote.sign(digest)),
			terminate
		}
	}
}

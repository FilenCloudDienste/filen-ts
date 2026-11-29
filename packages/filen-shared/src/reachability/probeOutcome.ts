import { isCancelledErrorKind, isNetworkClassErrorKind, isTlsVerificationErrorKind } from "../sdkRetryPolicy"

/**
 * What one probe learned. "reachable": Filen answered over a verified connection (any answer, an API
 * error included). "unreachable": no answer (connect failure, timeout, transport error). "unverified":
 * the TLS handshake rejected Filen's certificate. "inconclusive": nothing about the network (the probe
 * could not run), so the state is left as it was.
 */
export type ProbeOutcome = "reachable" | "unreachable" | "unverified" | "inconclusive"

/** One reachability probe. `Signal` is the platform's abort signal type, supplied by the host. */
export type ReachabilityProbe<Signal> = (signal: Signal) => Promise<ProbeOutcome>

/**
 * What a failed probe (the SDK's health check) says about the network, from its error reduced to a raw
 * kind by the platform adapter. A rejected certificate is "unverified", never offline. A transport
 * failure or an answer that is not the gateway's "OK" (a captive portal, a gateway outage), the
 * network-class kinds, is "unreachable". Any other SDK error is an answer from Filen, so "reachable".
 * A cancelled call or a non-SDK throw says nothing about the network.
 */
export function classifyProbeErrorKind({ hasSdkError, kind }: { hasSdkError: boolean; kind: string | undefined }): ProbeOutcome {
	if (!hasSdkError || isCancelledErrorKind(kind)) {
		return "inconclusive"
	}

	if (isTlsVerificationErrorKind(kind)) {
		return "unverified"
	}

	return isNetworkClassErrorKind(kind) ? "unreachable" : "reachable"
}

import type { DirPublicInfo, DirPublicLink } from "@filen/sdk-rs"
import { isPasswordError } from "@/features/publicLinks/lib/state.logic"
import { asErrorDTO } from "@/lib/sdk/errors"
import { isNetworkClassError } from "@/lib/sdk/retry"

// Pure state machines for the two password flows — file and directory — so the gate, the invalid
// fallback, and the "checking/wrong" transitions are decided by directly-testable functions rather
// than tangled react-query branching in the views.
//
// ★ SECURITY: nothing here holds or returns the typed password. The password lives ONLY in the view's
// in-memory state and the worker-call closure; a reload drops that state and re-prompts by
// construction (there is no persistence path for it to survive). These functions see only booleans
// and a react-query status.

export type LinkAccessState = "loading" | "prompt" | "checking" | "wrong" | "ready" | "invalid" | "error"

// A resolution failure that is NOT a password prompt splits two ways. A wire/transport failure the SDK
// already exhausted its own retries on (isNetworkClassError) is genuinely transient — the visitor gets
// the retryable surface, as does a server that is failing or limiting this visitor's attempts. Anything
// else (a not-found/expired/deleted link, a bad key, any other server rejection) is terminal: the link is
// gone, so it collapses into the shared invalid surface with the way-home link, never a retry loop that
// can never succeed. Matches old-web: a dead link does not distinguish "doesn't exist" from "expired" and
// offers no retry.
function deadLinkState(error: unknown): "error" | "invalid" {
	const { serverCode } = asErrorDTO(error)

	return isNetworkClassError(error) || serverCode === "rate_limited" || serverCode === "internal_error" ? "error" : "invalid"
}

// FILE links carry no up-front password flag: a protected file simply throws on getLinkedFile without
// the password, so the gate is driven entirely by the resolve outcome. Before any submit a password
// error means "prompt"; after a submit it means "wrong". A non-password error routes through
// deadLinkState (terminal invalid vs transient retry). `submitted` flips true the first time the
// visitor sends a password.
export function fileAccessState(input: { status: "pending" | "error" | "success"; error: unknown; submitted: boolean }): LinkAccessState {
	if (input.status === "pending") {
		return input.submitted ? "checking" : "loading"
	}

	if (input.status === "success") {
		return "ready"
	}

	if (!isPasswordError(input.error)) {
		return deadLinkState(input.error)
	}

	return input.submitted ? "wrong" : "prompt"
}

// DIRECTORY links report password protection up front via DirPublicInfo.hasPassword, but the info call
// itself succeeds WITHOUT the password (it only says one is needed). The password is then validated by
// a second call — listing the root WITH the password set — so acceptance is an explicit imperative
// step the view owns: `verifying` while that listing is in flight, `verifyError` holding its rejection
// (undefined when none), `accepted` once it resolves. An unprotected link (or an already-accepted one)
// is immediately ready.
export function dirAccessState(input: {
	infoStatus: "pending" | "error" | "success"
	infoError: unknown
	hasPassword: boolean
	accepted: boolean
	verifying: boolean
	verifyError: unknown
}): LinkAccessState {
	if (input.infoStatus === "pending") {
		return "loading"
	}

	if (input.infoStatus === "error") {
		return deadLinkState(input.infoError)
	}

	if (!input.hasPassword || input.accepted) {
		return "ready"
	}

	if (input.verifying) {
		return "checking"
	}

	if (input.verifyError === undefined) {
		return "prompt"
	}

	if (isPasswordError(input.verifyError)) {
		return "wrong"
	}

	// The info call answered for this link, so only the server saying it is gone since is terminal. Any
	// other failure says nothing about the password or the link and gets the retryable surface.
	return asErrorDTO(input.verifyError).serverCode === "public_link_not_found" ? "invalid" : "error"
}

// The link handle every browse call (list/size/zip) uses, with the session's accepted password folded
// in. Keeping this a pure derivation means the password is threaded identically at every folder depth
// — entering subfolders never re-prompts because the SAME link (password and all) is reused, and the
// virtual navigation stack never has to carry it.
export function linkForBrowsing(info: DirPublicInfo, acceptedPassword: string | undefined): DirPublicLink {
	return {
		...info.link,
		// sdk-rs 0.4.42 models the password as a tagged state, so a visitor-typed one enters as
		// "known"; with none accepted yet the link keeps whatever state the info call reported.
		password: acceptedPassword === undefined ? info.link.password : { type: "known", data: acceptedPassword }
	}
}

import { useState, type MouseEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { externalLinkDomain, shouldInterceptLinkClick } from "@/lib/trustedLinks/linkTrust.logic"
import { trustDomain } from "@/lib/trustedLinks/trustedDomains"
import { useTrustedDomainsQuery } from "@/lib/trustedLinks/trustedDomainsQuery"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { EMAIL_LINK_ATTRIBUTE } from "@filen/shared/dom"
import { safeAbsoluteHref } from "@/lib/safeUrl"
import { log } from "@/lib/log"

// The part of a DOM node linkHrefOf reads, whichever window it belongs to.
interface LinkNode {
	readonly nodeType: number
	readonly parentElement: LinkNode | null
	closest?(selectors: string): { getAttribute(name: string): string | null } | null
}

// The address of the sanitized link an event landed in (data-filen-href, the target or an ancestor), from any realm: a
// frame's nodes are not this window's Element, so it reads the node type, never instanceof.
export function linkHrefOf(target: EventTarget | null): string | null {
	const node = target as unknown as LinkNode | null
	const element = node === null ? null : node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement

	return element?.closest?.(`[${EMAIL_LINK_ATTRIBUTE}]`)?.getAttribute(EMAIL_LINK_ATTRIBUTE) ?? null
}

// The URL a click on `anchor` may open: its address when the link policy allows it, else the one the browser resolves it
// to ("//host", "https:\\host", a space in a path or a phone number). Null for the rest: a refused scheme, and an address
// that resolves to this site (relative, a fragment), which would open a copy of the app.
function anchorUrl(anchor: Element): string | null {
	const url = safeAbsoluteHref(anchor.getAttribute("href") ?? "")

	if (url !== null) {
		return url
	}

	if (!(anchor instanceof HTMLAnchorElement) || anchor.origin === window.location.origin) {
		return null
	}

	// The URL parser keeps the spaces of a tel: or sms: address; the link policy refuses them.
	return safeAbsoluteHref(anchor.href.replaceAll(" ", "%20"))
}

export interface TrustedLinkGate {
	// True when `href` leads to a domain not trusted yet: the confirmation is shown and the caller must not
	// open the link itself. False when it may open now (a trusted domain, a Filen link, no host to confirm).
	intercept: (href: string) => boolean
	// Delegated click and middle-click handlers for a container of anchors that open in a new tab: the
	// anchor's own navigation goes ahead unless intercept asks first or the link policy refuses the address.
	onClick: (event: MouseEvent<HTMLElement>) => void
	onAuxClick: (event: MouseEvent<HTMLElement>) => void
	// The confirmation, rendered by the caller.
	dialog: ReactNode
	// The confirmation is open; cancel() closes it without opening the link (its surface went away).
	readonly pending: boolean
	cancel: () => void
	// Opens `href` in a new tab as a link click would: through the confirmation for an untrusted domain, never for a
	// scheme the link policy refuses. For links the caller intercepted itself (in a frame whose own navigation is off).
	requestOpen: (href: string) => void
}

// The one-time-per-domain confirmation before an external link opens (chat messages, documents, markdown,
// PDF): one persisted trust set, so a domain confirmed anywhere is trusted everywhere. On confirm the link
// opens first and synchronously, inside the button's user activation (a popup blocker honours window.open
// only there, and activation does not survive an await); the trust write follows.
export function useTrustedLinkGate(): TrustedLinkGate {
	const { t } = useTranslation("common")
	const trustedQuery = useTrustedDomainsQuery()
	const [pending, setPending] = useState<{ href: string; domain: string } | null>(null)

	const intercept = (href: string): boolean => {
		const domain = externalLinkDomain(href)

		if (domain === null || !shouldInterceptLinkClick(domain, trustedQuery.data ?? new Set())) {
			return false
		}

		setPending({ href, domain })

		return true
	}

	const onClick = (event: MouseEvent<HTMLElement>): void => {
		const anchor = event.target instanceof Element ? event.target.closest("a[target='_blank'][href]") : null

		if (anchor === null) {
			return
		}

		const url = anchorUrl(anchor)

		if (url === null || intercept(url)) {
			event.preventDefault()
		}
	}

	const dialog = (
		<ConfirmDialog
			open={pending !== null}
			pending={false}
			title={t("linkTrustTitle")}
			body={t("linkTrustBody", { domain: pending?.domain ?? "" })}
			confirmLabel={t("linkTrustConfirm")}
			cancelLabel={t("cancel")}
			onOpenChange={open => {
				if (!open) {
					setPending(null)
				}
			}}
			onConfirm={() => {
				if (pending === null) {
					return
				}

				window.open(pending.href, "_blank", "noopener,noreferrer")
				setPending(null)

				void trustDomain(pending.domain)
					.then(() => trustedQuery.refetch())
					.catch((error: unknown) => {
						log.warn("trustedLinks", "could not persist a trusted link domain", error)
					})
			}}
		/>
	)

	return {
		intercept,
		onClick,
		onAuxClick: event => {
			// A middle-click opens a link too (in a new tab, without a click event).
			if (event.button === 1) {
				onClick(event)
			}
		},
		dialog,
		pending: pending !== null,
		cancel: () => {
			setPending(null)
		},
		requestOpen: href => {
			// The URL the policy judged is the one asked about and the one opened.
			const url = safeAbsoluteHref(href)

			if (url !== null && !intercept(url)) {
				window.open(url, "_blank", "noopener,noreferrer")
			}
		}
	}
}

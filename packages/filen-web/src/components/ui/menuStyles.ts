import { SURFACE_RING } from "@/components/ui/surface"

// Glass popup surface plus the highlight overrides for the data-slot parts inside it, shared by the context menu,
// dropdown menu and select popups. Plain strings so tailwind-merge still resolves caller overrides against them. The
// blur sits on the popup itself, which scrolls: a pseudo-element's would scroll away with the entries.
export const MENU_POPUP_CLASS = `relative z-50 max-h-(--available-height) origin-(--transform-origin) animate-none! overflow-x-hidden overflow-y-auto rounded-xl bg-popover/70 text-popover-foreground shadow-lg ${SURFACE_RING} duration-100 backdrop-blur-2xl backdrop-saturate-150 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot$=-item]:focus:bg-foreground/10 **:data-[slot$=-item]:data-highlighted:bg-foreground/10 **:data-[slot$=-separator]:bg-foreground/5 **:data-[slot$=-trigger]:focus:bg-foreground/10 **:data-[slot$=-trigger]:aria-expanded:bg-foreground/10! **:data-[variant=destructive]:**:text-accent-foreground! **:data-[variant=destructive]:text-accent-foreground! **:data-[variant=destructive]:focus:bg-foreground/10! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95`

// Only a disabled entry with a title takes the pointer, so the browser can show why it is disabled; it gets no hover
// highlight. The aria-disabled half outweighs the popup's own highlight rules.
export function menuEntryDisabledClass(title: string | undefined): string {
	return title === undefined ? "data-disabled:pointer-events-none" : "data-disabled:aria-disabled:hover:bg-transparent!"
}

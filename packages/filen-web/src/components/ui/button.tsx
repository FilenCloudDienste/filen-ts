import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import type { KeyboardEvent } from "react"

import { cn } from "@filen/shared"
import { INVALID_RING_CLASS } from "@/components/ui/surface"

const buttonVariants = cva(
	`group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 ${INVALID_RING_CLASS}`,
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground hover:bg-primary/80",
				outline:
					"border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-transparent dark:hover:bg-input/30",
				secondary:
					"bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
				ghost: "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
				destructive:
					"bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
				link: "text-primary underline-offset-4 hover:underline"
			},
			size: {
				default: "h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5",
				xs: "h-6 gap-1 px-2.5 text-xs has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3",
				sm: "h-7 gap-1 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
				lg: "h-9 gap-1.5 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
				icon: "size-8",
				"icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3",
				"icon-sm": "size-7",
				"icon-lg": "size-9"
			}
		},
		defaultVariants: {
			variant: "default",
			size: "default"
		}
	}
)

// A disabled button with a reason stays focusable and hoverable (aria-disabled, which still blocks activation) so
// its tooltip and accessible description can say why; without one it stays natively disabled and out of the tab order.
export const EXPLAINED_DISABLED_CLASS = "aria-disabled:cursor-default aria-disabled:opacity-50"

// The hover and press styles, the caller's included: an aria-disabled button still takes the pointer, so they would apply.
const INTERACTION_CLASS = /(?:^|:)(?:hover|active):/

// Base UI prevents every key but Tab on a disabled button that has the focus, so Escape, the arrows and a reload would
// count as taken. Only Enter and Space, which press it, stay blocked. On the render element because Base UI drops a
// disabled button's own onKeyDown.
const EXPLAINED_DISABLED_ELEMENT = (
	<button
		onKeyDown={(event: KeyboardEvent<HTMLButtonElement> & { preventBaseUIHandler?: () => void }) => {
			if (event.key !== "Enter" && event.key !== " ") {
				event.preventBaseUIHandler?.()
			}
		}}
	/>
)

// A disabled button with a `title` takes it as its reason, unless the caller sets focusableWhenDisabled itself.
function Button({
	className,
	variant: variantProp,
	size: sizeProp,
	focusableWhenDisabled,
	...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
	// Not destructuring defaults, which the React Compiler cannot lower.
	const variant = variantProp === undefined ? "default" : variantProp
	const size = sizeProp === undefined ? "default" : sizeProp

	const explainedByTitle = props.disabled === true && props.title !== undefined && focusableWhenDisabled === undefined
	const focusable = focusableWhenDisabled ?? explainedByTitle
	const focusableDisabled = props.disabled === true && focusable
	const classes = cn(buttonVariants({ variant, size }), explainedByTitle && EXPLAINED_DISABLED_CLASS, className)

	return (
		<ButtonPrimitive
			data-slot="button"
			focusableWhenDisabled={focusable}
			className={
				focusableDisabled
					? classes
							.split(" ")
							.filter(name => !INTERACTION_CLASS.test(name))
							.join(" ")
					: classes
			}
			{...props}
			render={props.render ?? (focusableDisabled ? EXPLAINED_DISABLED_ELEMENT : undefined)}
		/>
	)
}

export { Button, buttonVariants }

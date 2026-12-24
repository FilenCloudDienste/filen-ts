import { Component, type ReactNode } from "react"
import { log } from "@/lib/log"

interface RenderErrorBoundaryProps {
	// The log line's scope and text.
	scope: string
	message: string
	// Shown in place of the children once they threw; `retry` renders them again.
	fallback: (retry: () => void) => ReactNode
	children: ReactNode
}

interface RenderErrorBoundaryState {
	hasError: boolean
}

// The only React API for a render-phase catch (no hook equivalent). No boundary exists above the ones placed with this:
// a throw they miss replaces the whole app with the router's error page. Key it on what it renders, so that one thing's
// failure never sticks to the next.
export class RenderErrorBoundary extends Component<RenderErrorBoundaryProps, RenderErrorBoundaryState> {
	override state: RenderErrorBoundaryState = { hasError: false }

	static getDerivedStateFromError(): RenderErrorBoundaryState {
		return { hasError: true }
	}

	override componentDidCatch(error: unknown): void {
		log.error(this.props.scope, this.props.message, error)
	}

	override render(): ReactNode {
		return this.state.hasError
			? this.props.fallback(() => {
					this.setState({ hasError: false })
				})
			: this.props.children
	}
}

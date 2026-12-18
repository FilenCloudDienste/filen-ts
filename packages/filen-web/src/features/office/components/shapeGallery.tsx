import { ShapesIcon } from "lucide-react"
import { galleryIcon, type GalleryPreset } from "@filen/office/core/presentation"

// The preset shapes gallery's thumbnails, shared by the office editors (names: lib/shapeGallery.ts).

// A gallery entry's thumbnail: its outline as a page or slide draws it, in the menu's text colour.
export function ShapeThumbnail({ preset }: { preset: GalleryPreset }) {
	const icon = galleryIcon(preset)

	if (icon === undefined) return <ShapesIcon />

	return (
		<svg
			aria-hidden="true"
			viewBox={icon.viewBox}
			className="size-5"
		>
			{icon.paths.map((path, index) => (
				<path
					key={index}
					d={path.d}
					fill={path.fill ? "currentColor" : "none"}
					fillOpacity={path.fill && path.stroke ? 0.15 : 1}
					stroke={path.stroke ? "currentColor" : "none"}
					strokeWidth={1}
					strokeLinejoin="round"
					vectorEffect="non-scaling-stroke"
				/>
			))}
		</svg>
	)
}

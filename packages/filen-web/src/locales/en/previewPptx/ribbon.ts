// "preview" namespace, presentation editor ribbon: the tabs only presentations have, and the Home, Insert and View
// tabs' slide commands. Home, Insert, Review and View themselves are previewOfficeRibbonTab*. Spread into preview.ts;
// same catalog rules.
export const previewPptxRibbon = {
	/** Presentation editor — ribbon tab: themes, variants, slide size and background */
	previewPptxRibbonTabDesign: "Design",
	/** Presentation editor — ribbon tab: the effect when one slide moves to the next in the slide show */
	previewPptxRibbonTabTransitions: "Transitions",
	/** Presentation editor — ribbon tab: animation effects on the objects of a slide */
	previewPptxRibbonTabAnimations: "Animations",
	/** Presentation editor — ribbon tab: starting and setting up the slide show */
	previewPptxRibbonTabSlideShow: "Slide Show",
	/** Presentation editor — ribbon tab: order, grouping and alignment of the objects on a slide */
	previewPptxRibbonTabArrange: "Arrange",
	/** Presentation editor — contextual ribbon tab while a shape or text box is selected */
	previewPptxRibbonTabShapeFormat: "Shape Format",
	/** Presentation editor — contextual ribbon tab while a picture is selected */
	previewPptxRibbonTabPicture: "Picture",
	/** Presentation editor — contextual ribbon tab while a table is selected */
	previewPptxRibbonTabTable: "Table",
	/** Presentation editor — contextual ribbon tab while a chart is selected */
	previewPptxRibbonTabChart: "Chart",
	/** Presentation editor — contextual ribbon tab while a video is selected */
	previewPptxRibbonTabVideo: "Video",
	/** Presentation editor — contextual ribbon tab while an audio clip is selected */
	previewPptxRibbonTabAudio: "Audio",
	/** Presentation editor — contextual ribbon tab while a SmartArt graphic is selected: its layout, colours and style */
	previewPptxRibbonTabSmartArtDesign: "SmartArt Design",
	/** Presentation editor — contextual ribbon tab while a SmartArt graphic is selected: its shapes' fill and outline */
	previewPptxRibbonTabSmartArtFormat: "Format",
	/** Presentation editor — ribbon button: undoes the last change */
	previewPptxRibbonUndo: "Undo",
	/** Presentation editor — ribbon button: does again the change last undone */
	previewPptxRibbonRedo: "Redo",
	/** Presentation editor — ribbon group of the slide commands (new, layout, reset, section, duplicate, delete, hide) */
	previewPptxRibbonSlides: "Slides",
	/** Presentation editor — ribbon button: adds a slide after the current one, on the layout PowerPoint would pick */
	previewPptxRibbonNewSlide: "New slide",
	/** Presentation editor — accessible label of the menu next to New slide: a new slide on a layout chosen from the list */
	previewPptxRibbonNewSlideLayout: "New slide with layout",
	/** Presentation editor — ribbon menu: the layout of the selected slides */
	previewPptxRibbonLayout: "Layout",
	/** Presentation editor — a layout in the Layout menus when the file gives it no name; {{number}} counts from 1 */
	previewPptxRibbonLayoutNumber: "Layout {{number}}",
	/** Presentation editor — a Title Slide layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutTitle: "Title Slide",
	/** Presentation editor — a Title and Content layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutObj: "Title and Content",
	/** Presentation editor — a Section Header layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutSecHead: "Section Header",
	/** Presentation editor — a Two Content layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutTwoObj: "Two Content",
	/** Presentation editor — a Comparison layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutTwoTxTwoObj: "Comparison",
	/** Presentation editor — a Title Only layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutTitleOnly: "Title Only",
	/** Presentation editor — a Blank layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutBlank: "Blank",
	/** Presentation editor — a Content with Caption layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutObjTx: "Content with Caption",
	/** Presentation editor — a Picture with Caption layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutPicTx: "Picture with Caption",
	/** Presentation editor — a Title and Vertical Text layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutVertTx: "Title and Vertical Text",
	/** Presentation editor — a Vertical Title and Text layout in the Layout menus when the file gives it no name, and its name in presentations and themes Filen makes */
	previewPptxRibbonLayoutVertTitleAndTx: "Vertical Title and Text",
	/** Presentation editor — heading of one slide master's layouts in the Layout menus when the deck has several masters; {{number}} counts from 1 */
	previewPptxRibbonMasterNumber: "Slide master {{number}}",
	/** Presentation editor — ribbon button: puts the placeholders of the selected slides back where their layout has them, with its formatting */
	previewPptxRibbonReset: "Reset",
	/** Presentation editor — ribbon menu of the deck's sections (add, rename, remove) */
	previewPptxRibbonSection: "Section",
	/** Presentation editor — ribbon button: a copy of the selected slides after them */
	previewPptxRibbonDuplicate: "Duplicate slide",
	/** Presentation editor — ribbon button: deletes the selected slides */
	previewPptxRibbonDelete: "Delete slide",
	/** Presentation editor — ribbon toggle: hides the selected slides in the slide show (they stay in the file) */
	previewPptxRibbonHide: "Hide slide",
	/** Presentation editor — ribbon group on the View tab: the slide list, the notes pane, the ruler, gridlines and drawing guides */
	previewPptxRibbonPanes: "Show",
	/** Presentation editor — ribbon button at the end of the tab row: starts the slide show from the current slide */
	previewPptxRibbonPresent: "Present",
	/** Presentation editor — View tab ▸ Zoom: fits the whole slide in the window again (PowerPoint's Fit to Window) */
	previewPptxRibbonFitToWindow: "Fit to Window",
	/** Presentation viewer — short text of the command bar's zoom button that fits the whole slide in the window again; its tooltip is "Fit to Window" */
	previewPptxZoomFitShort: "Fit",
	/** Shortcuts list — zooms the slide in, in the presentation editor */
	previewPptxEditorKeyZoomIn: "Zoom in (presentations)",
	/** Shortcuts list — zooms the slide out, in the presentation editor */
	previewPptxEditorKeyZoomOut: "Zoom out (presentations)",
	/** Shortcuts list — fits the whole slide in the window, in the presentation editor */
	previewPptxEditorKeyZoomFit: "Zoom to fit (presentations)",
	/** Shortcuts list — copies the formatting of the selected text or text shapes, in the presentation editor */
	previewPptxEditorKeyCopyFormat: "Copy formatting (presentations)",
	/** Shortcuts list — applies the copied formatting to the selected text or text shapes, in the presentation editor */
	previewPptxEditorKeyPasteFormat: "Paste formatting (presentations)",
	/** Presentation editor — ribbon tab shown only in the Slide Master view: editing the masters and layouts slides are built on */
	previewPptxRibbonTabSlideMaster: "Slide Master",
	/** Presentation editor — View tab group switching between the Normal, Outline and Slide Sorter views (PowerPoint's View ▸ Presentation Views) */
	previewPptxRibbonPresentationViews: "Presentation Views",
	/** Presentation editor — View tab button: the slide with the slide list beside it (PowerPoint's Normal view) */
	previewPptxRibbonNormalView: "Normal",
	/** Presentation editor — View tab button: every slide's title and body text as one editable outline beside the slide (PowerPoint's Outline View) */
	previewPptxRibbonOutlineView: "Outline View",
	/** Presentation editor — View tab button: every slide as a grid of thumbnails to reorder, select and section (PowerPoint's Slide Sorter) */
	previewPptxRibbonSlideSorter: "Slide Sorter",
	/** Presentation editor — accessible name of the Slide Sorter's grid of slides */
	previewPptxSorterLabel: "Slide Sorter",
	/** Presentation editor — accessible name of the Outline view's list of slides */
	previewPptxOutlineLabel: "Outline",
	/** Presentation editor — Outline view: accessible name of a slide's title field; {{slide}} is the slide number */
	previewPptxOutlineTitleLabel: "Slide {{slide}} title",
	/** Presentation editor — Outline view: accessible name of a slide's body text field (one line per paragraph, Tab and Shift+Tab change a line's level); {{slide}} is the slide number */
	previewPptxOutlineBodyLabel: "Slide {{slide}} text",
	/** Presentation editor — Outline view: shown in place of the title of a slide whose layout has no title placeholder */
	previewPptxOutlineNoTitle: "No title",
	/** Presentation editor — Outline view: shown while the slides' text is read */
	previewPptxOutlineLoading: "Reading the slides…",
	/** Presentation editor — Outline view: shown when the slides' text could not be read */
	previewPptxOutlineFailed: "The slides' text could not be read.",
	/** Presentation editor — View tab group holding the Slide Master button */
	previewPptxRibbonMasterViews: "Master Views",
	/** Presentation editor — View tab button: opens the Slide Master view, where the masters and layouts of the deck are edited (PowerPoint's View ▸ Slide Master) */
	previewPptxRibbonSlideMasterView: "Slide Master",
	/** Presentation editor — Slide Master tab group: adding, copying, renaming and deleting layouts */
	previewPptxRibbonEditMaster: "Edit Master",
	/** Presentation editor — Slide Master tab button: adds a new layout to the master */
	previewPptxRibbonInsertLayout: "Insert Layout",
	/** Presentation editor — Slide Master tab button: copies the selected layout */
	previewPptxRibbonDuplicateLayout: "Duplicate Layout",
	/** Presentation editor — Slide Master tab button: deletes the selected layout (one no slide uses) */
	previewPptxRibbonDeleteLayout: "Delete Layout",
	/** Presentation editor — Slide Master tab button: renames the selected layout or master */
	previewPptxRibbonRenameLayout: "Rename",
	/** Presentation editor — Slide Master tab group: the placeholders of the selected layout */
	previewPptxRibbonMasterLayout: "Master Layout",
	/** Presentation editor — Slide Master tab menu: adds a placeholder of a kind to the selected layout */
	previewPptxRibbonInsertPlaceholder: "Insert Placeholder",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for any content (text, a picture, a chart, a table…) */
	previewPptxRibbonPlaceholderContent: "Content",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for text */
	previewPptxRibbonPlaceholderText: "Text",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for a picture */
	previewPptxRibbonPlaceholderPicture: "Picture",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for a chart */
	previewPptxRibbonPlaceholderChart: "Chart",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for a table */
	previewPptxRibbonPlaceholderTable: "Table",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for a SmartArt graphic */
	previewPptxRibbonPlaceholderSmartArt: "SmartArt",
	/** Presentation editor — Insert Placeholder menu item: a placeholder for a video or audio clip */
	previewPptxRibbonPlaceholderMedia: "Media",
	/** Presentation editor — Slide Master tab toggle: whether the selected layout or master has a title placeholder */
	previewPptxRibbonLayoutTitleToggle: "Title",
	/** Presentation editor — Slide Master tab toggle, shown on a master: whether the master has its body text placeholder */
	previewPptxRibbonMasterTextToggle: "Text",
	/** Presentation editor — Slide Master tab toggle: whether the selected layout or master has the date, footer and slide number placeholders */
	previewPptxRibbonLayoutFootersToggle: "Footers",
	/** Presentation editor — Slide Master tab button and the view's bar button: back to the slides (PowerPoint's Close Master View) */
	previewPptxRibbonCloseMasterView: "Close Master View",
	/** Presentation editor — the bar over the slide in the Slide Master view: what is being edited */
	previewPptxMasterViewNotice: "Slide Master view: changes apply to every slide that uses this master or layout.",
	/** Presentation editor — accessible name of the Slide Master view's list of masters and layouts */
	previewPptxMasterRailLabel: "Masters and layouts",
	/** Presentation editor — a master in the Slide Master view's list and the slide's label; {{name}} is the master's name */
	previewPptxMasterLabel: "Slide Master: {{name}}",
	/** Presentation editor — a master in the Slide Master view when the file gives it no name; {{number}} counts from 1 */
	previewPptxMasterNumberName: "Master {{number}}",
	/** Presentation editor — a layout in the Slide Master view's list and the slide's label; {{name}} is the layout's name */
	previewPptxMasterLayoutLabel: "{{name}} Layout",
	/** Presentation editor — the name a layout added in the Slide Master view gets (PowerPoint's default) */
	previewPptxMasterNewLayoutName: "Custom Layout",
	/** Presentation editor — title of the dialog renaming a layout or master */
	previewPptxMasterRenameTitle: "Rename",
	/** Presentation editor — text of the dialog renaming a layout or master */
	previewPptxMasterRenameBody: "The name the Layout menus and the Slide Master view show.",
	/** Presentation editor — label of the name field of the dialog renaming a layout or master */
	previewPptxMasterRenameLabel: "Name",
	/** Presentation editor — the rename dialog's confirm button */
	previewPptxMasterRenameSubmit: "Rename",
	/** Presentation editor — a notice when Delete Layout is refused: slides still use the layout, or it is the master's last */
	previewPptxMasterDeleteRefused: "This layout can't be deleted: slides use it, or it is the master's only layout.",
	/** Presentation editor — View tab toggle: shows the rulers along the slide canvas's top and left edges */
	previewPptxRibbonRuler: "Ruler",
	/** Presentation editor — View tab toggle: shows the grid over the slide */
	previewPptxRibbonGridlines: "Gridlines",
	/** Presentation editor — View tab toggle: shows the drawing guides (lines shapes snap to) over the slide */
	previewPptxRibbonGuides: "Guides",
	/** Presentation editor — View tab menu: add drawing guides and open the Grid and Guides dialog */
	previewPptxRibbonGridGuides: "Grid and Guides",
	/** Presentation editor — Grid and Guides menu item: adds a vertical drawing guide through the slide's centre */
	previewPptxGuideAddVertical: "Add vertical guide",
	/** Presentation editor — Grid and Guides menu item: adds a horizontal drawing guide through the slide's centre */
	previewPptxGuideAddHorizontal: "Add horizontal guide",
	/** Presentation editor — Grid and Guides menu item: opens the Grid and Guides dialog */
	previewPptxGridGuidesOpen: "Grid and guides settings…",
	/** Presentation editor — accessible name of a vertical drawing guide on the slide (drag to move, off the slide to remove) */
	previewPptxGuideVertical: "Vertical guide",
	/** Presentation editor — accessible name of a horizontal drawing guide on the slide (drag to move, off the slide to remove) */
	previewPptxGuideHorizontal: "Horizontal guide",
	/** Presentation editor — Grid and Guides dialog title */
	previewPptxGridGuidesTitle: "Grid and Guides",
	/** Presentation editor — Grid and Guides dialog description, for a presentation whose grid can't be saved here */
	previewPptxGridGuidesDescription: "Show the grid and the drawing guides on the slide.",
	/** Presentation editor — Grid and Guides dialog description, for a presentation that saves its grid */
	previewPptxGridGuidesDescriptionSaved:
		"Set the grid objects snap to, saved with the presentation, and show the grid and the drawing guides on the slide.",
	/** Presentation editor — Grid and Guides dialog confirm button */
	previewPptxGridGuidesApply: "OK",
	/** Presentation editor — Grid and Guides dialog switch: dragged and resized objects snap to the grid */
	previewPptxGridSnap: "Snap objects to grid",
	/** Presentation editor — Grid and Guides dialog field: the distance between grid lines, in inches */
	previewPptxGridSpacingIn: "Spacing (inches)",
	/** Presentation editor — Grid and Guides dialog field: the distance between grid lines, in centimeters */
	previewPptxGridSpacingCm: "Spacing (centimeters)",
	/** Presentation editor — Grid and Guides dialog error for a spacing that is no number or out of range, in inches */
	previewPptxGridSpacingInvalidIn: "Enter a spacing from 0.01 to 2 inches.",
	/** Presentation editor — Grid and Guides dialog error for a spacing that is no number or out of range, in centimeters */
	previewPptxGridSpacingInvalidCm: "Enter a spacing from 0.03 to 5.08 centimeters.",
	/** Presentation editor — Grid and Guides dialog note when the presentation's grid can't be changed (view only, or an OpenDocument presentation) */
	previewPptxGridNotSaved: "This presentation's grid can't be changed here.",
	/** Presentation editor — Grid and Guides dialog switch: shows the grid over the slide */
	previewPptxGridShow: "Display grid on screen",
	/** Presentation editor — Grid and Guides dialog switch: shows the drawing guides over the slide */
	previewPptxGuidesShow: "Display drawing guides on screen"
}

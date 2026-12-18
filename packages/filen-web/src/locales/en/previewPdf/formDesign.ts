// "preview" namespace, PDF editor — Prepare form: adding a form's fields (text fields, check boxes, radio buttons,
// dropdowns, list boxes), their properties, and detecting a flat form's fields. Spread into preview.ts; same catalog
// rules.
export const previewPdfFormDesign = {
	/** Fill & Sign ribbon tool and its bar's accessible name: add and edit the PDF's own form fields */
	previewPdfFormDesignTool: "Prepare form",
	/** Prepare form bar — the mode in which a press on the page selects a field instead of placing one */
	previewPdfFormDesignSelect: "Select",
	/** Prepare form bar and properties pane — kind of form field: a box the user types text into */
	previewPdfFormDesignText: "Text field",
	/** Prepare form bar and properties pane — kind of form field: a box the user ticks */
	previewPdfFormDesignCheckbox: "Check box",
	/** Prepare form bar and properties pane — kind of form field: one choice of a group, only one of which can be chosen */
	previewPdfFormDesignRadio: "Radio button",
	/** Prepare form bar and properties pane — kind of form field: a drop-down list of choices */
	previewPdfFormDesignDropdown: "Dropdown",
	/** Prepare form bar and properties pane — kind of form field: a list of choices shown open */
	previewPdfFormDesignList: "List box",
	/** Properties pane — kind of an existing form field: a push button */
	previewPdfFormDesignButton: "Button",
	/** Properties pane — kind of an existing form field: a place for a digital signature */
	previewPdfFormDesignSignature: "Signature field",
	/** Prepare form bar — menu button: find where a form without fields wants them and add them */
	previewPdfFormDesignDetect: "Detect fields",
	/** Detect fields menu item: on the page in view */
	previewPdfFormDesignDetectPage: "On this page",
	/** Detect fields menu item: on every page */
	previewPdfFormDesignDetectAll: "On all pages",
	/** Toast after detecting fields; {{count}} fields were added */
	previewPdfFormDesignDetected_one: "Added {{count}} field.",
	/** Toast after detecting fields; {{count}} fields were added */
	previewPdfFormDesignDetected_other: "Added {{count}} fields.",
	/** Toast after detecting fields when none were found */
	previewPdfFormDesignDetectedNone: "No new fields found.",
	/** Toast when adding, changing or detecting form fields failed */
	previewPdfFormDesignFailed: "The form couldn't be changed.",
	/** Prepare form bar — note when the form also holds XFA data, so its fields can't be changed */
	previewPdfFormDesignXfa: "This form uses XFA, so its fields can't be changed here.",
	/** Prepare form bar — button ending Prepare form */
	previewPdfFormDesignDone: "Done",
	/** Accessible name of a page's surface while preparing a form; {{page}} is the page number */
	previewPdfFormDesignSurface: "Page {{page}} form fields",
	/** Hidden hint of that surface for screen readers */
	previewPdfFormDesignSurfaceHint:
		"Choose a kind of field, then drag on the page to place it. Select a field to move, resize or delete it with the arrow keys and Delete.",
	/** Accessible name of a form field's outline while preparing a form; {{name}} is the field's name */
	previewPdfFormDesignFieldButton: "Field {{name}}",
	/** Heading and accessible name of the pane showing the selected form field's properties */
	previewPdfFormDesignProperties: "Field properties",
	/** Properties pane — shown when no field is selected */
	previewPdfFormDesignNoSelection: "Choose a kind of field above and drag on the page to add one, or select a field to change it.",
	/** Properties pane — note when a signature locks the selected field */
	previewPdfFormDesignLocked: "A signature locks this field.",
	/** Properties pane — label of the field's name */
	previewPdfFormDesignName: "Name",
	/** Properties pane — the name is empty */
	previewPdfFormDesignNameEmpty: "Enter a name.",
	/** Properties pane — the name holds a period, which PDF forms use to separate a name's parts */
	previewPdfFormDesignNamePeriod: "A name can't contain a period.",
	/** Properties pane — the name is too long */
	previewPdfFormDesignNameLong: "That name is too long.",
	/** Properties pane — another field has the name */
	previewPdfFormDesignNameTaken: "Another field has this name.",
	/** Properties pane — label of the field's tooltip, which screen readers read as its name */
	previewPdfFormDesignTooltip: "Tooltip",
	/** Properties pane — switch: the field must be filled in */
	previewPdfFormDesignRequired: "Required",
	/** Properties pane — switch: the field can't be filled in */
	previewPdfFormDesignReadOnly: "Read only",
	/** Properties pane — switch: a text field takes several lines */
	previewPdfFormDesignMultiline: "Multi-line",
	/** Properties pane — label of the most characters a text field takes */
	previewPdfFormDesignMaxLength: "Character limit",
	/** Properties pane — placeholder of the character limit when there is none */
	previewPdfFormDesignNoLimit: "No limit",
	/** Properties pane — label of the value a ticked check box or chosen radio button stores */
	previewPdfFormDesignExportValue: "Export value",
	/** Properties pane — the export value is empty or "Off" */
	previewPdfFormDesignExportInvalid: "Enter a value other than Off.",
	/** Properties pane — label of a dropdown's or list box's choices */
	previewPdfFormDesignOptions: "Choices",
	/** Properties pane — hint under the choices box */
	previewPdfFormDesignOptionsHint: "One choice per line.",
	/** Properties pane — switch: a dropdown also takes text typed into it */
	previewPdfFormDesignEditable: "Allow custom text",
	/** Properties pane — switch: a list box takes several choices */
	previewPdfFormDesignMultiSelect: "Multiple selection",
	/** Properties pane — button deleting the selected field */
	previewPdfFormDesignDelete: "Delete field"
} as const

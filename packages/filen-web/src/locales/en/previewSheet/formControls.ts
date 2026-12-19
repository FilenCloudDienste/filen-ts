// "preview" namespace, spreadsheet viewer — form controls (check boxes, option buttons, drop-downs, list boxes, spin
// buttons, scroll bars, buttons, group boxes, labels). Spread into preview.ts; same catalog rules.
export const previewSheetFormControls = {
	/** Insert ribbon group holding the form controls menu */
	previewSheetFormControlsGroup: "Controls",
	/** Insert ribbon menu listing the form controls to insert */
	previewSheetFormControlsMenu: "Form controls",
	/** Form control kind: a box that is ticked or not */
	previewSheetFormControlCheckBox: "Check box",
	/** Form control kind: one choice of a group of round buttons */
	previewSheetFormControlOptionButton: "Option button",
	/** Form control kind: a box that opens a list to choose from */
	previewSheetFormControlDropDown: "Combo box",
	/** Form control kind: a list of items to choose from */
	previewSheetFormControlListBox: "List box",
	/** Form control kind: up and down arrows that step a number */
	previewSheetFormControlSpinner: "Spin button",
	/** Form control kind: a bar with a slider that sets a number */
	previewSheetFormControlScrollBar: "Scroll bar",
	/** Form control kind: a push button */
	previewSheetFormControlButton: "Button",
	/** Form control kind: a frame grouping option buttons */
	previewSheetFormControlGroupBox: "Group box",
	/** Form control kind: a text label */
	previewSheetFormControlLabel: "Label",
	/** Form control kind: a text input box (only on old dialog sheets) */
	previewSheetFormControlEditBox: "Edit box",
	/** Text a new check box shows; {{n}} counts the sheet's check boxes */
	previewSheetFormControlNameCheckBox: "Check Box {{n}}",
	/** Text a new option button shows; {{n}} counts the sheet's option buttons */
	previewSheetFormControlNameOptionButton: "Option Button {{n}}",
	/** Text a new button shows; {{n}} counts the sheet's buttons */
	previewSheetFormControlNameButton: "Button {{n}}",
	/** Text a new group box shows; {{n}} counts the sheet's group boxes */
	previewSheetFormControlNameGroupBox: "Group Box {{n}}",
	/** Text a new label shows; {{n}} counts the sheet's labels */
	previewSheetFormControlNameLabel: "Label {{n}}",
	/** Grid context menu item: opens the selected form control's settings */
	previewSheetFormControlFormat: "Format control…",
	/** Grid context menu item: deletes the selected form control */
	previewSheetFormControlDelete: "Delete control",
	/** Format control dialog title */
	previewSheetFormControlFormatTitle: "Format control",
	/** Format control dialog submit button */
	previewSheetFormControlFormatApply: "OK",
	/** Format control field: the text the control shows */
	previewSheetFormControlText: "Text",
	/** Format control field: the cell the control writes its state or value to */
	previewSheetFormControlLink: "Cell link",
	/** Format control field: the cells whose values the list shows */
	previewSheetFormControlRange: "Input range",
	/** Format control field: how many items an open drop-down shows */
	previewSheetFormControlLines: "Drop-down lines",
	/** Format control field: the control's current value */
	previewSheetFormControlValue: "Current value",
	/** Format control field: the lowest value */
	previewSheetFormControlMin: "Minimum value",
	/** Format control field: the highest value */
	previewSheetFormControlMax: "Maximum value",
	/** Format control field: how much one arrow press changes the value */
	previewSheetFormControlStep: "Incremental change",
	/** Format control field: how much a click on a scroll bar's track changes the value */
	previewSheetFormControlPage: "Page change",
	/** Format control field: a check box's or option button's state */
	previewSheetFormControlState: "Value",
	/** Check box state: not ticked */
	previewSheetFormControlUnchecked: "Unchecked",
	/** Check box state: ticked */
	previewSheetFormControlChecked: "Checked",
	/** Check box state: neither (shown shaded) */
	previewSheetFormControlMixed: "Mixed",
	/** Format control dialog hint under the cell link and input range fields */
	previewSheetFormControlReferenceHint: "A cell reference such as $B$2 or Sheet2!$A$1:$A$10.",
	/** Toast when a form control would be inserted into an OpenDocument spreadsheet */
	previewSheetFormControlOds: "Form controls can't be added to OpenDocument spreadsheets."
}

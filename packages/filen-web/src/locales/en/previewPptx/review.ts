// "preview" namespace, presentations: the Review tab, the Comments pane and editing the speaker notes. Spread into
// preview.ts; same catalog rules.
export const previewPptxReview = {
	/** Presentation editor, Review tab — group of the comment commands */
	previewPptxReviewComments: "Comments",
	/** Presentation editor, Review tab — starts a comment on the slide in view */
	previewPptxCommentNew: "New comment",
	/** Presentation editor, Review tab — shows the Comments pane beside the slide */
	previewPptxCommentsShow: "Show comments",
	/** Comments pane — its heading */
	previewPptxCommentsTitle: "Comments",
	/** Comments pane — closes the pane */
	previewPptxCommentsClose: "Close comments",
	/** Comments pane — accessible name of the list of the slide's comment threads */
	previewPptxCommentsList: "Comment threads on this slide",
	/** Comments pane — shown while the slide's comments are read */
	previewPptxCommentsLoading: "Reading comments…",
	/** Comments pane — shown when the slide's comments could not be read */
	previewPptxCommentsFailed: "The comments of this slide could not be read.",
	/** Comments pane — shown when the slide has no comments */
	previewPptxCommentsEmpty: "This slide has no comments.",
	/** Comments pane — placeholder of the field starting a comment, and its accessible name */
	previewPptxCommentPlaceholder: "Add a comment",
	/** Comments pane — placeholder of the reply field, and the button opening it */
	previewPptxCommentReplyPlaceholder: "Reply",
	/** Comments pane — posts a new comment */
	previewPptxCommentPost: "Post",
	/** Comments pane — posts a reply */
	previewPptxCommentReply: "Reply",
	/** Comments pane — saves an edited comment */
	previewPptxCommentSave: "Save",
	/** Comments pane — the ⋯ menu of one comment */
	previewPptxCommentActions: "Comment actions",
	/** Comments pane ⋯ menu — changes the text of one's own comment */
	previewPptxCommentEdit: "Edit",
	/** Comments pane ⋯ menu — removes one reply */
	previewPptxCommentDelete: "Delete comment",
	/** Comments pane ⋯ menu — removes a thread's first comment with its replies */
	previewPptxCommentDeleteThread: "Delete thread",
	/** Comments pane — marks a thread done */
	previewPptxCommentResolve: "Resolve thread",
	/** Comments pane — marks a resolved thread open again */
	previewPptxCommentReopen: "Reopen thread",
	/** Comments pane — beside a thread marked resolved */
	previewPptxCommentResolved: "Resolved",
	/** Comments pane — a thread's number of replies */
	previewPptxCommentReplies_one: "{{count}} reply",
	/** Comments pane — a thread's number of replies */
	previewPptxCommentReplies_other: "{{count}} replies",
	/** Comments pane — accessible name of one thread in the list: its first comment's author, date and opening words */
	previewPptxCommentThread: "{{author}}, {{date}}: {{excerpt}}",
	/** Comments pane — accessible name of one thread in the list whose first comment has no date: author and opening words */
	previewPptxCommentThreadUndated: "{{author}}: {{excerpt}}",
	/** Comments pane — goes back from one thread to the slide's list */
	previewPptxCommentBack: "All comments",
	/** Comments pane — the author of a comment whose author the file does not name */
	previewPptxCommentUnknownAuthor: "Unknown author",
	/** Comments pane — note under a thread whose format has no resolved state (older PowerPoint and ODF comments) */
	previewPptxCommentNoResolve: "Comments of this kind cannot be marked resolved.",
	/** Presentation editor, Review tab — group of the accessibility commands */
	previewPptxReviewAccessibility: "Accessibility",
	/** Presentation editor, Review tab — shows the Accessibility pane listing what makes the presentation hard to use with assistive technology */
	previewPptxAccessibilityCheck: "Check accessibility",
	/** Accessibility pane — its heading */
	previewPptxAccessibilityTitle: "Accessibility",
	/** Accessibility pane — closes the pane */
	previewPptxAccessibilityClose: "Close Accessibility pane",
	/** Accessibility pane — shown while the presentation is checked */
	previewPptxAccessibilityLoading: "Checking the presentation…",
	/** Accessibility pane — shown when the check failed */
	previewPptxAccessibilityFailed: "The presentation could not be checked.",
	/** Accessibility pane — shown when the check found nothing */
	previewPptxAccessibilityNone:
		"No accessibility issues found. People with disabilities should not have difficulty reading this presentation.",
	/** Accessibility pane — under the list when it holds only the first issues found */
	previewPptxAccessibilityCapped: "Only the first {{count}} issues are listed.",
	/** Accessibility pane — heading of the issues that keep content from being understood */
	previewPptxAccessibilityErrors: "Errors",
	/** Accessibility pane — heading of the issues that make content harder to understand */
	previewPptxAccessibilityWarnings: "Warnings",
	/** Accessibility pane — one kind of issue with how many there are */
	previewPptxAccessibilityKind: "{{kind}} ({{count}})",
	/** Accessibility pane — issue kind: pictures, shapes, charts and other objects without alternative text */
	previewPptxAccessibilityMissingAltText: "Missing alternative text",
	/** Accessibility pane — how to fix objects without alternative text */
	previewPptxAccessibilityMissingAltTextFix:
		"Describe the object in its alt text so screen readers can read it, or mark it as decorative.",
	/** Accessibility pane — issue kind: slides without a title */
	previewPptxAccessibilityMissingTitle: "Missing slide title",
	/** Accessibility pane — how to fix slides without a title */
	previewPptxAccessibilityMissingTitleFix: "Give every slide a unique title so people can find their way through the presentation.",
	/** Accessibility pane — issue kind: text whose colour is too close to what is behind it */
	previewPptxAccessibilityLowContrast: "Hard-to-read text contrast",
	/** Accessibility pane — how to fix hard-to-read text */
	previewPptxAccessibilityLowContrastFix: "Use a text color that stands out more from the background behind it.",
	/** Accessibility pane — issue kind: slides that have the same title as another slide */
	previewPptxAccessibilityDuplicateTitle: "Duplicate slide title",
	/** Accessibility pane — how to fix duplicate slide titles */
	previewPptxAccessibilityDuplicateTitleFix: "Give each slide its own title so people can tell the slides apart.",
	/** Accessibility pane — issue kind: other objects are read before the slide's title */
	previewPptxAccessibilityReadingOrder: "Check reading order",
	/** Accessibility pane — how to fix the reading order */
	previewPptxAccessibilityReadingOrderFix:
		"Make the title the first object read: in the Selection Pane, objects are read from the bottom up.",
	/** Accessibility pane — one issue about a whole slide; {{number}} is the slide number */
	previewPptxAccessibilitySlide: "Slide {{number}}",
	/** Accessibility pane — one issue about an object; {{name}} is its name, {{number}} the slide number */
	previewPptxAccessibilityObject: "{{name}} (slide {{number}})",
	/** Accessibility pane — one contrast issue; {{name}} is the object's name, {{number}} the slide number, {{ratio}} the contrast ratio like 2.3 */
	previewPptxAccessibilityContrast: "{{name}} (slide {{number}}, contrast {{ratio}}:1)",
	/** Notes pane — shown in an editable deck on a slide without notes; clicking it starts them */
	previewPptxNotesAdd: "Click to add notes",
	/** Notes pane — accessible name of the speaker notes being edited */
	previewPptxNotesEditor: "Speaker notes",
	/** Notes pane — accessible name of the notes page around the notes being edited (it scrolls in a short pane) */
	previewPptxNotesPage: "Notes page"
}

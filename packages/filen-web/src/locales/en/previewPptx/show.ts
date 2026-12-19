// "preview" namespace, presentation slide show: the Slide Show tab, Set Up Slide Show, and what the running show says
// (animation triggers, links, notices). Spread into preview.ts; same catalog rules.
export const previewPptxShow = {
	/** Presentation editor, Slide Show tab — group of the commands that start the slide show */
	previewPptxShowStartGroup: "Start slide show",
	/** Presentation editor, Slide Show tab — starts the slide show from the first slide */
	previewPptxShowFromBeginning: "From Beginning",
	/** Presentation editor, Slide Show tab — starts the slide show from the slide in view */
	previewPptxShowFromCurrent: "From Current Slide",
	/** Presentation editor, Slide Show tab — menu of the presentation's custom shows (named subsets of its slides) */
	previewPptxShowCustom: "Custom slide show",
	/** Presentation editor, Slide Show tab — the custom show menu when the presentation has none */
	previewPptxShowCustomNone: "This presentation has no custom shows.",
	/** Presentation editor, Slide Show tab — starts the slide show with the speaker's own view (notes, next slide, timer) */
	previewPptxShowPresenterView: "Presenter View",
	/** Presentation editor, Slide Show tab — group of the slide show settings */
	previewPptxShowSetUpGroup: "Set Up",
	/** Presentation editor, Slide Show tab — opens the slide show settings */
	previewPptxShowSetUp: "Set up slide show",
	/** Presentation editor, Slide Show tab — runs the show while timing each slide, to keep the times as the slides' timings */
	previewPptxShowRehearse: "Rehearse timings",
	/** Presentation editor, Slide Show tab — runs the show while recording the speaker's voice and timing each slide, to keep both on the slides */
	previewPptxShowRecord: "Record",
	/** Presentation editor, Slide Show tab, custom show menu — opens the dialog that creates, edits and removes custom shows */
	previewPptxShowCustomShowsEdit: "Edit custom shows…",

	/** Custom Shows dialog — title */
	previewPptxShowCustomShowsTitle: "Custom shows",
	/** Custom Shows dialog — what a custom show is */
	previewPptxShowCustomShowsDescription: "A custom show plays chosen slides of this presentation in an order you set.",
	/** Custom Shows dialog — label of the list of the presentation's custom shows */
	previewPptxShowCustomShowsList: "Custom shows",
	/** Custom Shows dialog — the list of custom shows is empty */
	previewPptxShowCustomShowsNone: "This presentation has no custom shows. Choose New to make one.",
	/** Custom Shows dialog — button: adds a custom show */
	previewPptxShowCustomShowsNew: "New",
	/** Custom Shows dialog — button: adds a copy of the selected custom show */
	previewPptxShowCustomShowsCopy: "Copy",
	/** Custom Shows dialog — button: removes the selected custom show, or the selected slides from it */
	previewPptxShowCustomShowsRemove: "Remove",
	/** Custom Shows dialog — the name a new custom show gets; {{number}} keeps it apart from the others */
	previewPptxShowCustomShowsDefaultName: "Custom show {{number}}",
	/** Custom Shows dialog — the name a copied custom show gets; {{name}} is the name of the show copied */
	previewPptxShowCustomShowsCopyName: "Copy of {{name}}",
	/** Custom Shows dialog — label of the selected custom show's name */
	previewPptxShowCustomShowsName: "Show name",
	/** Custom Shows dialog — label of the list of the presentation's slides */
	previewPptxShowCustomShowsDeckSlides: "Slides in presentation",
	/** Custom Shows dialog — label of the list of the slides in the selected custom show, in the order it plays them */
	previewPptxShowCustomShowsShowSlides: "Slides in custom show",
	/** Custom Shows dialog — button: adds the slides selected in the presentation to the custom show */
	previewPptxShowCustomShowsAdd: "Add",
	/** Custom Shows dialog — button: moves the selected slides of the custom show one place earlier */
	previewPptxShowCustomShowsUp: "Move up",
	/** Custom Shows dialog — button: moves the selected slides of the custom show one place later */
	previewPptxShowCustomShowsDown: "Move down",
	/** Custom Shows dialog — error: a custom show has no name */
	previewPptxShowCustomShowsNameRequired: "Enter a name for each custom show.",
	/** Custom Shows dialog — error: two custom shows have the same name; {{name}} is that name */
	previewPptxShowCustomShowsNameDuplicate: "More than one custom show is named “{{name}}”. Give each a different name.",
	/** Custom Shows dialog — error: a custom show has no slides; {{name}} is the show's name */
	previewPptxShowCustomShowsEmpty: "Add at least one slide to “{{name}}”.",
	/** Custom Shows dialog — confirm button */
	previewPptxShowCustomShowsSave: "Save",
	/** Toast — the custom shows could not be saved in the presentation */
	previewPptxShowCustomShowsFailed: "The custom shows couldn't be saved.",

	/** Rehearse Timings — accessible name of the bar over the show that times each slide */
	previewPptxShowRehearseBar: "Rehearsal",
	/** Rehearse Timings bar — button: goes to the next slide or animation */
	previewPptxShowRehearseNext: "Next",
	/** Rehearse Timings bar — button: stops the timer for a moment */
	previewPptxShowRehearsePause: "Pause timing",
	/** Rehearse Timings bar — button: starts the stopped timer again */
	previewPptxShowRehearseResume: "Resume timing",
	/** Rehearse Timings bar — button: times the current slide again from zero */
	previewPptxShowRehearseRepeat: "Time this slide again",
	/** Rehearse Timings bar — how long the current slide has been shown */
	previewPptxShowRehearseSlideTime: "Slide time",
	/** Rehearse Timings bar — how long the whole rehearsal has taken */
	previewPptxShowRehearseTotal: "Total time",
	/** Rehearse Timings, after the show — title of the question whether to keep the timings */
	previewPptxShowRehearseKeepTitle: "Keep the new slide timings?",
	/** Rehearse Timings, after the show — {{time}} is how long the rehearsal took (m:ss or h:mm:ss) */
	previewPptxShowRehearseKeepDescription:
		"The slide show took {{time}}. Kept timings move to the next slide after each slide's time when the show plays.",
	/** Rehearse Timings, after the show — keeps the timings */
	previewPptxShowRehearseKeep: "Keep timings",
	/** Rehearse Timings, after the show — discards the timings */
	previewPptxShowRehearseDiscard: "Don't keep",
	/** Toast — the rehearsed timings could not be kept in the presentation */
	previewPptxShowRehearseKeepFailed: "The slide timings couldn't be kept.",

	/** Record Slide Show — accessible name of the bar over the show that records narration and times each slide */
	previewPptxShowRecordBar: "Recording",
	/** Record Slide Show bar — shown while the microphone is recorded */
	previewPptxShowRecording: "Recording",
	/** Record Slide Show bar — shown while the recording is paused */
	previewPptxShowRecordPaused: "Paused",
	/** Record Slide Show bar — button: stops recording and timing for a moment */
	previewPptxShowRecordPause: "Pause recording",
	/** Record Slide Show bar — button: records and times again after a pause */
	previewPptxShowRecordResume: "Resume recording",
	/** Record Slide Show bar — button: records and times the current slide again from the start */
	previewPptxShowRecordRepeat: "Record this slide again",
	/** Record Slide Show, after the show — title of the question whether to keep the narration and timings */
	previewPptxShowRecordKeepTitle: "Keep the recording?",
	/** Record Slide Show, after the show — {{time}} is how long the show took (m:ss or h:mm:ss); {{count}} slides have narration */
	previewPptxShowRecordKeepDescription_one:
		"The slide show took {{time}}. The narration recorded on {{count}} slide plays with it, replacing any narration it had, and kept timings move to the next slide after each slide's time.",
	/** Record Slide Show, after the show — {{time}} is how long the show took (m:ss or h:mm:ss); {{count}} slides have narration */
	previewPptxShowRecordKeepDescription_other:
		"The slide show took {{time}}. The narration recorded on {{count}} slides plays with them, replacing any narration they had, and kept timings move to the next slide after each slide's time.",
	/** Record Slide Show, after the show — keeps the narration and timings */
	previewPptxShowRecordKeep: "Keep recording",
	/** Record Slide Show — name and description of the audio clip a slide's recorded narration is kept as */
	previewPptxShowRecordNarrationName: "Recorded narration",
	/** Toast — the recorded narration and timings could not be kept in the presentation */
	previewPptxShowRecordKeepFailed: "The recording couldn't be kept.",
	/** Toast — Record was chosen in a browser that cannot record audio here */
	previewPptxShowRecordUnsupported: "This browser can't record audio here.",
	/** Toast — Record was chosen but the microphone was not allowed or is not available */
	previewPptxShowRecordDenied: "The microphone isn't available. Allow microphone access to record narration.",

	/** Set Up Slide Show dialog — title */
	previewPptxShowSetUpTitle: "Set up slide show",
	/** Set Up Slide Show dialog — what the settings apply to */
	previewPptxShowSetUpDescription: "These settings apply to the slide shows you start until you close the presentation.",
	/** Set Up Slide Show dialog — what the settings apply to, in a presentation they are saved in */
	previewPptxShowSetUpDescriptionSaved: "These settings are saved with the presentation and used by every slide show.",
	/** Set Up Slide Show dialog — under the show type in an OpenDocument presentation, why kiosk is not offered */
	previewPptxShowOdfNoKiosk: "OpenDocument presentations can't be saved as kiosk shows.",
	/** Set Up Slide Show dialog — under the slide range in an OpenDocument presentation */
	previewPptxShowOdfRangeToEnd: "In OpenDocument presentations the show runs from this slide to the last.",
	/** Set Up Slide Show dialog — group label: who runs the show */
	previewPptxShowType: "Show type",
	/** Set Up Slide Show dialog — show type: a speaker moves through the slides */
	previewPptxShowTypeSpeaker: "Presented by a speaker",
	/** Set Up Slide Show dialog — show type: runs in a window with a status bar (previous, next, menu) instead of full screen */
	previewPptxShowTypeBrowse: "Browsed by an individual (window)",
	/** Set Up Slide Show dialog — show type: runs on its own; clicks do not advance, it loops and restarts */
	previewPptxShowTypeKiosk: "Browsed at a kiosk",
	/** Set Up Slide Show dialog — switch: start over after the last slide until Esc is pressed */
	previewPptxShowLoop: "Loop continuously until Esc",
	/** Set Up Slide Show dialog — switch: recorded narration does not play during the show */
	previewPptxShowWithoutNarration: "Show without narration",
	/** Set Up Slide Show dialog — switch: animations are skipped; every slide shows its final state */
	previewPptxShowWithoutAnimation: "Show without animation",
	/** Set Up Slide Show dialog — under the narration switch in an OpenDocument presentation */
	previewPptxShowOdfNarration: "OpenDocument presentations always play narration and keep no pen or laser pointer color.",
	/** Set Up Slide Show dialog — group label: the colour the pen draws with when the show starts */
	previewPptxShowPenColor: "Pen color",
	/** Set Up Slide Show dialog — group label: the colour of the laser pointer during the show */
	previewPptxShowLaserColor: "Laser pointer color",
	/** Set Up Slide Show dialog — name of a colour swatch that has no name; {{hex}} is its hex code */
	previewPptxShowColorHex: "Color #{{hex}}",
	/** Set Up Slide Show dialog — group label: which slides the show runs through */
	previewPptxShowSlides: "Show slides",
	/** Set Up Slide Show dialog — show slides: every slide that is not hidden */
	previewPptxShowSlidesAll: "All",
	/** Set Up Slide Show dialog — show slides: a range of slide numbers */
	previewPptxShowSlidesRange: "From slide to slide",
	/** Set Up Slide Show dialog — the first slide number of the range */
	previewPptxShowSlidesFrom: "From",
	/** Set Up Slide Show dialog — the last slide number of the range */
	previewPptxShowSlidesTo: "To",
	/** Set Up Slide Show dialog — error under the slide range: the numbers must be slides of the presentation, the first not after the last */
	previewPptxShowSlidesRangeInvalid: "Enter slide numbers from 1 to {{count}}, the first not after the last.",
	/** Set Up Slide Show dialog — show slides: one of the presentation's custom shows */
	previewPptxShowSlidesCustom: "Custom show",
	/** Set Up Slide Show dialog — group label: how the show moves to the next slide */
	previewPptxShowAdvance: "Advance slides",
	/** Set Up Slide Show dialog — advance slides: only on a click or key */
	previewPptxShowAdvanceManual: "Manually",
	/** Set Up Slide Show dialog — advance slides: after each slide's own timing, where it has one */
	previewPptxShowAdvanceTimings: "Using timings, if present",
	/** Set Up Slide Show dialog — confirm button */
	previewPptxShowSetUpApply: "Apply",

	/** Slide show — accessible name of a shape that plays an animation when clicked; {{name}} is the shape's name or description */
	previewPptxShowTrigger: "Play animation: {{name}}",
	/** Slide show — accessible name of a shape that plays an animation when clicked, when it has no name */
	previewPptxShowTriggerUnnamed: "Play animation",
	/** Slide show — accessible name of a link in the slide's text; {{target}} is its web address or tooltip */
	previewPptxShowLink: "Link: {{target}}",
	/** Slide show — accessible name of the button that plays or pauses a video on the slide; {{name}} is the video's name or description */
	previewPptxShowMediaVideo: "Video: {{name}}",
	/** Slide show — accessible name of the button that plays or pauses a video on the slide, when it has no name */
	previewPptxShowMediaVideoUnnamed: "Video",
	/** Slide show — accessible name of the button that plays or pauses an audio clip on the slide; {{name}} is the clip's name or description */
	previewPptxShowMediaAudio: "Audio: {{name}}",
	/** Slide show — accessible name of the button that plays or pauses an audio clip on the slide, when it has no name */
	previewPptxShowMediaAudioUnnamed: "Audio",
	/** Slide show — note while a slide plays: its animations exceed what can be played, so it shows without them */
	previewPptxShowTimingTooLarge: "This slide's animations are too complex to play. It is shown without them.",
	/** Slide show — note while a slide plays: a text size animation is shown by scaling the text, so lines may look different than in PowerPoint */
	previewPptxShowFontScaled: "A text size animation on this slide is shown by scaling the text.",
	/** Slide show — accessible name of the menu a right click (or Shift+F10) opens during the show */
	previewPptxShowMenu: "Slide show menu",
	/** Slide show menu — submenu listing every slide, to go straight to one */
	previewPptxShowMenuSeeAll: "See all slides",
	/** Slide show menu, See all slides — a slide by its number in the presentation */
	previewPptxShowMenuSlide: "Slide {{number}}",
	/** Slide show menu, See all slides — a slide the show skips (hidden), by its number in the presentation */
	previewPptxShowMenuSlideHidden: "Slide {{number}} (hidden)",
	/** Slide show menu — submenu with the black and white screens */
	previewPptxShowMenuScreen: "Screen",
	/** Slide show menu — submenu with the pointer and ink tools (arrow, pen, highlighter, laser pointer, eraser) */
	previewPptxShowMenuPointer: "Pointer options",

	/** Slide show in a window — accessible name of the bar under the slide (slide counter, previous, next, menu) */
	previewPptxShowBrowseBar: "Slide show status bar",
	/** Slide show in a window, status bar — button that opens the show's menu */
	previewPptxShowBrowseMenu: "Menu",
	/** Slide show in a window, status bar menu — submenu listing every slide, to go straight to one */
	previewPptxShowBrowseGoTo: "Go to slide",
	/** Slide show in a window, status bar menu — shows the window full screen (checked while it is) */
	previewPptxShowBrowseFullScreen: "Full screen"
}

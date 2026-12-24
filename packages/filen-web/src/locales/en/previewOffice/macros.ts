// "preview" namespace — the macro UI the spreadsheet, document and presentation editors share: the banner, View code,
// the consent dialog, the Run list, a trigger's confirm, the run overlay with the macro's messages, the post-run prompt
// and the refusals a macro's document calls get. Spread into preview.ts; same catalog rules. A self-closing tag
// (<name/>, <module/>, <reason/>, <status/>) stands for text from the file, shown as it is: keep each tag once, where
// that text belongs in the sentence.
export const previewOfficeMacros = {
	// Banner

	/** Macro banner — accessible name of the banner region, and of the Run list's list of macros */
	previewOfficeMacroBannerLabel: "Macros",
	/** Macro banner — button opening the list of macros to run */
	previewOfficeMacroRunMacro: "Run macro…",
	/** Macro banner — button opening the read-only code listing */
	previewOfficeMacroViewCode: "View code",
	/** Macro banner — button opening the dialog that enables macros */
	previewOfficeMacroEnable: "Enable…",
	/** Macro banner — button turning macros off again */
	previewOfficeMacroDisable: "Disable",
	/** Macro banner — the file has only Excel 4.0 macros */
	previewOfficeMacroBannerXlmOnly: "This file contains Excel 4.0 macros, which can't be run.",
	/** Macro banner — sentence added after another banner sentence when the file also has Excel 4.0 macros */
	previewOfficeMacroBannerXlmAlso: "It also has Excel 4.0 macros, which can't be run.",
	/** Macro note — shown while a workbook's or presentation's macros are read, or when they can't be listed */
	previewOfficeMacroNote: "This file contains macros.",
	/** Macro banner — the file's macros could not be read */
	previewOfficeMacroBannerUnreadable: "This file contains macros (unreadable).",
	/** Macro banner — the file's macro project can't be read; {{descriptor}} is its language and signature, like "VBA, signed" */
	previewOfficeMacroBannerUnreadableProject: "This file contains macros ({{descriptor}}, unreadable).",
	/** Macro banner — the file has only scripts in other languages */
	previewOfficeMacroBannerScriptsOnly: "This file contains scripts (Python, JavaScript or BeanShell), which can't be run.",
	/** Macro banner — macros are off; {{descriptor}} is their language and signature, like "VBA, signed" */
	previewOfficeMacroBannerDisabled: "This file contains macros ({{descriptor}}). Disabled.",
	/** Macro banner — macros are on for this file, remembered; {{descriptor}} is their language and signature */
	previewOfficeMacroBannerEnabledRemembered: "Macros enabled for this file ({{descriptor}}).",
	/** Macro banner — macros are on until the file is closed; {{descriptor}} is their language and signature */
	previewOfficeMacroBannerEnabledSession: "Macros enabled for this file until it is closed ({{descriptor}}).",
	/** Macros — a project's language and signature state; {{language}} is like "VBA", {{signature}} like "signed" */
	previewOfficeMacroDescriptor: "{{language}}, {{signature}}",
	/** Macros — warning that the code shown may differ from the compiled code Office runs */
	previewOfficeMacroStompingWarning: "The code shown may not be what Microsoft Office would run.",

	// Signature states (lowercase: they follow a comma or a colon)

	/** Macros — signature state */
	previewOfficeMacroSignatureUnsigned: "unsigned",
	/** Macros — signature state */
	previewOfficeMacroSignatureValid: "signed",
	/** Macros — signature state: signed with a weak algorithm */
	previewOfficeMacroSignatureWeak: "signed (weak)",
	/** Macros — signature state */
	previewOfficeMacroSignatureCertificateProblem: "signed (certificate expired or not for code signing)",
	/** Macros — signature state */
	previewOfficeMacroSignatureInvalid: "signature broken",
	/** Macros — signature state: the signature could not be checked */
	previewOfficeMacroSignatureUnverifiable: "signed (cannot check)",
	/** Macros — signature state */
	previewOfficeMacroSignatureNotVerified: "signed (not verified)",

	// What the sandbox refuses: headings for the consent dialog and View code

	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalDeclare: "Windows API calls (Declare)",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalOs: "Running programs or using the system",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalFiles: "Files on your device",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalRegistry: "The Windows registry",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalCom: "Outside objects (network, files, other programs)",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalDocuments: "Other documents",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalLinks: "Links and network addresses",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalLifecycle: "Saving, printing or closing",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalSelfModification: "Changing its own code",
	/** Macros — kind of thing the sandbox blocks */
	previewOfficeMacroRefusalForms: "Forms and controls",

	// What a run was refused, counted: the parts of previewOfficeMacroBlocked

	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedDeclare_one: "{{count}} Windows API call",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedDeclare_other: "{{count}} Windows API calls",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedOs_one: "{{count}} attempt to run a program or use the system",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedOs_other: "{{count}} attempts to run programs or use the system",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedFiles_one: "{{count}} attempt to use files",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedFiles_other: "{{count}} attempts to use files",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedRegistry_one: "{{count}} attempt to use the registry",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedRegistry_other: "{{count}} attempts to use the registry",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedCom_one: "{{count}} outside object (such as a network or file object)",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedCom_other: "{{count}} outside objects (such as network or file objects)",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedDocuments_one: "{{count}} attempt to open another document",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedDocuments_other: "{{count}} attempts to open other documents",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedLinks_one: "{{count}} link or network attempt",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedLinks_other: "{{count}} link or network attempts",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedLifecycle_one: "{{count}} attempt to save, print or close",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedLifecycle_other: "{{count}} attempts to save, print or close",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedSelfModification_one: "{{count}} attempt to change its own code",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedSelfModification_other: "{{count}} attempts to change its own code",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedForms_one: "{{count}} form or control",
	/** Macro run — count of refused attempts */
	previewOfficeMacroBlockedForms_other: "{{count}} forms or controls",
	/** Macro run — what the run was refused; {{list}} is a comma-separated list of the counts above */
	previewOfficeMacroBlocked: "Blocked: {{list}}",

	// Run outcome

	/** Macro run — outcome */
	previewOfficeMacroOutcomeFinished: "The macro finished.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeError: "The macro stopped with an error.",
	/** Macro run — outcome; {{number}} is the error number */
	previewOfficeMacroOutcomeErrorNumber: "The macro stopped with error {{number}}.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeStopped: "This macro was stopped.",
	/** Macro run — outcome: it ran past its time limit */
	previewOfficeMacroOutcomeTooLong: "This macro was stopped: it ran too long.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeNotResponding: "This macro was stopped: it stopped responding.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeMemory: "This macro was stopped: it used too much memory.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeHostBudget: "This macro was stopped: it asked the document for too much.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeDialogs: "This macro was stopped: it showed too many messages.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeProtocol: "This macro was stopped: it broke the sandbox's rules.",
	/** Macro run — outcome: the user pressed Stop */
	previewOfficeMacroOutcomeUserStop: "You stopped the macro.",
	/** Macro run — outcome: the code ran a Stop statement */
	previewOfficeMacroOutcomeStopStatement: "The macro stopped at a Stop statement.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeCompileError: "The macro could not run: its module has an error.",
	/** Macro run — outcome */
	previewOfficeMacroOutcomeInternal: "This macro was stopped by an internal error.",
	/** Macro run — outcome: the changes outgrew what one undo step can hold, so the whole run was rolled back and the document is as before */
	previewOfficeMacroOutcomeTooLarge: "This macro was stopped: it made too many changes to undo in one step. None of them were kept.",
	/** Toast — the document refused all of a run's changes when the run ended */
	previewOfficeMacroOutcomeRefused: "The macro's changes could not be applied, so the document was not changed.",
	/** Macro run — where the error happened, after the outcome; keep the <name/> tag (the module and procedure) */
	previewOfficeMacroErrorIn: "(in <name/>)",
	/** Macro run — where the error happened, after the outcome; keep the <name/> tag (the module and procedure); {{line}} is the line number */
	previewOfficeMacroErrorInLine: "(in <name/>, line {{line}})",

	// Post-run prompt

	/** Post-run prompt — accessible name of the prompt */
	previewOfficeMacroFinishedLabel: "Macro finished",
	/** Post-run prompt — note under the outcome */
	previewOfficeMacroNotSavedUntilChosen: "The document is not saved automatically until you choose.",
	/** Post-run prompt — button reverting the run's changes */
	previewOfficeMacroUndoRun: "Undo run",
	/** Post-run prompt — button keeping the run's changes */
	previewOfficeMacroKeepChanges: "Keep changes",
	/** Toast — keeping a run's changes failed */
	previewOfficeMacroKeepFailed: "The changes could not be saved. Try again, or undo the run.",
	/** Toast — undoing a run's changes failed */
	previewOfficeMacroUndoFailed: "The macro's changes can't be undone as one step anymore. Keep them, then undo step by step.",
	/** Toast — the file's macros could not be read again after a save */
	previewOfficeMacroRereadFailed: "The file's macros could not be read again. Try again.",

	// Why a macro does not start

	/** Toast — a click on a hidden button names a macro */
	previewOfficeMacroTriggerHidden: "This button is hidden, so its macro will not run",
	/** Toast — a button names a macro of another file */
	previewOfficeMacroTriggerNotInFile: "This button's macro is not in this file",
	/** Toast — a button names a macro whose module has an error */
	previewOfficeMacroTriggerNotRunnable: "This macro can't run: its module has an error",
	/** Toast and Run list — a macro is already running */
	previewOfficeMacroTriggerBusy: "A macro is already running",
	/** Toast and Run list — the post-run prompt is unanswered */
	previewOfficeMacroTriggerPrompt: "Keep or undo the last macro's changes first",
	/** Toast — the sandbox macros run in could not start */
	previewOfficeMacroTriggerUnavailable: "The macro sandbox could not start",
	/** Toast — the run could not start */
	previewOfficeMacroTriggerNotStarted: "The macro could not start",
	/** Run list — macros are off for this file */
	previewOfficeMacroTriggerDisabled: "Macros are disabled for this file",

	// Consent dialog

	/** Consent dialog — title; keep the <name/> tag (the file name) */
	previewOfficeMacroConsentTitle: "Enable macros in <name/>?",
	/** Consent dialog — what enabling means */
	previewOfficeMacroConsentBody:
		"Macros run in a sandbox. They have no network access, can't reach your files or other documents, and can't save. They can change this document's content: after each run you choose whether to keep or undo the changes. Nothing runs until you start a macro yourself.",
	/** Consent dialog — shown while the code is checked */
	previewOfficeMacroConsentChecking: "Checking what the code tries to do…",
	/** Consent dialog — the code could not be checked */
	previewOfficeMacroConsentUnchecked:
		"What the code tries to do could not be checked. The sandbox blocks network, file and system access either way.",
	/** Consent dialog — the code tries nothing the sandbox blocks */
	previewOfficeMacroConsentNothingBlocked: "The code doesn't try anything the sandbox blocks.",
	/** Consent dialog — heading of the list of what the code tries */
	previewOfficeMacroConsentBlockedIntro: "The code tries to use the following. The sandbox blocks all of it:",
	/** Consent dialog — one place the code tries it; keep the <name/> (what it uses) and <module/> (the module) tags; {{line}} is the line number */
	previewOfficeMacroConsentFinding: "<name/> in <module/>, line {{line}}",
	/** Consent dialog — switch remembering the consent */
	previewOfficeMacroConsentRemember: "Remember for this file",
	/** Consent dialog — confirm button */
	previewOfficeMacroConsentEnable: "Enable",
	/** Macro dialogs — cancel button */
	previewOfficeMacroCancel: "Cancel",

	// Run list and confirms

	/** Run list — dialog title */
	previewOfficeMacroRunListTitle: "Run macro",
	/** Run list — dialog description */
	previewOfficeMacroRunListBody: "Macros run only when you start them. You can keep or undo their changes afterwards.",
	/** Run list — accessible name of the filter field */
	previewOfficeMacroRunListFilterLabel: "Filter macros",
	/** Run list — placeholder of the filter field */
	previewOfficeMacroRunListFilter: "Filter",
	/** Run list — heading of the event procedures */
	previewOfficeMacroRunListEvents: "Event procedures (never run automatically)",
	/** Run list — nothing to list */
	previewOfficeMacroRunListEmpty: "No macros to run.",
	/** Run list — a longer list is cut; {{shown}} and {{total}} are counts */
	previewOfficeMacroRunListShowing: "Showing {{shown}} of {{total}}. Filter to find others.",
	/** Run list — why a macro can't run; keep the <reason/> tag (the reason, from the code) */
	previewOfficeMacroRunListCannotRun: "Can't run: <reason/>",
	/** Macro confirms — button starting the macro */
	previewOfficeMacroRun: "Run",
	/** Macro confirms — title; keep the <name/> tag (the module and procedure) */
	previewOfficeMacroRunConfirmTitle: "Run <name/>?",
	/** Run list — confirm for an event procedure */
	previewOfficeMacroRunEventBody:
		"This is an event procedure. Office may run it on its own, for example when the file opens; Filen never does. It runs now only because you chose it.",
	/** Run list — button leaving the confirm */
	previewOfficeMacroBack: "Back",
	/** Trigger confirm — the first click on a macro button in a document */
	previewOfficeMacroTriggerConfirmBody:
		"A button or shape in this document starts this macro. It can change this document; you can keep or undo the changes after it ends. Later clicks in this document run without asking.",

	// Run overlay and the macro's messages

	/** Run overlay — accessible name of the overlay's panel */
	previewOfficeMacroRunningLabel: "Macro running",
	/** Run overlay — what runs; keep the <name/> tag (the module and procedure) */
	previewOfficeMacroRunning: "Running <name/>…",
	/** Run overlay — button stopping the macro */
	previewOfficeMacroStop: "Stop",
	/** Run overlay — the macro is being stopped */
	previewOfficeMacroStopping: "Stopping…",
	/** Run overlay — the macro's own status line; keep the <status/> tag (the macro's text) */
	previewOfficeMacroFromMacro: "From the macro: <status/>",
	/** After a run — heading of the text the macro printed (Debug.Print) */
	previewOfficeMacroOutputLabel: "Macro output",
	/** After a run — button showing the macro's printed output */
	previewOfficeMacroShowOutput: "Show output",
	/** After a run — button hiding the macro's printed output */
	previewOfficeMacroHideOutput: "Hide output",
	/** After a run — the output's first lines are cut */
	previewOfficeMacroEarlierLines: "Earlier lines not shown",
	/** After a run — the output's end is missing, as the macro printed too much */
	previewOfficeMacroOutputCut: "The macro printed too much; the rest was not kept",
	/** Macro message — heading naming the file; keep the <name/> tag (the file name) */
	previewOfficeMacroMessageTitle: "Macro in <name/>",
	/** Macro message — fixed caption under every message a macro shows */
	previewOfficeMacroDialogCaption: "Message from a macro in this file. Filen never asks for your password here.",
	/** Macro message — accessible name of the macro's input field */
	previewOfficeMacroAnswer: "Answer",
	/** Macro message — button stopping the macro */
	previewOfficeMacroStopMacro: "Stop macro",
	/** Macro message — button */
	previewOfficeMacroButtonOk: "OK",
	/** Macro message — button */
	previewOfficeMacroButtonCancel: "Cancel",
	/** Macro message — button */
	previewOfficeMacroButtonAbort: "Abort",
	/** Macro message — button */
	previewOfficeMacroButtonRetry: "Retry",
	/** Macro message — button */
	previewOfficeMacroButtonIgnore: "Ignore",
	/** Macro message — button */
	previewOfficeMacroButtonYes: "Yes",
	/** Macro message — button */
	previewOfficeMacroButtonNo: "No",

	// View code

	/** View code — dialog title; keep the <name/> tag (the file name) */
	previewOfficeMacroViewTitle: "Macros in <name/>",
	/** View code — dialog description */
	previewOfficeMacroViewReviewOnly: "Shown for review only; nothing here runs.",
	/** View code — dialog description; {{descriptor}} is the macros' language and signature, like "VBA, signed" */
	previewOfficeMacroViewReviewOnlyProject: "{{descriptor}}. Shown for review only; nothing here runs.",
	/** View code — the project can't be read; keep the <reason/> tag (the reason) */
	previewOfficeMacroViewUnreadable: "The macros can't be read: <reason/>",
	/** View code — badge: the project is locked for viewing */
	previewOfficeMacroViewLocked: "Locked for viewing in Office",
	/** View code — note next to that badge */
	previewOfficeMacroViewLockedNote: "Office hides this code; Filen shows it so you can review it.",
	/** View code — Excel 4.0 names that would run on their own; a list of names follows */
	previewOfficeMacroViewXlmAutoNames: "Excel 4.0 names Office would run on its own (never run here):",
	/** View code — a list is cut; {{count}} items are not shown */
	previewOfficeMacroViewMore: "+{{count}} more",
	/** View code — accessible name of the module list */
	previewOfficeMacroViewModules: "Modules",
	/** View code — marks a module whose code may differ from what Office runs */
	previewOfficeMacroViewMayDiffer: "may differ",
	/** View code — kind of an Excel 4.0 macro sheet */
	previewOfficeMacroViewXlmSheet: "Excel 4.0 macro sheet (never run)",
	/** View code — the module's code is protected */
	previewOfficeMacroViewProtected: "This module is protected and can't be shown.",
	/** View code — accessible name of the code listing */
	previewOfficeMacroViewCodeLabel: "Macro code (read-only)",
	/** View code — module kind */
	previewOfficeMacroModuleStandard: "Module",
	/** View code — module kind */
	previewOfficeMacroModuleDocument: "Document module",
	/** View code — module kind */
	previewOfficeMacroModuleClass: "Class module",
	/** View code — module kind */
	previewOfficeMacroModuleForm: "Form (code only; the form is not shown)",
	/** View code — badge */
	previewOfficeMacroViewHidden: "Hidden in Office",
	/** View code — badge */
	previewOfficeMacroViewReadOnly: "Read-only",
	/** View code — badge on a module whose code may differ from what Office runs */
	previewOfficeMacroViewStomped: "May not be the code Office runs",
	/** View code — badge for something the sandbox blocks; {{kind}} is what it is; keep the <name/> tag (the name in the code); {{line}} is the line number */
	previewOfficeMacroViewBlocked: "Blocked: {{kind}} (<name/>, line {{line}})",
	/** View code — list heading */
	previewOfficeMacroViewRefusedLibraries: "Basic libraries that are protected or outside the file (not shown or run)",
	/** View code — list heading */
	previewOfficeMacroViewProjectReferences: "References to other macro projects (refused)",
	/** View code — list heading */
	previewOfficeMacroViewScripts: "Scripts (Python, JavaScript or BeanShell; never run)",
	/** View code — list heading */
	previewOfficeMacroViewDialogs: "Basic dialogs (not shown)",
	/** View code — list heading */
	previewOfficeMacroViewEvents: "Event bindings (never run on their own)",
	/** View code — after an event binding that runs only on a click */
	previewOfficeMacroViewEventTrigger: "(runs only when clicked, after enabling)",
	/** View code — after an event binding that never runs */
	previewOfficeMacroViewEventRefused: "(refused)",
	/** View code — accessible name of the signature panel */
	previewOfficeMacroSignatureLabel: "Signature",
	/** View code — the signature state; {{state}} is like "signed" */
	previewOfficeMacroSignatureState: "Signature: {{state}}.",
	/** View code — one signature; {{format}} is its kind, {{state}} its state */
	previewOfficeMacroSignatureRow: "{{format}}: {{state}}",
	/** View code — why a certificate's names prove nothing */
	previewOfficeMacroSignatureNamesNote:
		"Anyone can make a certificate with any name, so a name here does not identify who wrote the macros.",
	/** View code — keep the <name/> tag (the name in the certificate) */
	previewOfficeMacroSignatureSubject: "Name in certificate (unverified): <name/>",
	/** View code — keep the <name/> tag (the issuer's name in the certificate) */
	previewOfficeMacroSignatureIssuer: "Issuer (unverified): <name/>",
	/** View code — a certificate's validity; {{from}} and {{until}} are dates */
	previewOfficeMacroSignatureValidRange: "Valid from {{from}} until {{until}}",
	/** View code — a certificate's validity; {{from}} is a date */
	previewOfficeMacroSignatureValidFrom: "Valid from {{from}}",
	/** View code — a certificate's validity; {{until}} is a date */
	previewOfficeMacroSignatureValidUntil: "Valid until {{until}}",
	/** View code — keep the <name/> tag (the algorithms' names) */
	previewOfficeMacroSignatureAlgorithm: "Algorithm: <name/>",
	/** View code — signature kind */
	previewOfficeMacroSignatureFormatLegacy: "Legacy signature",
	/** View code — signature kind */
	previewOfficeMacroSignatureFormatAgile: "Agile signature",
	/** View code — signature kind */
	previewOfficeMacroSignatureFormatV3: "V3 signature",
	/** View code — signature kind */
	previewOfficeMacroSignatureFormatOdf: "OpenDocument signature",

	// What a macro's change to the document is refused with: the macro reads it as the error's description

	/** Macro refusal — the presentation is view-only */
	previewOfficeMacroRefusedDeckViewOnly: "This presentation can't be changed here",
	/** Macro refusal */
	previewOfficeMacroRefusedShapeLocked: "The shape is locked",
	/** Macro refusal */
	previewOfficeMacroRefusedSlideOrShapeMissing: "The slide or shape does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedTooLarge: "The change is too large",
	/** Macro refusal */
	previewOfficeMacroRefusedUnsupported: "This change is not supported",
	/** Macro refusal */
	previewOfficeMacroRefusedInvalidValue: "The value is not valid",
	/** Macro refusal */
	previewOfficeMacroRefusedShapeMalformed: "The shape can't be changed",
	/** Macro refusal */
	previewOfficeMacroRefusedDeck: "The presentation refused the change",
	/** Macro refusal */
	previewOfficeMacroRefusedDeckClosed: "The presentation is not open",
	/** Macro refusal */
	previewOfficeMacroRefusedNoSlide: "The slide does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedNoShape: "The shape does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedNoTextFrame: "This shape has no text frame",
	/** Macro refusal */
	previewOfficeMacroRefusedNoPosition: "This shape has no position",
	/** Macro refusal */
	previewOfficeMacroRefusedNoLayout: "The layout does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedSlideIndex: "The slide index is out of range",
	/** Macro refusal */
	previewOfficeMacroRefusedDocNotEditable: "The document is not open for editing",
	/** Macro refusal */
	previewOfficeMacroRefusedDocReopened: "The document was reopened while the macro ran",
	/** Macro refusal — a document call made when no macro runs */
	previewOfficeMacroRefusedDocNotRunning: "No macro is running",
	/** Macro refusal — a position past the document's end */
	previewOfficeMacroRefusedDocOutside: "The range is outside the document",
	/** Macro refusal */
	previewOfficeMacroRefusedDocFinalMark: "The last paragraph mark cannot be changed",
	/** Macro refusal */
	previewOfficeMacroRefusedDocReadTooLong: "The macro asked for too much text at once",
	/** Macro refusal */
	previewOfficeMacroRefusedDocReadOnly: "This document is read-only",
	/** Macro refusal — the document tracks changes and the user has not set a name for them */
	previewOfficeMacroRefusedDocAuthorNeeded: "Changes are tracked in this document: enter your name for tracked changes first",
	/** Macro refusal */
	previewOfficeMacroRefusedDocProtected: "This part of the document is protected",
	/** Macro refusal */
	previewOfficeMacroRefusedDocFormattingRestricted: "Formatting is restricted in this document",
	/** Macro refusal */
	previewOfficeMacroRefusedDocStyleLocked: "This style is locked in this document",
	/** Macro refusal — a table, section break or field a macro may not change */
	previewOfficeMacroRefusedDocStructure: "A macro cannot change this part of the document",
	/** Macro refusal */
	previewOfficeMacroRefusedDocControl: "A macro cannot change this content control",
	/** Macro refusal */
	previewOfficeMacroRefusedDocDeleted: "This text is a tracked deletion",
	/** Macro refusal */
	previewOfficeMacroRefusedDocBadText: "The text holds characters a document cannot store",
	/** Macro refusal */
	previewOfficeMacroRefusedDocFontName: "The font name is too long",
	/** Macro refusal */
	previewOfficeMacroRefusedDocFontSize: "The font size is out of range",
	/** Macro refusal — a paragraph style a macro named */
	previewOfficeMacroRefusedDocStyleUnknown: "The style does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedDocTooLarge: "This macro made too many changes to undo in one step",
	/** Macro refusal */
	previewOfficeMacroRefusedWorkbook: "The workbook could not be changed by this macro",
	/** Macro refusal */
	previewOfficeMacroRefusedNoSheet: "The sheet does not exist",
	/** Macro refusal */
	previewOfficeMacroRefusedStopped: "The macro was stopped",
	/** Macro refusal */
	previewOfficeMacroRefusedRangeTooLarge: "The range is too large",
	/** Macro refusal */
	previewOfficeMacroRefusedSheetHidden: "The sheet is hidden",
	/** Macro refusal — a paste of a copy that no longer exists */
	previewOfficeMacroRefusedClipGone: "The copy to paste is gone",
	/** Macro refusal — a formula a macro writes */
	previewOfficeMacroRefusedFormulaTooLong: "The formula is too long",
	/** Macro refusal — a formula a macro writes */
	previewOfficeMacroRefusedFormulaInvalid: "The formula is not valid",
	/** Macro refusal — a formula a macro writes */
	previewOfficeMacroRefusedFormulaReference: "The formula refers to another workbook or to a sheet this workbook does not have",
	/** Macro refusal — a formula a macro writes; {{name}} is a spreadsheet function's name */
	previewOfficeMacroRefusedFunctionBlocked: "Macros may not write {{name}}",
	/** Macro refusal — a formula a macro writes; {{name}} is a spreadsheet function's name */
	previewOfficeMacroRefusedFunctionUnknown: "{{name}} is not a function this app calculates"
}

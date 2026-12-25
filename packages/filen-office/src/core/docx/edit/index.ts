export { DocxDocBuilder, type StoryBuildStats, type StoryDoc } from "./build"
export {
	DOCX_COMMAND_FEATURES,
	DOCX_EDITOR_COMMANDS,
	DOCX_PARAGRAPH_STYLES,
	DOCX_PARAGRAPH_STYLE_MENU,
	PARAGRAPH_STYLE_NAMES,
	browserReservedShortcut,
	commandInfo,
	isWriteCommand,
	parseDocxEditorCommand,
	shortcutFor,
	type BaseCommand,
	type DocxAlignment,
	type DocxCommandContext,
	type DocxCommandFeature,
	type DocxCommandInfo,
	type DocxCommandInput,
	type DocxCommandOf,
	type DocxCommandScope,
	type DocxEditorCommand,
	type DocxEditorCommandGroup,
	type DocxEditorCommandInfo,
	type DocxEditorCommandType,
	type DocxParagraphStyle,
	type DocxParagraphStyleInfo,
	type DocxShortcutEntry
} from "./commands"
export { MAX_TWIPS } from "./commands/base"
export type { CommentCommand } from "./commands/comments"
export { CROP_WHOLE, DOCX_SHAPE_GALLERY, MAX_LINE_WIDTH } from "./commands/drawings"
export type {
	DocxChartCell,
	DocxCrop,
	DocxDrawingOrder,
	DocxRelativeH,
	DocxRelativeV,
	DocxShapeColor,
	DocxShapeGalleryGroup,
	DocxShapePreset,
	DocxWrapMode,
	DrawingCommand
} from "./commands/drawings"
export {
	DATE_FIELD_CODE,
	FIELD_CATALOGUE,
	TIME_FIELD_CODE,
	fieldCodeType,
	type DocxCaptionFormat,
	type DocxCaptionPart,
	type DocxCaptionPosition,
	type DocxCrossReferenceShow,
	type DocxCrossReferenceTarget,
	type FieldCommand,
	DOCX_SOURCE_TYPES,
	MERGE_FIELD_NAME,
	MERGE_FIELD_NAME_MAX,
	MERGE_TEXT_MAX,
	type DocxNewSource,
	type DocxSourcePerson,
	type DocxSourceType
} from "./commands/fields"
export { canAddSources, documentSources, loadedSources, type BibliographySources, type DocxSource } from "../fields/bibliography"
export { insertableMergeField, mergeRecipients, mergeRecord, type MergeRecipients } from "../fields/merge"
export { canDeleteBookmark, canRenameBookmark } from "./handlers/fields"
export { crossReferenceRefusal, type DocxCrossReferenceRefusal } from "./handlers/references"
export { MAX_BOOKMARK_NAME, sessionBookmarks, validBookmarkName, type BookmarkIndex, type DocxBookmark } from "../fields/bookmarks"
export {
	DEFAULT_DATE_PICTURE,
	DEFAULT_TIME_PICTURE,
	UPDATABLE_FIELDS,
	datePicture,
	numericPicture,
	parseFieldCode,
	type FieldCode,
	type FieldSwitch
} from "../fields/evaluate"
export { NO_ENTRIES, tocInstruction, tocOptions, tocRegions, type TocOptions, type TocRegion } from "../fields/toc"
export { DOCX_CONTROL_KINDS, MAX_CONTROL_ITEM, type DocxControlItemInput, type DocxControlKind, type FormCommand } from "./commands/forms"
export {
	DOCX_HIGHLIGHT_COLORS,
	DOCX_THEME_COLORS,
	DOCX_FONT_SIZES,
	DOCX_THEME_BODY_FONT,
	DOCX_THEME_HEADINGS_FONT,
	DOCX_TAB_ALIGNMENTS,
	DOCX_TAB_LEADERS,
	DOCX_BORDER_STYLES,
	DOCX_PARAGRAPH_BORDER_SIDES,
	DOCX_UNDERLINE_STYLES,
	DOCX_CASE_MODES,
	DOCX_FONT_EXCLUSIVE,
	MAX_BORDER_SIZE,
	MAX_BORDER_SPACE,
	MAX_FONT_POSITION,
	MAX_FONT_SCALE,
	MAX_TAB_STOPS,
	MIN_BORDER_SIZE,
	paragraphBorderSides,
	type DocxBorderStyle,
	type DocxCaseMode,
	type DocxFontFlag,
	type DocxFontProperties,
	type DocxUnderlineStyle,
	type DocxHighlightColor,
	type DocxParagraphBorder,
	type DocxParagraphBorderSide,
	type DocxShadingFill,
	type DocxLineSpacingRule,
	type DocxTabAlignment,
	type DocxTabLeader,
	type DocxTabStop,
	type DocxTextColor,
	type DocxThemeColor,
	type FormattingCommand
} from "./commands/formatting"
export { MAX_TAB_POSITION } from "../props/index"
export { linkTargetRefusal, type DocxLinkTargetRefusal, type InsertCommand } from "./commands/insert"
export {
	DOCX_BULLET_LIBRARY,
	DOCX_MULTILEVEL_LIBRARY,
	DOCX_NUMBER_LIBRARY,
	DOCX_LIST_ALIGNMENTS,
	DOCX_LIST_LEVELS,
	DOCX_LIST_NUMBER_FORMATS,
	MAX_LIST_INDENT,
	MAX_LIST_TEXT,
	MAX_LIST_VALUE,
	docxBulletText,
	docxListMarkerSample,
	docxListTextAllowed,
	type DocxBulletLibrary,
	type DocxListAlignment,
	type DocxListLevelDefinition,
	type DocxListNumberFormat,
	type DocxListLibrary,
	type DocxMultilevelLibrary,
	type DocxNumberLibrary,
	type ListCommand
} from "./commands/lists"
export { MAX_LATEX, type MathCommand } from "./commands/math"
export {
	DOCX_NOTE_NUMBER_FORMATS,
	MAX_NOTE_MARK,
	noteNumberFormats,
	notePositions,
	noteRestarts,
	type DocxNoteKind,
	type DocxNoteNumberFormat,
	type DocxNoteOptions,
	type DocxNotePosition,
	type DocxNoteRestart,
	type NoteCommand
} from "./commands/notes"
export { DOCX_MARKUP_VIEWS, MAX_COMPARE_PARAGRAPHS, MAX_COMPARE_TEXT, type DocxMarkupView, type ReviewCommand } from "./commands/review"
export { compareOutcome, compareParagraphs, compareTextParagraphs, type CompareOutcome } from "../review/compare"
export {
	DOCX_PAGE_ALIGNMENTS,
	DOCX_PAGE_BORDER_SIDES,
	DOCX_PAGE_NUMBER_FORMATS,
	DOCX_WATERMARK_LAYOUTS,
	MAX_WATERMARK_FONT,
	MAX_WATERMARK_SCALE,
	MAX_WATERMARK_TEXT,
	acceptedColumnWidths,
	type DocxColumnWidth,
	type DocxLineNumberRestart,
	type DocxOrientation,
	type DocxPageAlignment,
	type DocxPageBorder,
	type DocxPageBorders,
	type DocxPageBorderSide,
	type DocxPageNumberFormat,
	type DocxPageSetup,
	type DocxSectionBreak,
	type DocxWatermark,
	type DocxWatermarkLayout,
	type SectionCommand
} from "./commands/sections"
export {
	DEFAULT_CELL_BORDER,
	DOCX_CELL_EDGES,
	DOCX_TABLE_BORDER_PRESETS,
	DOCX_TABLE_SEPARATORS,
	DOCX_TABLE_SORT_KINDS,
	DOCX_TABLE_STYLE_OPTIONS,
	MAX_CELL_MARGIN,
	MAX_TABLE_COLUMNS,
	MAX_TABLE_ROWS,
	type DocxCellBorder,
	type DocxCellEdge,
	type DocxCellMargins,
	type DocxCellTextDirection,
	type DocxCellVAlign,
	type DocxRowHeightRule,
	type DocxTableAlign,
	type DocxTableAutoFit,
	type DocxTableBorderPreset,
	type DocxTableSeparator,
	type DocxTableSortKind,
	type DocxTableStyleOption,
	type TableCommand
} from "./commands/tables"
export {
	MAX_STYLE_NAME,
	parseStyleDefinition,
	type DocxStyleDefinition,
	type DocxStyleFormat,
	type DocxStyleKind,
	type DocxStyleLineSpacing,
	type StyleCommand
} from "./commands/styles"
export type { ViewCommand } from "./commands/view"
export {
	DocxIds,
	DEFAULT_EDIT_STRINGS,
	DocxMediaStore,
	authorInitials,
	openDocxEditContext,
	type DocxEditContext,
	type DocxEditStrings,
	type DocxIdSpace,
	type DocxIdentity,
	type DocxMediaEntry,
	type DocxMediaInfo,
	type DocxReviewState,
	type EditContextParts,
	type NewStory,
	type NewStoryKind
} from "./context"
export {
	documentHandler,
	registeredTransformer,
	storyHandler,
	type DocumentCommandContext,
	type DocumentCommandHandler,
	type DocumentHandlers,
	type DocxTransactionTransformer,
	type FeatureHandlers,
	type StoryCommandContext,
	type StoryCommandHandler,
	type StoryCommandResult,
	type StoryHandlers
} from "./registry"
export { readOnlyReasons, textboxHolderLocked } from "./readOnly"
export {
	MAX_IMAGE_BYTES,
	MAX_IMAGE_PIXELS,
	sniffImage,
	type DocxImageFormat,
	type DocxImageInfo,
	type DocxImageRefusal
} from "../objects/images"
export {
	NO_PROTECTION,
	commandAllowed,
	documentProtectionOf,
	editsLimited,
	formattingRestricted,
	protectionMode,
	protectionAvailable,
	protectionOf,
	setDocumentProtection,
	writeProtectionOf,
	type DocxDocumentProtection,
	type DocxProtection,
	type DocxProtectionEdit,
	type DocxProtectionMode,
	type DocxProtectionSetting,
	type DocxWriteProtection
} from "./protection"
export {
	MAX_PROTECTION_SPIN_COUNT,
	legacyPasswordVerifier,
	protectionHashInputs,
	readProtectionHash,
	type DocumentProtectionHash,
	type ProtectionHash,
	type ProtectionHashName,
	type ProtectionHashRead
} from "../protection/hash"
export { NO_VALUES } from "./snapshot/formats"
export { DOCX_COMMON_FONTS, docxFontList, type DocxFontChoice, type DocxFontKind } from "./fontList"
export type {
	DocxFormatValue,
	DocxIndentValue,
	DocxLineSpacingValue,
	DocxParagraphBordersValue,
	DocxParagraphFlowValue,
	DocxParagraphSpacingValue
} from "./snapshot/formats"
export { NO_REVIEW } from "./snapshot/review"
export type {
	DocxCommentContext,
	DocxContextSnapshot,
	DocxControlContext,
	DocxDrawingContext,
	DocxEquationContext,
	DocxFieldContext,
	DocxFieldRefusal,
	DocxLinkContext,
	DocxProvidedSnapshot,
	DocxReviewSnapshot,
	DocxStoryContext,
	DocxTableContext,
	DocxValuesSnapshot,
	SnapshotInput
} from "./snapshot/index"
export {
	STORY_FIND_LIMIT,
	findInStories,
	findInStory,
	findPattern,
	findText,
	matchHolds,
	replaceAll,
	replaceMatches,
	selectMatch,
	type DocumentMatch,
	type ReplaceAllResult,
	type StoryFindOptions,
	type StoryMatch,
	type StorySearch
} from "./find"
export {
	FIND_SPECIALS,
	FindChar,
	findQuery,
	findSpecialCode,
	findSpansParagraphs,
	replacementPieces,
	type DocxFindSyntax,
	type FindSpecial,
	type ReplacementPiece
} from "../findPattern"
export { FormatResolver, alignmentOf, type ListKind, type RunToggle } from "./formats"
export { RunBases, formattingMarks, type RunBase } from "./formatting"
export {
	INVARIANT_STAGES,
	changedRanges,
	docxInvariantPlugins,
	docxInvariants,
	docxInvariantsKey,
	freshSlice,
	invariantViolation,
	isCommand,
	normalizeListAttrs,
	repairTransaction,
	writableNew,
	type InvariantOptions,
	type InvariantStage,
	type ListAttrs,
	type ListNormalizer
} from "./invariants/index"
export { conservativeProof, lockBlocks, proveBlocks, proveBlocksSteps, type BlockProof, type LockRequest } from "./proof"
export {
	BLOCK_NODE_MARKS,
	FORMATTING_MARKS,
	INLINE_MARK_NAMES,
	NO_MARKERS,
	NO_SOURCE,
	REVISION_MARKS,
	RUN_FORMATTING,
	docxSchema,
	hasSource,
	endsWithTable,
	inlineLevel,
	markerKey,
	sourceOf,
	survivorsOf,
	type ColorAttrs,
	type DrawingOverrides,
	type DocxMarkName,
	type DocxNodeName,
	type DocxSchema,
	type IndentAttrs,
	type SpacingAttrs,
	type InlineLevel,
	type LockReason,
	type LockedKind,
	type MarkerAttrs,
	type MarkerKind,
	type MarkerList,
	type MarkerNodeAttrs
} from "./schema"
export {
	REVERTIBLE_UNITS,
	blockPositions,
	findUnsavableBlocks,
	type RevertibleUnit,
	type RevertibleUnits,
	type UnsavableBlocks,
	type UnsavableSearchOptions,
	revertFeatureUnits,
	withRevertedUnits
} from "./unsavable"
export { ReviewIndex, ReviewKind, revisionMarkId, type ReviewEntry } from "../review/index"
export {
	prepareStoryReviewIndex,
	resolveChanges,
	reviewIndexWanted,
	storyReviewIndex,
	wantReviewIndex,
	type ReviewOutcome,
	type ReviewScope
} from "../review/accept"
export {
	flushComposition,
	minuteDate,
	paragraphChange,
	revisionStamp,
	setTrackingPersisted,
	trackingPersisted,
	type ParagraphAttrs,
	type ParagraphChange,
	type RevisionStamp
} from "../review/track"
export {
	DocxEditorSession,
	type DocxAutoFormat,
	type DocxEditorOptions,
	type DocxEditorSnapshot,
	type DocxReadOnlyReason,
	type DocxRefusalReason,
	type FormatState
} from "./session"
// Editor-only: equations typed as LaTeX.
export * from "../../math/latex"
export * from "../../math/toLatex"
export * from "../../math/ommlWriter"
export * from "../math/edit"
export { datePictures, intlDatePicture, numericDatePicture } from "../fields/datePictures"

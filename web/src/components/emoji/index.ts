/*
 * Editor-agnostic public exports for Outpost's shared emoji picker and
 * :shortcode: autocomplete. Kept free of @codemirror/* imports so Mail
 * Composer (TipTap + PlainTextBody) and SignatureEditor can import cleanly
 * without pulling CodeMirror into /mail bundles.
 */
export {
  applyShortcodeReplacement,
  applySkinTone,
  buildEmojiDataset,
  EMOJI_CATEGORIES,
  EMOJI_RECENTS_STORAGE_KEY,
  EMOJI_SKIN_TONE_STORAGE_KEY,
  findShortcodeTrigger,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  loadRecentEmojis,
  loadSkinTone,
  MAX_RECENT_EMOJIS,
  recordRecentEmoji,
  saveSkinTone,
  searchEmojis,
  searchEmojiShortcodes,
  SKIN_TONES,
  type EmojiCategoryMeta,
  type EmojiDataset,
  type EmojiEntry,
  type EmojiShortcodeMatch,
  type NonDefaultSkinTone,
  type RawCompactEmoji,
  type RawCompactSkin,
  type RawShortcodesMap,
  type SearchEmojiOptions,
  type ShortcodeTriggerMatch,
  type SkinTone,
  type SkinToneOption,
} from './emoji-data';

export {
  EmojiPickerPanel,
  EmojiPickerPopover,
  type EmojiPickerPanelProps,
  type EmojiPickerPopoverProps,
} from './emoji-picker';

export {
  DEFAULT_SHORTCODE_LIMIT,
  EmojiShortcodeMenu,
  emojiShortcodeOptionId,
  useEmojiShortcodeMenu,
  type EmojiShortcodeMenuController,
  type EmojiShortcodeMenuProps,
  type UpdateShortcodeMenuOptions,
  type UseEmojiShortcodeMenuOptions,
} from './emoji-shortcode-menu';

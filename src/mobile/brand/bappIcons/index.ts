/**
 * The bApp icon library (Option 1, "Monogram + glyph"): black tile, glyph in the app colour, b badge in the app colour.
 * Use <BappIcon slug size />, or bappIconUrl(slug, size) where an image src is needed.
 */
export { BAPP_ICONS, bappIconDef, hasGlyph, initialOf, type BappIconDef } from './registry';
export { GLYPHS, type GlyphSlug } from './glyphs';
export {
  ICON_SIZES,
  badgeColors,
  iconDataUrl,
  iconSvg,
  isSetIcon,
  layout,
  themedIconUrl,
  type IconContent,
  type IconLook,
} from './render';
export { iconLookFor, useIconLook, useThemedIcon } from './theme';
export { ALL_BAPP_ICON_SLUGS, bappIconContent, bappIconSvg, bappIconUrl, glyphIconUrl } from './api';
export { BappIcon } from './BappIcon';

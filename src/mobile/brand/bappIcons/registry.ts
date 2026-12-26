/**
 * The bApp icon registry: slug → glyph + colour. Colours come from FEED_COLORS (feeds.ts), so a bApp's
 * icon, chip ring and selected state always match. A slug with no glyph yet gets the fallback (its
 * initial in the app colour), so the set can grow without new art.
 */
import { FEED_COLORS, GOLD } from '../../feed/feeds';
import { MARKET_ENABLED, PLACEMENT_ENABLED } from '../../storeBuild';
import { GLYPHS, type GlyphSlug } from './glyphs';

export type BappIconDef = { slug: GlyphSlug; label: string; color: string };

const def = (slug: GlyphSlug, label: string, color: string | undefined): BappIconDef => ({
  slug,
  label,
  color: color ?? GOLD,
});

export const BAPP_ICONS: Record<GlyphSlug, BappIconDef> = {
  bmovies: def('bmovies', 'bMovies', FEED_COLORS.bmovies),
  bmusic: def('bmusic', 'bMusic', FEED_COLORS.bmusic),
  bnews: def('bnews', 'bNews', FEED_COLORS.bnews),
  bradio: def('bradio', 'bRadio', FEED_COLORS.bradio),
  bgames: def('bgames', 'bGames', FEED_COLORS.bgame),
  bart: def('bart', 'bArt', '#E93D82'),
  bpaint: def('bpaint', 'bPaint', FEED_COLORS.bpaint),
  bjobs: def('bjobs', 'bJobs', FEED_COLORS.bjobs),
  bdrive: def('bdrive', 'bDrive', FEED_COLORS.bdrive),
  bsheets: def('bsheets', 'bSheets', FEED_COLORS.bsheets),
  bcal: def('bcal', 'bCal', FEED_COLORS.bcal),
  bcode: def('bcode', 'bCode', FEED_COLORS.bitcoincode),
  bagents: def('bagents', 'bAgents', FEED_COLORS.bidentity),
  b3d: def('b3d', 'b3D', FEED_COLORS.b3d),
  bphotos: def('bphotos', 'bPhotos', FEED_COLORS.bphotos),
  bbooks: def('bbooks', 'bBooks', FEED_COLORS.bbooks),
  bwriter: def('bwriter', 'bWriter', FEED_COLORS.writer),
  bmail: def('bmail', 'bMail', FEED_COLORS.bmail),
  bphone: def('bphone', 'bPhone', undefined),
  bmedia: def('bmedia', 'Media Player', undefined),
  block: def('block', 'Lock', undefined),
  bsocial: def('bsocial', 'bSocial', FEED_COLORS.bsocial),
  bchatx: def('bchatx', 'bChatX', FEED_COLORS.bbrowser),
  bchat: def('bchat', 'bChat', FEED_COLORS.bbrowser),
  bvideo: def('bvideo', 'bVideo', '#F76B15'),
  bmint: def('bmint', 'bMint', '#46A758'),
  btrust: def('btrust', 'bTrust', '#F5B800'),
  names: def('names', 'Names', '#46A758'),
  bid: def('bid', 'bID', FEED_COLORS.bidentity),
  bidx: def('bidx', 'bIDX', '#9BE7FF'),
  bsearch: def('bsearch', 'bSearch', '#3E63DD'),
  bdns: def('bdns', 'bDNS', FEED_COLORS.bdns),
  bedu: def('bedu', 'bEdu', FEED_COLORS.bedu),
  bmaps: def('bmaps', 'bMaps', FEED_COLORS.bmaps),
  // bExchange is bWalletX only (MARKET_ENABLED): the store bundle never carries its name.
  bexchange: def('bexchange', MARKET_ENABLED ? 'bExchange' : '', FEED_COLORS.bexchange),
  // bShares is bWalletX only (PLACEMENT_ENABLED): the store bundle never carries its name.
  bshares: def('bshares', PLACEMENT_ENABLED ? 'bShares' : '', FEED_COLORS.bdns),
  // Drawings without an app of their own here: the entry that uses one gives its name and colour (api.ts glyphIconUrl).
  shopfront: def('shopfront', '', undefined),
  ticket: def('ticket', '', undefined),
  pen: def('pen', '', undefined),
  branch: def('branch', '', undefined),
  page: def('page', '', undefined),
  megaphone: def('megaphone', '', undefined),
  chip: def('chip', '', undefined),
  record: def('record', '', undefined),
  bubbles: def('bubbles', '', undefined),
};

/** Other names for the same bApp (feed ids, shelf ids) → glyph slug. */
const ALIASES: Record<string, GlyphSlug> = {
  bgame: 'bgames',
  writer: 'bwriter',
  bidentity: 'bid',
  shares: 'bshares',
  bitcoincode: 'bcode',
};

export const hasGlyph = (slug: string): slug is GlyphSlug => Object.hasOwn(GLYPHS, slug);

/** The registered icon for a slug or alias, or null (use the fallback). */
export const bappIconDef = (slug: string): BappIconDef | null => {
  const s = slug.toLowerCase();
  const key = hasGlyph(s) ? s : ALIASES[s];
  return key ? BAPP_ICONS[key] : null;
};

/** The first letter after a leading b / $ ("bRadio" → "R", "$402" → "4"), upper-cased. */
export const initialOf = (label: string) => (label.replace(/^\$|^b(?=[A-Z0-9])/, '')[0] ?? '?').toUpperCase();

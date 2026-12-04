import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolveBappLink } from '../bappFrame/bappLink';
import {
  BITSIGN_IMPORT_ROUTE,
  DOCUMENTS_LABEL,
  DOCUMENTS_ROUTE,
  OLD_AGREEMENTS_ROUTE,
  OLDER_AGREEMENTS_LABEL,
  OLDER_AGREEMENTS_ROUTE,
  documentsRoute,
  isDocumentsTab,
  olderAgreementsLabel,
  showOlderAgreements,
} from './documents';

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

/** What /m/bapp/:slug (BappLinkPage) frames for an in-wallet route. */
const framed = (route: string) => {
  const u = new URL(route, 'https://wallet.invalid');
  const slug = u.pathname.replace(/^\/m\/bapp\//, '');
  return resolveBappLink(slug, u.searchParams.get('to'));
};

describe('bMail › Documents', () => {
  test('the box is called Documents; the old page is Older agreements', () => {
    expect(DOCUMENTS_LABEL).toBe('Documents');
    expect(OLDER_AGREEMENTS_LABEL).toBe('Older agreements');
  });

  test('Documents opens the bChatX vault inside the wallet frame', () => {
    expect(DOCUMENTS_ROUTE).toBe('/m/bapp/bchatx?to=%2Fcontracts%2Fmine');
    expect(framed(DOCUMENTS_ROUTE)).toEqual({
      name: 'bChatX',
      origin: 'https://www.bchatx.com',
      url: 'https://www.bchatx.com/contracts/mine',
    });
  });

  test('a bad vault path falls back to the vault, never another site', () => {
    expect(documentsRoute('//evil.example/x')).toBe(DOCUMENTS_ROUTE);
    expect(documentsRoute('https://evil.example')).toBe(DOCUMENTS_ROUTE);
    expect(framed(documentsRoute('/contracts/abc'))?.url).toBe('https://www.bchatx.com/contracts/abc');
  });

  test('?tab=documents and the old ?tab=agreements both mean Documents', () => {
    expect(isDocumentsTab('documents')).toBe(true);
    expect(isDocumentsTab('agreements')).toBe(true);
    expect(isDocumentsTab('inbox')).toBe(false);
    expect(isDocumentsTab(null)).toBe(false);
  });

  test('Older agreements shows only to someone with agreements or offers', () => {
    expect(showOlderAgreements(0, false)).toBe(false);
    expect(showOlderAgreements(1, false)).toBe(true);
    expect(showOlderAgreements(0, true)).toBe(true);
    expect(olderAgreementsLabel(0)).toBe('Older agreements');
    expect(olderAgreementsLabel(2)).toBe('Older agreements (2 to sign)');
    expect(olderAgreementsLabel(250)).toBe('Older agreements (99+ to sign)');
  });

  test('routes: old links go to Documents, the old page lives on at a new path', () => {
    expect(OLD_AGREEMENTS_ROUTE).toBe('/m/bmail/agreements');
    expect(OLDER_AGREEMENTS_ROUTE).toBe('/m/bmail/older-agreements');
    expect(BITSIGN_IMPORT_ROUTE).toBe('/m/bmail/older-agreements/bit-sign');
    const r = src('../tabs/MobileRoutes.tsx');
    expect(r).toContain('<Route path="bmail/older-agreements" element={<AgreementsPage />} />');
    expect(r).toContain('<Route path="bmail/older-agreements/bit-sign" element={<BitSignImportPage />} />');
    expect(r).toContain('<Route path="bmail/agreements" element={<Navigate to={DOCUMENTS_ROUTE} replace />} />');
    expect(r).toMatch(
      /path="bmail\/agreements\/bit-sign" element=\{<Navigate to=\{BITSIGN_IMPORT_ROUTE\} replace \/>\}/,
    );
    expect(r).toContain('<Route path="bureau" element={<Navigate to={DOCUMENTS_ROUTE} replace />} />');
    expect(r).toContain('<Route path="bapp/:slug" element={<BappLinkPage />} />');
    expect(src('./BMailPage.tsx')).toContain('isDocumentsTab(want)) return <Navigate to={DOCUMENTS_ROUTE} replace />');
    expect(src('../wide/WideShell.tsx')).toMatch(
      /documents: DOCUMENTS_ROUTE, agreements: DOCUMENTS_ROUTE, bureau: DOCUMENTS_ROUTE/,
    );
  });

  test('bMail shows the Documents box and the Older agreements link, bWalletX only (lazy, behind BUREAU_ENABLED)', () => {
    const s = src('./BMailScreen.tsx');
    expect(s).toContain("const DocumentsBox = BUREAU_ENABLED ? lazy(() => import('./DocumentsBox')) : null;");
    expect(s).toContain(
      "const OlderAgreementsLink = BUREAU_ENABLED ? lazy(() => import('../bureau/OlderAgreementsLink')) : null;",
    );
    expect(s).not.toMatch(/AgreementsBox/);
    const box = src('./DocumentsBox.tsx');
    expect(box).toContain('navigate(DOCUMENTS_ROUTE)');
    expect(box).toContain('{DOCUMENTS_LABEL}');
    const link = src('../bureau/OlderAgreementsLink.tsx');
    expect(link).toContain('if (!showOlderAgreements(b.items.length, offers.visible)) return null;');
    expect(link).toContain('navigate(OLDER_AGREEMENTS_ROUTE)');
  });

  test('no screen still sends people to bMail › Agreements', () => {
    for (const f of [
      '../bureau/AgreementsPage.tsx',
      '../bureau/BitSignImportPage.tsx',
      '../offer/OffersPage.tsx',
      '../offer/useOffers.ts',
      '../tabs/SettingsHub.tsx',
      './BMailScreen.tsx',
    ]) {
      const s = src(f);
      expect(s).not.toContain("'/m/bmail/agreements");
      expect(s).not.toContain('bMail › Agreements');
    }
    expect(src('../bureau/AgreementsPage.tsx')).toContain('<h1 className="ag-title">Older agreements</h1>');
    const push = readFileSync(new URL('../../../site/lib/offerReceipts.js', import.meta.url), 'utf8');
    expect(push).toContain("url: '/m/bmail/offers'");
    expect(push).not.toContain('bMail › Agreements');
  });
});

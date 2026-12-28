// In-memory versions of the paymail store's name writes, with the production semantics (b-Aware #F-237):
//  - insertAlias: a plain INSERT; the alias is the primary key, so a taken name resolves null (never a merge);
//  - updateOwnAlias: PATCH ... alias=eq.X & identity_key=eq.K (0 rows → null); identity_key is never patched;
//  - renameAlias(from, to, key): 'ok' | 'taken' (to exists) | 'gone' (from is not key's); payments follow;
//  - holdForward(row): insert-if-absent (ignore-duplicates), true only when this call created it;
//  - repointOwnForward(from, key, to, { expiresAt, onlyIfTo }): only key's own forward (and only while → onlyIfTo);
//  - deleteOwnForward(from, key, { to, expiresAt }): only key's own forward (and only while it has exactly those);
//  - deleteForeignForwards(from, key): only OTHER keys' forwards from the name;
//  - deleteNames(key, { alias, agreed }): one name or all of them with key's payments, or nothing, as
//    migrations/20261228_paymail_delete_waiting.sql decides it (deletePaymailSql.test.js runs the real thing);
//  - listHeld / updateHeld: 'pending' payments with a txid.
// `aliases` is the fake's Map; `pays` (optional) its payments Map; `forwards` (optional) a Map or a getter.
const isHeld = (p) => p.status === 'pending' && !!p.txid;

export const aliasWrites = (aliases, { pays, forwards } = {}) => ({
  insertAlias: async (r) => {
    if (aliases.has(r.alias)) return null;
    const row = { ...r };
    aliases.set(r.alias, row);
    return row;
  },
  updateOwnAlias: async (alias, key, patch) => {
    const r = aliases.get(alias);
    if (!r || r.identity_key !== key) return null;
    const { ord_address, display_name, avatar } = patch || {};
    Object.assign(r, { ord_address, display_name, avatar });
    return r;
  },
  renameAlias: async (from, to, key) => {
    if (!key) throw new Error('renameAlias needs the owner key');
    const r = aliases.get(from);
    if (!r || r.identity_key !== key) return 'gone';
    if (aliases.has(to)) return 'taken';
    aliases.delete(from);
    aliases.set(to, { ...r, alias: to });
    if (pays) for (const p of pays.values()) if (p.alias === from) p.alias = to;
    return 'ok';
  },
  holdForward: async function (r) {
    const m = forwards || this.forwards;
    if (m.has(r.from_alias)) return false;
    m.set(r.from_alias, { ...r });
    return true;
  },
  repointOwnForward: async function (from, key, to, { expiresAt, onlyIfTo } = {}) {
    const fw = (forwards || this.forwards).get(from);
    if (!fw || fw.identity_key !== key || (onlyIfTo && fw.to_alias !== onlyIfTo)) return false;
    fw.to_alias = to;
    if (expiresAt) fw.expires_at = expiresAt;
    return true;
  },
  deleteOwnForward: async function (from, key, { to, expiresAt } = {}) {
    const m = forwards || this.forwards;
    const fw = m.get(from);
    if (fw && fw.identity_key === key && (!to || fw.to_alias === to) && (!expiresAt || fw.expires_at === expiresAt))
      m.delete(from);
  },
  deleteForeignForwards: async function (from, key) {
    const m = forwards || this.forwards;
    const fw = m.get(from);
    if (fw && fw.identity_key !== key) m.delete(from);
  },
  deleteNames: async (key, { alias, agreed } = {}) => {
    if (!key) throw new Error('deleteNames needs the owner key');
    const names = [...aliases.values()].filter((r) => r.identity_key === key && (!alias || r.alias === alias));
    if (alias && !names.length) return { deleted: false, reason: 'gone' };
    const within = (iso, minutes) => !!iso && Date.now() - Date.parse(iso) < minutes * 60_000;
    const longMissing = (p) =>
      p.missing_txid === p.txid &&
      !!p.missing_since &&
      !within(p.missing_since, 1440) &&
      within(p.missing_checked_at, 5);
    const all = pays ? [...pays.entries()] : [];
    const mine = all.filter(([, p]) => p.identity_key === key && (!alias || p.alias === alias));
    const due = mine.map(([, p]) => p).filter((p) => p.status === 'received' || (isHeld(p) && !longMissing(p)));
    const counts = {
      waiting: due.length,
      unconfirmed: due.filter(isHeld).length,
      satoshis: due.reduce((n, p) => n + (p.satoshis || 0), 0),
      arriving: mine.filter(([, p]) => p.status === 'pending' && !p.txid && within(p.created_at, 15)).length,
    };
    const references = due.map((p) => p.reference).sort();
    const arriving_references = mine
      .map(([, p]) => p)
      .filter((p) => p.status === 'pending' && !p.txid && within(p.created_at, 15))
      .map((p) => p.reference)
      .sort();
    const ok = { satoshis: 0, references: [], arriving: [], ...agreed };
    if (
      counts.satoshis > ok.satoshis ||
      !references.every((r) => ok.references.includes(r)) ||
      !arriving_references.every((r) => ok.arriving.includes(r) || ok.references.includes(r))
    ) {
      if ((counts.unconfirmed || counts.arriving) && !names.some((r) => within(r.closing_at, 30)))
        for (const r of names) r.closing_at = new Date().toISOString();
      return { deleted: false, reason: 'waiting', ...counts, references, arriving_references };
    }
    const named = new Set(names.map((r) => r.alias));
    if (all.some(([, p]) => named.has(p.alias) && p.identity_key !== key)) return { deleted: false, reason: 'blocked' };
    for (const [ref] of mine) pays.delete(ref);
    for (const a of named) aliases.delete(a);
    return { deleted: true, aliases: named.size, payments: mine.length, ...counts };
  },
  ...(pays && {
    listHeld: async (key, alias) =>
      [...pays.values()].filter((p) => p.identity_key === key && (!alias || p.alias === alias) && isHeld(p)),
    updateHeld: async (ref, txid, patch) => {
      const p = pays.get(ref);
      if (!p || !isHeld(p) || p.txid !== txid) return false;
      Object.assign(p, patch);
      return true;
    },
  }),
});

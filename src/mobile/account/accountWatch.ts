/**
 * Is the account this page was opened with still the wallet's account? The Chrome extension can have several wallet
 * pages open (a tab, the side panel) over one background wallet. A switch made in one of them changes the wallet under
 * all the others, which still hold the first account's balances, lists and half-made payments. Those pages are covered
 * by a card until the person reloads them (AccountChangedCard.tsx).
 *
 * Every page writes the selected account through its own storage service, so a page knows its own switches
 * (`knowOwnSwitches`) and never shows the card for them. The phone apps, the web wallet and the Mac app have one page
 * at a time, so nothing starts the watch there.
 */
type StorageChange = { newValue?: unknown; oldValue?: unknown };
type Events = {
  addListener: (f: (changes: Record<string, StorageChange>, area: string) => void) => void;
  removeListener: (f: (changes: Record<string, StorageChange>, area: string) => void) => void;
};

export const createAccountWatch = () => {
  /** The account this page is about. Undefined until the page has one. */
  let mine: string | undefined;
  let locked = true;
  /** Once another account has been selected behind this page, it stays covered, even if the first one comes back: what
   * its screens read in between was the other account's. */
  let covered: string | undefined;
  let changes = 0;
  const subs = new Set<() => void>();
  const set = (id: string | undefined) => {
    if (covered === id) return;
    covered = id;
    for (const f of subs) f();
  };

  const selected = (id: string | undefined) => {
    if (!id) return; // the wallet is being removed or set up: as before
    if (covered) return set(id);
    if (id === mine) return;
    // Nothing of an account is on this page yet (no wallet, or the lock screen): it is about the new one from here.
    if (!mine || locked) mine = id;
    else set(id);
  };

  return {
    /** Listens for the selection changing, whoever changes it. Returns stop. */
    watch: (events: Events) => {
      const on = (c: Record<string, StorageChange>, area: string) => {
        if (area !== 'local' || !('selectedAccount' in c) || c.selectedAccount.newValue === c.selectedAccount.oldValue)
          return;
        changes++;
        selected(c.selectedAccount.newValue as string | undefined);
      };
      events.addListener(on);
      return () => events.removeListener(on);
    },
    /** The page's storage was read: this is its account, unless a change has been heard already. */
    started: (id: string | undefined) => {
      if (!mine) mine = id;
    },
    /** Locked, every wallet screen is gone; unlocking builds them for whichever account is selected then. */
    setLocked: (on: boolean) => {
      locked = on;
      if (on && covered) {
        mine = covered;
        set(undefined);
      }
    },
    /** Wraps a storage service's `update`, which every switch, new wallet and restore goes through. */
    knowOwnSwitches: <T extends { update: (obj: never) => Promise<void> }>(service: T): T => {
      const real = service.update as (obj: unknown) => Promise<void>;
      service.update = (async (obj: { selectedAccount?: string }) => {
        const to = obj?.selectedAccount;
        if (!to) return real(obj);
        const before = mine;
        mine = to; // before the write: its event can arrive before the write returns
        try {
          return await real(obj);
        } catch (e) {
          if (mine === to) mine = before;
          throw e;
        }
      }) as unknown as T['update'];
      return service;
    },
    /** Counts every change of the selection, so a load can tell there was one, even there and back. */
    changes: () => changes,
    /** The account now selected, when this page is about another one. */
    covered: () => covered,
    subscribe: (f: () => void) => {
      subs.add(f);
      return () => void subs.delete(f);
    },
  };
};

export const accountWatch = createAccountWatch();

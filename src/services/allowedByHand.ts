/**
 * Which permissions for a person's document keys the person gave themselves, after the warning page or by ticking the
 * line on a card (outsiderWarning.ts). Kept apart from the permission: a permission's own words come from the site, so
 * they say nothing about how it was given.
 *
 * On this device, per account, by the permission's whole key and the moment it was kept, so a later permission with the
 * same key is not taken for it. Written only by the guard. If it can't be read, nothing in it is known: `load` throws,
 * and the caller says no.
 */
import { inTurn } from './inTurn';

export type HandArea = {
  get(k: string): Promise<Record<string, unknown>>;
  set(i: Record<string, unknown>): Promise<void>;
};
type Saved = { kept: Record<string, number>; told: Record<string, number> };

export const HAND_KEY = (account: string) => `bwx-allowed-by-hand-v1:${account}`;

const numbers = (v: unknown): Record<string, number> => {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('allowedByHand: unreadable');
  return Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number'));
};

export class AllowedByHand {
  private at: string;

  constructor(
    account: string,
    private area: () => HandArea,
  ) {
    this.at = HAND_KEY(account);
  }

  private async read(): Promise<Saved> {
    const v = (await this.area().get(this.at))?.[this.at];
    if (v === undefined) return { kept: {}, told: {} };
    if (!v || typeof v !== 'object') throw new Error('allowedByHand: unreadable');
    return { kept: numbers((v as Saved).kept), told: numbers((v as Saved).told) };
  }

  /** One change at a time, whoever makes it: a lost entry here would be a lost, or a wrong, permission. */
  private change(f: (s: Saved) => boolean): Promise<void> {
    return inTurn(this.at, async () => {
      const s = await this.read();
      if (f(s)) await this.area().set({ [this.at]: s });
    });
  }

  /** Permission key → when it was kept. Throws when it can't be read. */
  async load(): Promise<Record<string, number>> {
    return inTurn(this.at, async () => (await this.read()).kept);
  }
  keep(keys: string[], at: number): Promise<void> {
    return this.change(({ kept }) => {
      for (const k of keys) kept[k] = at;
      return true;
    });
  }
  /** The permissions ended. */
  drop(gone: (key: string) => boolean): Promise<void> {
    return this.change(({ kept }) => {
      const out = Object.keys(kept).filter(gone);
      for (const k of out) delete kept[k];
      return out.length > 0;
    });
  }
  /** Has this pairing's first document been mentioned? Throws when it can't be read. */
  told(originator: string): Promise<boolean> {
    return inTurn(this.at, async () => (await this.read()).told[originator] !== undefined);
  }
  tell(originator: string, now: number): Promise<void> {
    return this.change(({ told }) => {
      told[originator] ??= now;
      return true;
    });
  }
}

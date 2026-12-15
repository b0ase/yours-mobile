/** b-Aware 898: Revoke All spends the site's on-chain permission tokens too, not only the IndexedDB grants. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { revokeOnChainGrantsFor, upstreamPermissionMethods } from './onChainGrants';

type T = { txid: string; outputIndex: number };
const chain: Record<string, T[]> = {
  protocol: [{ txid: 'a', outputIndex: 0 }],
  basket: [{ txid: 'b', outputIndex: 0 }],
  certificate: [],
  spending: [{ txid: 'a', outputIndex: 0 }],
};

class Upstream {
  revoked: T[] = [];
  asked: string[] = [];
  cleared = 0;
  async listProtocolPermissions(a: { originator: string }) {
    this.asked.push(a.originator);
    return chain.protocol;
  }
  async listBasketAccess() {
    return chain.basket;
  }
  async listCertificateAccess() {
    return chain.certificate;
  }
  async listSpendingAuthorizations() {
    return chain.spending;
  }
  async revokePermissions(t: T[]) {
    this.revoked.push(...t);
  }
}
// The local manager: listing and revoking see IndexedDB only.
class Local extends Upstream {
  override async listProtocolPermissions() {
    return [];
  }
  override async listBasketAccess() {
    return [];
  }
  override async listCertificateAccess() {
    return [];
  }
  override async listSpendingAuthorizations() {
    return [];
  }
  clearPermissionCache() {
    this.cleared++;
  }
}

describe('revokeOnChainGrantsFor', () => {
  test("finds the upstream methods past the local overrides, and spends each of the site's tokens once", async () => {
    const m = new Local();
    expect(upstreamPermissionMethods(m)).toBe(Upstream.prototype as never);
    expect(await revokeOnChainGrantsFor(m, 'https://evil.example')).toBe(2);
    expect(m.revoked.map((t) => t.txid).sort()).toEqual(['a', 'b']);
    expect(m.asked).toEqual(['https://evil.example']);
    expect(m.cleared).toBe(1);
  });

  test('instance methods patched by wrappers do not hide the upstream ones', async () => {
    const m = new Local() as Local & { listProtocolPermissions: () => Promise<T[]> };
    m.listProtocolPermissions = async () => [];
    expect(await revokeOnChainGrantsFor(m, 'x')).toBe(2);
  });

  test('a manager with no upstream listing throws, so Revoke All reports the step as failed', async () => {
    class Plain {
      async listProtocolPermissions() {
        return [];
      }
    }
    expect(upstreamPermissionMethods(new Plain())).toBeNull();
    await expect(revokeOnChainGrantsFor(new Plain(), 'x')).rejects.toThrow('unavailable');
  });
});

test('Revoke All (and so Forget site and Block) runs the on-chain step', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  const s = bg.slice(bg.indexOf('const processPermissionsRevokeAll'), bg.indexOf('// PERMISSION RESPONSE HANDLER'));
  expect(s).toContain("['on-chain grants', () => revokeOnChainGrantsFor(wpm, message.originator)]");
});

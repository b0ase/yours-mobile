// The accounts the $SCAMMERS Royalty Token grant tool opens for (royaltyGrant.ts, RoyaltyGrantsPage.tsx). Tiny on
// purpose: LockScreen imports it to show the entry row, without pulling the grant code into its chunk.

/** bcorp@bwalletx.com: bCorp's company key (RB, 4 Dec 2026). Signs grant cards and co-signs returns. Never sends. */
export const BCORP_IDENTITY_KEY = '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880';
/** $boase (boase@bwalletx.com, PKI binding seq 1): the named successor to bCorp's key, on its own device and seed. */
export const BOASE_IDENTITY_KEY = '0266c15007dfb8c02f90b41abe671d207db317ab3974c1dc012705afc857917c83';
/** scammers@bwalletx.com (PKI binding seq 1): holds the $SCAMMERS to grant. Sends grants; never a lock signer. */
export const SCAMMERS_IDENTITY_KEY = '02125821b5e1164add4522dab395ddc895bc2242f0326139c8826acefa93546446';

/** The identities a grant is checked against. Always GRANT_KEYS in the app; tests pass throwaway keys. */
export type GrantKeys = { company: string; successor: string; sender: string };
export const GRANT_KEYS: GrantKeys = {
  company: BCORP_IDENTITY_KEY,
  successor: BOASE_IDENTITY_KEY,
  sender: SCAMMERS_IDENTITY_KEY,
};

/** Who the open account is, for this tool: bcorp@ (company keys), scammers@ (grants), or neither. */
export const grantDeskRole = (
  identityKey: string | undefined | null,
  keys: GrantKeys = GRANT_KEYS,
): 'bcorp' | 'scammers' | null =>
  identityKey?.toLowerCase() === keys.company
    ? 'bcorp'
    : identityKey?.toLowerCase() === keys.sender
      ? 'scammers'
      : null;

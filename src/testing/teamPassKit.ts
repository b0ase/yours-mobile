/** What the two team-pass tests with a whole wallet share (teamPassBackground.child.ts, teamPassPhone.child.ts). Load it
 * only after fetch is stubbed: @bsv/sdk keeps the fetch it finds when it is first loaded. */
import { ProtoWallet, Random, Utils } from '@bsv/sdk';
import { approvalKindForSheet } from '../services/approvalKind';
import { buildSheetModel, sheetAnswer, sheetHash, sheetView, type BundleRequest } from '../services/permissionBundle';
import {
  KEEPS_NOTHING,
  TEAM_PASS_PROTOCOL,
  teamKeyID,
  teamWords,
  type TeamPass,
  type TeamPassEnd,
  type TeamWords,
} from '../services/teamPass';
import { ACCOUNT_DATA_VERSION, CHROME_STORAGE_OBJECT_VERSION } from '../utils/constants';
import { encrypt } from '../utils/crypto';
import { getKeys } from '../utils/keys';

/** An open wallet with 12 new words, as chrome.storage holds one. */
export const throwawayWallet = async () => {
  const keys = getKeys();
  const passKey = Utils.toHex(Random(32));
  const { identityAddress, ordAddress, walletAddress: bsvAddress } = keys;
  const local = {
    version: CHROME_STORAGE_OBJECT_VERSION,
    deviceId: 'test-device',
    selectedAccount: identityAddress,
    isLocked: false,
    lastActiveTime: Date.now(),
    accounts: {
      [identityAddress]: {
        name: 'Test',
        icon: '',
        network: 'mainnet',
        encryptedKeys: await encrypt(JSON.stringify(keys), passKey),
        derivationTags: [],
        settings: {},
        addresses: { identityAddress, ordAddress, bsvAddress },
        balance: {},
        mneeBalance: {},
        pubKeys: { identityPubKey: keys.identityPubKey, ordPubKey: keys.ordPubKey, bsvPubKey: keys.walletPubKey },
        dataVersion: ACCOUNT_DATA_VERSION,
      },
    },
  };
  return { local, session: { passKey }, identityKey: keys.identityPubKey };
};

const hex = () => Utils.toHex(Random(32));
const TEAM = `t${'0'.repeat(31)}`;
export const pass = (origin: string, o: Partial<TeamPass> = {}): TeamPass => {
  const from = Date.now();
  const random = hex().slice(0, 32);
  const until = from + 3_600_000;
  return { kind: 'pass', origin, app: 'Example Editor', team: TEAM, browserKey: hex(), from, until, random, ...o };
};
export const end = (origin: string): TeamPassEnd => ({
  kind: 'end',
  origin,
  team: TEAM,
  browserKey: hex(),
  before: null,
  keep: KEEPS_NOTHING,
  at: Date.now(),
  random: hex().slice(0, 32),
});
export const argsFor = (t: TeamWords) => ({
  protocolID: [...TEAM_PASS_PROTOCOL],
  keyID: teamKeyID(t),
  counterparty: 'anyone',
  data: Utils.toArray(teamWords(t), 'utf8'),
});
/** Anybody can check it, knowing the person's identity key. */
export const checksOut = async (t: TeamWords, identityKey: string, signature?: number[]) =>
  !!signature &&
  (await new ProtoWallet('anyone').verifySignature({ ...argsFor(t), counterparty: identityKey, signature } as never))
    .valid;

/** As BundleSheet.tsx answers: the decisions of the sheet the person sees, bound to its lines. */
export const answerTo = (bundleID: string, items: BundleRequest[], choice: 'allow' | 'notNow' | 'block') => {
  const model = buildSheetModel({ originator: items[0].originator, items });
  const view = sheetView(model, false, undefined, approvalKindForSheet(model));
  return {
    action: 'BUNDLE_PERMISSION_RESPONSE',
    bundleID,
    decisions: sheetAnswer(model, choice === 'allow' ? 'allow' : 'notNow', {}, true, view).decisions,
    seenHash: sheetHash(items),
    seenIDs: items.map((i) => i.requestID),
    approved: choice === 'allow',
    ...(choice === 'block' ? { block: true } : {}),
  };
};

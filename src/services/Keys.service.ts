import { NetWork } from './types/provider.types';
import {
  DEFAULT_RELAYX_ORD_PATH,
  DEFAULT_TWETCH_WALLET_PATH,
  DEFAULT_ACCOUNT,
  MAINNET_ADDRESS_PREFIX,
  SWEEP_PATH,
  CHROME_STORAGE_OBJECT_VERSION,
  ACCOUNT_DATA_VERSION,
} from '../utils/constants';
import { decrypt, encrypt, generateWalletSalt } from '../utils/crypto';
import { derivePassKey } from './passKey';
import { generateKeysFromTag, getKeys, getKeysFromWifs, Keys } from '../utils/keys';
import { ChromeStorageService } from './ChromeStorage.service';
import { ChromeStorageObject } from './types/chromeStorage.types';
import { SupportedWalletImports, WifKeys } from './types/keys.types';
import { P2PKH, PrivateKey, SatoshisPerKilobyte, Transaction, Utils } from '@bsv/sdk';
import { OneSatServices } from '@1sat/wallet-browser';
import { AccountExistsError, WalletHereError } from './accountErrors';
import { stateOf } from '../mobile/accountSync/state';
import { forgetSiteGrants } from './accountPermissionStore';
import { withStoredKeys } from '../utils/keyLock';
import { settleReaddedAccount } from '../mobile/agents/forgetAccount';
import { isRunJig, JIG_DUST } from '../sweep/runGuard';

/** Called with what is about to be stored, when nothing can refuse it any more. If it throws, nothing is stored. */
type WillStore = (next: {
  account: string;
  identityKey: string;
  salt: string;
  encryptedKeys: string;
}) => void | Promise<void>;

export class KeysService {
  bsvAddress: string;
  ordAddress: string;
  identityAddress: string;
  bsvPubKey: string;
  ordPubKey: string;
  identityPubKey: string;
  constructor(private readonly chromeStorageService: ChromeStorageService) {
    this.bsvAddress = '';
    this.ordAddress = '';
    this.identityAddress = '';
    this.bsvPubKey = '';
    this.ordPubKey = '';
    this.identityPubKey = '';
  }

  private storeEncryptedKeys = (
    passKey: string,
    salt: string,
    keys: Keys,
    encryptedKeys: string,
    /** Create wallet: there is to be no account yet. Asked of storage, under the lock every new account is written with. */
    mustBeFirst = false,
    willStore?: WillStore,
  ) => withStoredKeys(() => this.writeEncryptedKeys(passKey, salt, keys, encryptedKeys, mustBeFirst, willStore));

  private writeEncryptedKeys = async (
    passKey: string,
    salt: string,
    keys: Keys,
    encryptedKeys: string,
    mustBeFirst: boolean,
    willStore?: WillStore,
  ) => {
    const currentChromeObj = await this.chromeStorageService.getAndSetStorage();
    if (mustBeFirst && this.chromeStorageService.getAllAccounts().length) throw new WalletHereError();
    // The password can have been changed in another window since it was typed here: these keys would be sealed for the
    // old one, and writing its salt back would lock every other account out.
    if (currentChromeObj?.salt && currentChromeObj.salt !== salt && this.chromeStorageService.getAllAccounts().length)
      throw new Error('Your password changed in another window. Nothing was added: try again with the new one.');
    // Before its keys are here: old agent, pot and pairing records for this account must not start running again.
    const removed = !!stateOf(currentChromeObj?.accountSync).removed[keys.identityAddress];
    settleReaddedAccount(keys.identityAddress, removed);
    // And what it allowed websites to do before the user took it off this device.
    if (removed) await forgetSiteGrants(keys.identityAddress);
    const totalAccounts = this.chromeStorageService.getAllAccounts().length;
    const accountNumber = currentChromeObj?.accountNumber ? currentChromeObj.accountNumber + 1 : totalAccounts + 1;
    await this.chromeStorageService.update({
      selectedAccount: keys.identityAddress,
      salt,
      version: CHROME_STORAGE_OBJECT_VERSION,
      showWelcome: false,
      deviceId: crypto.randomUUID(),
      accountNumber,
      // A new or restored wallet starts unlocked and active. Without lastActiveTime, isSessionExpired treated the
      // session as expired even with auto-lock Never (the default): the inactivity alarm and the worker's startup
      // locked the wallet within a minute of Create (bChatX fresh-install E2E, 30 Oct 2026).
      isLocked: false,
      lastActiveTime: Date.now(),
    });
    // passKey goes to session storage (memory-only, not written to disk)
    await this.chromeStorageService.setPassKey(passKey);
    await willStore?.({ account: keys.identityAddress, identityKey: keys.identityPubKey, salt, encryptedKeys });
    const key: keyof ChromeStorageObject = 'accounts';
    const update: Partial<ChromeStorageObject['accounts']> = {
      [keys.identityAddress]: {
        ...DEFAULT_ACCOUNT,
        network: NetWork.Mainnet,
        name: `Account ${accountNumber}`,
        addresses: {
          bsvAddress: keys.walletAddress,
          identityAddress: keys.identityAddress,
          ordAddress: keys.ordAddress,
        },
        pubKeys: {
          bsvPubKey: keys.walletPubKey,
          ordPubKey: keys.ordPubKey,
          identityPubKey: keys.identityPubKey,
        },
        encryptedKeys,
        // Nothing to migrate in a brand-new account's storage.
        dataVersion: ACCOUNT_DATA_VERSION,
      },
    };
    await this.chromeStorageService.updateNested(key, update);
  };

  private getPassKeyAndSalt = async (password: string, isNewWallet: boolean) => {
    let salt: string | undefined;
    let passKey: string | undefined;

    if (!isNewWallet) {
      const isVerified = await this.verifyPassword(password);
      if (!isVerified) throw new Error('Unauthorized!');
      const { salt: existingSalt } = this.chromeStorageService.getCurrentAccountObject();
      salt = existingSalt;
      // verifyPassword stores passKey in session storage on success
      passKey = await this.chromeStorageService.getPassKey();
      if (!salt || !passKey) throw new Error('Credentials not found');
    } else {
      const acctObj = this.chromeStorageService.getCurrentAccountObject();
      salt = acctObj?.salt || generateWalletSalt();
      // A brand-new wallet can't have USB security on; if storage says it is,
      // refuse rather than write an account under a password-only key.
      passKey = await derivePassKey(password, salt, this.chromeStorageService.getUsbSecurity());
    }

    if (!salt) throw new Error('Salt not found');
    if (!passKey) throw new Error('Passkey not found');
    return { passKey, salt };
  };

  generateSeedAndStoreEncrypted = async (
    password: string,
    isNewWallet: boolean,
    mnemonic?: string,
    walletDerivation: string | null = null,
    ordDerivation: string | null = null,
    identityDerivation: string | null = null,
    importWallet?: SupportedWalletImports,
    willStore?: WillStore,
  ) => {
    const { passKey, salt } = await this.getPassKeyAndSalt(password, isNewWallet);
    switch (importWallet) {
      case 'relayx':
        ordDerivation = DEFAULT_RELAYX_ORD_PATH;
        break;
      case 'twetch':
        walletDerivation = DEFAULT_TWETCH_WALLET_PATH;
        break;
    }

    const keys = getKeys(mnemonic, walletDerivation, ordDerivation, identityDerivation);
    // Adding to an existing wallet must not silently overwrite an account it already has.
    if (
      !isNewWallet &&
      this.chromeStorageService.getAllAccounts().some((a) => a?.addresses?.identityAddress === keys.identityAddress)
    ) {
      throw new AccountExistsError();
    }
    if (mnemonic) {
      this.sweepLegacy(keys);
    }
    const encryptedKeys = await encrypt(JSON.stringify(keys), passKey);
    // New words for a new wallet, never beside one that is here: two would have words of their own, and a password each.
    await this.storeEncryptedKeys(passKey, salt, keys, encryptedKeys, isNewWallet && !mnemonic, willStore);
    return keys;
  };

  /**
   * Sweep any BSV sitting at the old default derivation path (SWEEP_PATH)
   * into the current wallet address. This unifies imported mnemonics into
   * the shape Yours wallet expects before the user-facing SweepMigration runs.
   *
   * Fire-and-forget — failures are logged but don't block onboarding.
   */
  private sweepLegacy = async (keys: Keys) => {
    try {
      const sweepWallet = generateKeysFromTag(keys.mnemonic, SWEEP_PATH);
      const services = new OneSatServices('main');

      // Trigger the indexer to process this address before querying
      for await (const event of services.owner.getTxos(sweepWallet.address, { refresh: true, limit: 1 })) {
        if (event.type === 'done' || event.type === 'error') break;
      }

      const utxos =
        (await services.txo.search(`own:${sweepWallet.address}`, {
          unspent: true,
          sats: true,
          limit: 0,
        })) ?? [];
      if (utxos.length === 0) return;

      const tx = new Transaction();
      // Run NFTs are never swept as sats: that destroys them (sweep/runGuard.ts). Jig-sized outputs (1, 273, 546
      // sats) are skipped outright here; the purse holds BSV, not collectibles.
      const spendable = utxos.filter((u) => !isRunJig(u) && !JIG_DUST.has(u.satoshis ?? 0));
      tx.addOutput({ lockingScript: new P2PKH().lock(keys.walletAddress), change: true });

      for (const u of spendable) {
        const [txid, voutStr] = u.outpoint.split(/[._]/);
        const rawTx = await services.beef.getRawTx(txid);
        if (!rawTx.length) continue;
        const sourceTransaction = Transaction.fromBinary([...rawTx]);
        tx.addInput({
          sourceTransaction,
          sourceOutputIndex: parseInt(voutStr),
          sequence: 0xffffffff,
          unlockingScriptTemplate: new P2PKH().unlock(sweepWallet.privKey),
        });
      }

      if (tx.inputs.length === 0) return;

      await tx.fee(new SatoshisPerKilobyte(this.chromeStorageService.getCustomFeeRate()));
      await tx.sign();
      await services.submitToStack(tx.toBinary());
      console.log('Legacy sweep:', tx.id('hex'));
    } catch (error) {
      console.error('sweepLegacy failed:', error);
    }
  };

  generateKeysFromWifAndStoreEncrypted = async (password: string, wifs: WifKeys, isNewWallet: boolean) => {
    const { passKey, salt } = await this.getPassKeyAndSalt(password, isNewWallet);
    const keys = getKeysFromWifs(wifs);
    // As for a seed: an account already here is never overwritten by importing its key.
    if (
      !isNewWallet &&
      this.chromeStorageService.getAllAccounts().some((a) => a?.addresses?.identityAddress === keys.identityAddress)
    ) {
      throw new AccountExistsError();
    }
    const encryptedKeys = await encrypt(JSON.stringify(keys), passKey);
    await this.storeEncryptedKeys(passKey, salt, keys as Keys, encryptedKeys);
    return keys;
  };

  retrieveKeys = async (password?: string): Promise<Keys | Partial<Keys>> => {
    // Verify password before decrypting any key material
    if (password) {
      const isVerified = await this.verifyPassword(password);
      if (!isVerified) throw new Error('Unauthorized!');
    }

    const { account } = this.chromeStorageService.getCurrentAccountObject();
    if (!account) throw new Error('No account found!');
    const { encryptedKeys } = account;
    const passKey = await this.chromeStorageService.getPassKey();
    try {
      if (!encryptedKeys || !passKey) throw new Error('No keys found!');
      const d = await decrypt(encryptedKeys, passKey);
      const keys: Keys = JSON.parse(d);

      const walletAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.walletAddress).data as number[], [
        MAINNET_ADDRESS_PREFIX,
      ]);

      const ordAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.ordAddress).data as number[], [
        MAINNET_ADDRESS_PREFIX,
      ]);

      this.bsvAddress = walletAddr;
      this.ordAddress = ordAddr;
      this.bsvPubKey = keys.walletPubKey;
      this.ordPubKey = keys.ordPubKey;

      // identity address not available with wif or 1sat import
      if (keys.identityAddress) {
        const identityAddr = Utils.toBase58Check(Utils.fromBase58Check(keys.identityAddress).data as number[], [
          MAINNET_ADDRESS_PREFIX,
        ]);

        this.identityAddress = identityAddr;
        this.identityPubKey = keys.identityPubKey;
      }

      return Object.assign({}, keys, {
        ordAddress: ordAddr,
        walletAddress: walletAddr,
      });
    } catch (error) {
      console.error('Error in retrieveKeys:', error instanceof Error ? error.message : 'Unknown error');
      throw new Error('Failed to retrieve keys');
    }
  };

  retrievePrivateKeyMap = async (password?: string): Promise<Map<string, PrivateKey>> => {
    const keys = await this.retrieveKeys(password);
    const pkMap = new Map<string, PrivateKey>();
    if (keys.walletAddress && keys.walletWif) pkMap.set(keys.walletAddress, PrivateKey.fromWif(keys.walletWif));
    if (keys.ordAddress && keys.ordWif) pkMap.set(keys.ordAddress, PrivateKey.fromWif(keys.ordWif));
    if (keys.identityAddress && keys.identityWif) pkMap.set(keys.identityAddress, PrivateKey.fromWif(keys.identityWif));
    return pkMap;
  };

  verifyPassword = async (password: string): Promise<boolean> => {
    return this.chromeStorageService.verifyPassword(password);
  };
}

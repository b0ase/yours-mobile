/** Create wallet, and a wallet is here already (made in another window, or kept from an earlier press). */
export class WalletHereError extends Error {
  constructor() {
    super('A wallet already exists here. Nothing new was made.');
    this.name = 'WalletHereError';
  }
}

/** Add account › Restore of a phrase or key the wallet already holds (it used to overwrite the account silently). */
export class AccountExistsError extends Error {
  constructor() {
    super('Account already added');
    this.name = 'AccountExistsError';
  }
}

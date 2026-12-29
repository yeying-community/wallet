import { getStorage, setStorage, withStorageWrite } from '../storage/storage-base.js';
import { WalletStorageKeys, IdentityStorageKeys, SettingsStorageKeys } from '../storage/storage-keys.js';

const { ACCOUNTS, WALLETS, SELECTED_ACCOUNT_ID } = WalletStorageKeys;
const { IDENTITIES, SELECTED_IDENTITY } = IdentityStorageKeys;
const BASES = SettingsStorageKeys.CUSTODY_BASES;
const keys = [WALLETS, ACCOUNTS, SELECTED_ACCOUNT_ID, IDENTITIES, SELECTED_IDENTITY, BASES];
const incomplete = '本地钱包资料不完整，操作已停止。';

function map(data, key) {
  const value = data[key] === undefined ? {} : data[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(incomplete);
  return structuredClone(value);
}

function checkWallets({ wallets, accounts, identities, selectedIdentity }) {
  const indices = new Map();
  const highestIndexByWallet = new Map();
  for (const [id, account] of Object.entries(accounts)) {
    if (account?.id !== id || !Object.hasOwn(wallets, account.walletId) ||
        !account.address || !account.encryptedPrivateKey || !Number.isSafeInteger(account.index) ||
        account.index < 0 || account.index >= 0x80000000) throw new Error(incomplete);
    const seen = indices.get(account.walletId) || new Set();
    if (seen.has(account.index)) throw new Error(incomplete);
    seen.add(account.index);
    indices.set(account.walletId, seen);
    highestIndexByWallet.set(account.walletId, Math.max(highestIndexByWallet.get(account.walletId) ?? -1, account.index));
  }
  for (const [id, wallet] of Object.entries(wallets)) {
    const count = indices.get(id)?.size;
    const highWaterCount = (highestIndexByWallet.get(id) ?? -1) + 1;
    if (wallet?.id !== id || !count ||
        (wallet.accountCount != null && ![count, highWaterCount].includes(wallet.accountCount)) ||
        (wallet.type === 'hd' && !wallet.encryptedMnemonic) ||
        !['hd', 'imported'].includes(wallet.type)) throw new Error(incomplete);
    // Older WebDAV syncs stored the highest derivation index plus one here.
    // Deleted indices are intentionally not restored, so this derived UI field
    // can exceed the number of account records on valid existing wallets.
    // The account map is authoritative and new snapshots normalize the count.
    wallet.accountCount = count;
  }
  if (selectedIdentity && !Object.hasOwn(identities, selectedIdentity)) throw new Error(incomplete);
  for (const [id, identity] of Object.entries(identities)) {
    if (!id || !identity || typeof identity !== 'object' || Array.isArray(identity) ||
        (identity.document?.walletIdentityId && identity.document.walletIdentityId !== id)) throw new Error(incomplete);
  }
}

// Never use best-effort UI readers for destructive operations. Keep the
// original immutable while deriving, checking and encrypting the proposed state.
export async function readWalletSnapshot(extraKeys = []) {
  const fields = [...keys, ...extraKeys];
  const data = await getStorage(fields);
  const original = Object.fromEntries(fields.map(k => [k, data[k]]));
  const snapshot = {
    original, wallets: map(data, WALLETS), accounts: map(data, ACCOUNTS),
    identities: map(data, IDENTITIES), bases: map(data, BASES),
    selectedAccount: data[SELECTED_ACCOUNT_ID], selectedIdentity: data[SELECTED_IDENTITY]
  };
  checkWallets(snapshot);
  return snapshot;
}

export async function assertCurrent(snapshot) {
  const fields = Object.keys(snapshot.original);
  const current = await getStorage(fields);
  if (fields.some(k => JSON.stringify(current[k]) !== JSON.stringify(snapshot.original[k]))) {
    throw new Error('钱包资料已变更，请重试。');
  }
}

export function commitWalletSnapshot(snapshot, extra = {}) {
  checkWallets(snapshot);
  const next = {
    [WALLETS]: snapshot.wallets, [ACCOUNTS]: snapshot.accounts,
    [SELECTED_ACCOUNT_ID]: snapshot.selectedAccount, [IDENTITIES]: snapshot.identities,
    [SELECTED_IDENTITY]: snapshot.selectedIdentity, [BASES]: snapshot.bases, ...extra
  };
  const writes = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    value !== undefined && JSON.stringify(value) !== JSON.stringify(snapshot.original[key] ?? {})));
  return withStorageWrite(async () => {
    await assertCurrent(snapshot);
    if (Object.keys(writes).length) await setStorage(writes);
  });
}

export function pauseImportedBackups(snapshot, walletIds, identitiesChanged) {
  for (const [key, base] of Object.entries(snapshot.bases)) {
    if (identitiesChanged || walletIds.has(JSON.parse(key)[1])) {
      delete base.digest;
    }
  }
}

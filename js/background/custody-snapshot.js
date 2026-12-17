import { hashHex } from '../common/crypto/index.js';
import { IdentityStorageKeys, SettingsStorageKeys, WalletStorageKeys } from '../storage/storage-keys.js';
import { getStorage, setMapItem, deleteMapItem } from '../storage/storage-base.js';

const BASES = SettingsStorageKeys.CUSTODY_BASES;

function baseKey(endpoint, localWalletId) {
  // Imports generate a new local wallet ID. The remote ID belongs to the
  // original record and must survive re-import, including across restarts.
  return JSON.stringify([endpoint, localWalletId]);
}

function readMap(data, key) {
  const value = data[key];
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('本地钱包资料不完整，已暂停云端备份。');
  }
  return value;
}

export async function readCustodyBase(endpoint, localWalletId) {
  const data = await getStorage(BASES);
  return readMap(data, BASES)[baseKey(endpoint, localWalletId)];
}

export async function saveCustodyBase(endpoint, localWalletId, record, fingerprint) {
  const walletId = String(record?.walletId || '').trim();
  const updatedAt = String(record?.updatedAt || '').trim();
  if (!walletId || !updatedAt) throw new Error('云端未返回有效的备份版本，请先恢复最新备份。');
  await setMapItem(BASES, baseKey(endpoint, localWalletId), {
    walletId, updatedAt, address: String(record.address || '').toLowerCase(), ...fingerprint
  });
}

export async function removeCustodyBase(endpoint, localWalletId) {
  await deleteMapItem(BASES, baseKey(endpoint, localWalletId));
}

export async function readCustodySelection() {
  const { ACCOUNTS, SELECTED_ACCOUNT_ID } = WalletStorageKeys;
  const { IDENTITIES, SELECTED_IDENTITY } = IdentityStorageKeys;
  const data = await getStorage([ACCOUNTS, SELECTED_ACCOUNT_ID, IDENTITIES, SELECTED_IDENTITY]);
  const identityId = data[SELECTED_IDENTITY];
  const identities = readMap(data, IDENTITIES);
  if (identityId && !identities[identityId]) {
    throw new Error('本地钱包资料不完整，已暂停云端备份。');
  }
  return {
    identity: identities[identityId],
    accounts: readMap(data, ACCOUNTS),
    selectedAccountId: data[SELECTED_ACCOUNT_ID]
  };
}

export async function readCustodySnapshot(endpoint, account) {
  const { WALLETS, ACCOUNTS } = WalletStorageKeys;
  const { IDENTITIES, SELECTED_IDENTITY } = IdentityStorageKeys;
  // One strict read for the whole snapshot. Best-effort map readers could
  // turn a failed identity read into an upload with all identities removed.
  const data = await getStorage([WALLETS, ACCOUNTS, IDENTITIES, SELECTED_IDENTITY, BASES]);
  const wallet = readMap(data, WALLETS)[account.walletId];
  const accounts = Object.values(readMap(data, ACCOUNTS))
    .filter(item => item?.walletId === account.walletId)
    .sort((a, b) => a.index - b.index);
  const identities = readMap(data, IDENTITIES);
  const selectedIdentityId = data[SELECTED_IDENTITY] || '';
  if (!wallet?.id || wallet.id !== account.walletId ||
      !accounts.some(item => item.id === account.id && item.address === account.address) ||
      (wallet.accountCount && Number(wallet.accountCount) !== accounts.length) ||
      accounts.some(item => !item.id || !item.encryptedPrivateKey) ||
      (selectedIdentityId && !identities[selectedIdentityId])) {
    throw new Error('本地钱包资料不完整，已暂停云端备份。');
  }
  const snapshot = { wallet, accounts, identities, selectedIdentityId };
  // Hash encrypted local data, never the password. Commit the fingerprint
  // of exactly what was sent so edits during the upload remain detectable.
  const fingerprint = {
    digest: await hashHex(JSON.stringify(snapshot)),
    keyDigest: await hashHex(accounts[0].encryptedPrivateKey),
    accountIds: accounts.map(item => item.id),
    identityIds: Object.keys(identities)
  };
  return { ...snapshot, fingerprint, base: readMap(data, BASES)[baseKey(endpoint, wallet.id)] };
}

export function needsManualSync(base, fingerprint) {
  // A password change re-wraps the primary key. Changing the backup password
  // or removing recovery material always requires an explicit sync.
  return !base?.digest || !Array.isArray(base.accountIds) || !Array.isArray(base.identityIds) ||
    base.keyDigest !== fingerprint.keyDigest ||
    base.accountIds.some(id => !fingerprint.accountIds.includes(id)) ||
    base.identityIds.some(id => !fingerprint.identityIds.includes(id));
}

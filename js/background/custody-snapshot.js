import { hashHex } from '../common/crypto/index.js';
import { compareAddresses } from '../common/chain/address-normalize.js';
import { canonicalize } from '../common/identity/identity-document.js';
import { decryptIdentityKeyMaterial } from '../storage/identity-storage.js';
import { IdentityStorageKeys, SettingsStorageKeys, WalletStorageKeys } from '../storage/storage-keys.js';
import { getStorage, setMapItem, deleteMapItem } from '../storage/storage-base.js';

const BASES = SettingsStorageKeys.CUSTODY_BASES;

export function baseKey(endpoint, localWalletId) {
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
  await setMapItem(BASES, baseKey(endpoint, localWalletId), buildCustodyBase(record, fingerprint));
}

export function buildCustodyBase(record, fingerprint = {}) {
  const walletId = String(record?.walletId || '').trim();
  const updatedAt = String(record?.updatedAt || '').trim();
  if (!walletId || !updatedAt) throw new Error('云端未返回有效的备份版本，请先恢复最新备份。');
  return {
    walletId, updatedAt, address: String(record.address || '').toLowerCase(), ...fingerprint
  };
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
  const indices = new Set(accounts.map(item => item.index));
  const actualCount = accounts.length;
  const highWaterCount = accounts.length ? accounts.at(-1).index + 1 : 0;
  if (!wallet?.id || wallet.id !== account.walletId ||
      !accounts.some(item => item.id === account.id && item.address === account.address) ||
      (wallet.accountCount != null && ![actualCount, highWaterCount].includes(Number(wallet.accountCount))) ||
      accounts.some(item => !item.id || !item.encryptedPrivateKey || !Number.isSafeInteger(item.index) ||
        item.index < 0 || item.index >= 0x80000000) ||
      indices.size !== accounts.length ||
      (selectedIdentityId && !identities[selectedIdentityId])) {
    throw new Error('本地钱包资料不完整，已暂停云端备份。');
  }
  // Older WebDAV syncs persisted this field as the highest derivation index
  // plus one. Gaps can be intentional after account deletion.
  wallet.accountCount = actualCount;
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

// A restore regenerates local IDs, timestamps and sometimes encryption salts.
// Compare the recovery data itself, including credentials and both identity keys.
export async function sameRecoveryData(local, remote, password) {
  if (local.wallet.type !== remote.type || local.wallet.name !== remote.wallet.name ||
      (remote.type === 'hd' && local.mnemonic !== remote.key) ||
      local.accounts.length !== remote.accounts.length ||
      local.selectedIdentityId !== remote.selectedIdentityId ||
      Object.keys(local.identities).length !== Object.keys(remote.identities).length) return false;
  for (const [index, source] of remote.accounts.entries()) {
    const target = local.accounts[index];
    if (target.index !== source.index || target.namespace !== (source.namespace || 'eip155') ||
        !compareAddresses(target.address, source.address, target.namespace) ||
        target.privateKey !== source.privateKey ||
        target.derivationPath !== (source.derivationPath || '') ||
        (source.chainKey && target.chainKey !== source.chainKey) ||
        target.name !== source.name || target.username !== (source.username || '')) return false;
  }
  for (const [id, identity] of Object.entries(remote.identities)) {
    if (!Object.hasOwn(local.identities, id)) return false;
    const { encryptedKeyMaterial: localCipher, ...localProfile } = local.identities[id];
    const { encryptedKeyMaterial: remoteCipher, ...remoteProfile } = identity;
    if (canonicalize(localProfile) !== canonicalize(remoteProfile)) return false;
    if (localCipher !== remoteCipher) {
      const localKeys = await decryptIdentityKeyMaterial(local.identities[id], password);
      const remoteKeys = await decryptIdentityKeyMaterial(identity, password);
      if (canonicalize(localKeys) !== canonicalize(remoteKeys)) return false;
    }
  }
  return true;
}

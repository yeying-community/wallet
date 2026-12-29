/**
 * Key custody operations.
 */

import { encryptObject, decryptObject } from '../../common/crypto/index.js';
import { getTimestamp } from '../../common/utils/time-utils.js';
import { ethers } from '../../../lib/ethers-6.16.esm.min.js';
import { compareAddresses, normalizeAddressForFamily, isValidAddressForFamily } from '../../common/chain/address-normalize.js';
import {
  getUserSetting,
  updateUserSettings,
  getWallet,
  getAccountList,
  setSelectedAccountId,
  saveWallet,
  saveAccount
} from '../../storage/index.js';
import { saveIdentity, decryptIdentityKeyMaterial } from '../../storage/identity-storage.js';
import { IdentityStorageKeys, SettingsStorageKeys } from '../../storage/storage-keys.js';
import { setValue, getStorage } from '../../storage/storage-base.js';
import { validateIdentityDocument } from '../../common/identity/identity-document.js';
import { getWalletMnemonic, getAccountPrivateKey, WALLET_TYPE } from '../vault.js';
import { ensureTargetUcanToken } from '../target-ucan-manager.js';
import { refreshIdentityCredentialsAfterRestore } from '../identity-presentation.js';
import {
  readCustodyBase, readCustodySelection, readCustodySnapshot, saveCustodyBase, removeCustodyBase,
  needsManualSync, sameRecoveryData
} from '../custody-snapshot.js';
import { CustodyClient } from '../custody-client.js';
import { handleImportHDWallet, handleSwitchAccount, deriveSubAccountByNamespace, handleImportPrivateKeyWalletByNamespace } from './wallet.js';

const DEFAULT_CUSTODY_ENDPOINT = 'https://node.yeying.pub';
const DEFAULT_CUSTODY_UCAN_RESOURCE = 'custody';
const DEFAULT_CUSTODY_UCAN_ACTION = 'write';
const DEFAULT_CUSTODY_UCAN_TTL_HOURS = 24;
const LEGACY_DEFAULT_WALLET_NAMES = new Set(['HD Wallet', 'Imported Wallet']);
const CONFLICT = '云端备份已更新或已删除。请先导出本机钱包留存，再从云端恢复最新备份。';
const VERSION_REQUIRED = '此设备缺少云端备份版本。请先导出本机钱包留存，再从云端恢复最新备份。';
const UPGRADE_REQUIRED = '托管服务尚不支持版本校验。请等待服务升级后再同步或删除。';
const MANUAL_SYNC = '密码或备份范围已变更。请确认本机资料完整后，点击“立即同步”更新备份。';
const CONFIRM_RESTORED = '本机已恢复备份。请核对账户和身份，点击“立即同步”后才会自动备份。';
const CHECK_EXISTING = '本机尚未关联云端备份。请点击“立即同步”，用钱包密码核对已有备份。';
const RETRY_ENABLE = '本机尚未关联云端备份。请重新开启托管，钱包会先核对已有备份。';
const AMBIGUOUS_BACKUP = '无法确定对应的云端备份。请先导出本机钱包留存，再到“账户管理 → 导入钱包 → 云端恢复”核对备份。';
const BACKUP_DIFFERS = '本机与云端的钱包、账户或身份资料有差异。请先导出本机钱包留存，再到“账户管理 → 导入钱包 → 云端恢复”核对备份。';
const CHECK_FAILED = '无法用当前密码核对已有备份。请先导出本机钱包留存，再到“账户管理 → 导入钱包 → 云端恢复”使用备份时的密码。';

export function resolveCustodyWalletName(wallet, accounts = []) {
  const storedName = String(wallet?.name || '').trim();
  const primaryAccount = accounts.find(account => Number(account?.index) === 0) || accounts[0];
  const primaryName = String(primaryAccount?.name || '').trim();
  if (!storedName || LEGACY_DEFAULT_WALLET_NAMES.has(storedName)) {
    return primaryName || storedName || '钱包';
  }
  return storedName;
}

async function custodyFailure(error, automatic = false) {
  const message = error?.message === 'CUSTODY_RECORD_CONFLICT' ? CONFLICT : error?.message;
  const persistent = [
    CONFLICT, VERSION_REQUIRED, UPGRADE_REQUIRED, MANUAL_SYNC, AMBIGUOUS_BACKUP, BACKUP_DIFFERS, CHECK_FAILED
  ].includes(message);
  if (persistent || automatic) {
    await updateUserSettings({
      custodyLastConflict: persistent ? message : '自动备份失败，请检查托管设置并重试。'
    }).catch(() => {});
  }
  return { success: false, error: message || '云端备份失败' };
}

function normalizeEndpoint(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function normalizeBearerToken(value) {
  return String(value || '').trim().replace(/^Bearer\s+/i, '');
}

async function getCustodySettingsRaw() {
  const key = SettingsStorageKeys.USER_SETTINGS;
  const settings = (await getStorage(key))[key] || {};
  return {
    enabled: Boolean(settings.custodyEnabled),
    endpoint: settings.custodyEndpoint ?? DEFAULT_CUSTODY_ENDPOINT,
    ucanResource: settings.custodyUcanResource || DEFAULT_CUSTODY_UCAN_RESOURCE,
    ucanAction: settings.custodyUcanAction || DEFAULT_CUSTODY_UCAN_ACTION,
    ucanAudience: settings.custodyUcanAudience || '',
    ucanToken: settings.custodyUcanToken || '',
    lastBackupAt: settings.custodyLastBackupAt || '',
    lastStatus: settings.custodyLastStatus || null,
    lastConflict: settings.custodyLastConflict || ''
  };
}

async function getCustodySettingsForDisplay() {
  const settings = await getCustodySettingsRaw();
  // Older releases persisted a restore-only hint after a failed attempt.
  const needsVersionCheck = (settings.enabled && !settings.lastConflict) || settings.lastConflict === VERSION_REQUIRED;
  if (!needsVersionCheck) return settings;
  try {
    const { account, boundAddress } = await getCustodySigningAccount();
    const base = await readCustodyBase(normalizeEndpoint(settings.endpoint), account.walletId);
    if (!base) {
      settings.lastConflict = settings.enabled ? CHECK_EXISTING : RETRY_ENABLE;
    } else if (!base.updatedAt || !base.walletId || (base.address && base.address !== boundAddress)) {
      settings.lastConflict = VERSION_REQUIRED;
    } else if (!base.digest) {
      settings.lastConflict = CONFIRM_RESTORED;
    }
  } catch {
    settings.lastConflict = '本地钱包资料不完整，已暂停云端备份。';
  }
  return settings;
}

async function ensureCustodyToken(options = {}) {
  const endpoint = normalizeEndpoint(
    options.endpoint || await getUserSetting('custodyEndpoint', DEFAULT_CUSTODY_ENDPOINT)
  );
  const { account, boundAddress } = options.signer || await getCustodySigningAccount();
  return await ensureTargetUcanToken({
    endpoint,
    tokenSettingKey: 'custodyUcanToken',
    audienceSettingKey: 'custodyUcanAudience',
    resourceSettingKey: 'custodyUcanResource',
    actionSettingKey: 'custodyUcanAction',
    issuerSettingKey: 'custodyUcanIssuer',
    signingAccount: account,
    expectedIssuerAddress: boundAddress,
    defaultResource: DEFAULT_CUSTODY_UCAN_RESOURCE,
    defaultAction: DEFAULT_CUSTODY_UCAN_ACTION,
    ttlHours: options.ttlHours ?? DEFAULT_CUSTODY_UCAN_TTL_HOURS,
    password: options.password,
    audience: options.audience,
    resource: options.resource,
    action: options.action,
    forceRefresh: options.forceRefresh
  });
}

async function buildCustodySecret(password, snapshot) {
  const { wallet, accounts, identities, selectedIdentityId, base } = snapshot;
  const walletId = base?.walletId || wallet.id;
  const walletName = resolveCustodyWalletName(wallet, accounts);
  const keyItems = [];
  for (const item of accounts || []) {
    keyItems.push({
      accountId: item.id,
      index: Number.isInteger(Number(item.index)) && Number(item.index) >= 0 ? Number(item.index) : 0,
      name: item.name || '',
      nameUpdatedAt: item.nameUpdatedAt || 0,
      username: item.username || '',
      usernameUpdatedAt: item.usernameUpdatedAt || 0,
      address: item.address || '',
      namespace: item.namespace || 'eip155',
      chainKey: item.chainKey || '',
      derivationPath: item.derivationPath || '',
      createdAt: item.createdAt || null,
      privateKey: await getAccountPrivateKey(item, password)
    });
  }
  if (!keyItems.length) {
    throw new Error('当前钱包没有可托管的密钥');
  }

  const secret = {
    version: 2,
    wallet: {
      id: walletId,
      name: walletName,
      type: wallet.type || '',
      createdAt: wallet.createdAt || null,
      accountCount: wallet.accountCount || keyItems.length
    },
    mnemonic: wallet.type === 'hd' ? await getWalletMnemonic(wallet, password) : '',
    accounts: keyItems,
    identities,
    selectedIdentityId,
    exportedAt: getTimestamp()
  };
  // Never replace a recoverable snapshot with one our own importer rejects.
  validateCustodySecret(secret);
  await validateCustodyIdentityMaterials(identities, password);

  return secret;
}

async function buildCustodyPayload(password, account, secret) {
  return {
    walletId: secret.wallet.id,
    accountId: account.id,
    address: account.address || '',
    ciphertext: await encryptObject(secret, password),
    metadata: {
      version: 2,
      walletName: secret.wallet.name,
      walletType: secret.wallet.type,
      accountCount: secret.accounts.length,
      identityCount: Object.keys(secret.identities).length,
      hasWalletIdentity: Object.keys(secret.identities).length > 0,
      exportedAt: secret.exportedAt
    }
  };
}

function findExistingBackup(status, account, boundAddress) {
  // A partial list cannot establish that creating a new backup is safe.
  if (!Array.isArray(status.records) || status.recordCount !== status.records.length ||
      status.records.some(record => typeof record?.walletId !== 'string' || !record.walletId.trim() ||
        typeof record.address !== 'string' || !record.address.trim())) {
    throw new Error(AMBIGUOUS_BACKUP);
  }
  const matches = status.records.filter(record =>
    record.walletId === account.walletId || record.address.trim().toLowerCase() === boundAddress
  );
  if (!matches.length) return null;
  const [candidate] = matches;
  if (matches.length > 1 || typeof candidate.updatedAt !== 'string' || !candidate.updatedAt.trim() ||
      !compareAddresses(candidate.address, boundAddress)) throw new Error(AMBIGUOUS_BACKUP);
  return candidate;
}

async function verifyExistingBackup(client, candidate, boundAddress, secret, password) {
  const record = await client.getSecret(candidate.walletId).catch(error => {
    if (error.status === 404) throw new Error(CONFLICT);
    throw error;
  });
  if (record?.walletId !== candidate.walletId || record.updatedAt !== candidate.updatedAt ||
      !compareAddresses(record.address, boundAddress)) throw new Error(CONFLICT);
  let matches;
  try {
    const data = await decryptObject(record.ciphertext, password);
    const remote = validateCustodySecret(data);
    if (remote.wallet.id !== record.walletId ||
        (remote.wallet.accountCount != null && remote.wallet.accountCount !== remote.accounts.length)) {
      throw new Error('Invalid backup');
    }
    await validateCustodyIdentityMaterials(remote.identities, password);
    matches = await sameRecoveryData(secret, remote, password);
  } catch {
    throw new Error(CHECK_FAILED);
  }
  if (!matches) throw new Error(BACKUP_DIFFERS);
  // Only the verified version and public identifiers leave this function.
  return { walletId: record.walletId, address: record.address, updatedAt: record.updatedAt };
}

async function versionedClient(settings, signer, options) {
  const endpoint = normalizeEndpoint(options.endpoint || settings.endpoint);
  const { token } = await ensureCustodyToken({
    endpoint, signer, password: options.password,
    resource: options.ucanResource || settings.ucanResource,
    action: options.ucanAction || settings.ucanAction,
    audience: options.ucanAudience || settings.ucanAudience,
    forceRefresh: Boolean(options.forceRefresh)
  });
  // Pin the token to this operation, even if the selected identity changes.
  const client = new CustodyClient({ endpoint, getToken: () => token });
  const status = await client.getStatus();
  if (status?.versionedWrites !== true) throw new Error(UPGRADE_REQUIRED);
  return { client, status };
}

async function uploadCustodySnapshot(settings, options, automatic = false) {
  const endpoint = normalizeEndpoint(options.endpoint || settings.endpoint);
  if (!endpoint) throw new Error('托管服务地址未配置');
  const signer = await getCustodySigningAccount();
  const { account, boundAddress } = signer;
  const snapshot = await readCustodySnapshot(endpoint, account);
  const { fingerprint, base } = snapshot;
  if (base && (!base.updatedAt || !base.walletId || (base.address && base.address !== boundAddress))) {
    throw new Error(VERSION_REQUIRED);
  }
  if (automatic) {
    // Never create another backup just because the selected wallet changed.
    if (!base?.digest || base.digest === fingerprint.digest) return null;
    if (needsManualSync(base, fingerprint)) throw new Error(MANUAL_SYNC);
  }

  const { client, status } = await versionedClient(settings, signer, options);
  if (status.passkeyBound !== true) throw new Error('打开托管服务前，请先绑定通行密钥');
  // Automatic sync requires an established base. Only a manual operation
  // can compare an existing backup, and a status check alone is insufficient.
  const candidate = base ? null : findExistingBackup(status, account, boundAddress);
  const secret = await buildCustodySecret(options.password, snapshot);
  if (candidate) {
    const record = await verifyExistingBackup(client, candidate, boundAddress, secret, options.password);
    const current = await readCustodySnapshot(endpoint, account);
    if (current.base || current.fingerprint.digest !== fingerprint.digest) throw new Error(CONFLICT);
    await saveCustodyBase(endpoint, account.walletId, record, fingerprint);
    await updateUserSettings({
      custodyEnabled: true, custodyEndpoint: endpoint, custodyLastBackupAt: record.updatedAt,
      custodyLastStatus: status, custodyLastConflict: null
    });
    return { record, status, linkedExisting: true };
  }
  const payload = await buildCustodyPayload(options.password, account, secret);
  const result = await client.upsertSecret({
    ...payload,
    ...(base ? { expectedUpdatedAt: base.updatedAt } : {})
  });
  if (result?.record?.walletId !== payload.walletId) throw new Error(VERSION_REQUIRED);
  await saveCustodyBase(endpoint, account.walletId, result.record, fingerprint);
  await updateUserSettings({
    ...(!automatic && { custodyEnabled: true, custodyEndpoint: endpoint }),
    custodyLastBackupAt: getTimestamp(),
    custodyLastStatus: result.status || status,
    custodyLastConflict: null
  });
  return result;
}

export async function onCustodyUnlocked(password) {
  const settings = await getCustodySettingsRaw();
  if (!settings.enabled) return { enabled: false };
  try {
    const result = await uploadCustodySnapshot(settings, { password }, true);
    return { enabled: true, synchronized: Boolean(result) };
  } catch (error) {
    const failure = await custodyFailure(error, true);
    throw new Error(failure.error);
  }
}

export async function handleGetCustodySettings() {
  try {
    return { success: true, settings: await getCustodySettingsForDisplay() };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to get custody settings' };
  }
}

export async function handleUpdateCustodySettings(updates = {}) {
  try {
    const sanitized = {};
    if ('enabled' in updates) {
      sanitized.custodyEnabled = Boolean(updates.enabled);
    }
    if ('endpoint' in updates) {
      sanitized.custodyEndpoint = normalizeEndpoint(updates.endpoint);
      if (sanitized.custodyEndpoint !== normalizeEndpoint((await getCustodySettingsRaw()).endpoint)) {
        sanitized.custodyLastConflict = null;
        sanitized.custodyLastStatus = null;
        sanitized.custodyLastBackupAt = '';
      }
    }
    if ('ucanResource' in updates) {
      sanitized.custodyUcanResource = String(updates.ucanResource || '').trim() || DEFAULT_CUSTODY_UCAN_RESOURCE;
    }
    if ('ucanAction' in updates) {
      sanitized.custodyUcanAction = String(updates.ucanAction || '').trim() || DEFAULT_CUSTODY_UCAN_ACTION;
    }
    if ('ucanAudience' in updates) {
      sanitized.custodyUcanAudience = String(updates.ucanAudience || '').trim();
    }
    if ('ucanToken' in updates) {
      sanitized.custodyUcanToken = normalizeBearerToken(updates.ucanToken);
    }
    if (Object.keys(sanitized).length > 0) {
      await updateUserSettings(sanitized);
    }
    return { success: true, settings: await getCustodySettingsForDisplay() };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to update custody settings' };
  }
}

export async function handleGetCustodyStatus(options = {}) {
  try {
    const settings = await getCustodySettingsRaw();
    const endpoint = normalizeEndpoint(options.endpoint || settings.endpoint);
    if (!endpoint) {
      throw new Error('托管服务地址未配置');
    }
    const { token } = await ensureCustodyToken({
      endpoint,
      password: options.password,
      resource: settings.ucanResource,
      action: settings.ucanAction,
      audience: settings.ucanAudience
    });
    const client = new CustodyClient({ endpoint, getToken: () => token });
    const status = await client.getStatus();
    await updateUserSettings({ custodyLastStatus: status });
    return { success: true, status, settings: await getCustodySettingsForDisplay() };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to get custody status' };
  }
}

async function getAuthorizedCustodyClient(options = {}) {
  const settings = await getCustodySettingsRaw();
  const endpoint = normalizeEndpoint(options.endpoint || settings.endpoint);
  if (!endpoint) throw new Error('托管服务地址未配置');
  const { token } = await ensureCustodyToken({
    endpoint,
    password: options.password,
    resource: settings.ucanResource,
    action: settings.ucanAction,
    audience: settings.ucanAudience
  });
  return new CustodyClient({ endpoint, getToken: () => token });
}

export async function handleListCustodySecrets(options = {}) {
  try {
    const recoveryToken = String(options.recoveryToken || '').trim();
    const client = recoveryToken
      ? new CustodyClient({ endpoint: options.endpoint || (await getCustodySettingsRaw()).endpoint })
      : await getAuthorizedCustodyClient(options);
    const secrets = recoveryToken
      ? await client.listRecoverySecrets(recoveryToken)
      : await client.listSecrets();
    return { success: true, secrets };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to list custody secrets' };
  }
}

export async function handleGetCustodySecret(options = {}) {
  try {
    const walletId = String(options.walletId || '').trim();
    if (!walletId) throw new Error('钱包标识不能为空');
    const client = await getAuthorizedCustodyClient(options);
    return { success: true, secret: await client.getSecret(walletId) };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to get custody secret' };
  }
}

export function validateCustodySecret(secret) {
  if (!secret || secret.version !== 2 || !secret.wallet || !Array.isArray(secret.accounts) || !secret.accounts.length || !secret.identities || typeof secret.identities !== 'object') {
    throw new Error('托管记录格式不受支持');
  }
  const accountIndex = (account, position) => {
    const explicitIndex = Number(account?.index);
    if (Number.isInteger(explicitIndex) && explicitIndex >= 0) return explicitIndex;
    const match = String(account?.derivationPath || '').match(/\/(\d+)'?$/);
    return match ? Number(match[1]) : position;
  };
  const accounts = secret.accounts.map((account, position) => ({
    ...account,
    index: accountIndex(account, position),
    name: String(account?.name || '').trim()
      || (accountIndex(account, position) === 0 ? String(secret.wallet.name || '').trim() : `账户 ${accountIndex(account, position) + 1}`)
  })).sort((a, b) => a.index - b.index);
  if (new Set(accounts.map(account => account.index)).size !== accounts.length) {
    throw new Error('托管记录包含重复账户索引');
  }
  if (accounts.some((account, position) => account.index !== position)) {
    throw new Error('托管记录账户索引不连续');
  }
  // 跨链族去重：EVM 大小写等价、Tron 大小写敏感，按 account.namespace 走 normalizeAddressForFamily。
  if (new Set(accounts.map(account => normalizeAddressForFamily(account.address, account.namespace))).size !== accounts.length) {
    throw new Error('托管记录包含重复账户地址');
  }
  const first = accounts[0];
  const expected = normalizeAddressForFamily(first?.address, first?.namespace);
  if (!expected) throw new Error('托管记录缺少钱包地址');

  if (secret.wallet.type === WALLET_TYPE.HD) {
    if (!secret.mnemonic) throw new Error('托管记录缺少助记词');
    for (const account of accounts) {
      const family = account.namespace || 'eip155';
      if (family === 'eip155') {
        // EVM：从助记词按路径重算地址并严格比对。
        const path = account.derivationPath || `m/44'/60'/0'/0/${account.index}`;
        const derived = ethers.HDNodeWallet.fromPhrase(secret.mnemonic, undefined, path).address.toLowerCase();
        if (derived !== String(account.address || '').toLowerCase()) throw new Error('托管记录地址校验失败');
      } else if (!isValidAddressForFamily(account.address, family)) {
        // 非 EVM：此处仅做 family-aware 格式校验；地址与密钥的密码学一致性由
        // 恢复侧（importOrReuseCustodyWallet）按 namespace 重派生后 compareAddresses 兜底。
        throw new Error('托管记录地址格式无效');
      }
    }
    if (first.index !== 0) throw new Error('托管记录缺少 HD 主账户');
    return { type: WALLET_TYPE.HD, key: secret.mnemonic, wallet: secret.wallet, accounts, address: first.address, identities: secret.identities || {}, selectedIdentityId: secret.selectedIdentityId || '' };
  }

  if (secret.wallet.type !== WALLET_TYPE.IMPORTED) {
    throw new Error('托管记录钱包类型不受支持');
  }
  for (const account of accounts) {
    if (!account.privateKey) throw new Error('托管记录缺少私钥');
    const family = account.namespace || 'eip155';
    if (family === 'eip155') {
      const derived = new ethers.Wallet(account.privateKey).address.toLowerCase();
      if (derived !== String(account.address || '').toLowerCase()) throw new Error('托管记录地址校验失败');
    } else if (!isValidAddressForFamily(account.address, family)) {
      // 非 EVM：格式校验；密钥一致性由恢复侧按 namespace 导入后比对。
      throw new Error('托管记录地址格式无效');
    }
  }
  if (accounts.length !== 1) throw new Error('导入钱包托管记录包含多个账户');
  return { type: WALLET_TYPE.IMPORTED, key: first.privateKey, wallet: secret.wallet, accounts, address: first.address, identities: secret.identities || {}, selectedIdentityId: secret.selectedIdentityId || '' };
}

function identityHasAccountCredential(record, address, chainKey = 'eip155:1') {
  const expectedAddress = String(address || '').toLowerCase();
  return (record?.credentials || []).some(item => {
    const token = item?.credential || item?.jwt || (typeof item === 'string' ? item : '');
    const encoded = String(token).split('.')[1];
    if (!encoded) return false;
    try {
      const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(`${normalized}${'='.repeat((4 - normalized.length % 4) % 4)}`));
      const types = Array.isArray(payload?.vc?.type) ? payload.vc.type : [payload?.vc?.type];
      const subject = payload?.vc?.credentialSubject || {};
      return types.includes('WalletAccountCredential')
        && subject.chainKey === chainKey
        && String(subject.address || '').toLowerCase() === expectedAddress;
    } catch { return false; }
  });
}

/**
 * Extract the EVM address bound to a wallet identity from its
 * WalletAccountCredential VC (chainKey eip155:1). Returns '' when the identity
 * has not completed account-linking yet. The first matching eip155:1 credential
 * wins, mirroring the node recovery path which takes the identity's first
 * eip155 account link.
 */
export function resolveIdentityBoundAddress(record, chainKey = 'eip155:1') {
  for (const item of (record?.credentials || [])) {
    const token = item?.credential || item?.jwt || (typeof item === 'string' ? item : '');
    const encoded = String(token).split('.')[1];
    if (!encoded) continue;
    try {
      const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(`${normalized}${'='.repeat((4 - normalized.length % 4) % 4)}`));
      const types = Array.isArray(payload?.vc?.type) ? payload.vc.type : [payload?.vc?.type];
      const subject = payload?.vc?.credentialSubject || {};
      if (types.includes('WalletAccountCredential') && subject.chainKey === chainKey && subject.address) {
        return String(subject.address);
      }
    } catch { /* skip malformed credential */ }
  }
  return '';
}

/**
 * Resolve the local account that custody must anchor to: the account whose
 * address matches the selected wallet identity's bound eip155:1 address. This
 * decouples custody from the currently-selected plugin account so backup and
 * node-side recovery (which already uses the identity-bound address) land on the
 * same subject.
 */
export async function getCustodySigningAccount() {
  // A missing bound account or failed storage read must never redirect
  // a write or delete to the account currently selected in the popup.
  const { identity, accounts, selectedAccountId } = await readCustodySelection();
  const boundAddress = identity && resolveIdentityBoundAddress(identity);
  const account = boundAddress
    ? Object.values(accounts).find(item => item?.address &&
      compareAddresses(item.address, boundAddress, item.namespace || 'eip155'))
    : accounts[selectedAccountId];
  if (!account?.id || !account?.address || !account.walletId) {
    throw new Error('未找到当前账户');
  }
  return {
    account,
    boundAddress: (normalizeAddressForFamily(account.address, account.namespace || 'eip155') || account.address).toLowerCase()
  };
}

/**
 * Validate and decrypt all Wallet Identity material carried by a custody
 * snapshot. The snapshot map is keyed by walletIdentityId (`wid_*`), while
 * the signed document uses the DID form (`did:yeying:wid_*`) as its `id`.
 */
export async function validateCustodyIdentityMaterials(identities, password) {
  if (!identities || typeof identities !== 'object' || Array.isArray(identities)) {
    throw new Error('托管记录身份材料无效');
  }
  for (const [identityId, identity] of Object.entries(identities)) {
    if (!identity?.document
      || identity.document.walletIdentityId !== identityId
      || !identity.encryptedKeyMaterial) {
      throw new Error('托管记录身份材料无效');
    }
    validateIdentityDocument(identity.document);
    const keys = await decryptIdentityKeyMaterial(identity, password);
    if (!keys?.privateJwk || !keys?.recoveryPrivateJwk) {
      throw new Error('托管记录身份密钥材料无效');
    }
  }
  return true;
}

export async function importOrReuseCustodyWallet(material, password) {
  // Custody v1 仅 EVM：material 顶层 `address` 是 EVM 形态（来自
  // buildAccountIdentity 的默认 eip155）；family 由顶层 accounts[0].namespace
  // 传递，向下保持与现有 EVM 兼容。Tron 路径在 phase 8 之前由调用方拒绝，
  // 到达这里时 namespace 必然是 'eip155' 或 undefined。
  const family = material.accounts?.[0]?.namespace || 'eip155';
  const expectedAddress = normalizeAddressForFamily(material.address, family);
  const existing = (await getAccountList()).find(account => (
    compareAddresses(account?.address, material.address, account.namespace || 'eip155')
  ));
  if (existing) {
    const switched = await handleSwitchAccount(existing.id, password);
    if (!switched?.success) {
      throw new Error('当前设备已存在相同地址的钱包，但托管钱包密码不匹配');
    }
    const wallet = await getWallet(existing.walletId);
    if (!wallet) throw new Error('当前设备的钱包记录不完整');
    if (wallet.type !== material.type) throw new Error('当前设备相同地址的钱包类型不匹配');
    wallet.name = String(material.wallet?.name || '').trim() || wallet.name;
    let primaryAccount = existing;
    if (material.type === WALLET_TYPE.HD) {
      const localAccounts = await getAccountList();
      for (const source of material.accounts) {
        let account = localAccounts.find(item => (
          compareAddresses(item?.address, source.address, item?.namespace || 'eip155')
        ));
        if (!account) {
          account = await deriveSubAccountByNamespace(wallet, source.index, source, password);
          if (!account) throw new Error('托管记录包含不支持的账户类型');
          if (!compareAddresses(account.address, source.address, account.namespace || 'eip155')) {
            throw new Error('托管记录地址校验失败');
          }
          localAccounts.push(account);
        }
        if (account.walletId !== wallet.id) throw new Error('当前设备存在归属其他钱包的相同地址账户');
        account.name = source.name || account.name;
        account.nameUpdatedAt = source.nameUpdatedAt || account.nameUpdatedAt;
        account.username = source.username || '';
        account.usernameUpdatedAt = source.usernameUpdatedAt || 0;
        await saveAccount(account);
        if (source.index === 0) primaryAccount = account;
      }
      wallet.accountCount = localAccounts.filter(account => account.walletId === wallet.id).length;
    } else {
      existing.name = material.accounts[0]?.name || existing.name;
      existing.nameUpdatedAt = material.accounts[0]?.nameUpdatedAt || existing.nameUpdatedAt;
      existing.username = material.accounts[0]?.username || '';
      existing.usernameUpdatedAt = material.accounts[0]?.usernameUpdatedAt || 0;
      await saveAccount(existing);
    }
    await saveWallet(wallet);
    return { success: true, wallet, account: primaryAccount, reused: true };
  }
  const first = material.accounts[0];
  const result = material.type === WALLET_TYPE.HD
    ? await handleImportHDWallet(first.name, material.key, password)
    : await handleImportPrivateKeyWalletByNamespace(first.name, material.key, password, first);
  if (!result?.success) return result;
  result.wallet.name = String(material.wallet?.name || '').trim() || result.wallet.name;
  Object.assign(result.account, {
    name: first.name || result.account.name,
    nameUpdatedAt: first.nameUpdatedAt || result.account.nameUpdatedAt,
    username: first.username || '',
    usernameUpdatedAt: first.usernameUpdatedAt || 0
  });
  await saveAccount(result.account);
  if (material.type === WALLET_TYPE.HD) {
    for (const source of material.accounts.filter(item => item.index > 0)) {
      const account = await deriveSubAccountByNamespace(result.wallet, source.index, source, password);
      if (!account) throw new Error('托管记录包含不支持的账户类型');
      if (!compareAddresses(account.address, source.address, account.namespace || 'eip155')) {
        throw new Error('托管记录地址校验失败');
      }
      account.username = source.username || '';
      account.usernameUpdatedAt = source.usernameUpdatedAt || 0;
      account.nameUpdatedAt = source.nameUpdatedAt || account.nameUpdatedAt;
      await saveAccount(account);
    }
    result.wallet.accountCount = material.accounts.length;
  }
  await saveWallet(result.wallet);
  return result;
}

export async function handleRestoreCustodySecret(options = {}) {
  try {
    const walletId = String(options.walletId || '').trim();
    const password = String(options.password || '');
    if (!walletId) throw new Error('钱包标识不能为空');
    if (!password) throw new Error('请输入托管钱包密码');

    const recoveryToken = String(options.recoveryToken || '').trim();
    const endpoint = normalizeEndpoint(options.endpoint || (await getCustodySettingsRaw()).endpoint);
    const client = recoveryToken
      ? new CustodyClient({ endpoint })
      : await getAuthorizedCustodyClient({ ...options, endpoint });
    const record = recoveryToken
      ? await client.getRecoverySecret(walletId, recoveryToken)
      : await client.getSecret(walletId);
    if (!record?.ciphertext) throw new Error('托管记录缺少密文');
    if (record.walletId !== walletId) throw new Error('托管记录与所选钱包不匹配');
    const material = validateCustodySecret(await decryptObject(record.ciphertext, password));
    await validateCustodyIdentityMaterials(material.identities, password);
    const result = await importOrReuseCustodyWallet(material, password);
    if (!result?.success) throw new Error(result?.error || '恢复钱包失败');
    // Recovery must make the restored primary account the active account.
    // Otherwise presentation requests can continue using the account that
    // happened to be selected before recovery, which has no matching wallet
    // credential and yields IDENTITY_WALLET_NOT_VERIFIED.
    if (result.account?.id) {
      await setSelectedAccountId(result.account.id);
    }
    for (const [identityId, identity] of Object.entries(material.identities)) {
      await saveIdentity(identityId, identity);
    }
    const restoredAddress = result?.account?.address || material.accounts?.[0]?.address || '';
    const restoredChainKey = result?.account?.chainKey || `eip155:${result?.account?.chainId || 1}`;
    const linkedIdentity = Object.entries(material.identities || {})
      .find(([, identity]) => identityHasAccountCredential(identity, restoredAddress, restoredChainKey));
    const preferredIdentityId = linkedIdentity?.[0] || material.selectedIdentityId || '';
    let identityCredentialsSyncError = '';
    if (preferredIdentityId) {
      await setValue(IdentityStorageKeys.SELECTED_IDENTITY, preferredIdentityId);
      try {
        await refreshIdentityCredentialsAfterRestore({ identityId: preferredIdentityId, password });
      } catch (error) {
        identityCredentialsSyncError = error.message || '钱包身份资料凭证同步失败';
        console.warn('[Custody] restored wallet identity credentials were not synchronized:', identityCredentialsSyncError);
      }
    }
    // A recovery grants a baseline for the original record. It must not
    // enable automatic writes on a device that only requested a restore.
    if (record.updatedAt) {
      await saveCustodyBase(endpoint, result.wallet.id, record);
    } else {
      // A legacy restore invalidates any prior permission to auto-upload.
      await removeCustodyBase(endpoint, result.wallet.id);
    }
    if (endpoint === normalizeEndpoint((await getCustodySettingsRaw()).endpoint)) {
      await updateUserSettings({ custodyLastConflict: null });
    }
    return { success: true, wallet: result.wallet, account: result.account, identityCredentialsSyncError };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to restore custody secret' };
  }
}

export async function handleEnableCustody(options = {}) {
  try {
    if (!options.password) throw new Error('请输入钱包密码');
    const result = await uploadCustodySnapshot(await getCustodySettingsRaw(), options);
    return { success: true, result, settings: await getCustodySettingsRaw() };
  } catch (error) {
    return custodyFailure(error);
  }
}

export async function handleDisableCustody(options = {}) {
  try {
    const settings = await getCustodySettingsRaw();
    const endpoint = normalizeEndpoint(options.endpoint || settings.endpoint);
    const signer = await getCustodySigningAccount();
    const localWalletId = signer.account.walletId;
    const base = await readCustodyBase(endpoint, localWalletId);
    if (!base?.updatedAt || !base.walletId ||
        (options.walletId && ![localWalletId, base.walletId].includes(options.walletId)) ||
        (base.address && base.address !== signer.boundAddress)) {
      throw new Error(VERSION_REQUIRED);
    }
    const { client } = await versionedClient(settings, signer, options);
    const result = await client.deleteSecret(base.walletId, base.updatedAt);
    if (result?.deleted !== true) throw new Error('未能确认云端备份已删除');
    await removeCustodyBase(endpoint, localWalletId);
    await updateUserSettings({
      custodyEnabled: false,
      custodyLastBackupAt: '',
      custodyLastStatus: null,
      custodyLastConflict: null
    });
    return { success: true, settings: await getCustodySettingsRaw() };
  } catch (error) {
    return custodyFailure(error);
  }
}

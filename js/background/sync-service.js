/**
 * Backup & Sync Service (WebDAV)
 * Builds/merges payloads and syncs encrypted data via WebDAV.
 */

import { encryptObject, decryptObject, hashHex } from '../common/crypto/index.js';
import { readWalletSnapshot, commitWalletSnapshot } from './wallet-snapshot.js';
import { storedAccount } from '../storage/account-storage.js';
import { compareAddresses, normalizeAddressForFamily, isValidAddressForFamily } from '../common/chain/address-normalize.js';
import { getTimestamp } from '../common/utils/time-utils.js';
import {
  getWallets,
  getNetworks,
  getUserSetting,
  updateUserSetting,
  onStorageChanged,
  getContactList,
  saveContact,
  WalletStorageKeys,
  NetworkStorageKeys,
  ContactsStorageKeys
} from '../storage/index.js';
import {
  WALLET_TYPE,
  deriveSubAccount,
  deriveTronSubAccount,
  deriveSolanaSubAccount,
  deriveBitcoinSubAccount,
  getWalletMnemonic
} from './vault.js';
import { ensureTargetUcanToken } from './target-ucan-manager.js';
import { getCachedPassword } from './password-cache.js';
import {
  SYNC_PAYLOAD_VERSION,
  SYNC_SUPPORTED_PAYLOAD_VERSIONS,
  SYNC_FILENAME,
  SYNC_DEBOUNCE_MS,
  DEFAULT_SYNC_ENDPOINT,
  LEGACY_DEFAULT_APP_ID,
  DEFAULT_UCAN_ACTION,
  APP_SCOPE_PREFIX,
  LEGACY_UCAN_RESOURCES,
  AUTO_SYNC_INTERVAL_MS,
  AUTO_SYNC_JITTER_MS,
  AUTO_SYNC_MAX_BACKOFF_MS,
  DEFAULT_LOG_MAX_COUNT,
  DEFAULT_LOG_RETENTION_DAYS,
  LOG_MAX_COUNT_MIN,
  LOG_MAX_COUNT_MAX,
  LOG_RETENTION_MIN_DAYS,
  LOG_RETENTION_MAX_DAYS,
  DAY_MS,
  SETTINGS_KEYS
} from './sync/constants.js';
import {
  joinUrl,
  buildPayloadFilename,
  isLegacyUcanResource,
  normalizeUcanResource,
  normalizeUcanAction,
  normalizeLogMaxCount,
  normalizeLogRetentionDays,
  extractAppIdFromResource,
  getDefaultUcanAppId,
  getDefaultUcanResource,
  normalizeBearerToken
} from './sync/sync-utils.js';

const LEGACY_SYNC_ENDPOINT = 'https://webdav.yeying.pub/dav';
const MISTYPED_SYNC_ENDPOINT = 'https://warenouse.tidukongjian.com/dav';
const MIGRATED_SYNC_ENDPOINT = 'https://warehouse.tidukongjian.com/dav';

// A backup account entry's namespace. v1 entries carry no namespace and are
// treated as EVM (eip155). v2 entries carry namespace/chainKey so non-EVM
// accounts can be validated and re-derived.
function accountNamespace(account) {
  return String(account?.namespace || '').trim().toLowerCase() || 'eip155';
}

export function validateSyncPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid backup payload');
  }
  if (!SYNC_SUPPORTED_PAYLOAD_VERSIONS.includes(payload.version)) {
    throw new Error(`Unsupported backup payload version: ${String(payload.version ?? '')}`);
  }
  if (!Number.isFinite(payload.updatedAt) || payload.updatedAt <= 0) {
    throw new Error('Invalid backup payload timestamp');
  }
  if (!Array.isArray(payload.accounts)) {
    throw new Error('Invalid backup payload accounts');
  }
  for (const account of payload.accounts) {
    if (
      !account ||
      !Number.isInteger(account.index) ||
      account.index < 0 ||
      // Family-aware: EVM entries (incl. legacy v1 without namespace) validate as
      // 0x addresses; Tron/Solana/Bitcoin validate via their family rules.
      !isValidAddressForFamily(account.address, accountNamespace(account))
    ) {
      throw new Error('Invalid backup payload account');
    }
  }
  if (payload.contacts !== undefined && !Array.isArray(payload.contacts)) {
    throw new Error('Invalid backup payload contacts');
  }
  if (payload.networkIds !== undefined && !Array.isArray(payload.networkIds)) {
    throw new Error('Invalid backup payload networks');
  }
  if (payload.profile !== undefined && (!payload.profile || typeof payload.profile !== 'object' || Array.isArray(payload.profile))) {
    throw new Error('Invalid backup payload profile');
  }
  return payload;
}

class BackupSyncService {
  constructor() {
    this._initialized = false;
    this._contexts = new Map(); // walletId => { fingerprint, syncKey }
    this._syncInFlight = false;
    this._dirty = false;
    this._changeVersion = 0;
    this._debounceTimer = null;
    this._unsubscribeStorage = null;
    this._suppressStorageEvents = false;
    this._autoSyncTimer = null;
    this._autoSyncFailures = 0;
    this._remoteMeta = {};
    this._activityLogs = [];
  }

  async init() {
    if (this._initialized) return;
    this._initialized = true;

    this._dirty = await getUserSetting(SETTINGS_KEYS.dirty, false);
    this._remoteMeta = await getUserSetting(SETTINGS_KEYS.remoteMeta, {});
    this._activityLogs = await getUserSetting(SETTINGS_KEYS.logs, []);
    if (!Array.isArray(this._activityLogs)) {
      this._activityLogs = [];
    }
    await this._ensureDefaults();
    await this._compactActivityLogs();
    this._attachStorageListener();
  }

  async onUnlocked(password) {
    await this._prepareContexts(password);
    await this._ensureConfiguredAuth(password);
    await this._handlePendingDelete();
    await this.syncAll('unlock');
    this.startAutoSync();
  }

  async onLocked() {
    try {
      await this.pushAll('lock');
    } catch (error) {
      console.warn('[BackupSync] push on lock failed:', error?.message || error);
    } finally {
      this._contexts.clear();
      this.stopAutoSync();
    }
  }

  markDirty(reason = 'change') {
    this._changeVersion++;
    this._dirty = true;
    updateUserSetting(SETTINGS_KEYS.dirty, true).catch(() => {});
    this._schedulePush(reason);
  }

  async logEvent({ level = 'info', action = '', reason = '', message = '' } = {}) {
    await this._appendActivityLog(this._buildLogEntry({
      level,
      action,
      reason,
      message
    }));
  }

  async compactActivityLogs() {
    await this._compactActivityLogs();
  }

  async syncAll(reason = 'manual') {
    if (!(await this._isEnabled())) return;
    if (this._syncInFlight) return;
    await this._ensureConfiguredAuth();
    this._syncInFlight = true;
    const startedAt = getTimestamp();
    await this._appendActivityLog(this._buildLogEntry({
      level: 'info',
      action: 'sync-start',
      reason,
      message: this._formatSyncMessage('开始', reason)
    }));

    try {
      const walletIds = Array.from(this._contexts.keys());
      for (const walletId of walletIds) {
        await this._syncWallet(walletId, reason);
      }
      await this._appendActivityLog(this._buildLogEntry({
        level: 'info',
        action: 'sync-complete',
        reason,
        message: this._formatSyncMessage('完成', reason),
        durationMs: Math.max(0, getTimestamp() - startedAt)
      }));
    } catch (error) {
      await this._appendActivityLog(this._buildLogEntry({
        level: 'error',
        action: 'sync-error',
        reason,
        message: this._formatSyncErrorMessage(reason, error)
      }));
      throw error;
    } finally {
      this._syncInFlight = false;
    }
  }

  async pushAll(reason = 'manual') {
    if (!(await this._isEnabled())) return;
    if (!this._dirty) return;

    const walletIds = Array.from(this._contexts.keys());
    if (!walletIds.length) return;
    const version = this._changeVersion;
    let allSynchronized = true;
    for (const walletId of walletIds) {
      if ((await this._syncWallet(walletId, reason)) === false) allSynchronized = false;
    }
    if (!allSynchronized || version !== this._changeVersion) return;

    this._dirty = false;
    await updateUserSetting(SETTINGS_KEYS.dirty, false).catch(() => {});
  }

  async disableSync() {
    const hasContexts = this._contexts.size > 0;
    if (hasContexts) {
      await this._deleteRemoteAll().catch(() => {});
      await updateUserSetting(SETTINGS_KEYS.pendingDelete, false).catch(() => {});
    } else {
      await updateUserSetting(SETTINGS_KEYS.pendingDelete, true).catch(() => {});
    }
    this.stopAutoSync();
  }

  async clearRemoteNow() {
    await this._deleteRemoteAll().catch(() => {});
    await this._appendActivityLog(this._buildLogEntry({
      level: 'info',
      action: 'clear-remote',
      reason: 'manual',
      message: '已清除远端备份'
    }));
  }

  async clearActivityLogs() {
    this._activityLogs = [];
    await updateUserSetting(SETTINGS_KEYS.logs, []).catch(() => {});
  }

  startAutoSync() {
    if (this._autoSyncTimer) return;
    this._autoSyncFailures = 0;
    this._scheduleAutoSync();
  }

  stopAutoSync() {
    if (this._autoSyncTimer) {
      clearTimeout(this._autoSyncTimer);
      this._autoSyncTimer = null;
    }
    this._autoSyncFailures = 0;
  }

  async tryStartAutoSync() {
    if (!(await this._isEnabled())) return;
    if (this._autoSyncTimer) return;
    if (this._contexts.size === 0) {
      const password = await this._getCachedPassword();
      if (password) {
        await this._prepareContexts(password);
      }
    }
    this.startAutoSync();
  }

  _scheduleAutoSync() {
    const base = AUTO_SYNC_INTERVAL_MS;
    const backoff = Math.min(base * Math.pow(2, this._autoSyncFailures), AUTO_SYNC_MAX_BACKOFF_MS);
    const jitter = (Math.random() * 2 - 1) * AUTO_SYNC_JITTER_MS;
    const delay = Math.max(30000, backoff + jitter);
    this._autoSyncTimer = setTimeout(() => {
      this._autoSyncTimer = null;
      this._runAutoSync().catch(error => {
        console.warn('[BackupSync] auto sync failed:', error?.message || error);
      });
    }, delay);
  }

  async _runAutoSync() {
    if (!(await this._isEnabled())) {
      this.stopAutoSync();
      return;
    }

    if (this._syncInFlight) {
      this._scheduleAutoSync();
      return;
    }

    const hasAuth = await this._hasAuth();
    if (!hasAuth) {
      this._scheduleAutoSync();
      return;
    }

    const conflicts = await getUserSetting(SETTINGS_KEYS.conflicts, []);
    if (Array.isArray(conflicts) && conflicts.length > 0) {
      this._scheduleAutoSync();
      return;
    }

    if (this._contexts.size === 0) {
      const password = await this._getCachedPassword();
      if (password) {
        await this._prepareContexts(password);
      }
    }

    if (this._contexts.size === 0) {
      this._scheduleAutoSync();
      return;
    }

    try {
      if (this._dirty) {
        await this.syncAll('auto');
      } else {
        await this._pullRemoteIfChanged('auto');
      }
      this._autoSyncFailures = 0;
    } catch (error) {
      this._autoSyncFailures += 1;
      console.warn('[BackupSync] auto sync run failed:', error?.message || error);
      await this._appendActivityLog(this._buildLogEntry({
        level: 'error',
        action: 'auto-sync-error',
        reason: 'auto',
        message: this._formatSyncErrorMessage('auto', error)
      }));
    } finally {
      if (await this._isEnabled()) {
        this._scheduleAutoSync();
      } else {
        this.stopAutoSync();
      }
    }
  }

  // ==================== Internal helpers ====================

  async _prepareContexts(password) {
    const walletsMap = await getWallets();
    const wallets = Object.values(walletsMap || {});

    for (const wallet of wallets) {
      if (!wallet || wallet.type !== WALLET_TYPE.HD) continue;

      try {
        const mnemonic = await getWalletMnemonic(wallet, password);
        const fingerprint = await hashHex(`yeying-sync-id:${mnemonic}`);
        const syncKey = await hashHex(`yeying-sync-key:${mnemonic}`);

        this._contexts.set(wallet.id, { fingerprint, syncKey });
      } catch (error) {
        console.warn('[BackupSync] failed to prepare sync context:', error?.message || error);
      }
    }
  }

  async _syncWallet(walletId, reason) {
    const context = this._contexts.get(walletId);
    if (!context) return false;

    // Every PUT, including a deferred push, needs its own validated GET.
    const condition = {};
    const remotePayload = await this._pullRemote(context, reason, condition);
    if (remotePayload?.rollbackDetected) return false;
    if (remotePayload) {
      await this._applyRemotePayload(walletId, remotePayload, reason);
    }

    return this._pushWallet(walletId, reason, condition);
  }

  async _pullRemoteIfChanged(reason) {
    const walletIds = Array.from(this._contexts.keys());
    for (const walletId of walletIds) {
      const context = this._contexts.get(walletId);
      if (!context) continue;

      const shouldPull = await this._shouldPullRemote(context);
      if (!shouldPull) continue;

      const remotePayload = await this._pullRemote(context, reason).catch(async error => {
        await this._appendActivityLog(this._buildLogEntry({
          level: 'error',
          action: 'pull-error',
          reason,
          message: this._formatSyncErrorMessage(reason, error)
        }));
        return null;
      });
      if (remotePayload) {
        await this._applyRemotePayload(walletId, remotePayload, reason);
      }
    }
  }

  async _shouldPullRemote(context) {
    const probe = await this._probeRemote(context).catch(() => null);
    if (!probe) return true;
    if (!probe.exists) {
      this._clearRemoteMetaEntry(context.fingerprint);
      return false;
    }
    if (probe.bypass) return true;

    const cached = this._getRemoteMetaEntry(context.fingerprint);
    if (!cached) return true;
    if (probe.etag && cached.etag && probe.etag === cached.etag) return false;
    if (!probe.etag && probe.lastModified && cached.lastModified && probe.lastModified === cached.lastModified) {
      return false;
    }
    return true;
  }

  async _pushWallet(walletId, reason, condition) {
    const context = this._contexts.get(walletId);
    if (!context) return false;

    const payload = await this._buildPayload(walletId, reason);
    if (!payload) return false;

    try {
      await this._writeRemote(context, payload, condition);
      await updateUserSetting(SETTINGS_KEYS.lastPushAt, getTimestamp()).catch(() => {});
      await this._appendActivityLog(this._buildLogEntry({
        level: 'info',
        action: 'push',
        reason,
        message: '推送远端备份'
      }));
      return true;
    } catch (error) {
      await this._appendActivityLog(this._buildLogEntry({
        level: 'error',
        action: 'push-error',
        reason,
        message: this._formatSyncErrorMessage(reason, error)
      }));
      throw error;
    }
  }

  async _pullRemote(context, reason = '', condition = null) {
    const primaryPath = await this._payloadPath(context.fingerprint);
    const response = await this._webdavRequest('GET', primaryPath);
    if (!response) throw new Error('WebDAV GET failed');
    if (response.status === 404) {
      if (condition) condition['If-None-Match'] = '*';
      this._clearRemoteMetaEntry(context.fingerprint);
      return null;
    }

    if (!response.ok) {
      throw new Error(`WebDAV GET failed: ${response.status}`);
    }

    const text = await response.text();
    if (!text) throw new Error('WebDAV 备份为空，已停止同步');

    let ciphertext = text;
    try {
      const envelope = JSON.parse(text);
      if (envelope && typeof envelope === 'object' && envelope.ciphertext) {
        ciphertext = envelope.ciphertext;
      }
    } catch {
      // keep raw text as ciphertext
    }

    const payload = validateSyncPayload(await decryptObject(ciphertext, context.syncKey));
    if (await this._checkRemoteRollback(context, payload)) {
      return { rollbackDetected: true };
    }
    const etag = response.headers.get('ETag') || '';
    if (condition) {
      if (!/^"[^"]*"$/.test(etag)) throw new Error('WebDAV 未提供可校验的版本，已停止写入');
      condition['If-Match'] = etag;
    }
    const lastModified = response.headers.get('Last-Modified') || '';
    this._setRemoteMetaEntry(context.fingerprint, {
      etag: etag || undefined,
      lastModified: lastModified || undefined,
      updatedAt: getTimestamp(),
      maxPayloadUpdatedAt: Math.max(
        Number(this._getRemoteMetaEntry(context.fingerprint)?.maxPayloadUpdatedAt || 0),
        Number(payload?.updatedAt || 0)
      )
    });
    await updateUserSetting(SETTINGS_KEYS.lastPullAt, getTimestamp()).catch(() => {});
    await this._appendActivityLog(this._buildLogEntry({
      level: 'info',
      action: 'pull',
      reason,
      message: '拉取远端备份'
    }));
    return payload;
  }

  async _writeRemote(context, payload, condition) {
    if (!condition?.['If-Match'] && condition?.['If-None-Match'] !== '*') throw new Error('WebDAV 缺少备份版本');
    await this._ensureDirectory();

    const ciphertext = await encryptObject(payload, context.syncKey);
    const envelope = {
      version: SYNC_PAYLOAD_VERSION,
      cipher: 'AES-GCM',
      kdf: 'PBKDF2',
      ciphertext
    };

    const body = JSON.stringify(envelope);
    const response = await this._webdavRequest('PUT', await this._payloadPath(context.fingerprint), {
      headers: {
        ...condition,
        'Content-Type': 'application/json'
      },
      body
    });

    if (!response.ok) {
      throw new Error(`WebDAV PUT failed: ${response.status}`);
    }

    const etag = response.headers.get('ETag') || '';
    const lastModified = response.headers.get('Last-Modified') || '';
    this._setRemoteMetaEntry(context.fingerprint, {
      etag: etag || undefined,
      lastModified: lastModified || undefined,
      updatedAt: getTimestamp(),
      maxPayloadUpdatedAt: Number(payload?.updatedAt || 0)
    });
  }

  async _checkRemoteRollback(context, payload) {
    const fingerprint = String(context?.fingerprint || '').trim();
    const remoteUpdatedAt = Number(payload?.updatedAt || 0);
    const maxPayloadUpdatedAt = Number(
      this._getRemoteMetaEntry(fingerprint)?.maxPayloadUpdatedAt || 0
    );
    if (
      !fingerprint ||
      !Number.isFinite(remoteUpdatedAt) ||
      !Number.isFinite(maxPayloadUpdatedAt) ||
      remoteUpdatedAt <= 0 ||
      maxPayloadUpdatedAt <= 0
    ) return false;
    if (remoteUpdatedAt >= maxPayloadUpdatedAt) return false;

    await this._recordConflict({
      id: `remote-rollback:${fingerprint}`,
      type: 'remote-rollback',
      fingerprint,
      localName: new Date(maxPayloadUpdatedAt).toISOString(),
      remoteName: new Date(remoteUpdatedAt).toISOString(),
      localUpdatedAt: maxPayloadUpdatedAt,
      remoteUpdatedAt,
      timestamp: getTimestamp()
    });
    return true;
  }

  async approveRemoteRollback(fingerprint, remoteUpdatedAt) {
    const normalizedFingerprint = String(fingerprint || '').trim();
    const timestamp = Number(remoteUpdatedAt || 0);
    if (!normalizedFingerprint || !Number.isFinite(timestamp) || timestamp <= 0) {
      throw new Error('Invalid remote rollback approval');
    }
    this._setRemoteMetaEntry(normalizedFingerprint, { maxPayloadUpdatedAt: timestamp });
    await updateUserSetting(SETTINGS_KEYS.remoteMeta, this._remoteMeta);
    await this.syncAll('rollback-approved');
  }

  async _buildPayload(walletId, reason) {
    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet || wallet.type !== WALLET_TYPE.HD) return null;

    const accounts = Object.values(snapshot.accounts).filter(item => item.walletId === walletId);
    // v2 family-aware payload: carry ALL accounts (EVM + Tron/Solana/Bitcoin)
    // with their namespace/chainKey so a restoring device can re-derive each one
    // via the correct chain. Within an HD wallet `index` is a single shared
    // counter across chains, so it stays globally unique per account.
    const accountEntries = accounts.map(account => {
      const index = Number.isFinite(account.index) ? account.index : 0;
      const nameUpdatedAt = account.nameUpdatedAt || account.updatedAt || account.createdAt || 0;
      return {
        index,
        address: account.address,
        namespace: accountNamespace(account),
        chainKey: account.chainKey || '',
        coinType: Number.isInteger(account.coinType) ? account.coinType : undefined,
        derivationPath: account.derivationPath || '',
        name: account.name,
        nameUpdatedAt,
        username: account.username || '',
        usernameUpdatedAt: account.usernameUpdatedAt || 0
      };
    });
    // accountCount = max index + 1 across all accounts (shared counter), so the
    // payload stays self-consistent regardless of chain mix.
    const accountCount = accountEntries.reduce((max, entry) => Math.max(max, entry.index + 1), 0);
    const networks = await getNetworks();
    const storedNetworkIds = await getUserSetting(SETTINGS_KEYS.networkIds, []);
    const networkIds = Array.from(new Set([
      ...(Array.isArray(storedNetworkIds) ? storedNetworkIds : []),
      ...(networks || [])
        .map(network => network?.chainIdHex || network?.chainId)
        .filter(Boolean)
        .map(String)
    ]));

    const contacts = await getContactList();
    const contactEntries = (contacts || []).map(contact => ({
      id: contact.id,
      name: contact.name,
      note: contact.note || '',
      address: contact.address,
      updatedAt: contact.updatedAt || contact.createdAt || 0
    }));

    return {
      version: SYNC_PAYLOAD_VERSION,
      updatedAt: getTimestamp(),
      reason,
      accountCount: accountCount || accountEntries.length,
      accounts: accountEntries,
      contacts: contactEntries,
      networkIds,
      networksUpdatedAt: getTimestamp()
    };
  }

  // Re-derive a missing account using the chain that matches its namespace.
  // The BIP44 address index is the shared per-wallet counter; reference (BTC
  // testnet / Solana devnet / Tron shasta…) is parsed from chainKey.
  _deriveAccountForNamespace(wallet, index, remote, password) {
    const namespace = accountNamespace(remote);
    const name = remote.name;
    const reference = String(remote.chainKey || '').split(':')[1] || '';
    switch (namespace) {
      case 'tron':
        return deriveTronSubAccount(wallet, index, name, password, reference ? { tronReference: reference } : {});
      case 'solana':
        return deriveSolanaSubAccount(wallet, index, name, password, reference ? { solanaReference: reference } : {});
      case 'bip122':
      case 'utxo':
        return deriveBitcoinSubAccount(wallet, index, name, password, reference ? { bip122Reference: reference } : {});
      case 'eip155':
        return deriveSubAccount(wallet, index, name, password);
      default:
        console.warn(`[BackupSync] unknown account namespace "${namespace}" at index ${index}, skipping`);
        return null;
    }
  }

  async _applyRemotePayload(walletId, remotePayload, reason) {
    if (!remotePayload || !Array.isArray(remotePayload.accounts)) return;

    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet || wallet.type !== WALLET_TYPE.HD) return;

    const localAccounts = Object.values(snapshot.accounts).filter(item => item.walletId === walletId);
    const localByIndex = new Map();
    localAccounts.forEach(account => {
      const index = Number.isFinite(account.index) ? account.index : 0;
      localByIndex.set(index, account);
    });

    const remoteByIndex = new Map();
    remotePayload.accounts.forEach(account => {
      if (!Number.isSafeInteger(account?.index) || account.index < 0 || remoteByIndex.has(account.index)) {
        throw new Error('WebDAV 备份账户索引无效或重复');
      }
      remoteByIndex.set(account.index, account);
    });

    let changed = false;

    this._suppressStorageEvents = true;
    try {
      for (const [index, remote] of remoteByIndex.entries()) {
        const local = localByIndex.get(index);
        const remoteUpdatedAt = remote.nameUpdatedAt || remote.updatedAt || remote.createdAt || 0;

        if (local) {
          if (accountNamespace(remote) !== accountNamespace(local) ||
              (remote.chainKey && local.chainKey && remote.chainKey !== local.chainKey) ||
              !compareAddresses(remote.address, local.address, accountNamespace(local))) {
            throw new Error('WebDAV 备份与本机账户索引冲突，已停止同步');
          }

          const nextAccount = { ...local };
          let accountChanged = false;
          const localUpdatedAt = local.nameUpdatedAt || local.updatedAt || local.createdAt || 0;
          if (remoteUpdatedAt > localUpdatedAt && remote.name && remote.name !== local.name) {
            nextAccount.name = remote.name;
            nextAccount.nameUpdatedAt = remoteUpdatedAt;
            accountChanged = true;
          } else if (remoteUpdatedAt === localUpdatedAt && remote.name && remote.name !== local.name) {
            await this._recordConflict({
              id: `account:${walletId}:${index}`,
              type: 'account',
              accountId: local.id,
              walletId,
              index,
              localName: local.name || '',
              remoteName: remote.name || '',
              timestamp: remoteUpdatedAt
            });
          }
          const remoteUsernameAt = Number(remote.usernameUpdatedAt || 0);
          const localUsernameAt = Number(local.usernameUpdatedAt || 0);
          if (remoteUsernameAt > localUsernameAt && typeof remote.username === 'string') {
            nextAccount.username = remote.username;
            nextAccount.usernameUpdatedAt = remoteUsernameAt;
            accountChanged = true;
          }
          if (accountChanged) {
            snapshot.accounts[local.id] = nextAccount;
            changed = true;
          }
        } else {
          const password = await this._getCachedPassword();
          if (!password) throw new Error('钱包已锁定，无法恢复 WebDAV 账户');
          const derived = await this._deriveAccountForNamespace(wallet, index, remote, password);
          if (!derived || snapshot.accounts[derived.id] ||
              !compareAddresses(derived.address, remote.address, accountNamespace(remote)) ||
              (remote.chainKey && remote.chainKey !== storedAccount(derived).chainKey)) {
            throw new Error('WebDAV 备份账户派生校验失败，已停止同步');
          }
          if (remoteUpdatedAt) derived.nameUpdatedAt = remoteUpdatedAt;
          if (typeof remote.username === 'string') derived.username = remote.username;
          if (remote.usernameUpdatedAt) derived.usernameUpdatedAt = remote.usernameUpdatedAt;
          snapshot.accounts[derived.id] = storedAccount(derived);
          wallet.accountCount = (wallet.accountCount ?? localAccounts.length) + 1;
          changed = true;
        }
      }
      if (changed) await commitWalletSnapshot(snapshot);

      await this._mergeContacts(remotePayload.contacts || []);
      await this._mergeNetworkIds(remotePayload.networkIds || []);
    } finally {
      this._suppressStorageEvents = false;
    }

    if (changed) {
      this._dirty = true;
      updateUserSetting(SETTINGS_KEYS.dirty, true).catch(() => {});
    }
  }

  _attachStorageListener() {
    if (this._unsubscribeStorage) return;

    this._unsubscribeStorage = onStorageChanged((changes, areaName) => {
      if (areaName !== 'local') return;
      if (this._suppressStorageEvents) return;

      const keys = Object.keys(changes || {});
      const relevant = keys.some(key => [
        WalletStorageKeys.ACCOUNTS,
        WalletStorageKeys.WALLETS,
        NetworkStorageKeys.NETWORKS,
        ContactsStorageKeys.CONTACTS
      ].includes(key));

      if (relevant) {
        this.markDirty('storage-change');
      }
    });
  }

  _schedulePush(reason) {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }

    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.pushAll(`debounced:${reason}`).catch(async error => {
        console.warn('[BackupSync] debounced push failed:', error?.message || error);
        await this._appendActivityLog(this._buildLogEntry({
          level: 'error',
          action: 'push-error',
          reason: `debounced:${reason}`,
          message: this._formatSyncErrorMessage(`debounced:${reason}`, error)
        }));
      });
    }, SYNC_DEBOUNCE_MS);
  }

  async _ensureDirectory() {
    const prefix = await this._getAppScopePrefix();
    if (!prefix) return;
    await this._mkcol(this._dirPath(prefix));
  }

  async _mkcol(path) {
    const response = await this._webdavRequest('MKCOL', path);
    if (!response) return;
    if (response.ok) return;
    if ([405, 409].includes(response.status)) return;
    throw new Error(`MKCOL failed: ${response.status}`);
  }

  async _probeRemote(context) {
    const primaryPath = await this._payloadPath(context.fingerprint);
    const primaryProbe = await this._probePath(primaryPath);
    if (primaryProbe?.exists || primaryProbe?.bypass) {
      return { ...primaryProbe, path: primaryPath };
    }
    if (primaryProbe && !primaryProbe.exists) {
      return { exists: false };
    }
    return null;
  }

  async _probePath(path) {
    const response = await this._webdavRequest('HEAD', path, {
      headers: {
        'Cache-Control': 'no-cache'
      }
    });
    if (!response) return null;
    if (response.status === 404) return { exists: false };
    if ([405, 501].includes(response.status)) {
      return { exists: true, bypass: true };
    }
    if (!response.ok) {
      throw new Error(`WebDAV HEAD failed: ${response.status}`);
    }
    const etag = response.headers.get('ETag') || '';
    const lastModified = response.headers.get('Last-Modified') || '';
    return { exists: true, etag, lastModified };
  }

  async _webdavRequest(method, path, options = {}) {
    const endpoint = await this._resolveBaseEndpoint();
    if (!endpoint) {
      return null;
    }

    const url = joinUrl(endpoint, path);
    const headers = new Headers(options.headers || {});

    const authHeader = await this._getAuthHeader();
    if (authHeader) {
      headers.set('Authorization', authHeader);
    }

    return fetch(url, {
      method,
      headers,
      body: options.body
    });
  }

  async _getAuthHeader() {
    const mode = await getUserSetting(SETTINGS_KEYS.authMode, 'ucan');

    if (mode === 'basic') {
      const basic = await getUserSetting(SETTINGS_KEYS.basicAuth, '');
      if (basic) {
        return basic.startsWith('Basic ') ? basic : `Basic ${basic}`;
      }
      return '';
    }

    if (mode === 'ucan') {
      const token = normalizeBearerToken(await getUserSetting(SETTINGS_KEYS.ucanToken, ''));
      return token ? `Bearer ${token}` : '';
    }

    const token = normalizeBearerToken(await getUserSetting(SETTINGS_KEYS.authToken, ''));
    return token ? `Bearer ${token}` : '';
  }

  async _hasAuth() {
    const mode = await getUserSetting(SETTINGS_KEYS.authMode, 'ucan');
    if (mode === 'basic') {
      const basic = await getUserSetting(SETTINGS_KEYS.basicAuth, '');
      return Boolean(basic);
    }
    if (mode === 'ucan') {
      const token = await getUserSetting(SETTINGS_KEYS.ucanToken, '');
      return Boolean(token);
    }
    const token = await getUserSetting(SETTINGS_KEYS.authToken, '');
    return Boolean(token);
  }

  async _isEnabled() {
    const enabled = await getUserSetting(SETTINGS_KEYS.enabled, true);
    const endpoint = await getUserSetting(SETTINGS_KEYS.endpoint, '');
    return Boolean(enabled && endpoint);
  }

  _getRemoteMetaEntry(fingerprint) {
    const meta = this._remoteMeta || {};
    const entry = meta[fingerprint];
    if (!entry || typeof entry !== 'object') return null;
    return entry;
  }

  _setRemoteMetaEntry(fingerprint, entry) {
    if (!fingerprint) return;
    const meta = this._remoteMeta && typeof this._remoteMeta === 'object' ? this._remoteMeta : {};
    meta[fingerprint] = {
      ...(meta[fingerprint] || {}),
      ...entry
    };
    this._remoteMeta = meta;
    updateUserSetting(SETTINGS_KEYS.remoteMeta, meta).catch(() => {});
  }

  _clearRemoteMetaEntry(fingerprint) {
    if (!fingerprint) return;
    const meta = this._remoteMeta && typeof this._remoteMeta === 'object' ? this._remoteMeta : {};
    if (!(fingerprint in meta)) return;
    delete meta[fingerprint];
    this._remoteMeta = meta;
    updateUserSetting(SETTINGS_KEYS.remoteMeta, meta).catch(() => {});
  }

  async _ensureDefaults() {
    const endpoint = await getUserSetting(SETTINGS_KEYS.endpoint, '');
    if (!endpoint) {
      await updateUserSetting(SETTINGS_KEYS.endpoint, DEFAULT_SYNC_ENDPOINT).catch(() => {});
    } else if (endpoint === LEGACY_SYNC_ENDPOINT || endpoint === MISTYPED_SYNC_ENDPOINT) {
      await updateUserSetting(SETTINGS_KEYS.endpoint, MIGRATED_SYNC_ENDPOINT).catch(() => {});
    }

    const mode = await getUserSetting(SETTINGS_KEYS.authMode, '');
    if (!mode) {
      await updateUserSetting(SETTINGS_KEYS.authMode, 'ucan').catch(() => {});
    }

    const rawResource = await getUserSetting(SETTINGS_KEYS.ucanResource, '');
    const legacyResource = isLegacyUcanResource(rawResource);
    const normalizedResource = normalizeUcanResource(rawResource);
    if (normalizedResource !== rawResource) {
      await updateUserSetting(SETTINGS_KEYS.ucanResource, normalizedResource).catch(() => {});
    }

    const rawAction = await getUserSetting(SETTINGS_KEYS.ucanAction, '');
    const normalizedAction = normalizeUcanAction(rawAction, { forceDefault: legacyResource });
    if (normalizedAction !== rawAction) {
      await updateUserSetting(SETTINGS_KEYS.ucanAction, normalizedAction).catch(() => {});
    }

    if (legacyResource) {
      const existingToken = await getUserSetting(SETTINGS_KEYS.ucanToken, '');
      if (existingToken) {
        await updateUserSetting(SETTINGS_KEYS.ucanToken, '').catch(() => {});
      }
    }

    const enabled = await getUserSetting(SETTINGS_KEYS.enabled, null);
    if (enabled === null) {
      await updateUserSetting(SETTINGS_KEYS.enabled, true).catch(() => {});
    }

    const maxCount = await getUserSetting(SETTINGS_KEYS.logMaxCount, null);
    if (maxCount === null) {
      await updateUserSetting(SETTINGS_KEYS.logMaxCount, DEFAULT_LOG_MAX_COUNT).catch(() => {});
    }

    const retentionDays = await getUserSetting(SETTINGS_KEYS.logRetentionDays, null);
    if (retentionDays === null) {
      await updateUserSetting(SETTINGS_KEYS.logRetentionDays, DEFAULT_LOG_RETENTION_DAYS).catch(() => {});
    }
  }

  async _resolveBaseEndpoint() {
    let endpoint = await getUserSetting(SETTINGS_KEYS.endpoint, '');
    if (endpoint === LEGACY_SYNC_ENDPOINT || endpoint === MISTYPED_SYNC_ENDPOINT) {
      endpoint = MIGRATED_SYNC_ENDPOINT;
      await updateUserSetting(SETTINGS_KEYS.endpoint, endpoint).catch(() => {});
    }
    if (!endpoint) return '';

    const appId = await this._getAppScopeAppId();
    if (!appId) return endpoint;
    try {
      const url = new URL(endpoint);
      const pathname = url.pathname || '';
      const marker = `/${APP_SCOPE_PREFIX}/`;
      const idx = pathname.indexOf(marker);
      if (idx >= 0) {
        const rest = pathname.slice(idx + marker.length);
        const appSegment = rest.split('/')[0];
        if (appSegment === appId) {
          const basePath = pathname.slice(0, idx) || '/';
          url.pathname = basePath;
          url.search = '';
          url.hash = '';
          return url.toString();
        }
      }
    } catch {
      return endpoint;
    }

    return endpoint;
  }

  async _handlePendingDelete() {
    const pending = await getUserSetting(SETTINGS_KEYS.pendingDelete, false);
    if (!pending) return;
    await this._deleteRemoteAll().catch(() => {});
    await updateUserSetting(SETTINGS_KEYS.pendingDelete, false).catch(() => {});
  }

  async _deleteRemoteAll() {
    const contexts = Array.from(this._contexts.values());
    for (const context of contexts) {
      await this._deleteRemote(context).catch(() => {});
    }
  }

  async _deleteRemote(context) {
    const primaryPath = await this._payloadPath(context.fingerprint);
    const response = await this._webdavRequest('DELETE', primaryPath);
    if (!response) return;
    if (!response.ok && response.status !== 404) {
      throw new Error(`WebDAV DELETE failed: ${response.status}`);
    }
    this._clearRemoteMetaEntry(context.fingerprint);
  }

  async _mergeContacts(remoteContacts) {
    if (!Array.isArray(remoteContacts) || remoteContacts.length === 0) return;

    const localContacts = await getContactList();
    const localById = new Map();
    const localByAddress = new Map();

    (localContacts || []).forEach(contact => {
      if (!contact) return;
      if (contact.id) {
        localById.set(contact.id, contact);
      }
      // family-aware key：EVM 大小写折叠，Tron 保留 Base58 原始形式。
      // v1 联系人 record 没有 namespace 字段，按 eip155 处理；导入链路
      // 写 record 时补 namespace 后自动切到正确分支。
      const addr = normalizeAddressForFamily(
        contact.address,
        contact.namespace || 'eip155',
      );
      if (addr) {
        localByAddress.set(addr, contact);
      }
    });

    let changed = false;

    for (const remote of remoteContacts) {
      if (!remote) continue;
      const remoteAddr = normalizeAddressForFamily(
        remote.address,
        remote.namespace || 'eip155',
      );
      if (!remoteAddr) continue;

      const remoteUpdatedAt = remote.updatedAt || remote.createdAt || 0;
      const byId = remote.id ? localById.get(remote.id) : null;
      const byAddr = localByAddress.get(remoteAddr);
      const local = byId || byAddr;

      if (local) {
        const localUpdatedAt = local.updatedAt || local.createdAt || 0;
        if (remoteUpdatedAt > localUpdatedAt) {
          const updated = {
            ...local,
            id: local.id,
            name: remote.name || local.name,
            note: remote.note || '',
            address: remote.address || local.address,
            namespace: remote.namespace || local.namespace || 'eip155',
            updatedAt: remoteUpdatedAt
          };
          await saveContact(updated);
          changed = true;
        } else if (remoteUpdatedAt === localUpdatedAt && (remote.name || '') !== (local.name || '')) {
          await this._recordConflict({
            id: `contact:${local.id}`,
            type: 'contact',
            contactId: local.id,
            address: local.address,
            localName: local.name || '',
            localNote: local.note || '',
            remoteName: remote.name || '',
            remoteNote: remote.note || '',
            timestamp: remoteUpdatedAt
          });
        }
        continue;
      }

      const newId = this._resolveContactId(remote.id, localById);
      const contact = {
        id: newId,
        name: remote.name || '',
        note: remote.note || '',
        address: remote.address,
        namespace: remote.namespace || 'eip155',
        createdAt: remoteUpdatedAt || Date.now(),
        updatedAt: remoteUpdatedAt || Date.now()
      };
      await saveContact(contact);
      localById.set(contact.id, contact);
      localByAddress.set(remoteAddr, contact);
      changed = true;
    }

    if (changed) {
      this._dirty = true;
      updateUserSetting(SETTINGS_KEYS.dirty, true).catch(() => {});
    }
  }

  async _mergeNetworkIds(remoteNetworkIds) {
    if (!Array.isArray(remoteNetworkIds) || remoteNetworkIds.length === 0) return;
    const storedNetworkIds = await getUserSetting(SETTINGS_KEYS.networkIds, []);
    const union = Array.from(new Set([
      ...(Array.isArray(storedNetworkIds) ? storedNetworkIds : []),
      ...remoteNetworkIds.map(String)
    ]));
    if (JSON.stringify(union) !== JSON.stringify(storedNetworkIds || [])) {
      await updateUserSetting(SETTINGS_KEYS.networkIds, union).catch(() => {});
      this._dirty = true;
      updateUserSetting(SETTINGS_KEYS.dirty, true).catch(() => {});
    }
  }

  async _recordConflict(conflict) {
    if (!conflict || !conflict.id) return;
    const conflicts = await getUserSetting(SETTINGS_KEYS.conflicts, []);
    const list = Array.isArray(conflicts) ? [...conflicts] : [];
    if (!list.some(item => item?.id === conflict.id)) {
      list.push(conflict);
      await updateUserSetting(SETTINGS_KEYS.conflicts, list).catch(() => {});
      const summary = conflict.type === 'contact'
        ? '发现联系人冲突'
        : conflict.type === 'remote-rollback'
          ? '检测到远端备份版本回退'
        : '发现账户冲突';
      await this._appendActivityLog(this._buildLogEntry({
        level: 'warn',
        action: 'conflict',
        reason: '',
        message: summary
      }));
    }
  }

  _formatSyncMessage(action, reason = '') {
    const label = this._formatSyncReason(reason);
    if (label) {
      return `${label}同步${action}`;
    }
    return `同步${action}`;
  }

  _formatSyncErrorMessage(reason, error) {
    const base = this._formatSyncMessage('失败', reason);
    const message = error?.message || error;
    if (!message) return base;
    return `${base}: ${message}`;
  }

  _formatSyncReason(reason = '') {
    if (!reason) return '';
    if (reason.startsWith('debounced:')) {
      const detail = reason.slice('debounced:'.length);
      return detail ? `本地变更(${detail})` : '本地变更';
    }
    switch (reason) {
      case 'manual':
        return '手动';
      case 'auto':
        return '自动';
      case 'unlock':
        return '解锁';
      case 'lock':
        return '锁定';
      default:
        return reason;
    }
  }

  _buildLogEntry({ level = 'info', action = '', reason = '', message = '', durationMs = null } = {}) {
    const random = Math.random().toString(36).slice(2, 8);
    const entry = {
      id: `sync_${Date.now()}_${random}`,
      time: getTimestamp(),
      level,
      action,
      reason,
      message
    };
    if (Number.isFinite(durationMs)) {
      entry.durationMs = durationMs;
    }
    return entry;
  }

  async _appendActivityLog(entry) {
    if (!entry) return;
    try {
      const logs = Array.isArray(this._activityLogs) ? [...this._activityLogs] : [];
      logs.unshift(entry);
      const nextLogs = await this._applyLogRetention(logs);
      this._activityLogs = nextLogs;
      await updateUserSetting(SETTINGS_KEYS.logs, nextLogs);
    } catch (error) {
      console.warn('[BackupSync] append activity log failed:', error?.message || error);
    }
  }

  async _applyLogRetention(logs) {
    const { maxCount, retentionDays } = await this._getLogRetentionConfig();
    let next = Array.isArray(logs) ? [...logs] : [];
    if (retentionDays > 0) {
      const cutoff = getTimestamp() - retentionDays * DAY_MS;
      next = next.filter(entry => !entry?.time || entry.time >= cutoff);
    }
    if (next.length > maxCount) {
      next.length = maxCount;
    }
    return next;
  }

  async _getLogRetentionConfig() {
    const rawMax = await getUserSetting(SETTINGS_KEYS.logMaxCount, DEFAULT_LOG_MAX_COUNT);
    const rawDays = await getUserSetting(SETTINGS_KEYS.logRetentionDays, DEFAULT_LOG_RETENTION_DAYS);
    return {
      maxCount: normalizeLogMaxCount(rawMax),
      retentionDays: normalizeLogRetentionDays(rawDays)
    };
  }

  async _compactActivityLogs() {
    const logs = Array.isArray(this._activityLogs) ? [...this._activityLogs] : [];
    const nextLogs = await this._applyLogRetention(logs);
    if (nextLogs.length !== logs.length) {
      this._activityLogs = nextLogs;
      await updateUserSetting(SETTINGS_KEYS.logs, nextLogs).catch(() => {});
    }
  }

  _resolveContactId(remoteId, localById) {
    if (remoteId && !localById.has(remoteId)) {
      return remoteId;
    }
    const random = Math.random().toString(36).slice(2, 8);
    return `contact_${Date.now()}_${random}`;
  }

  async _getCachedPassword() {
    return getCachedPassword();
  }

  async _ensureConfiguredAuth(password) {
    const mode = String(await getUserSetting(SETTINGS_KEYS.authMode, 'ucan')).toLowerCase();
    if (mode !== 'ucan') return;
    const endpoint = await this._resolveBaseEndpoint();
    if (!endpoint) return;
    const resource = normalizeUcanResource(await getUserSetting(
      SETTINGS_KEYS.ucanResource,
      getDefaultUcanResource()
    ));
    const action = normalizeUcanAction(await getUserSetting(
      SETTINGS_KEYS.ucanAction,
      DEFAULT_UCAN_ACTION
    ));
    await ensureTargetUcanToken({
      endpoint,
      tokenSettingKey: SETTINGS_KEYS.ucanToken,
      audienceSettingKey: SETTINGS_KEYS.ucanAudience,
      resourceSettingKey: SETTINGS_KEYS.ucanResource,
      actionSettingKey: SETTINGS_KEYS.ucanAction,
      defaultResource: resource,
      defaultAction: action,
      password
    });
  }

  async _payloadPath(fingerprint) {
    const prefix = await this._getAppScopePrefix();
    const filename = buildPayloadFilename(fingerprint);
    return `${prefix}${filename}`;
  }

  async _getAppScopeAppId() {
    const rawResource = await getUserSetting(SETTINGS_KEYS.ucanResource, '');
    const resource = normalizeUcanResource(rawResource);
    return extractAppIdFromResource(resource);
  }

  async _getAppScopePrefix() {
    const appId = await this._getAppScopeAppId();
    if (!appId) return '';
    return `${APP_SCOPE_PREFIX}/${appId}/`;
  }

  _dirPath(path) {
    return path.endsWith('/') ? path : `${path}/`;
  }
}

export const backupSyncService = new BackupSyncService();

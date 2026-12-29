/**
 * MPC service: device identity + key management (stage 1 scaffold).
 */

import { encryptObject, decryptObject } from '../common/crypto/index.js';
import { withStorageWrite } from '../storage/storage-base.js';
import { normalizeAddressForFamily, addressDidMethod } from '../common/chain/address-normalize.js';
import { generateId } from '../common/utils/index.js';
import { getTimestamp } from '../common/utils/time-utils.js';
import {
  getUserSetting,
  getSelectedAccount,
  getMpcDeviceId,
  setMpcDeviceId,
  getMpcDeviceKeys,
  getMpcDeviceKey,
  saveMpcDeviceKey,
  getMpcParticipant,
  saveMpcParticipant,
  getMpcWallet,
  saveMpcWallet,
  getMpcWalletList,
  getMpcKeyShares,
  getMpcKeyShare,
  saveMpcKeyShare,
  getMpcSession,
  saveMpcSession,
  getMpcSessionList,
  getMpcWireState,
  getMpcWireStateList,
  saveMpcWireState,
  deleteMpcWireState,
  getMpcWireStateEncryptionKey,
  setMpcWireStateEncryptionKey,
  MpcStorageKeys,
  setStorage,
  getMpcSignRequests,
  getMpcSignRequest,
  saveMpcSignRequest,
  getMpcMessage,
  getMpcMessages,
  saveMpcMessage,
  appendMpcAuditLog,
  getMpcAuditExportConfig,
  saveMpcAuditExportConfig,
  getMpcAuditExportQueue,
  setMpcAuditExportQueue
} from '../storage/index.js';
import { MpcCoordinatorClient } from './mpc-coordinator-client.js';
import { getCachedPassword } from './password-cache.js';
import { ensureTargetUcanToken } from './target-ucan-manager.js';
import {
  getCoordinatorSigningAccount,
  isMpcAccount,
  getUnlockedCoordinatorSigningAccount
} from './coordinator-signing-account.js';
import {
  MPC_SIGNING_ALG,
  MPC_E2E_ALG,
  formatKeyWithPrefix,
  stripKeyPrefix,
  generateSigningKeyPair,
  generateE2eKeyPair,
  exportPublicKeyRawBase64,
  exportPrivateKeyJwk,
  importPrivateKeyJwk,
  importPublicKeyRawBase64,
  encryptEnvelope,
  decryptEnvelope
} from './mpc-crypto.js';
import { createActionSignature } from './action-signature.js';
import {
  MpcTssStateMachineAdapter,
  getMpcTssEngine,
  handleMpcKeygenMessage,
  handleMpcSignMessage
} from './mpc-tss-engine.js';
import { createMpcWireMessage, inferMpcWireRound } from './mpc-wire-protocol.js';
import { MpcWireSessionRunner } from './mpc-wire-session-runner.js';
import { rsvToSignatureHex } from '../chain/adapters/evm/secp256k1-utils.js';

const DEFAULT_MPC_COORDINATOR_ENDPOINT = 'https://node.yeying.pub';
const DEFAULT_MPC_UCAN_RESOURCE = 'mpc';
const DEFAULT_MPC_UCAN_ACTION = 'coordinate';
const DEFAULT_MPC_UCAN_TTL_HOURS = 24;
const MPC_IGNORED_INVITES_SETTING = 'mpcIgnoredInviteIds';
const MPC_SESSION_ACTIVE_STATUSES = new Set(['active', 'completed', 'complete', 'succeeded', 'success']);
const MPC_SESSION_READY_STATUSES = new Set(['ready']);
const MPC_SESSION_RUNNING_STATUSES = new Set(['rounds', 'running', 'in_progress', 'in-progress', 'keygen_running']);
const MPC_SESSION_FAILED_STATUSES = new Set(['failed', 'error']);
const MPC_SESSION_INTERRUPTED_STATUSES = new Set(['interrupted', 'keygen_interrupted']);
const MPC_SESSION_CLOSED_STATUSES = new Set([
  ...MPC_SESSION_FAILED_STATUSES, ...MPC_SESSION_INTERRUPTED_STATUSES,
  'keygen_failed', 'expired', 'rejected', 'cancelled', 'canceled'
]);
const INVALID_MPC_WALLET_NAMES = new Set(['MPC 钱包创建邀请', 'MPC 钱包邀请']);
const MPC_WIRE_PUMP_INTERVAL_MS = 1000;
const MPC_WIRE_PUMP_MAX_TICKS = Number.POSITIVE_INFINITY;
const MPC_WIRE_PUMP_MAX_IDLE_TICKS = Number.POSITIVE_INFINITY;
// MPC participation has no implicit wall-clock timeout. A session may carry
// an explicit expiry or auxInfoWaitTimeoutMs when the initiator sets one.
const MPC_AUX_INFO_WIRE_PUMP_MAX_TICKS = Number.POSITIVE_INFINITY;
const MPC_AUX_INFO_WIRE_PUMP_MAX_IDLE_TICKS = Number.POSITIVE_INFINITY;
const MPC_AUX_INFO_DEADLINE_MS = 0;
// Maximum number of generational aux-info retries before giving up with
// `wire-aux-info-retry-exhausted` audit. Bounds retry storms when the remote
// aux-info WASM cannot converge.
const MPC_AUX_INFO_MAX_GENERATIONS = 3;
const MPC_AUX_INFO_WATCHDOG_ALARM = 'mpc-aux-info-watchdog';
const MPC_AUX_INFO_DEADLINE_EXCEEDED = 'MPC_AUX_INFO_DEADLINE_EXCEEDED';
const MPC_AUX_INFO_PUMP_BUDGET_EXCEEDED = 'MPC_AUX_INFO_PUMP_BUDGET_EXCEEDED';
const MPC_AUX_INFO_IDLE_TIMEOUT = 'MPC_AUX_INFO_IDLE_TIMEOUT';
const MPC_AUX_INFO_RETRY_EXHAUSTED = 'MPC_AUX_INFO_RETRY_EXHAUSTED';

function logMpcDebug(event, data = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (['share', 'keyShare', 'completeKeyShare', 'auxInfo', 'payload', 'messagePayload', 'encryptedPayload'].includes(key)) {
      safe[key] = '[redacted]';
    } else {
      safe[key] = value;
    }
  }
  console.info('[MPC_DEBUG]', event, safe);
}

function getWireMessageSequence(item) {
  const candidates = [
    item?.seq,
    item?.message?.seq,
    item?.response?.seq,
    item?.envelope?.sequence,
    item?.message?.envelope?.sequence,
    item?.response?.envelope?.sequence
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

function getFirstSentWireSequence(started) {
  const messages = [
    ...(Array.isArray(started?.messages) ? started.messages : []),
    ...(Array.isArray(started?.sent) ? started.sent : [])
  ];
  const sequences = messages
    .map(getWireMessageSequence)
    .filter((value) => Number.isFinite(value) && value > 0);
  return sequences.length ? Math.min(...sequences) : null;
}

function normalizeMpcVersion(value, fallback = 1) {
  const version = Number(value);
  if (Number.isInteger(version) && version > 0) {
    return version;
  }
  return fallback;
}

function getHighestMpcVersion(...values) {
  return values.reduce((highest, value) => {
    const version = Number(value);
    return Number.isInteger(version) && version > highest ? version : highest;
  }, 1);
}

function parseMpcTimestamp(value) {
  if (value === null || value === undefined || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric > 0 ? numeric : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function resolveMpcWaitDeadlineAt({ session, wallet, startedAt, timeoutMs = 0 } = {}) {
  const configuredTimeout = Number(
    timeoutMs
    || session?.auxInfoWaitTimeoutMs
    || session?.waitTimeoutMs
    || wallet?.auxInfoWaitTimeoutMs
    || wallet?.waitTimeoutMs
    || 0
  );
  const startTime = parseMpcTimestamp(startedAt);
  const expiryTimes = [
    Number.isFinite(configuredTimeout) && configuredTimeout > 0 && startTime > 0 ? startTime + configuredTimeout : 0,
    parseMpcTimestamp(session?.expiresAt),
    parseMpcTimestamp(wallet?.expiresAt)
  ].filter(timestamp => timestamp > 0);
  return expiryTimes.length ? Math.min(...expiryTimes) : 0;
}

function summarizeMpcWireMessages(messages = []) {
  return (Array.isArray(messages) ? messages : []).slice(0, 8).map((message) => ({
    seq: Number(message?.seq ?? message?.envelope?.sequence ?? 0),
    protocol: String(message?.envelope?.protocol || message?.type || '').trim(),
    requestId: String(message?.envelope?.request_id || '').trim(),
    senderIndex: Number.isInteger(Number(message?.envelope?.sender_index ?? message?.from ?? message?.sender))
      ? Number(message?.envelope?.sender_index ?? message?.from ?? message?.sender)
      : null,
    round: Number(message?.round ?? inferMpcWireRound(message?.envelope?.payload) ?? 0),
    payload: message?.envelope?.payload && typeof message.envelope.payload === 'object'
      ? Object.keys(message.envelope.payload)[0] || ''
      : '',
    skipReason: message?.skipReason || ''
  }));
}

class MpcService {
  constructor() {
    this._initialized = false;
    this._deviceId = null;
    this._deviceKeys = null;
    this._coordinator = new MpcCoordinatorClient({
      endpoint: '',
      getToken: async () => await getUserSetting('mpcCoordinatorUcanToken', '')
    });
    this._streams = new Map();
    this._streamStarts = new Map();
    this._streamControllers = new Map();
    this._streamReconnectTimers = new Map();
    this._streamReconnectAttempts = new Map();
    this._isUnlocked = false;
    this._wireStateEncryptionPassword = '';
    this._wireStateEncryptionKeyPersisted = false;
    this._wireStateEncryptionKeyPromise = null;
    this._streamCursors = new Map();
    this._streamEventChains = new Map();
    this._exportInFlight = false;
    this._keygenStarts = new Set();
    this._wireTicks = new Map();
    this._waitingForSigningParties = new Set();
    this._wireSessionCursors = new Map();
    this._wireSessionAdapters = new Map();
    this._wireSessionPumps = new Map();
    this._auxInfoStartsInFlight = new Map();
  }

  async init() {
    if (this._initialized) return;
    this._initialized = true;
    this._deviceId = await getMpcDeviceId();
    const endpoint = await getUserSetting('mpcCoordinatorEndpoint', DEFAULT_MPC_COORDINATOR_ENDPOINT);
    if (endpoint) {
      this._coordinator.setEndpoint(endpoint);
    }
  }

  async onUnlocked(password) {
    await this.init();
    if (!password) return;
    this._isUnlocked = true;
    try {
      await this.ensureDeviceKeys(password);
      await this._ensureWireStateEncryptionKey(password);
      await this._migrateLegacyWireSnapshots();
    } catch (error) {
      await this.onLocked();
      throw error;
    }
    await this._stopOrphanedSessionStreams();
    // MPC has no user-facing enable switch. Prepare its coordinator session
    // as part of wallet unlock so notifications are authorized immediately.
    await this._ensureCoordinatorToken({ password });
    await this._recoverStaleAuxInfoSessions(password).catch((error) => {
      logMpcDebug('aux-info:unlock-watchdog-failed', {
        error: error?.message || String(error || '')
      });
    });
    await this._resumePendingAuxInfoWallets(password).catch((error) => {
      logMpcDebug('aux-info:unlock-resume-failed', {
        error: error?.message || String(error || '')
      });
    });
    await this._resumePendingMpcSessions(password).catch((error) => {
      logMpcDebug('session:unlock-resume-failed', {
        error: error?.message || String(error || '')
      });
    });
  }

  async _stopOrphanedSessionStreams() {
    const wallets = await getMpcWalletList();
    const walletIds = new Set(wallets.map(wallet => String(wallet.id || '').trim()));
    const sessions = await getMpcSessionList();
    const liveSessionIds = new Set(sessions
      .filter(session => walletIds.has(String(session.walletId || '').trim()))
      .map(session => String(session.id || '').trim()));
    const subscribedIds = new Set([
      ...this._streams.keys(), ...this._streamStarts.keys(), ...this._streamControllers.keys(), ...this._streamReconnectTimers.keys()
    ]);
    for (const id of subscribedIds) {
      if (!liveSessionIds.has(id)) await this.stopEventStream(id);
    }
    return walletIds;
  }

  async _resumePendingMpcSessions(password) {
    const walletIds = await this._stopOrphanedSessionStreams();
    const sessions = await getMpcSessionList();
    let resumed = 0;
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const sessionId = String(session?.id || '').trim();
      const status = String(session?.status || '').trim().toLowerCase();
      if (!sessionId || !walletIds.has(String(session?.walletId || '').trim())
        || MPC_SESSION_CLOSED_STATUSES.has(status)) continue;
      // A completed keygen session still carries this wallet's signing traffic.
      if (session.type !== 'keygen' && MPC_SESSION_ACTIVE_STATUSES.has(status)) continue;

      await this.startEventStream(sessionId, {
        password,
        cursor: session?.streamCursor || ''
      }).catch((error) => {
        logMpcDebug('session:unlock-stream-resume-failed', {
          sessionId,
          error: error?.message || String(error || '')
        });
      });

      if (
        String(session?.type || '').trim().toLowerCase() === 'keygen'
        && (MPC_SESSION_READY_STATUSES.has(status) || MPC_SESSION_RUNNING_STATUSES.has(status))
      ) {
        await this._maybeStartKeygen(session, { password }).catch((error) => {
          logMpcDebug('keygen:unlock-resume-failed', {
            sessionId,
            error: error?.message || String(error || '')
          });
        });
      }
      resumed += 1;
    }

    let pendingSignRequests = 0;
    if (resumed) {
      // Collect the pending IDs before advancing any request, since completion
      // changes the size and offsets of the coordinator's pending result set.
      const pendingIds = new Set();
      const pageSize = 50;
      for (let page = 1; ; page++) {
        const batch = await this.listSignRequests({ password, status: 'pending', pageSize, page });
        for (const item of batch.items) pendingIds.add(item.id);
        if (!batch.items.length || page * pageSize >= batch.page.total) break;
      }
      for (const requestId of pendingIds) {
        const result = await this.processPendingWireSignRequests({ requestId, syncRemote: false, password });
        const item = result?.processed?.find((entry) => entry.requestId === requestId);
        await this._appendAuditLog({
          sessionId: item?.sessionId || '',
          level: item?.status === 'skipped' ? 'warn' : 'info',
          action: item?.status === 'skipped' ? 'sign-request-resume-skipped' : 'sign-request-resumed',
          message: item?.error || '解锁后已恢复待处理 MPC 签名请求',
          metadata: {
            requestId,
            status: item?.status || 'missing',
            tickCount: item?.tickCount || 0
          }
        }).catch(() => null);
      }
      pendingSignRequests = pendingIds.size;
    }
    return { resumed, pendingSignRequests };
  }

  async _resolveLatestRemoteAuxInfoContext({ session, keyShare } = {}) {
    const sessionId = String(session?.id || '').trim();
    if (!sessionId) return { remoteGeneration: 0, remoteSenderIndex: -1 };
    let localMessages = [];
    try {
      const messages = await getMpcMessages();
      localMessages = Object.values(messages || {}).filter((message) => (
        String(message?.sessionId || '').trim() === sessionId
      ));
    } catch { /* best-effort */ }

    const localParticipantIndex = Number.isInteger(Number(keyShare?.participantIndex))
      ? Number(keyShare.participantIndex)
      : -1;
    let remoteGeneration = 0;
    let remoteSenderIndex = -1;
    const observe = (message) => {
      const envelope = message?.envelope;
      const sender = Number(envelope?.sender_index ?? message?.sender);
      if (envelope?.protocol !== 'aux-info' || !Number.isInteger(sender) || sender < 0 || sender === localParticipantIndex) return;
      const generation = this._parseAuxInfoGeneration(envelope.request_id, session, keyShare);
      if (generation > remoteGeneration || (generation === remoteGeneration && sender < remoteSenderIndex)) {
        remoteGeneration = generation;
        remoteSenderIndex = sender;
      }
    };
    localMessages.forEach(observe);
    // Incoming events and our outgoing acknowledgements share a sequence.
    // The highest locally stored sequence doesn't prove we received earlier peer messages.
    const limit = 500;
    let after = 0;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      while (true) {
        controller.signal.throwIfAborted();
        const page = await this._coordinator.fetchMessages(sessionId, { after, limit, signal: controller.signal });
        const messages = Array.isArray(page?.messages) ? page.messages : [];
        messages.forEach(observe);
        const next = Number(page?.nextSequence);
        if (messages.length < limit || !Number.isSafeInteger(next) || next <= after) break;
        after = next;
      }
    } catch { /* Use the highest matching generation observed so far. */ }
    finally { clearTimeout(timeout); }
    return { remoteGeneration, remoteSenderIndex };
  }

  async _resumePendingAuxInfoWallets(password) {
    const wallets = await getMpcWalletList().catch(() => []);
    let resumed = 0;
    for (const wallet of Array.isArray(wallets) ? wallets : []) {
      const walletId = String(wallet?.id || '').trim();
      if (!walletId || !String(wallet?.address || '').trim()) continue;
      if (String(wallet?.status || '').trim() === 'active') continue;
      const keyShare = await this._findLatestLocalKeyShareForWallet(walletId).catch(() => null);
      if (!keyShare?.share || keyShare?.completeKeyShare) continue;
      const sessionId = String(wallet?.keygenSessionId || keyShare?.sessionId || '').trim();
      const session = sessionId ? await getMpcSession(sessionId).catch(() => null) : null;
      if (!session) continue;
      const auxStatus = String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim();
      // Failures are surfaced to the user with an explicit retry action. Do not
      // burn retry generations on every unlock while the other party is offline.
      if (auxStatus === 'failed') continue;
      const remoteContext = await this._resolveLatestRemoteAuxInfoContext({ session, keyShare });
      const result = await this._maybeContinueAuxInfoForWallet({
        session,
        wallet,
        password,
        remoteGeneration: remoteContext.remoteGeneration,
        remoteSenderIndex: remoteContext.remoteSenderIndex
      }).catch(() => null);
      if (result) resumed += 1;
    }
    if (resumed) {
      logMpcDebug('aux-info:unlock-resume', { resumed });
    }
    return { resumed };
  }

  async onLocked() {
    this._isUnlocked = false;
    this._waitingForSigningParties.clear();
    this._deviceKeys = null;
    this._wireStateEncryptionPassword = '';
    this._wireStateEncryptionKeyPersisted = false;
    for (const controller of this._streamControllers.values()) controller.abort();
    this._streamControllers.clear();
    for (const opening of this._streamStarts.values()) opening.controller.abort();
    this._streamStarts.clear();
    for (const timer of this._streamReconnectTimers.values()) clearTimeout(timer);
    this._streamReconnectTimers.clear();
    this._streamReconnectAttempts.clear();
    for (const pump of this._wireSessionPumps.values()) pump.stop();
    for (const stream of this._streams.values()) stream.close();
    this._streams.clear();
    for (const [key, adapter] of this._wireSessionAdapters) {
      const sessionId = String(key).split(':', 1)[0];
      await adapter.clearSession?.(sessionId);
    }
  }

  async evaluateWalletSigningReadiness(walletOrId) {
    await this.init();
    const wallet = typeof walletOrId === 'string'
      ? await getMpcWallet(walletOrId)
      : walletOrId;
    if (!wallet?.id) {
      throw new Error('MPC_WALLET_NOT_FOUND');
    }

    const status = String(wallet.status || '').trim();
    const isTerminal = ['failed', 'keygen_failed', 'keygen_interrupted', 'cancelled', 'canceled'].includes(status);
    const hasAddress = Boolean(String(wallet.address || '').trim());
    if (isTerminal || !hasAddress) {
      return {
        wallet,
        canSign: false,
        reason: hasAddress ? 'MPC_WALLET_NOT_SIGNABLE' : 'MPC_KEYGEN_NOT_COMPLETED',
        keyShare: null
      };
    }

    const keyShare = await this._findLatestLocalKeyShareForWallet(wallet.id);
    if (!keyShare?.share) {
      return {
        wallet,
        canSign: false,
        reason: 'MPC_KEY_SHARE_NOT_FOUND',
        keyShare: null
      };
    }

    if (!keyShare.completeKeyShare) {
      return {
        wallet,
        canSign: false,
        reason: 'MPC_COMPLETE_KEY_SHARE_NOT_FOUND',
        keyShare
      };
    }

    // A complete share only proves local key material is structurally present.
    // The bundled dev-verification build is not capable of completing a real
    // CGGMP24 signing round with its reduced Paillier parameters.
    if (this._isDevVerificationEngine()) {
      return {
        wallet,
        canSign: false,
        reason: 'MPC_CGGMP24_DEV_PROFILE_NOT_SIGNABLE',
        keyShare
      };
    }

    return {
      wallet,
      canSign: true,
      reason: '',
      keyShare
    };
  }

  async reconcileWalletSigningReadiness(walletOrId) {
    const readiness = await this.evaluateWalletSigningReadiness(walletOrId);
    const wallet = readiness.wallet;
    const status = String(wallet.status || '').trim();
    const isTerminal = ['failed', 'keygen_failed', 'keygen_interrupted', 'cancelled', 'canceled'].includes(status);
    const hasAddress = Boolean(String(wallet.address || '').trim());
    if (isTerminal || !hasAddress) {
      return readiness;
    }

    const keyShare = readiness.keyShare;
    const keyShareAuxInfoStatus = String(keyShare?.auxInfoStatus || '').trim();
    const walletAuxInfoStatus = String(wallet.auxInfoStatus || '').trim();
    const auxInfoStatus = keyShareAuxInfoStatus === 'completed'
      ? keyShareAuxInfoStatus
      : (walletAuxInfoStatus === 'running'
        ? walletAuxInfoStatus
        : (keyShareAuxInfoStatus || walletAuxInfoStatus));
    const unavailableReason = readiness.canSign
      ? ''
      : (auxInfoStatus === 'failed'
        ? String(keyShare?.signingUnavailableReason || wallet.signingUnavailableReason || readiness.reason || '').trim()
        : readiness.reason);
    const next = {
      ...wallet,
      status: readiness.canSign ? 'active' : 'keygen_completed',
      signingStatus: readiness.canSign ? 'available' : 'unavailable',
      signingUnavailableReason: unavailableReason,
      auxInfoStatus,
      completeKeyShareStatus: readiness.canSign
        ? 'completed'
        : (keyShare?.completeKeyShareStatus || wallet.completeKeyShareStatus || 'missing'),
      keyVersion: Number(wallet.keyVersion || keyShare?.keyVersion || 1),
      shareVersion: Number(wallet.shareVersion || keyShare?.shareVersion || 1),
      updatedAt: getTimestamp()
    };

    const changed = [
      'status',
      'signingStatus',
      'signingUnavailableReason',
      'auxInfoStatus',
      'completeKeyShareStatus',
      'keyVersion',
      'shareVersion'
    ].some((field) => String(wallet[field] ?? '') !== String(next[field] ?? ''));

    if (changed) {
      await saveMpcWallet(next);
      readiness.wallet = next;
    }
    return readiness;
  }

  async prepareWalletSigningReadiness(walletOrId, options = {}) {
    await this.init();
    logMpcDebug('prepare-signing:start', {
      walletId: typeof walletOrId === 'string' ? walletOrId : walletOrId?.id || '',
      hasPassword: Boolean(options.password)
    });
    const initial = await this.reconcileWalletSigningReadiness(walletOrId);
    logMpcDebug('prepare-signing:initial-readiness', {
      walletId: initial?.wallet?.id || '',
      status: initial?.wallet?.status || '',
      signingStatus: initial?.wallet?.signingStatus || '',
      reason: initial?.reason || '',
      canSign: Boolean(initial?.canSign),
      hasKeyShare: Boolean(initial?.keyShare?.share),
      hasAuxInfo: Boolean(initial?.keyShare?.auxInfo),
      hasCompleteKeyShare: Boolean(initial?.keyShare?.completeKeyShare),
      auxInfoStatus: initial?.keyShare?.auxInfoStatus || initial?.wallet?.auxInfoStatus || '',
      participantId: initial?.keyShare?.participantId || '',
      participantIndex: initial?.keyShare?.participantIndex
    });
    if (initial?.canSign) {
      return {
        ...initial,
        action: 'ready',
        started: false,
        resumed: false,
        repaired: false
      };
    }

    const wallet = initial?.wallet || (typeof walletOrId === 'string' ? await getMpcWallet(walletOrId) : walletOrId);
    if (!wallet?.id) {
      throw new Error('MPC_WALLET_NOT_FOUND');
    }
    const reason = String(initial?.reason || '').trim();
    const startableAuxInfoFailure = reason.startsWith('MPC_AUX_INFO_');
    if (
      !['MPC_COMPLETE_KEY_SHARE_NOT_FOUND', 'MPC_KEY_SHARE_NOT_FOUND'].includes(reason)
      && !startableAuxInfoFailure
    ) {
      return {
        ...initial,
        action: 'not_startable',
        started: false,
        resumed: false,
        repaired: false
      };
    }

    const repaired = await this._completeKeyShareFromStoredAuxInfo(wallet);
    if (repaired?.wallet) {
      const readiness = await this.reconcileWalletSigningReadiness(repaired.wallet);
      logMpcDebug('prepare-signing:repaired-from-local-aux-info', {
        walletId: readiness?.wallet?.id || '',
        canSign: Boolean(readiness?.canSign),
        status: readiness?.wallet?.status || '',
        signingStatus: readiness?.wallet?.signingStatus || ''
      });
      return {
        ...readiness,
        action: readiness.canSign ? 'repaired' : 'repair_failed',
        started: false,
        resumed: false,
        repaired: Boolean(readiness.canSign)
      };
    }

    const sessionId = String(wallet.keygenSessionId || '').trim();
    const session = sessionId ? await getMpcSession(sessionId) : null;
    logMpcDebug('prepare-signing:continue-aux-info', {
      walletId: wallet.id,
      sessionId,
      sessionStatus: session?.status || '',
      sessionAuxInfoStatus: session?.auxInfoStatus || '',
      walletAuxInfoStatus: wallet?.auxInfoStatus || '',
      walletParticipantCount: Array.isArray(wallet?.participants) ? wallet.participants.length : 0,
      sessionParticipantCount: Array.isArray(session?.participants) ? session.participants.length : 0
    });
    await this._appendAuditLog({
      sessionId, metadata: { walletId: wallet.id }, level: 'info',
      action: 'wallet-creation-continue-requested',
      message: '用户请求继续创建钱包，正在恢复参与方协作'
    });
    try {
      // Release obsolete subscriptions before any signed coordinator write.
      await this._stopOrphanedSessionStreams();
      await this._ensureCoordinatorToken({ password: options.password });
      const preparationKeyShare = initial?.keyShare || await this._findLatestLocalKeyShareForWallet(wallet.id).catch(() => null);
      const remoteContext = await this._resolveLatestRemoteAuxInfoContext({
        session,
        keyShare: preparationKeyShare
      });
      const continuation = await this._maybeContinueAuxInfoForWallet({
        session,
        wallet,
        password: options.password,
        remoteGeneration: remoteContext.remoteGeneration,
        remoteSenderIndex: remoteContext.remoteSenderIndex,
        manualRetry: true
      });
      const readiness = await this.reconcileWalletSigningReadiness(wallet.id);
      const failed = Boolean(continuation?.failed);
      const continuationError = String(
        continuation?.error
        || continuation?.wallet?.signingUnavailableReason
        || continuation?.keyShare?.signingUnavailableReason
        || readiness?.reason
        || ''
      ).trim();
      const waitingForAuxInfo = !failed
        && !readiness?.canSign
        && Boolean(continuation)
        && ['MPC_COMPLETE_KEY_SHARE_NOT_FOUND', 'MPC_KEY_SHARE_NOT_FOUND'].includes(String(readiness?.reason || '').trim());
      const action = failed
        ? 'failed'
        : (continuation?.resumed ? 'resumed' : (continuation ? 'started' : 'not_startable'));
      logMpcDebug('prepare-signing:done', {
        walletId: wallet.id,
        action,
        started: Boolean(continuation && !continuation.resumed),
        resumed: Boolean(continuation?.resumed),
        pending: Boolean(continuation?.pending || waitingForAuxInfo),
        failed,
        error: waitingForAuxInfo ? '' : continuationError,
        canSign: Boolean(readiness?.canSign),
        status: readiness?.wallet?.status || '',
        signingStatus: readiness?.wallet?.signingStatus || '',
        reason: readiness?.reason || '',
        auxInfoStatus: readiness?.keyShare?.auxInfoStatus || readiness?.wallet?.auxInfoStatus || '',
        hasCompleteKeyShare: Boolean(readiness?.keyShare?.completeKeyShare)
      });
      return {
        ...readiness,
        action,
        started: Boolean(continuation && !continuation.resumed && !failed),
        resumed: Boolean(continuation?.resumed),
        pending: Boolean(continuation?.pending || waitingForAuxInfo),
        repaired: false,
        failed,
        error: waitingForAuxInfo ? '' : continuationError
      };
    } catch (error) {
      await this._appendAuditLog({
        sessionId, metadata: { walletId: wallet.id }, level: 'error',
        action: 'wallet-creation-continue-failed',
        message: error?.message || '继续创建失败'
      }).catch(() => {});
      throw error;
    }
  }

  getWireRuntimeState({ sessionId = '', protocol = '', participantIndex = null } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedProtocol = String(protocol || '').trim();
    const index = Number(participantIndex);
    const result = {
      sessionId: normalizedSessionId,
      participantIndex: Number.isInteger(index) ? index : null,
      pumpRunning: false,
      cursor: null
    };
    if (!normalizedSessionId || !normalizedProtocol || !Number.isInteger(index)) {
      return result;
    }
    const key = this._buildWireSessionKey({
      sessionId: normalizedSessionId,
      recipientIndex: index,
      protocol: normalizedProtocol
    });
    result.pumpRunning = this._wireSessionPumps.has(key);
    result.cursor = this._wireSessionCursors.get(key) ?? null;
    return result;
  }

  async ensureDeviceKeys(password) {
    if (!password) {
      throw new Error('Password is required to unlock MPC keys');
    }

    let deviceId = this._deviceId;
    if (!deviceId) {
      deviceId = generateId('mpc_device');
      await setMpcDeviceId(deviceId);
      this._deviceId = deviceId;
    }

    let record = await getMpcDeviceKey(deviceId);
    if (!record) {
      record = await this._createDeviceKeys(deviceId, password);
    }

    const signingJwk = await decryptObject(record.encryptedSigningPrivateKey, password);
    const e2eJwk = await decryptObject(record.encryptedE2ePrivateKey, password);

    const [signingPrivateKey, e2ePrivateKey] = await Promise.all([
      importPrivateKeyJwk(signingJwk, MPC_SIGNING_ALG, ['sign']),
      importPrivateKeyJwk(e2eJwk, MPC_E2E_ALG, ['deriveKey'])
    ]);

    const signingPublicKeyBase64 = stripKeyPrefix(record.signingPublicKey, 'ed25519');
    const e2ePublicKeyBase64 = stripKeyPrefix(record.e2ePublicKey, 'x25519');

    const [signingPublicKey, e2ePublicKey] = await Promise.all([
      importPublicKeyRawBase64(signingPublicKeyBase64, MPC_SIGNING_ALG, ['verify']),
      importPublicKeyRawBase64(e2ePublicKeyBase64, MPC_E2E_ALG)
    ]);

    this._deviceKeys = {
      signingPrivateKey,
      e2ePrivateKey,
      signingPublicKey,
      e2ePublicKey,
      signingPublicKeyRaw: formatKeyWithPrefix('ed25519', signingPublicKeyBase64),
      e2ePublicKeyRaw: formatKeyWithPrefix('x25519', e2ePublicKeyBase64)
    };

    return this._deviceKeys;
  }

  async _requireDeviceKeys(password) {
    if (this._deviceKeys) return this._deviceKeys;
    const candidate = password || getCachedPassword();
    if (!candidate) {
      throw new Error('MPC keys are locked');
    }
    return await this.ensureDeviceKeys(candidate);
  }

  getCoordinatorClient() {
    return this._coordinator;
  }

  async setCoordinatorEndpoint(endpoint) {
    const normalized = String(endpoint || '').trim();
    this._coordinator.setEndpoint(normalized);
  }

  getDeviceId() {
    return this._deviceId;
  }

  getDevicePublicKeys() {
    if (!this._deviceKeys) return null;
    return {
      deviceId: this._deviceId,
      signingPublicKey: this._deviceKeys.signingPublicKeyRaw,
      e2ePublicKey: this._deviceKeys.e2ePublicKeyRaw
    };
  }

  getDevicePrivateKeys() {
    return this._deviceKeys || null;
  }

  isSessionCancelledError(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return message.includes('session cancelled') || message.includes('session_cancelled');
  }

  _hasLocalKeygenMaterial(wallet = {}) {
    return Boolean(
      String(wallet?.address || '').trim()
      || String(wallet?.publicKey || '').trim()
      || String(wallet?.status || '').trim() === 'keygen_completed'
      || String(wallet?.status || '').trim() === 'active'
    );
  }

  _buildParticipantRecord(sessionId, participant = {}) {
    const participantId = String(participant?.participantId || participant?.id || participant || '').trim();
    if (!sessionId || !participantId) {
      return null;
    }
    return {
      id: participantId,
      sessionId,
      label: participant?.label || participantId,
      deviceId: String(participant?.deviceId || '').trim(),
      identity: String(participant?.identity || '').trim(),
      signingPublicKey: String(participant?.signingPublicKey || '').trim(),
      e2ePublicKey: String(participant?.e2ePublicKey || '').trim(),
      status: String(participant?.status || 'active').trim() || 'active',
      joinedAt: participant?.joinedAt || getTimestamp()
    };
  }

  _normalizeParticipantIds(participants = []) {
    if (!Array.isArray(participants)) return [];
    const normalized = [];
    const seen = new Set();
    for (const participant of participants) {
      const id = String(participant?.participantId || participant?.id || participant?.address || participant || '').trim();
      const key = id.toLowerCase();
      if (!id || seen.has(key)) continue;
      seen.add(key);
      normalized.push(id);
    }
    return normalized;
  }

  _resolveWalletName(source = {}, fallback = '') {
    const name = String(source?.name || '').trim();
    if (name && !INVALID_MPC_WALLET_NAMES.has(name)) {
      return name;
    }
    const fallbackName = String(fallback || '').trim();
    return INVALID_MPC_WALLET_NAMES.has(fallbackName) ? '' : fallbackName;
  }

  _buildSessionRecord(input = {}, fallback = {}) {
    const sessionId = String(input.id || fallback.id || '').trim();
    if (!sessionId) {
      return null;
    }
    return {
      ...fallback,
      id: sessionId,
      type: String(input.type || fallback.type || 'keygen').trim() || 'keygen',
      name: this._resolveWalletName(input, fallback.name || ''),
      walletId: String(input.walletId || fallback.walletId || '').trim(),
      threshold: input.threshold ?? fallback.threshold ?? null,
      participants: this._normalizeParticipantIds(Array.isArray(input.participants) ? input.participants : fallback.participants),
      curve: String(input.curve || fallback.curve || 'secp256k1').trim() || 'secp256k1',
      status: String(input.status || fallback.status || 'created').trim() || 'created',
      round: Number.isFinite(input.round) ? input.round : (Number.isFinite(fallback.round) ? fallback.round : 0),
      createdAt: input.createdAt || fallback.createdAt || getTimestamp(),
      updatedAt: getTimestamp(),
      expiresAt: input.expiresAt || fallback.expiresAt || '',
      keyVersion: normalizeMpcVersion(input.keyVersion, normalizeMpcVersion(fallback.keyVersion)),
      shareVersion: normalizeMpcVersion(input.shareVersion, normalizeMpcVersion(fallback.shareVersion)),
      result: input.result || fallback.result || null
    };
  }

  async _syncSessionParticipants(sessionId, participants = []) {
    if (!sessionId || !Array.isArray(participants)) return [];
    const synced = [];
    for (const item of participants) {
      const participant = this._buildParticipantRecord(sessionId, item);
      if (!participant) continue;
      await saveMpcParticipant(participant);
      synced.push(participant);
    }
    return synced;
  }

  async _saveLocalParticipantForSession(sessionId, options = {}) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const account = await getCoordinatorSigningAccount();
    const address = String(account?.address || '').trim();
    if (!address) return null;
    const participants = this._normalizeParticipantIds(options.participants || []);
    const participantId = participants.find((item) => item.toLowerCase() === address.toLowerCase()) || address;
    const deviceKeys = await this._requireDeviceKeys(options.password);
    const deviceId = this._deviceId || (await getMpcDeviceId());
    if (!deviceId) {
      throw new Error('deviceId not initialized');
    }
    const participantRecord = {
      id: participantId,
      sessionId: id,
      label: options.label || participantId,
      deviceId,
      identity: options.identity || `did:pkh:${addressDidMethod(account.namespace)}:${normalizeAddressForFamily(address, account.namespace) || address}`,
      signingPublicKey: deviceKeys.signingPublicKeyRaw,
      e2ePublicKey: deviceKeys.e2ePublicKeyRaw,
      status: options.status || 'active',
      joinedAt: options.joinedAt || getTimestamp()
    };
    await saveMpcParticipant(participantRecord);
    return participantRecord;
  }

  async _joinCoordinatorParticipant(sessionId, participantRecord, options = {}) {
    const id = String(sessionId || '').trim();
    if (!id || !participantRecord?.id) {
      return null;
    }
    const joinPayload = {
      participantId: participantRecord.id,
      deviceId: participantRecord.deviceId,
      identity: participantRecord.identity,
      e2ePublicKey: participantRecord.e2ePublicKey,
      signingPublicKey: participantRecord.signingPublicKey
    };
    const joinSignature = await this._createCoordinatorActionSignature({
      action: 'mpc_session_join',
      payload: { sessionId: id, ...joinPayload },
      password: options.password
    });
    return await this._coordinator.joinSession(id, joinPayload, joinSignature);
  }

  async _syncSessionSnapshot(sessionInput, fallback = {}, options = {}) {
    const session = this._buildSessionRecord(sessionInput, fallback);
    if (!session) {
      return null;
    }
    const joinedParticipants = Array.isArray(sessionInput?.joinedParticipants)
      ? sessionInput.joinedParticipants
      : [];
    await saveMpcSession(session);
    await this._syncSessionParticipants(session.id, joinedParticipants);
    await this._syncWalletFromSession(session, sessionInput);
    if (options.autoStartKeygen !== false) {
      await this._maybeStartKeygen(session).catch(() => {});
    }
    return session;
  }

  async _maybeStartKeygen(session, options = {}) {
    const status = String(session?.status || '').trim().toLowerCase();
    if (status !== 'ready' && !MPC_SESSION_RUNNING_STATUSES.has(status)) return;
    const sessionId = String(session?.id || '').trim();
    if (!sessionId || this._keygenStarts.has(sessionId)) return;
    this._keygenStarts.add(sessionId);
    try {
      if (status === 'ready') {
        await this.startKeygenSession({ sessionId, password: options.password });
        return;
      }
      const hasLocalState = await this._hasWireSessionAdapterForLocalParticipant(session, 'keygen');
      if (!hasLocalState) {
        await this._markKeygenInterrupted(session, '本地密钥生成状态已丢失，请移除后重新创建');
        return;
      }
      const recipientIndex = await this._resolveLocalParticipantIndex(session);
      await this.tickWireSession({ sessionId, protocol: 'keygen', recipientIndex, password: options.password });
      this._startWireSessionPump({
        sessionId,
        protocol: 'keygen',
        recipientIndex,
        password: options.password
      });
    } catch (error) {
      await this._appendAuditLog({
        sessionId,
        level: 'warn',
        action: 'keygen-start-skipped',
        message: error?.message || 'keygen start skipped'
      });
    } finally {
      this._keygenStarts.delete(sessionId);
    }
  }

  async syncWalletFromSession(sessionOrId) {
    const session = typeof sessionOrId === 'string'
      ? await getMpcSession(sessionOrId)
      : sessionOrId;
    return await this._syncWalletFromSession(session, session);
  }

  async _syncWalletFromSession(session, rawSession = {}) {
    const walletId = String(session?.walletId || rawSession?.walletId || '').trim();
    if (!walletId || String(session?.type || rawSession?.type || '').toLowerCase() !== 'keygen') {
      return null;
    }
    const wallet = await getMpcWallet(walletId);
    if (!wallet) {
      return null;
    }

    const result = rawSession?.result || rawSession?.keygenResult || rawSession?.output || {};
    const status = String(rawSession?.status || session?.status || '').toLowerCase();
    const next = { ...wallet, updatedAt: getTimestamp() };
    const hasLocalKeygenMaterial = this._hasLocalKeygenMaterial(wallet);
    let changed = false;
    const setIfPresent = (targetKey, ...sources) => {
      const value = sources.map(item => String(item || '').trim()).find(Boolean);
      if (!value || String(next[targetKey] || '') === value) return;
      next[targetKey] = value;
      changed = true;
    };
    const setNumberIfPresent = (targetKey, ...sources) => {
      const value = sources.find(item => {
        if (item === undefined || item === null || String(item).trim() === '') return false;
        const numberValue = Number(item);
        if (!Number.isFinite(numberValue)) return false;
        if ((targetKey === 'keyVersion' || targetKey === 'shareVersion') && numberValue <= 0) return false;
        return true;
      });
      if (value === undefined) return;
      const numberValue = targetKey === 'keyVersion' || targetKey === 'shareVersion'
        ? normalizeMpcVersion(value)
        : Number(value);
      if (next[targetKey] === numberValue) return;
      next[targetKey] = numberValue;
      changed = true;
    };
    const setArrayIfPresent = (targetKey, value) => {
      const normalized = this._normalizeParticipantIds(value);
      if (!normalized.length) return;
      if (JSON.stringify(next[targetKey] || []) === JSON.stringify(normalized)) return;
      next[targetKey] = normalized;
      changed = true;
    };

    if (MPC_SESSION_ACTIVE_STATUSES.has(status) && !['active', 'keygen_completed'].includes(next.status)) {
      next.status = 'keygen_completed';
      changed = true;
    } else if (
      hasLocalKeygenMaterial
      && !['active', 'keygen_completed'].includes(String(next.status || '').trim())
    ) {
      next.status = 'keygen_completed';
      changed = true;
    } else if (MPC_SESSION_READY_STATUSES.has(status) && next.status !== 'keygen_ready' && !hasLocalKeygenMaterial) {
      next.status = 'keygen_ready';
      changed = true;
    } else if (MPC_SESSION_RUNNING_STATUSES.has(status) && next.status !== 'keygen_running') {
      if (next.status !== 'keygen_interrupted' && !hasLocalKeygenMaterial) {
        next.status = 'keygen_running';
        changed = true;
      }
    } else if (MPC_SESSION_FAILED_STATUSES.has(status) && next.status !== 'failed') {
      next.status = 'failed';
      changed = true;
    } else if (MPC_SESSION_INTERRUPTED_STATUSES.has(status) && next.status !== 'keygen_interrupted') {
      next.status = 'keygen_interrupted';
      changed = true;
    }

    setIfPresent('name', this._resolveWalletName(rawSession, session?.name || ''), this._resolveWalletName(result));
    setIfPresent('keygenSessionId', session?.id, rawSession?.id);
    setIfPresent('curve', rawSession?.curve, session?.curve, result?.curve);
    setIfPresent('address', rawSession?.address, result?.address, result?.walletAddress, result?.accountAddress);
    setIfPresent('publicKey', rawSession?.publicKey, result?.publicKey, result?.groupPublicKey, result?.aggregatePublicKey);
    setIfPresent('chainCode', rawSession?.chainCode, result?.chainCode);
    setNumberIfPresent('threshold', rawSession?.threshold, session?.threshold, result?.threshold);
    setNumberIfPresent('keyVersion', rawSession?.keyVersion, session?.keyVersion, result?.keyVersion);
    setNumberIfPresent('shareVersion', rawSession?.shareVersion, session?.shareVersion, result?.shareVersion);
    setArrayIfPresent('participants', rawSession?.participants || session?.participants || result?.participants);

    if (!changed) {
      await this._maybeContinueAuxInfoForWallet({ session, wallet }).catch(() => null);
      return wallet;
    }
    await saveMpcWallet(next);
    await this._maybeContinueAuxInfoForWallet({ session, wallet: next }).catch(() => null);
    return next;
  }

  async _refreshSessionFromCoordinator(sessionId, signal) {
    const id = String(sessionId || '').trim();
    if (!id) {
      throw new Error('sessionId is required');
    }
    await this._ensureCoordinatorToken();
    const response = await this._coordinator.getSession(id, signal);
    const local = await getMpcSession(id);
    const session = await this._syncSessionSnapshot(response, local || { id });
    return { session, response };
  }

  async _ensureCoordinatorToken(options = {}) {
    const endpoint = String(options.endpoint || '').trim()
      || await getUserSetting('mpcCoordinatorEndpoint', DEFAULT_MPC_COORDINATOR_ENDPOINT);
    if (endpoint) {
      this._coordinator.setEndpoint(endpoint);
    }
    const signingAccount = options.signingAccount || await getCoordinatorSigningAccount();
    const expectedIssuerAddress = (
      normalizeAddressForFamily(signingAccount?.address, signingAccount?.namespace)
      || String(signingAccount?.address || '')
    ).toLowerCase();
    const result = await ensureTargetUcanToken({
      endpoint,
      tokenSettingKey: 'mpcCoordinatorUcanToken',
      audienceSettingKey: 'mpcCoordinatorUcanAudience',
      resourceSettingKey: 'mpcCoordinatorUcanResource',
      actionSettingKey: 'mpcCoordinatorUcanAction',
      issuerSettingKey: 'mpcCoordinatorUcanIssuer',
      expectedIssuerAddress,
      signingAccount,
      defaultResource: DEFAULT_MPC_UCAN_RESOURCE,
      defaultAction: DEFAULT_MPC_UCAN_ACTION,
      ttlHours: options.ttlHours ?? DEFAULT_MPC_UCAN_TTL_HOURS,
      password: options.password,
      audience: options.audience,
      resource: options.resource,
      action: options.action,
      forceRefresh: options.forceRefresh
    });
    return result;
  }

  async generateCoordinatorUcan(options = {}) {
    await this.init();
    return await this._ensureCoordinatorToken({
      endpoint: options.endpoint,
      password: options.password,
      audience: options.audience,
      resource: options.resource,
      action: options.action,
      ttlHours: options.ttlHours,
      forceRefresh: options.forceRefresh
    });
  }

  async getDeviceInfo() {
    await this.init();
    const publicKeys = this.getDevicePublicKeys();
    return {
      deviceId: this._deviceId,
      keys: publicKeys
    };
  }

  async _createCoordinatorActionSignature({ action, payload, password } = {}) {
    const account = await getUnlockedCoordinatorSigningAccount(password);
    return await createActionSignature({ account, action, payload });
  }

  async createSession(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({
      endpoint: options.endpoint,
      password: options.password,
      audience: options.audience,
      resource: options.resource,
      action: options.action,
      ttlHours: options.ttlHours,
      forceRefresh: options.forceRefresh
    });
    const type = String(options.type || 'keygen').toLowerCase();
    const walletName = String(options.name || '').trim() || undefined;
    const payload = {
      type,
      name: walletName,
      walletId: options.walletId || null,
      threshold: options.threshold ?? null,
      participants: Array.isArray(options.participants) ? options.participants : [],
      curve: options.curve || 'secp256k1',
      expiresAt: options.expiresAt ?? undefined,
      keyVersion: options.keyVersion ?? undefined,
      shareVersion: options.shareVersion ?? undefined
    };
    const actionPayload = {
      requestedSessionId: '',
      type: payload.type,
      walletId: String(payload.walletId || ''),
      threshold: Number(payload.threshold),
      participants: payload.participants,
      curve: String(payload.curve || ''),
      expiresAt: payload.expiresAt ? String(payload.expiresAt) : '',
      keyVersion: payload.keyVersion,
      shareVersion: payload.shareVersion,
    };
    const signature = await this._createCoordinatorActionSignature({
      action: 'mpc_session_create',
      payload: actionPayload,
      password: options.password
    });
    const response = await this._coordinator.createSession(payload, signature);
    const sessionId = response?.sessionId || response?.id || options.sessionId || generateId('mpc_session');
    const localParticipant = await this._saveLocalParticipantForSession(sessionId, {
      password: options.password,
      participants: payload.participants
    });
    let session = await this._syncSessionSnapshot(response, {
      id: sessionId,
      name: payload.name || '',
      type,
      walletId: payload.walletId,
      threshold: payload.threshold,
      participants: payload.participants,
      curve: payload.curve,
      status: 'created',
      round: 0,
      createdAt: getTimestamp(),
      expiresAt: payload.expiresAt
    }, { autoStartKeygen: false });
    if (localParticipant?.id) {
      const joinResponse = await this._joinCoordinatorParticipant(sessionId, localParticipant, {
        password: options.password
      });
      const joinedSnapshot = joinResponse?.session || joinResponse;
      session = await this._syncSessionSnapshot(joinedSnapshot, session || {
        id: sessionId,
        name: payload.name || '',
        type,
        walletId: payload.walletId,
        threshold: payload.threshold,
        participants: payload.participants,
        curve: payload.curve,
        status: 'created',
        round: 0,
        createdAt: getTimestamp(),
        expiresAt: payload.expiresAt
      }, { autoStartKeygen: false });
    }
    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'session-created',
      message: '已发起多签钱包创建'
    });
    await this.startEventStream(sessionId, { password: options.password }).catch(() => null);
    return { session, response };
  }

  async joinSession(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const sessionId = String(options.sessionId || '').trim();
    const participantId = String(options.participantId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    if (!participantId) {
      throw new Error('participantId is required');
    }

    const deviceKeys = await this._requireDeviceKeys(options.password);
    const deviceId = this._deviceId || (await getMpcDeviceId());
    if (!deviceId) {
      throw new Error('deviceId not initialized');
    }

    const identity = options.identity || '';
    const payload = {
      participantId,
      deviceId,
      identity,
      e2ePublicKey: deviceKeys.e2ePublicKeyRaw,
      signingPublicKey: deviceKeys.signingPublicKeyRaw
    };
    const signature = await this._createCoordinatorActionSignature({
      action: 'mpc_session_join',
      payload: { sessionId, ...payload },
      password: options.password
    });
    const response = await this._coordinator.joinSession(sessionId, payload, signature);
    const now = getTimestamp();
    const participantRecord = {
      id: participantId,
      sessionId,
      label: options.label || participantId,
      deviceId,
      identity,
      signingPublicKey: deviceKeys.signingPublicKeyRaw,
      e2ePublicKey: deviceKeys.e2ePublicKeyRaw,
      status: 'active',
      joinedAt: now
    };
    await saveMpcParticipant(participantRecord);
    const sessionSnapshot = response?.session || response;
    const existing = await getMpcSession(sessionId);
    const session = await this._syncSessionSnapshot(sessionSnapshot, existing || {
      id: sessionId,
      participants: [participantId],
      updatedAt: now
    }, { autoStartKeygen: options.autoStartKeygen !== false });
    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'session-joined',
      message: '已加入多签钱包创建'
    });

    return { participant: participantRecord, session, response };
  }

  async _resolveLocalParticipantId(session) {
    const selected = await getSelectedAccount();
    const account = isMpcAccount(selected) ? await getCoordinatorSigningAccount() : selected;
    const address = String(account?.address || '').trim();
    if (!address) return '';
    const participants = this._normalizeParticipantIds(session?.participants || []);
    return participants.find((item) => item.toLowerCase() === address.toLowerCase()) || address;
  }

  async _handleTssEngineOutput({ session, wallet, participantId, output, password }) {
    const result = output && typeof output === 'object' ? output : {};
    const sessionId = String(session?.id || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    const share = result.keyShare || result.share || null;
    if (share && walletId && participantId) {
      const shareVersion = Number(result.shareVersion ?? session?.shareVersion ?? wallet?.shareVersion ?? 1);
      await saveMpcKeyShare({
        id: result.shareId || `${walletId}:${participantId}:${shareVersion}`,
        walletId,
        sessionId,
        participantId,
        curve: result.curve || session?.curve || wallet?.curve || 'secp256k1',
        publicKey: result.publicKey || result.groupPublicKey || '',
        share,
        keyVersion: Number(result.keyVersion ?? session?.keyVersion ?? wallet?.keyVersion ?? 1),
        shareVersion,
        createdAt: getTimestamp(),
        updatedAt: getTimestamp()
      });
    }

    const messages = Array.isArray(result.messages)
      ? result.messages
      : (Array.isArray(result.outboundMessages) ? result.outboundMessages : []);
    for (const message of messages) {
      await this.sendSessionMessage({
        sessionId,
        from: participantId,
        to: message.to || message.receiver || '',
        toParticipantId: message.toParticipantId || message.to || message.receiver || '',
        round: Number.isFinite(message.round) ? message.round : (Number.isFinite(result.round) ? result.round : 0),
        type: message.type || 'keygen',
        seq: message.seq,
        payload: message.payload ?? message,
        password
      });
    }

    const completed = result.completed || result.status === 'completed' || result.address || result.publicKey || result.groupPublicKey;
    if (completed) {
      const keygenResult = {
        address: result.address || result.walletAddress || '',
        publicKey: result.publicKey || result.groupPublicKey || result.aggregatePublicKey || '',
        groupPublicKey: result.groupPublicKey || result.publicKey || '',
        chainCode: result.chainCode || '',
        curve: result.curve || session?.curve || wallet?.curve,
        keyVersion: result.keyVersion ?? session?.keyVersion,
        shareVersion: result.shareVersion ?? session?.shareVersion,
      };
      const completedSession = {
        ...session,
        status: 'completed',
        name: session?.name || wallet?.name || '',
        keyVersion: keygenResult.keyVersion,
        shareVersion: keygenResult.shareVersion,
        result: keygenResult
      };
      await this._syncWalletFromSession(completedSession, completedSession);
      if (keygenResult.address && keygenResult.publicKey && typeof this._coordinator.completeSession === 'function') {
        const signature = await this._createCoordinatorActionSignature({
          action: 'mpc_keygen_complete',
          payload: {
            sessionId,
            participantId,
            result: keygenResult
          },
          password
        });
        const response = await this._coordinator.completeSession(sessionId, {
          participantId,
          result: keygenResult
        }, signature);
        if (response) {
          await this._syncSessionSnapshot(response, completedSession);
        }
      }
    }

    return result;
  }

  async _handleWireKeygenResult({ session, wallet, participantId, participantIndex, result, password } = {}) {
    const output = result && typeof result === 'object' ? result : {};
    const status = String(output.status || '').trim().toLowerCase();
    const share = output.keyShare || output.share || null;
    if (status !== 'completed' || !share) {
      return null;
    }

    const sessionId = String(session?.id || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    const localParticipantId = String(participantId || '').trim();
    if (!sessionId || !walletId || !localParticipantId) {
      return null;
    }

    const shareVersion = normalizeMpcVersion(output.shareVersion, normalizeMpcVersion(wallet?.shareVersion, normalizeMpcVersion(session?.shareVersion)));
    const keyVersion = normalizeMpcVersion(output.keyVersion, normalizeMpcVersion(wallet?.keyVersion, normalizeMpcVersion(session?.keyVersion)));
    const publicKey = String(
      output.publicKey
      || output.groupPublicKey
      || output.aggregatePublicKey
      || share.shared_public_key
      || share.sharedPublicKey
      || ''
    ).trim();
    const address = String(output.address || output.walletAddress || output.accountAddress || '').trim();
    const uncompressedPublicKey = String(output.uncompressedPublicKey || output.uncompressedPublicKeyHex || '').trim();
    const now = getTimestamp();
    const shareRecord = {
      id: output.shareId || `${walletId}:${localParticipantId}:${shareVersion}`,
      walletId,
      sessionId,
      participantId: localParticipantId,
      participantIndex: Number.isInteger(participantIndex) ? participantIndex : undefined,
      curve: output.curve || session?.curve || wallet?.curve || 'secp256k1',
      publicKey,
      uncompressedPublicKey,
      address,
      share,
      keyVersion,
      shareVersion,
      engine: 'cggmp24',
      signingStatus: 'unavailable',
      signingUnavailableReason: 'MPC_COMPLETE_KEY_SHARE_NOT_FOUND',
      createdAt: now,
      updatedAt: now
    };
    const existingShare = await getMpcKeyShare(shareRecord.id);
    if (existingShare?.completeKeyShare || existingShare?.auxInfoStatus === 'completed') return null;
    const alreadyCompleted = String(session?.status || '').trim() === 'keygen_completed'
      && String(wallet?.status || '').trim() === 'keygen_completed'
      && existingShare?.share;
    await saveMpcKeyShare(shareRecord);

    const completedResult = {
      ...(session?.result && typeof session.result === 'object' ? session.result : {}),
      status: 'keygen_completed',
      address,
      publicKey,
      groupPublicKey: publicKey,
      uncompressedPublicKey,
      curve: shareRecord.curve,
      keyVersion,
      shareVersion,
      engine: 'cggmp24',
      signingStatus: 'unavailable',
      signingUnavailableReason: 'MPC_COMPLETE_KEY_SHARE_NOT_FOUND'
    };
    const nextSession = {
      ...session,
      status: 'keygen_completed',
      result: completedResult,
      keyVersion,
      shareVersion,
      updatedAt: now
    };
    await saveMpcSession(nextSession);

    const nextWallet = {
      ...wallet,
      id: walletId,
      name: wallet?.name || session?.name || '',
      type: wallet?.type || 'mpc',
      status: 'keygen_completed',
      keygenSessionId: sessionId,
      curve: shareRecord.curve,
      address: address || wallet?.address || '',
      publicKey: publicKey || wallet?.publicKey || '',
      uncompressedPublicKey: uncompressedPublicKey || wallet?.uncompressedPublicKey || '',
      keyVersion,
      shareVersion,
      participants: this._normalizeParticipantIds(session?.participants || wallet?.participants || []),
      signingStatus: 'unavailable',
      signingUnavailableReason: 'MPC_COMPLETE_KEY_SHARE_NOT_FOUND',
      updatedAt: now
    };
    await saveMpcWallet(nextWallet);
    if (!alreadyCompleted && address && publicKey && typeof this._coordinator.completeSession === 'function') {
      const keygenResult = {
        address,
        publicKey,
        groupPublicKey: publicKey,
        chainCode: '',
        curve: shareRecord.curve,
        keyVersion,
        shareVersion
      };
      const signature = await this._createCoordinatorActionSignature({
        action: 'mpc_keygen_complete',
        payload: {
          sessionId,
          participantId: localParticipantId,
          result: keygenResult
        },
        password
      });
      const response = await this._coordinator.completeSession(sessionId, {
        participantId: localParticipantId,
        result: keygenResult
      }, signature);
      if (response) {
        await this._syncSessionSnapshot(response, nextSession);
      }
    }
    if (!alreadyCompleted) {
      await this._appendAuditLog({
        sessionId,
        level: 'info',
        action: 'wire-keygen-completed',
        message: 'MPC wire keygen 已完成，本地 key share 已保存'
      });
    }
    return { session: nextSession, wallet: nextWallet, keyShare: shareRecord };
  }

  _isDevVerificationEngine() {
    const tssEngine = getMpcTssEngine();
    if (
      typeof tssEngine?.getMetadata !== 'function'
      || typeof tssEngine?.devTrustedAuxInfo !== 'function'
      || typeof tssEngine?.combineKeyShare !== 'function'
    ) {
      return false;
    }
    try {
      const metadata = tssEngine.getMetadata() || {};
      return metadata.securityProfile === 'dev-verification'
        && metadata.productionSafe === false;
    } catch {
      return false;
    }
  }

  // Independent belt-and-suspenders gate for the dev-trusted aux-info
  // shortcut. `_isDevVerificationEngine` requires `productionSafe === false`
  // today, but the deeper invariant we must defend is: **a productionSafe
  // build must never invoke the dev shortcut, regardless of how
  // `_isDevVerificationEngine` is later refactored**. This helper encodes
  // only that invariant; keep it minimal and do not consult the same
  // metadata path as `_isDevVerificationEngine`. Any relaxation requires a
  // security review and a new architecture decision document.
  _isDevFallbackAllowed() {
    const tssEngine = getMpcTssEngine();
    try {
      const metadata = tssEngine?.getMetadata?.() || {};
      // Explicit denial on productionSafe=true. Absence / failure closes the
      // shortcut (fail-closed).
      if (metadata.productionSafe === true) return false;
      // If metadata is missing or unreadable, refuse the shortcut.
      if (metadata.securityProfile === undefined) return false;
      return true;
    } catch {
      return false;
    }
  }

  async _startAuxInfoAfterWireKeygen(options = {}) {
    const sessionId = String(options?.session?.id || '').trim();
    const walletId = String(options?.wallet?.id || options?.session?.walletId || '').trim();
    const participantIndex = Number(options?.participantIndex);
    const requestId = sessionId && walletId
      ? this._buildAuxInfoRequestId({ session: options.session, wallet: options.wallet })
      : '';
    const lockKey = `${sessionId}:${walletId}:${participantIndex}:${requestId}`;
    const existing = this._auxInfoStartsInFlight.get(lockKey);
    if (existing) {
      logMpcDebug('aux-info:start-reused-inflight', { sessionId, walletId, participantIndex, requestId });
      return await existing;
    }
    const pumpKey = this._buildWireSessionKey({ sessionId, recipientIndex: participantIndex, protocol: 'aux-info' });
    if (this._wireSessionPumps.has(pumpKey)) return { resumed: true };
    const promise = this._startAuxInfoAfterWireKeygenImpl(options);
    this._auxInfoStartsInFlight.set(lockKey, promise);
    try {
      return await promise;
    } finally {
      this._auxInfoStartsInFlight.delete(lockKey);
    }
  }

  async _startAuxInfoAfterWireKeygenImpl({ session, wallet, participantId, participantIndex, password } = {}) {
    const sessionId = String(session?.id || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    const localParticipantId = String(participantId || '').trim();
    if (!sessionId || !walletId || !localParticipantId) {
      return null;
    }
    if (String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim() === 'completed') {
      return null;
    }
    if (String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim() === 'running') {
      return null;
    }
    const shareVersion = normalizeMpcVersion(session?.shareVersion, normalizeMpcVersion(wallet?.shareVersion));
    const shareId = `${walletId}:${localParticipantId}:${shareVersion}`;
    const keyShare = await getMpcKeyShare(shareId);
    if (!keyShare?.share || keyShare?.completeKeyShare) {
      logMpcDebug('aux-info:start-skipped-no-core-share', {
        sessionId,
        walletId,
        participantId: localParticipantId,
        participantIndex,
        hasKeyShare: Boolean(keyShare?.share),
        hasCompleteKeyShare: Boolean(keyShare?.completeKeyShare)
      });
      return null;
    }

    // The bundled WASM explicitly identifies itself as a development-only
    // verification build. Its real auxiliary-info generation is too expensive
    // for a MV3 extension worker and leaves the wallet indefinitely in
    // `auxInfoStatus: running`. Keep this shortcut strictly tied to that
    // declared build profile; a production engine must run its full protocol.
    if (this._isDevVerificationEngine()) {
      logMpcDebug('aux-info:dev-verification-direct-complete', {
        sessionId,
        walletId,
        participantId: localParticipantId,
        participantIndex
      });
      return await this._completeKeyShareFromDevTrustedAuxInfo({
        session,
        wallet,
        participantId: localParticipantId,
        participantIndex,
        allowDevFallback: true
      });
    }

    try {
      const participants = this._normalizeParticipantIds(session?.participants || wallet?.participants || []);
      logMpcDebug('aux-info:start-request', {
        sessionId,
        walletId,
        participantId: localParticipantId,
        participantIndex,
        participantsCount: participants.length,
        shareVersion,
        sessionAuxInfoStatus: session?.auxInfoStatus || '',
        walletAuxInfoStatus: wallet?.auxInfoStatus || ''
      });
      const requestId = this._buildAuxInfoRequestId({ session, wallet });
      const startInput = {
        sessionId,
        session: {
          ...session,
          participants
        },
        protocol: 'aux-info',
        requestId,
        participantId: localParticipantId,
        recipientIndex: participantIndex,
        parties: participants.map((_participant, index) => index),
        curve: session?.curve || wallet?.curve || 'secp256k1',
        password
      };
      // Keep the single in-flight operation alive until the WASM session has
      // actually been created. The old five-second race returned early and
      // allowed later wakeups to create duplicate aux-info sessions.
      const started = await this.startWireSession(startInput);
      const now = getTimestamp();
      // Carry the current persisted generation forward (or initialize to 1 for
      // the first attempt). Increments happen later in `_failAuxInfoForDeadline`
      // and `_maybeContinueAuxInfoForWallet`; `_buildAuxInfoRequestId` reads the
      // value we persist here.
      const auxInfoGeneration = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
      const nextSession = {
        ...session,
        auxInfoStatus: 'running',
        auxInfoStartedAt: now,
        auxInfoGeneration,
        lastWireProgressAt: now,
        updatedAt: now
      };
      const nextWallet = {
        ...wallet,
        auxInfoStatus: 'running',
        auxInfoStartedAt: now,
        auxInfoGeneration,
        updatedAt: now
      };
      await saveMpcSession(nextSession);
      await saveMpcWallet(nextWallet);
      await this._appendAuditLog({
        sessionId,
        level: 'info',
        action: 'wire-aux-info-started',
        message: 'MPC wire aux-info 已自动启动',
        metadata: { generation: auxInfoGeneration }
      });
      this._startWireSessionPump({
        sessionId,
        walletId,
        protocol: 'aux-info',
        requestId,
        participantId: localParticipantId,
        recipientIndex: participantIndex,
        password,
        maxTicks: MPC_AUX_INFO_WIRE_PUMP_MAX_TICKS,
        maxIdleTicks: MPC_AUX_INFO_WIRE_PUMP_MAX_IDLE_TICKS,
        deadlineMs: MPC_AUX_INFO_DEADLINE_MS
      });
      return {
        session: nextSession,
        wallet: nextWallet,
        started,
        pending: false
      };
    } catch (error) {
      const reason = error?.message || String(error || '') || 'MPC_AUX_INFO_START_FAILED';
      const now = getTimestamp();
      const auxInfoGeneration = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
      const failedShare = keyShare
        ? {
          ...keyShare,
          auxInfoStatus: 'failed',
          auxInfoGeneration,
          completeKeyShareStatus: keyShare.completeKeyShareStatus || 'missing',
          signingStatus: 'unavailable',
          signingUnavailableReason: reason,
          auxInfoFailedAt: now,
          updatedAt: now
        }
        : null;
      const nextSession = session
        ? {
          ...session,
          auxInfoStatus: 'failed',
          auxInfoGeneration,
          auxInfoFailedAt: now,
          result: {
            ...(session.result && typeof session.result === 'object' ? session.result : {}),
            auxInfoStatus: 'failed',
            signingStatus: 'unavailable',
            signingUnavailableReason: reason
          },
          updatedAt: now
        }
        : null;
      const nextWallet = wallet
        ? {
          ...wallet,
          auxInfoStatus: 'failed',
          auxInfoGeneration,
          auxInfoFailedAt: now,
          completeKeyShareStatus: wallet.completeKeyShareStatus || 'missing',
          signingStatus: 'unavailable',
          signingUnavailableReason: reason,
          updatedAt: now
        }
        : null;
      if (failedShare) await saveMpcKeyShare(failedShare);
      if (nextSession) await saveMpcSession(nextSession);
      if (nextWallet) await saveMpcWallet(nextWallet);
      logMpcDebug('aux-info:start-failed', {
        sessionId,
        walletId,
        participantId: localParticipantId,
        participantIndex,
        error: reason
      });
      await this._appendAuditLog({
        sessionId,
        level: 'warn',
        action: 'wire-aux-info-start-skipped',
        message: reason || 'MPC wire aux-info start skipped'
      });
      return nextWallet ? { session: nextSession, wallet: nextWallet, keyShare: failedShare, failed: true } : null;
    }
  }

  async _maybeContinueAuxInfoForWallet({
    session,
    wallet,
    password,
    remoteGeneration = 0,
    remoteSenderIndex = -1,
    manualRetry = false
  } = {}) {
    const sessionId = String(session?.id || wallet?.keygenSessionId || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    if (!sessionId || !walletId || !this._hasLocalKeygenMaterial(wallet)) {
      logMpcDebug('aux-info:continue-skipped-missing-local-material', {
        sessionId,
        walletId,
        hasLocalKeygenMaterial: this._hasLocalKeygenMaterial(wallet)
      });
      return null;
    }
    if (
      String(wallet?.status || '').trim() === 'active'
      && String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim() === 'completed'
    ) {
      logMpcDebug('aux-info:continue-skipped-active', { sessionId, walletId });
      return null;
    }
    if (String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim() === 'completed') {
      logMpcDebug('aux-info:continue-skipped-completed', {
        sessionId,
        walletId,
        sessionAuxInfoStatus: session?.auxInfoStatus || '',
        walletAuxInfoStatus: wallet?.auxInfoStatus || ''
      });
      return null;
    }
    const keyShare = await this._findLatestLocalKeyShareForWallet(walletId);
    const sessionParticipants = this._normalizeParticipantIds(session?.participants || []);
    const walletParticipants = this._normalizeParticipantIds(wallet?.participants || []);
    let participants = walletParticipants.length > sessionParticipants.length
      ? walletParticipants
      : sessionParticipants;
    if (!participants.length) {
      participants = walletParticipants.length ? walletParticipants : sessionParticipants;
    }
    const selectedParticipantId = String(await this._resolveLocalParticipantId({ participants })).trim();
    const keyShareParticipantId = String(keyShare?.participantId || '').trim();
    let participantId = selectedParticipantId;
    if (
      keyShareParticipantId
      && participants.length
      && !participants.some((item) => item.toLowerCase() === selectedParticipantId.toLowerCase())
      && participants.some((item) => item.toLowerCase() === keyShareParticipantId.toLowerCase())
    ) {
      participantId = keyShareParticipantId;
    }
    if (keyShareParticipantId && !participantId) {
      participantId = keyShareParticipantId;
    }
    const participantSession = {
      ...session,
      walletId,
      threshold: session?.threshold || wallet?.threshold,
      curve: session?.curve || wallet?.curve || 'secp256k1',
      participants
    };
    if (!participantId) {
      logMpcDebug('aux-info:continue-skipped-no-participant', {
        sessionId,
        walletId,
        selectedParticipantId,
        keyShareParticipantId,
        participantsCount: participants.length
      });
      return null;
    }
    let participantIndex = Number.isInteger(Number(keyShare?.participantIndex))
      ? Number(keyShare.participantIndex)
      : -1;
    if (participantIndex < 0) {
      participantIndex = await this._resolveLocalParticipantIndex(participantSession, { participantId });
    }
    if (
      session
      && participants.length
      && JSON.stringify(this._normalizeParticipantIds(session.participants || [])) !== JSON.stringify(participants)
    ) {
      await saveMpcSession({
        ...session,
        participants,
        updatedAt: getTimestamp()
      });
    }

    const auxStatus = String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim();
    const currentGeneration = getHighestMpcVersion(
      session?.auxInfoGeneration,
      wallet?.auxInfoGeneration,
      keyShare?.auxInfoGeneration
    );
    const normalizedRemoteGeneration = Number.isInteger(Number(remoteGeneration)) && Number(remoteGeneration) > 0
      ? Number(remoteGeneration)
      : 0;
    const normalizedRemoteSenderIndex = Number.isInteger(Number(remoteSenderIndex)) && Number(remoteSenderIndex) >= 0
      ? Number(remoteSenderIndex)
      : -1;
    const persistGeneration = async (generation, reason) => {
      const next = await this._saveAuxInfoGeneration({
        session: participantSession,
        wallet,
        keyShare,
        generation
      });
      participantSession.auxInfoGeneration = next;
      if (wallet) wallet.auxInfoGeneration = next;
      if (keyShare) keyShare.auxInfoGeneration = next;
      logMpcDebug('aux-info:generation-selected', {
        sessionId,
        walletId,
        previousGeneration: currentGeneration,
        nextGeneration: next,
        remoteGeneration: normalizedRemoteGeneration,
        remoteSenderIndex: normalizedRemoteSenderIndex,
        participantIndex,
        reason
      });
      return next;
    };

    if (
      Number(session?.auxInfoGeneration || 1) !== currentGeneration
      || Number(wallet?.auxInfoGeneration || 1) !== currentGeneration
      || Number(keyShare?.auxInfoGeneration || 1) !== currentGeneration
    ) {
      await persistGeneration(currentGeneration, 'reconcile-persisted-generations');
    }

    if (auxStatus === 'running') {
      const requestId = this._buildAuxInfoRequestId({ session: participantSession, wallet });
      const cursorKey = this._buildWireSessionKey({ sessionId, recipientIndex: participantIndex, protocol: 'aux-info' });
      const canResume = this._wireSessionPumps.has(cursorKey) && this._wireSessionAdapters.has(cursorKey);
      if (canResume && normalizedRemoteGeneration <= currentGeneration) {
        return { resumed: true };
      }

      const adoptPeer = normalizedRemoteGeneration > currentGeneration
        && normalizedRemoteSenderIndex >= 0 && normalizedRemoteSenderIndex < participantIndex;
      await this._resetWireRuntimeState({ sessionId, protocol: 'aux-info', recipientIndex: participantIndex, requestId });
      const next = adoptPeer ? normalizedRemoteGeneration : Math.max(currentGeneration, normalizedRemoteGeneration) + 1;
      await persistGeneration(next, adoptPeer ? 'adopt-newer-authority-generation' : 'restart-aux-info');
      participantSession.auxInfoStatus = '';
      if (wallet) wallet.auxInfoStatus = '';
    }

    if (auxStatus === 'failed') {
      if (!manualRetry && normalizedRemoteGeneration > 0 && normalizedRemoteGeneration <= currentGeneration) return null;
      const automaticRetryBudgetExhausted = currentGeneration >= MPC_AUX_INFO_MAX_GENERATIONS;
      if (!manualRetry && normalizedRemoteGeneration <= 0 && automaticRetryBudgetExhausted) {
        await this._appendAuditLog({
          sessionId,
          walletId,
          level: 'warn',
          action: 'wire-aux-info-retry-exhausted',
          message: MPC_AUX_INFO_RETRY_EXHAUSTED,
          metadata: { generation: currentGeneration, max: MPC_AUX_INFO_MAX_GENERATIONS }
        }).catch(() => null);
        logMpcDebug('aux-info:retry-exhausted', {
          sessionId,
          walletId,
          generation: currentGeneration,
          max: MPC_AUX_INFO_MAX_GENERATIONS
        });
        return { exhausted: true, generation: currentGeneration };
      }
      // A user-initiated retry is allowed to open a fresh generation even after
      // the automatic retry budget is exhausted. The peer will adopt this new
      // generation when it sees the next Aux-info message.
      const remoteParticipantIsAuthority = (
        normalizedRemoteSenderIndex >= 0
        && normalizedRemoteSenderIndex < participantIndex
      );
      const nextGeneration = remoteParticipantIsAuthority && normalizedRemoteGeneration > currentGeneration
        ? normalizedRemoteGeneration
        : Math.max(currentGeneration, normalizedRemoteGeneration) + 1;
      const now = getTimestamp();
      const nextSession = {
        ...participantSession,
        auxInfoStatus: '',
        auxInfoGeneration: nextGeneration,
        auxInfoStartedAt: undefined,
        auxInfoFailedAt: undefined,
        updatedAt: now
      };
      const nextWallet = {
        ...wallet,
        auxInfoStatus: '',
        auxInfoGeneration: nextGeneration,
        auxInfoStartedAt: undefined,
        auxInfoFailedAt: undefined,
        updatedAt: now
      };
      const nextKeyShare = keyShare
        ? {
            ...keyShare,
            auxInfoGeneration: nextGeneration,
            updatedAt: now
          }
        : null;
      await saveMpcSession(nextSession);
      await saveMpcWallet(nextWallet);
      if (nextKeyShare) await saveMpcKeyShare(nextKeyShare);
      logMpcDebug('aux-info:continue-restarted', {
        sessionId,
        walletId,
        previousGeneration: currentGeneration,
        nextGeneration,
        remoteGeneration: normalizedRemoteGeneration,
        auxStatus
      });
      return await this._startAuxInfoAfterWireKeygen({
        session: nextSession,
        wallet: nextWallet,
        participantId,
        participantIndex,
        password
      });
    }

    if (auxStatus !== 'running' && normalizedRemoteGeneration > currentGeneration) {
      await persistGeneration(normalizedRemoteGeneration, 'initial-start-with-newer-remote-generation');
    }
    participantSession.auxInfoStatus = '';
    if (wallet) wallet.auxInfoStatus = '';
    return await this._startAuxInfoAfterWireKeygen({
      session: participantSession,
      wallet,
      participantId,
      participantIndex,
      password
    });
  }

  async _handleWireAuxInfoResult({ session, wallet, participantId, participantIndex, result } = {}) {
    const output = result && typeof result === 'object' ? result : {};
    const status = String(output.status || '').trim().toLowerCase();
    const auxInfo = output.auxInfo || output.aux_info || null;
    if (status !== 'completed' || !auxInfo) {
      logMpcDebug('aux-info:result-not-ready', {
        sessionId: session?.id || '',
        walletId: wallet?.id || session?.walletId || '',
        participantId: participantId || '',
        participantIndex,
        status,
        hasAuxInfo: Boolean(auxInfo)
      });
      return null;
    }

    const sessionId = String(session?.id || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    const localParticipantId = String(participantId || '').trim();
    if (!sessionId || !walletId || !localParticipantId) {
      return null;
    }

    const shareVersion = normalizeMpcVersion(output.shareVersion, normalizeMpcVersion(wallet?.shareVersion, normalizeMpcVersion(session?.shareVersion)));
    const keyVersion = normalizeMpcVersion(output.keyVersion, normalizeMpcVersion(wallet?.keyVersion, normalizeMpcVersion(session?.keyVersion)));
    const shareId = output.shareId || `${walletId}:${localParticipantId}:${shareVersion}`;
    const existingShare = await getMpcKeyShare(shareId);
    if (!existingShare?.share) {
      logMpcDebug('aux-info:result-core-share-missing', {
        sessionId,
        walletId,
        participantId: localParticipantId,
        participantIndex,
        shareId,
        shareVersion
      });
      throw new Error('MPC_CGGMP24_CORE_KEY_SHARE_NOT_FOUND');
    }
    let combinedKeyShare = null;
    let combinedPublicMaterial = null;
    const tssEngine = getMpcTssEngine();
    const canCombineKeyShare = typeof tssEngine?.combineKeyShare === 'function'
      && (typeof tssEngine.isLoaded !== 'function' || tssEngine.isLoaded());
    if (canCombineKeyShare) {
      const combined = await tssEngine.combineKeyShare(existingShare.share, auxInfo);
      if (combined && typeof combined === 'object') {
        combinedKeyShare = combined.keyShare || combined.key_share || null;
        combinedPublicMaterial = {
          publicKey: String(combined.compressedPublicKeyHex || combined.publicKey || '').trim(),
          uncompressedPublicKey: String(combined.uncompressedPublicKeyHex || combined.uncompressedPublicKey || '').trim(),
          address: String(combined.ethereumAddress || combined.address || '').trim(),
          curve: combined.curve
        };
      }
    }
    logMpcDebug('aux-info:combine-result', {
      sessionId,
      walletId,
      participantId: localParticipantId,
      participantIndex,
      shareVersion,
      keyVersion,
      hasCombineFunction: canCombineKeyShare,
      hasCombinedKeyShare: Boolean(combinedKeyShare),
      hadExistingCompleteKeyShare: Boolean(existingShare.completeKeyShare),
      combinedAddress: combinedPublicMaterial?.address || '',
      walletAddress: wallet?.address || existingShare.address || ''
    });

    const now = getTimestamp();
    const completeKeyShare = combinedKeyShare || existingShare.completeKeyShare;
    const canSign = !!completeKeyShare;
    const signingStatus = canSign ? 'available' : 'unavailable';
    const signingUnavailableReason = canSign ? '' : 'MPC_CGGMP24_COMPLETE_KEY_SHARE_NOT_FOUND';

    const shareRecord = {
      ...existingShare,
      id: shareId,
      walletId,
      sessionId: existingShare.sessionId || sessionId,
      auxInfoSessionId: sessionId,
      participantId: localParticipantId,
      participantIndex: Number.isInteger(participantIndex)
        ? participantIndex
        : existingShare.participantIndex,
      curve: output.curve || existingShare.curve || session?.curve || wallet?.curve || 'secp256k1',
      keyVersion,
      shareVersion,
      engine: existingShare.engine || 'cggmp24',
      auxInfo,
      auxInfoStatus: 'completed',
      auxInfoCompletedAt: now,
      completeKeyShare,
      completeKeyShareStatus: completeKeyShare ? 'completed' : existingShare.completeKeyShareStatus,
      signingStatus,
      signingUnavailableReason,
      updatedAt: now
    };
    await saveMpcKeyShare(shareRecord);

    const completedResult = {
      ...(session?.result && typeof session.result === 'object' ? session.result : {}),
      status: 'keygen_completed',
      auxInfoStatus: 'completed',
      auxInfoCompletedAt: now,
      completeKeyShareStatus: shareRecord.completeKeyShareStatus,
      publicKey: combinedPublicMaterial?.publicKey || session?.result?.publicKey || wallet?.publicKey || existingShare.publicKey || '',
      groupPublicKey: combinedPublicMaterial?.publicKey || session?.result?.groupPublicKey || wallet?.publicKey || existingShare.publicKey || '',
      uncompressedPublicKey: combinedPublicMaterial?.uncompressedPublicKey || session?.result?.uncompressedPublicKey || wallet?.uncompressedPublicKey || existingShare.uncompressedPublicKey || '',
      address: combinedPublicMaterial?.address || session?.result?.address || wallet?.address || existingShare.address || '',
      curve: combinedPublicMaterial?.curve || shareRecord.curve,
      keyVersion,
      shareVersion,
      engine: 'cggmp24',
      signingStatus,
      signingUnavailableReason
    };
    const nextSession = {
      ...session,
      status: canSign ? 'active' : 'keygen_completed',
      result: completedResult,
      auxInfoStatus: 'completed',
      auxInfoCompletedAt: now,
      keyVersion,
      shareVersion,
      updatedAt: now
    };
    await saveMpcSession(nextSession);

    const nextWallet = {
      ...wallet,
      id: walletId,
      name: wallet?.name || session?.name || '',
      type: wallet?.type || 'mpc',
      status: canSign ? 'active' : 'keygen_completed',
      keygenSessionId: wallet?.keygenSessionId || sessionId,
      curve: shareRecord.curve,
      address: combinedPublicMaterial?.address || wallet?.address || existingShare.address || '',
      publicKey: combinedPublicMaterial?.publicKey || wallet?.publicKey || existingShare.publicKey || '',
      uncompressedPublicKey: combinedPublicMaterial?.uncompressedPublicKey || wallet?.uncompressedPublicKey || existingShare.uncompressedPublicKey || '',
      keyVersion,
      shareVersion,
      auxInfoStatus: 'completed',
      auxInfoCompletedAt: now,
      completeKeyShareStatus: shareRecord.completeKeyShareStatus,
      signingStatus,
      signingUnavailableReason,
      updatedAt: now
    };
    await saveMpcWallet(nextWallet);
    logMpcDebug('aux-info:completed', {
      sessionId,
      walletId,
      participantId: localParticipantId,
      participantIndex,
      canSign,
      walletStatus: nextWallet.status,
      signingStatus,
      completeKeyShareStatus: shareRecord.completeKeyShareStatus,
      auxInfoStatus: nextWallet.auxInfoStatus,
      address: nextWallet.address || ''
    });

    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'wire-aux-info-completed',
      message: 'MPC wire aux-info 已完成，本地 aux-info 已保存'
    });

    return { session: nextSession, wallet: nextWallet, keyShare: shareRecord };
  }

  async _handleWireSignResult({ session, participantId, requestId, result, password } = {}) {
    const output = result && typeof result === 'object' ? result : {};
    const status = String(output.status || '').trim().toLowerCase();
    if (status !== 'completed') {
      return null;
    }

    const signRequestId = String(
      requestId
      || output.requestId
      || output.signRequestId
      || output.sign_request_id
      || ''
    ).trim();
    if (!signRequestId) {
      return null;
    }

    const signRequest = await getMpcSignRequest(signRequestId);
    if (!signRequest) {
      throw new Error('MPC_SIGN_REQUEST_NOT_FOUND');
    }

    const objectSignatureHex = rsvToSignatureHex(
      output.signature && typeof output.signature === 'object' ? output.signature : null,
      output
    );
    const signatureHex = typeof output.signatureHex === 'string'
      ? output.signatureHex.trim()
      : (typeof output.signature_hex === 'string' ? output.signature_hex.trim() : objectSignatureHex);
    const signature = signatureHex
      || (typeof output.signature === 'string' ? output.signature.trim() : '')
      || (typeof output.signedPayload === 'string' ? output.signedPayload.trim() : '')
      || (typeof output.signedTransaction === 'string' ? output.signedTransaction.trim() : '');
    if (!signature) {
      return null;
    }

    const sessionId = String(session?.id || signRequest.sessionId || '').trim();
    const localParticipantId = String(participantId || '').trim();
    const now = getTimestamp();
    const next = {
      ...signRequest,
      status: 'completed',
      signature,
      signatureHex: signatureHex || signRequest.signatureHex,
      result: output,
      completedAt: signRequest.completedAt || now,
      updatedAt: now
    };
    await saveMpcSignRequest(next);

    let completedRemotely = false;
    if (sessionId && localParticipantId && typeof this._coordinator.completeSignRequest === 'function') {
      const payload = {
        requestId: signRequestId,
        participantId: localParticipantId,
        signature,
        result: output
      };
      const actionSignature = await this._createCoordinatorActionSignature({
        action: 'mpc_sign_request_complete',
        payload,
        password
      });
      const response = await this._coordinator.completeSignRequest(signRequestId, payload, actionSignature);
      completedRemotely = Boolean(response);
      if (response) {
        await saveMpcSignRequest({
          ...next,
          ...response,
          signature: response.signature || next.signature,
          signatureHex: response.signatureHex || next.signatureHex,
          result: response.result || next.result,
          updatedAt: getTimestamp()
        });
      }
    }
    if (completedRemotely) await this._clearSignRequestWireState(sessionId, signRequestId);

    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'wire-sign-completed',
      message: 'MPC wire sign 已完成，本地签名请求已保存',
      metadata: { requestId: signRequestId }
    });

    return { signRequest: await getMpcSignRequest(signRequestId) };
  }

  async startKeygenSession(options = {}) {
    await this.init();
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const alreadyStarting = this._keygenStarts.has(sessionId);
    if (!alreadyStarting) {
      this._keygenStarts.add(sessionId);
    }
    try {
      const { session } = await this._refreshSessionFromCoordinator(sessionId);
      if (!session) {
        throw new Error('MPC_SESSION_NOT_FOUND');
      }
      const walletId = String(options.walletId || session.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId) : null;
      if (!wallet) {
        throw new Error('MPC_WALLET_NOT_FOUND');
      }
      const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
      if (!participantId) {
        throw new Error('MPC_PARTICIPANT_NOT_FOUND');
      }
      const localParticipant = await getMpcParticipant(sessionId, participantId);
      if (!localParticipant) {
        throw new Error('MPC_PARTICIPANT_NOT_JOINED');
      }
      await this._joinCoordinatorParticipant(sessionId, localParticipant, {
        password: options.password
      });

      const participantIndex = await this._resolveLocalParticipantIndex(session, { participantId });
      const participants = this._normalizeParticipantIds(session.participants || wallet.participants || []);
      const parties = participants.length ? participants.map((_participant, index) => index) : [];
      let started;
      let tick = null;
      try {
        started = await this.startWireSession({
          sessionId,
          session,
          protocol: 'keygen',
          participantId,
          recipientIndex: participantIndex,
          parties,
          threshold: session.threshold ?? wallet.threshold,
          curve: session.curve || wallet.curve || 'secp256k1',
          password: options.password
        });
      } catch (error) {
        await this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'keygen-start-failed',
          message: error?.message || 'MPC wire keygen start failed'
        });
        throw error;
      }

      const now = getTimestamp();
      const nextSession = {
        ...session,
        status: String(session.status || '').trim() === 'keygen_completed' ? session.status : 'running',
        updatedAt: now
      };
      const nextWallet = {
        ...wallet,
        status: String(wallet.status || '').trim() === 'active' ? wallet.status : 'keygen_running',
        updatedAt: now
      };
      await saveMpcSession(nextSession);
      await saveMpcWallet(nextWallet);

      const maxTicks = Math.max(1, Math.min(Number(options.maxTicks) || 3, 20));
      let tickCount = 0;
      for (let attempt = 0; attempt < maxTicks; attempt += 1) {
        tick = await this.tickWireSession({
          sessionId,
          protocol: 'keygen',
          participantId,
          recipientIndex: participantIndex,
          password: options.password,
          limit: options.limit
        });
        tickCount += 1;
        if (tick?.result?.status === 'completed' || tick?.handledResult) {
          break;
        }
        const madeProgress = (tick?.messages?.length || 0) > 0 || (tick?.outputs?.length || 0) > 0;
        if (!madeProgress) {
          break;
        }
      }

      await this._appendAuditLog({
        sessionId,
        level: 'info',
        action: 'keygen-started',
        message: '已启动 MPC 密钥生成'
      });
      this._startWireSessionPump({
        sessionId,
        walletId,
        protocol: 'keygen',
        participantId,
        recipientIndex: participantIndex,
        password: options.password,
        limit: options.limit
      });
      return {
        started,
        tick,
        tickCount,
        participant: localParticipant,
        participantId,
        participantIndex,
        result: tick?.result || null,
        handledResult: tick?.handledResult || null
      };
    } finally {
      if (!alreadyStarting) {
        this._keygenStarts.delete(sessionId);
      }
    }
  }

  async cancelSession(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const signature = await this._createCoordinatorActionSignature({
      action: 'mpc_session_cancel',
      payload: { sessionId },
      password: options.password
    });
    const response = await this._coordinator.cancelSession(sessionId, signature);
    const local = await getMpcSession(sessionId);
    const session = await this._syncSessionSnapshot(response, {
      ...(local || { id: sessionId }),
      status: 'cancelled',
    });
    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'session-cancelled',
      message: '已取消多签钱包创建'
    });
    return { session, response };
  }

  async sendSessionMessage(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const sessionId = String(options.sessionId || '').trim();
    const from = String(options.from || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    if (!from) {
      throw new Error('from is required');
    }

    const deviceKeys = await this._requireDeviceKeys(options.password);
    const existing = options.message || {};
    let envelope = existing.envelope || null;

    if (!envelope) {
      const recipientKey = await this._resolveRecipientKey({
        sessionId,
        toParticipantId: options.toParticipantId,
        recipientE2ePublicKey: options.recipientE2ePublicKey
      });
      if (!recipientKey) {
        throw new Error('recipientE2ePublicKey is required');
      }
      const payload = options.payload ?? existing.payload ?? {};
      envelope = await encryptEnvelope({
        payload,
        senderSigningKey: deviceKeys.signingPrivateKey,
        senderE2ePrivateKey: deviceKeys.e2ePrivateKey,
        senderE2ePublicKey: deviceKeys.e2ePublicKeyRaw,
        recipientE2ePublicKey: recipientKey
      });
    }

    const session = await getMpcSession(sessionId);
    const now = getTimestamp();
    const round = Number.isFinite(options.round)
      ? options.round
      : (Number.isFinite(existing.round) ? existing.round : (Number.isFinite(session?.round) ? session.round : 0));
    const seq = Number.isFinite(options.seq)
      ? options.seq
      : (Number.isFinite(existing.seq) ? existing.seq : undefined);
    const message = {
      id: existing.id || generateId('mpc_msg'),
      sessionId,
      from,
      to: options.to || options.toParticipantId || existing.to || 'coordinator',
      round,
      type: options.type || existing.type || 'message',
      seq,
      envelope,
      createdAt: existing.createdAt || now
    };

    await saveMpcMessage(message);
    const signature = await this._createCoordinatorActionSignature({
      action: 'mpc_message_send',
      payload: {
        sessionId,
        messageId: message.id,
        from: message.from,
        to: message.to ? String(message.to) : '',
        round: Number.isFinite(message.round) ? message.round : undefined,
        type: message.type,
        seq: Number.isFinite(message.seq) ? message.seq : undefined,
        envelope: message.envelope ?? {},
      },
      password: options.password
    });
    await this._coordinator.sendMessage(sessionId, message, signature);

    if (session) {
      await saveMpcSession({
        ...session,
        round: Math.max(session.round || 0, round || 0),
        updatedAt: now
      });
    }

    return { message };
  }

  async sendWireMessage(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const message = createMpcWireMessage({
      sessionId,
      protocol: options.protocol || 'sign',
      senderIndex: options.senderIndex,
      audience: options.audience || 'all-parties',
      payload: options.payload,
      sequence: options.sequence,
      requestId: options.requestId || ''
    });
    const signature = await this._createCoordinatorActionSignature({
      action: 'mpc_message_send',
      payload: {
        session_id: sessionId,
        protocol_version: message.protocol_version,
        engine: message.engine,
        envelope_session_id: message.session_id,
        protocol: message.protocol,
        request_id: message.request_id || '',
        sender_index: message.sender_index,
        audience: message.audience,
        message_payload: message.payload,
      },
      password: options.password
    });
    const response = await this._coordinator.sendWireMessage(sessionId, message, signature);
    logMpcDebug('wire:send', {
      sessionId,
      protocol: message.protocol,
      requestId: message.request_id || '',
      senderIndex: message.sender_index,
      audience: message.audience,
      sequence: message.sequence,
      responseId: response?.id || '',
      responseSeq: response?.seq,
      responseType: response?.type || ''
    });
    const saved = {
      id: response?.id || generateId('mpc_msg'),
      sessionId,
      from: String(response?.sender ?? message.sender_index),
      to: String(response?.receiver ?? ''),
      round: Number.isFinite(response?.round) ? response.round : inferMpcWireRound(message.payload),
      type: response?.type || message.protocol,
      seq: Number.isFinite(response?.seq) ? response.seq : Number(response?.envelope?.sequence || message.sequence || 0),
      envelope: response?.envelope || message,
      createdAt: response?.createdAt || getTimestamp()
    };
    await saveMpcMessage(saved);
    return { message: saved, response };
  }

  async fetchWireMessages(sessionId, options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const normalizedSessionId = String(sessionId || options.sessionId || '').trim();
    if (!normalizedSessionId) {
      throw new Error('sessionId is required');
    }
    const response = await this._coordinator.fetchMessages(normalizedSessionId, {
      after: options.after,
      recipientIndex: options.recipientIndex,
      limit: options.limit
    });
    const messages = Array.isArray(response?.messages)
      ? response.messages
      : (Array.isArray(response) ? response : []);
    logMpcDebug('wire:fetch', {
      sessionId: normalizedSessionId,
      recipientIndex: options.recipientIndex,
      after: options.after,
      limit: options.limit,
      messageCount: messages.length,
      nextSequence: response?.nextSequence,
      firstSeq: messages[0]?.seq ?? messages[0]?.envelope?.sequence,
      lastSeq: messages[messages.length - 1]?.seq ?? messages[messages.length - 1]?.envelope?.sequence
    });
    const savedMessages = [];
    for (const item of messages) {
      const saved = {
        id: item?.id || generateId('mpc_msg'),
        sessionId: normalizedSessionId,
        from: String(item?.sender ?? item?.envelope?.sender_index ?? ''),
        to: String(item?.receiver ?? ''),
        round: Number.isFinite(item?.round) ? item.round : inferMpcWireRound(item?.envelope?.payload),
        type: item?.type || item?.envelope?.protocol || 'message',
        seq: Number.isFinite(item?.seq) ? item.seq : Number(item?.envelope?.sequence || 0),
        envelope: item?.envelope || {},
        createdAt: item?.createdAt || getTimestamp()
      };
      await saveMpcMessage(saved);
      savedMessages.push(saved);
    }
    return {
      messages: savedMessages,
      nextCursor: response?.nextCursor,
      nextSequence: response?.nextSequence
    };
  }

  _buildWireSessionKey({ sessionId, recipientIndex, protocol = '', requestId = '' } = {}) {
    return [
      String(sessionId || '').trim(),
      String(recipientIndex ?? '').trim(),
      String(protocol || '').trim(),
      ...(protocol === 'sign' && requestId ? [requestId] : [])
    ].join(':');
  }

  _buildAuxInfoRequestId({ session, wallet } = {}) {
    const sessionId = String(session?.id || wallet?.keygenSessionId || '').trim();
    const keyVersion = normalizeMpcVersion(session?.keyVersion, normalizeMpcVersion(wallet?.keyVersion));
    const shareVersion = normalizeMpcVersion(session?.shareVersion, normalizeMpcVersion(wallet?.shareVersion));
    if (!sessionId) return '';
    // Aux-info generation is bumped on every retry so that wire peers isolate
    // stale in-flight WASM sessions from a fresh attempt. The current value is
    // read from the highest persisted generation and stays
    // stable for the lifetime of a single attempt — generation increments
    // happen in `_failAuxInfoForDeadline` / `_maybeContinueAuxInfoForWallet`.
    const generation = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
    return `aux-info:v3:${sessionId}:${Number.isFinite(keyVersion) ? keyVersion : 1}:${Number.isFinite(shareVersion) ? shareVersion : 1}:${generation}`;
  }

  _parseAuxInfoGeneration(requestId, session, fallback) {
    const parts = String(requestId || '').trim().split(':');
    if (parts[0] !== 'aux-info' || parts[1] !== 'v3' || parts.length < 6) return 0;
    const generation = Number(parts[parts.length - 1]);
    if (!Number.isSafeInteger(generation) || generation <= 0) return 0;
    if (session) {
      const keyVersion = normalizeMpcVersion(session.keyVersion, normalizeMpcVersion(fallback?.keyVersion));
      const shareVersion = normalizeMpcVersion(session.shareVersion, normalizeMpcVersion(fallback?.shareVersion));
      if (requestId !== `aux-info:v3:${session.id}:${keyVersion}:${shareVersion}:${generation}`) return 0;
    }
    return generation;
  }

  async _saveAuxInfoGeneration({ session, wallet, keyShare, generation } = {}) {
    const next = normalizeMpcVersion(generation);
    const now = getTimestamp();
    if (session) {
      await saveMpcSession({
        ...session,
        auxInfoGeneration: next,
        updatedAt: now
      });
    }
    if (wallet) {
      await saveMpcWallet({
        ...wallet,
        auxInfoGeneration: next,
        updatedAt: now
      });
    }
    if (keyShare) {
      await saveMpcKeyShare({
        ...keyShare,
        auxInfoGeneration: next,
        updatedAt: now
      });
    }
    return next;
  }

  async _resetWireRuntimeState({ sessionId, recipientIndex, protocol = '', requestId = '' } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedProtocol = String(protocol || '').trim();
    const index = Number(recipientIndex);
    if (!normalizedSessionId || !normalizedProtocol || !Number.isInteger(index) || index < 0) {
      return { reset: false };
    }
    const key = this._buildWireSessionKey({
      sessionId: normalizedSessionId,
      recipientIndex: index,
      protocol: normalizedProtocol
    });
    const pump = this._wireSessionPumps.get(key);
    if (pump && typeof pump.stop === 'function') {
      pump.stop();
    }
    this._wireSessionPumps.delete(key);
    this._wireSessionAdapters.delete(key);
    this._wireSessionCursors.delete(key);
    await deleteMpcWireState({
      sessionId: normalizedSessionId,
      protocol: normalizedProtocol,
      participantIndex: index,
      requestId
    });
    if (requestId) {
      await deleteMpcWireState({
        sessionId: normalizedSessionId,
        protocol: normalizedProtocol,
        participantIndex: index,
        requestId: ''
      });
    }
    return { reset: true, key };
  }


  // Converge an aux-info attempt to a persisted terminal `failed` state instead
  // of the historical silent `stop()`. Generation-fenced: if the persisted
  // generation has already moved past `generation` (a concurrent restart) or
  // the wallet already reached `completed`, the write is skipped so a stale
  // pump cannot clobber a newer attempt. Always resets wire runtime so the next
  // generation starts from a clean cursor.
  async _failAuxInfoForDeadline({
    sessionId,
    walletId,
    recipientIndex,
    requestId = '',
    reason = MPC_AUX_INFO_DEADLINE_EXCEEDED,
    generation
  } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) return { failed: false };
    const session = await getMpcSession(normalizedSessionId).catch(() => null);
    const resolvedWalletId = String(walletId || session?.walletId || '').trim();
    const wallet = resolvedWalletId ? await getMpcWallet(resolvedWalletId).catch(() => null) : null;
    const currentStatus = String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim();
    if (currentStatus === 'completed' || String(wallet?.status || '').trim() === 'active') {
      return { failed: false, skipped: 'completed' };
    }
    if (Number.isInteger(Number(generation))) {
      const persistedGeneration = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
      if (persistedGeneration !== Number(generation)) {
        logMpcDebug('aux-info:deadline-fenced-stale-generation', {
          sessionId: normalizedSessionId,
          walletId: resolvedWalletId,
          expectedGeneration: Number(generation),
          persistedGeneration,
          reason
        });
        return { failed: false, skipped: 'stale-generation' };
      }
    }
    const now = getTimestamp();
    const generationToPersist = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
    if (session && currentStatus !== 'failed') {
      await saveMpcSession({
        ...session,
        auxInfoStatus: 'failed',
        auxInfoGeneration: generationToPersist,
        auxInfoFailedAt: now,
        lastWireProgressAt: now,
        signingStatus: 'unavailable',
        signingUnavailableReason: reason,
        result: {
          ...(session.result && typeof session.result === 'object' ? session.result : {}),
          auxInfoStatus: 'failed',
          signingStatus: 'unavailable',
          signingUnavailableReason: reason
        },
        updatedAt: now
      }).catch(() => null);
    }
    if (wallet && String(wallet.auxInfoStatus || '').trim() !== 'failed') {
      await saveMpcWallet({
        ...wallet,
        auxInfoStatus: 'failed',
        auxInfoGeneration: generationToPersist,
        auxInfoFailedAt: now,
        signingStatus: 'unavailable',
        signingUnavailableReason: reason,
        updatedAt: now
      }).catch(() => null);
    }
    const keyShare = resolvedWalletId
      ? await this._findLatestLocalKeyShareForWallet(resolvedWalletId).catch(() => null)
      : null;
    if (keyShare && String(keyShare.auxInfoStatus || '').trim() !== 'completed') {
      await saveMpcKeyShare({
        ...keyShare,
        auxInfoStatus: 'failed',
        auxInfoGeneration: generationToPersist,
        signingStatus: 'unavailable',
        signingUnavailableReason: reason,
        auxInfoFailedAt: now,
        updatedAt: now
      }).catch(() => null);
    }
    const index = Number(recipientIndex);
    if (Number.isInteger(index) && index >= 0) {
      await this._resetWireRuntimeState({
        sessionId: normalizedSessionId,
        protocol: 'aux-info',
        recipientIndex: index,
        requestId
      }).catch(() => null);
    }
    logMpcDebug('aux-info:deadline-failed', {
      sessionId: normalizedSessionId,
      walletId: resolvedWalletId,
      recipientIndex: index,
      reason,
      generation: generationToPersist
    });
    await this._appendAuditLog({
      sessionId: normalizedSessionId,
      walletId: resolvedWalletId,
      level: 'warn',
      action: 'wire-aux-info-timeout',
      message: reason,
      metadata: { reason, generation: generationToPersist, recipientIndex: index }
    }).catch(() => null);
    return { failed: true, reason, generation: generationToPersist };
  }

  // Watchdog entry point (invoked from the SW alarm and once during init).
  // Enumerates wallets stuck in aux-info `running`, and for any whose persisted
  // wall-clock deadline has elapsed and that has no live in-memory pump (e.g.
  // after a Service Worker restart dropped the pump/adapter maps), converges
  // them to `failed` then triggers a generational retry.
  async _recoverStaleAuxInfoSessions(password = '') {
    const recoveryPassword = password || getCachedPassword();
    if (!recoveryPassword) {
      logMpcDebug('aux-info:watchdog-deferred-while-locked');
      return { checked: 0, recovered: 0, deferred: true };
    }
    let wallets = [];
    try {
      wallets = await getMpcWalletList();
    } catch (error) {
      logMpcDebug('aux-info:watchdog-list-failed', {
        error: error?.message || String(error || '')
      });
      return { checked: 0, recovered: 0 };
    }
    const now = Date.now();
    let recovered = 0;
    let checked = 0;
    for (const wallet of Array.isArray(wallets) ? wallets : []) {
      const walletId = String(wallet?.id || '').trim();
      if (!walletId) continue;
      if (String(wallet?.auxInfoStatus || '').trim() !== 'running') continue;
      if (String(wallet?.status || '').trim() === 'active') continue;
      checked += 1;
      const sessionId = String(wallet?.keygenSessionId || '').trim();
      const session = sessionId ? await getMpcSession(sessionId).catch(() => null) : null;
      const startedAt = session?.auxInfoStartedAt ?? wallet?.auxInfoStartedAt ?? 0;
      const deadlineAt = resolveMpcWaitDeadlineAt({
        session,
        wallet,
        startedAt,
        timeoutMs: MPC_AUX_INFO_DEADLINE_MS
      });
      if (!deadlineAt || now < deadlineAt) {
        continue;
      }
      const keyShare = await this._findLatestLocalKeyShareForWallet(walletId).catch(() => null);
      const participantIndex = Number.isInteger(Number(keyShare?.participantIndex))
        ? Number(keyShare.participantIndex)
        : -1;
      const pumpKey = sessionId && participantIndex >= 0
        ? this._buildWireSessionKey({ sessionId, recipientIndex: participantIndex, protocol: 'aux-info' })
        : '';
      if (pumpKey && this._wireSessionPumps.has(pumpKey)) {
        // A live pump owns this attempt; let it converge on its own deadline.
        continue;
      }
      const generation = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
      logMpcDebug('aux-info:watchdog-recover', {
        sessionId,
        walletId,
        participantIndex,
        generation,
        startedAt: session?.auxInfoStartedAt || wallet?.auxInfoStartedAt || '',
        overdueMs: now - deadlineAt
      });
      await this._failAuxInfoForDeadline({
        sessionId,
        walletId,
        recipientIndex: participantIndex,
        reason: `${MPC_AUX_INFO_DEADLINE_EXCEEDED}:recoveredAfterRestart`,
        generation
      }).catch(() => null);
      recovered += 1;
      // Re-read the now-failed records and let the shared retry path decide
      // whether to bump generation and restart, or mark retry-exhausted.
      const refreshedSession = sessionId ? await getMpcSession(sessionId).catch(() => null) : null;
      const refreshedWallet = await getMpcWallet(walletId).catch(() => null);
      if (refreshedWallet) {
        await this._maybeContinueAuxInfoForWallet({
          session: refreshedSession || session,
          wallet: refreshedWallet,
          password: recoveryPassword
        }).catch((error) => {
          logMpcDebug('aux-info:watchdog-retry-failed', {
            sessionId,
            walletId,
            error: error?.message || String(error || '')
          });
          return null;
        });
      }
    }
    if (checked) {
      logMpcDebug('aux-info:watchdog-summary', { checked, recovered });
    }
    return { checked, recovered };
  }

  async _hasWireSessionAdapterForLocalParticipant(session, protocol = '') {
    try {
      const sessionId = String(session?.id || '').trim();
      if (!sessionId) return false;
      const recipientIndex = await this._resolveLocalParticipantIndex(session);
      const key = this._buildWireSessionKey({ sessionId, recipientIndex, protocol });
      if (this._wireSessionAdapters.has(key)) return true;
      const record = await getMpcWireState({
        sessionId,
        protocol,
        participantIndex: recipientIndex
      });
      return Boolean(
        (record?.encryptedSnapshot || record?.snapshot)
        && record?.snapshot?.persistable !== false
      );
    } catch {
      return false;
    }
  }

  async _markKeygenInterrupted(session, message = 'MPC 密钥生成已中断') {
    const sessionId = String(session?.id || '').trim();
    if (!sessionId) return null;
    const walletId = String(session?.walletId || '').trim();
    const wallet = walletId ? await getMpcWallet(walletId) : null;
    if (wallet?.address || String(wallet?.status || '').trim() === 'active') {
      return { session, wallet };
    }
    const now = getTimestamp();
    const nextSession = {
      ...session,
      status: 'interrupted',
      updatedAt: now
    };
    await saveMpcSession(nextSession);
    let nextWallet = wallet;
    if (wallet) {
      nextWallet = {
        ...wallet,
        status: 'keygen_interrupted',
        updatedAt: now
      };
      await saveMpcWallet(nextWallet);
    }
    await this._appendAuditLog({
      sessionId,
      level: 'warn',
      action: 'keygen-interrupted',
      message
    });
    return { session: nextSession, wallet: nextWallet };
  }

  async _resolveLocalParticipantIndex(session, options = {}) {
    if (options.recipientIndex !== undefined && options.recipientIndex !== null) {
      const index = Number(options.recipientIndex);
      if (Number.isInteger(index) && index >= 0) return index;
    }
    if (options.participantIndex !== undefined && options.participantIndex !== null) {
      const index = Number(options.participantIndex);
      if (Number.isInteger(index) && index >= 0) return index;
    }
    const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
    const participants = this._normalizeParticipantIds(session?.participants || []);
    const index = participants.findIndex((item) => item.toLowerCase() === participantId.toLowerCase());
    if (index >= 0) return index;
    throw new Error('MPC_PARTICIPANT_INDEX_NOT_FOUND');
  }

  _getWireSessionAdapter({ sessionId, recipientIndex, protocol = '', requestId = '', adapter } = {}) {
    if (adapter) return adapter;
    const key = this._buildWireSessionKey({ sessionId, recipientIndex, protocol, requestId });
    let existing = this._wireSessionAdapters.get(key);
    if (!existing) {
      existing = new MpcTssStateMachineAdapter({
        engine: getMpcTssEngine(),
        transport: this,
        protocol,
        senderIndex: recipientIndex,
        requestId,
        stateStore: this._createWireStateStore({ protocol, senderIndex: recipientIndex, requestId })
      });
      this._wireSessionAdapters.set(key, existing);
    }
    return existing;
  }

  _createWireStateStore({ protocol = '', senderIndex = null, requestId = '' } = {}) {
    const ensureEncryptionKey = async (password) => {
      const effectivePassword = password || getCachedPassword();
      if (effectivePassword) return await this._ensureWireStateEncryptionKey(effectivePassword);
      if (this._wireStateEncryptionPassword) {
        if (this._wireStateEncryptionKeyPersisted) return this._wireStateEncryptionPassword;
      }
      throw new Error('MPC_WIRE_STATE_PASSWORD_REQUIRED');
    };
    return {
      load: async ({ sessionId, protocol: stateProtocol = protocol, senderIndex: stateSenderIndex = senderIndex, requestId: stateRequestId = requestId, password } = {}) => {
        const record = await getMpcWireState({
          sessionId,
          protocol: stateProtocol,
          participantIndex: stateSenderIndex,
          requestId: stateRequestId
        });
        if (!record?.encryptedSnapshot) {
          return record?.snapshot ? { ...record, legacyPlaintext: true } : record;
        }
        const encryptionPassword = await ensureEncryptionKey(password);
        try {
          return {
            ...record,
            snapshot: await decryptObject(record.encryptedSnapshot, encryptionPassword),
            legacyPlaintext: false
          };
        } catch (error) {
          await this._appendAuditLog({
            sessionId,
            level: 'error',
            action: 'wire-state-decrypt-failed',
            message: error?.message || 'MPC wire state snapshot could not be decrypted',
            metadata: {
              protocol: stateProtocol,
              participantIndex: stateSenderIndex,
              requestId: stateRequestId
            }
          }).catch(() => null);
          throw error;
        }
      },
      save: async ({ sessionId, protocol: stateProtocol = protocol, senderIndex: stateSenderIndex = senderIndex, requestId: stateRequestId = requestId, snapshot, password } = {}) => {
        const encryptionPassword = await ensureEncryptionKey(password);
        const encryptedSnapshot = await encryptObject(snapshot, encryptionPassword);
        await saveMpcWireState({
          sessionId,
          protocol: stateProtocol,
          participantIndex: stateSenderIndex,
          requestId: stateRequestId,
          encryptedSnapshot,
          updatedAt: getTimestamp()
        });
      },
      delete: async ({ sessionId, protocol: stateProtocol = protocol, senderIndex: stateSenderIndex = senderIndex, requestId: stateRequestId = requestId } = {}) => {
        await deleteMpcWireState({
          sessionId,
          protocol: stateProtocol,
          participantIndex: stateSenderIndex,
          requestId: stateRequestId
        });
      }
    };
  }

  async _migrateLegacyWireSnapshots() {
    const records = await getMpcWireStateList();
    for (const record of records) {
      if (!record?.snapshot || record.encryptedSnapshot) continue;
      const store = this._createWireStateStore({
        protocol: record.protocol,
        senderIndex: record.participantIndex,
        requestId: record.requestId || ''
      });
      await store.save({
        sessionId: record.sessionId,
        protocol: record.protocol,
        senderIndex: record.participantIndex,
        requestId: record.requestId || '',
        snapshot: record.snapshot
      });
    }
  }

  async _clearSignRequestWireState(sessionId, requestId) {
    const session = String(sessionId || '').trim();
    const id = String(requestId || '').trim();
    if (!session || !id) return;
    this._waitingForSigningParties.delete(id);
    const records = await getMpcWireStateList(session);
    for (const record of records) {
      if (record.protocol === 'sign' && String(record.requestId || '') === id) {
        await deleteMpcWireState(record.id);
      }
    }
    for (const [key, adapter] of this._wireSessionAdapters) {
      if (!key.startsWith(`${session}:`) || !key.endsWith(`:${id}`)) continue;
      const parts = key.split(':');
      const recipientIndex = Number(parts[1]);
      await adapter.clearSession?.(session);
      this._wireSessionAdapters.delete(key);
      this._wireSessionCursors.delete(this._buildWireSessionKey({
        sessionId: session,
        recipientIndex,
        protocol: 'sign',
        requestId: id
      }));
    }
  }

  _startWireSessionPump(options = {}) {
    const sessionId = String(options.sessionId || '').trim();
    const protocol = String(options.protocol || '').trim();
    const recipientIndex = Number(options.recipientIndex);
    if (!sessionId || !protocol || !Number.isInteger(recipientIndex) || recipientIndex < 0) {
      logMpcDebug('wire-pump:not-started-invalid-input', {
        sessionId,
        protocol,
        recipientIndex
      });
      return { started: false };
    }
    const pumpKey = this._buildWireSessionKey({ sessionId, recipientIndex, protocol, requestId: options.requestId });
    if (this._wireSessionPumps.has(pumpKey)) {
      logMpcDebug('wire-pump:already-running', {
        sessionId,
        protocol,
        recipientIndex,
        pumpKey
      });
      return { started: false, running: true };
    }

    let timer = null;
    let tickCount = 0;
    let idleTicks = 0;
    let stopped = false;
    // Aux-info wall-clock deadline state, resolved lazily on the first tick from
    // the persisted `auxInfoStartedAt` so it survives across resume/restart.
    let deadlineResolved = false;
    let deadlineAt = 0;
    let auxInfoGeneration = normalizeMpcVersion(options.auxInfoGeneration);
    let lastProgressPersistedAt = 0;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      this._wireSessionPumps.delete(pumpKey);
    };
    const schedule = () => {
      if (!stopped) {
        timer = setTimeout(run, Number(options.intervalMs) || MPC_WIRE_PUMP_INTERVAL_MS);
        timer?.unref?.();
      }
    };
    const resolveAuxInfoDeadline = async () => {
      if (deadlineResolved) return;
      deadlineResolved = true;
      if (protocol !== 'aux-info') return;
      const session = await getMpcSession(sessionId).catch(() => null);
      const walletId = String(session?.walletId || options.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId).catch(() => null) : null;
      auxInfoGeneration = getHighestMpcVersion(session?.auxInfoGeneration, wallet?.auxInfoGeneration);
      const startedAt = session?.auxInfoStartedAt ?? wallet?.auxInfoStartedAt ?? 0;
      deadlineAt = resolveMpcWaitDeadlineAt({
        session,
        wallet,
        startedAt,
        timeoutMs: options.deadlineMs ?? MPC_AUX_INFO_DEADLINE_MS
      });
    };
    const shouldStopForState = async () => {
      const session = await getMpcSession(sessionId);
      const walletId = String(session?.walletId || options.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId) : null;
      if (protocol === 'keygen') {
        return String(session?.status || '').trim() === 'keygen_completed'
          || String(wallet?.status || '').trim() === 'keygen_completed'
          || String(wallet?.status || '').trim() === 'active';
      }
      if (protocol === 'aux-info') {
        const auxInfoStatus = String(session?.auxInfoStatus || wallet?.auxInfoStatus || '').trim();
        // `failed` lets an externally-written terminal state (e.g. from the
        // watchdog) cleanly stop a pump that is otherwise still ticking.
        return auxInfoStatus === 'completed'
          || auxInfoStatus === 'failed'
          || String(wallet?.status || '').trim() === 'active';
      }
      return false;
    };
    const run = async () => {
      if (stopped) return;
      tickCount += 1;
      try {
        if (protocol === 'sign' && options.requestId) {
          const request = await getMpcSignRequest(options.requestId);
          if (request?.status !== 'pending') return stop();
        }
        await resolveAuxInfoDeadline();
        if (stopped) return;
        const tick = await this.tickWireSession({
          sessionId,
          protocol,
          participantId: options.participantId,
          recipientIndex,
          password: options.password,
          requestId: options.requestId,
          signRequestId: options.signRequestId,
          limit: options.limit
        });
        if (stopped) return;
        const madeProgress = (tick?.messages?.length || 0) > 0
          || (tick?.outputs?.length || 0) > 0
          || Boolean(tick?.handledResult);
        idleTicks = madeProgress ? 0 : idleTicks + 1;
        // Persist a wall-clock progress marker for aux-info so the watchdog and
        // future diagnostics can reason about liveness. Only written on an
        // actual progress jump (throttled to once per 5s) to avoid hot writes.
        if (protocol === 'aux-info' && madeProgress) {
          const nowMs = Date.now();
          if (nowMs - lastProgressPersistedAt >= 5000) {
            lastProgressPersistedAt = nowMs;
            const session = await getMpcSession(sessionId).catch(() => null);
            if (session && String(session.auxInfoStatus || '').trim() === 'running') {
              await saveMpcSession({
                ...session,
                lastWireProgressAt: getTimestamp(),
                updatedAt: getTimestamp()
              }).catch(() => null);
            }
          }
        }
        logMpcDebug('wire-pump:tick', {
          sessionId,
          protocol,
          recipientIndex,
          tickCount,
          idleTicks,
          madeProgress,
          messages: tick?.messages?.length || 0,
          messageSummary: summarizeMpcWireMessages(tick?.messages),
          skippedMessages: tick?.skippedMessages?.length || 0,
          skippedMessageSummary: summarizeMpcWireMessages(tick?.skippedMessages),
          outputs: tick?.outputs?.length || 0,
          nextSequence: tick?.nextSequence,
          resultStatus: tick?.result?.status || '',
          handledWalletStatus: tick?.handledResult?.wallet?.status || '',
          handledAuxInfoStatus: tick?.handledResult?.wallet?.auxInfoStatus || ''
        });
        let stopReason = '';
        if (protocol === 'sign' && tick?.result?.status === 'completed') stopReason = 'sign-completed';
        else if (tick?.error) stopReason = `tick-error:${tick.error}`;
        else if (protocol === 'keygen' && ['keygen_completed', 'active'].includes(String(tick?.handledResult?.wallet?.status || '').trim())) stopReason = 'keygen-completed';
        else if (protocol === 'aux-info' && String(tick?.handledResult?.wallet?.status || '').trim() === 'active') stopReason = 'aux-info-active';
        else if (await shouldStopForState()) stopReason = 'state-completed';
        else if (protocol === 'aux-info' && deadlineAt && Date.now() >= deadlineAt) stopReason = 'aux-info-deadline';
        else if (tickCount >= (Number(options.maxTicks) || MPC_WIRE_PUMP_MAX_TICKS)) stopReason = 'max-ticks';
        else if (idleTicks >= (Number(options.maxIdleTicks) || MPC_WIRE_PUMP_MAX_IDLE_TICKS)) stopReason = 'max-idle';
        if (
          stopReason
        ) {
          logMpcDebug('wire-pump:stop', {
            sessionId,
            protocol,
            recipientIndex,
            tickCount,
            idleTicks,
            reason: stopReason
          });
          // Aux-info must always converge to a persisted terminal state.
          // Historically `max-ticks` / `max-idle` performed a bare `stop()`,
          // leaving `auxInfoStatus: running` forever (docs §16.2). Route those
          // budget/deadline exhaustions — but not the genuine completion
          // reasons — through `_failAuxInfoForDeadline`.
          if (
            protocol === 'aux-info'
            && ['aux-info-deadline', 'max-ticks', 'max-idle'].includes(stopReason)
          ) {
            const reason = stopReason === 'aux-info-deadline'
              ? MPC_AUX_INFO_DEADLINE_EXCEEDED
              : stopReason === 'max-ticks'
                ? MPC_AUX_INFO_PUMP_BUDGET_EXCEEDED
                : MPC_AUX_INFO_IDLE_TIMEOUT;
            stop();
            await this._failAuxInfoForDeadline({
              sessionId,
              walletId: options.walletId,
              recipientIndex,
              requestId: options.requestId,
              reason,
              generation: auxInfoGeneration
            }).catch((failError) => {
              logMpcDebug('aux-info:deadline-fail-error', {
                sessionId,
                recipientIndex,
                reason,
                error: failError?.message || String(failError || '')
              });
              return null;
            });
            return;
          }
          stop();
          return;
        }
      } catch (error) {
        if (stopped) return;
        logMpcDebug('wire-pump:error', {
          sessionId,
          protocol,
          recipientIndex,
          tickCount,
          idleTicks,
          error: error?.message || String(error || ''),
          errorName: error?.name || '',
          errorStack: String(error?.stack || '').split('\n').slice(0, 3).join('\n'),
          wireMessage: error?.wireMessage || null
        });
        await this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'wire-pump-stopped',
          message: error?.message || 'MPC wire pump stopped',
          metadata: { protocol, recipientIndex }
        }).catch(() => null);
        if (protocol === 'aux-info') {
          const session = await getMpcSession(sessionId).catch(() => null);
          const walletId = String(session?.walletId || options.walletId || '').trim();
          const wallet = walletId ? await getMpcWallet(walletId).catch(() => null) : null;
          const reason = error?.message || String(error || '') || 'MPC_AUX_INFO_PUMP_FAILED';
          const fallback = await this._completeKeyShareFromDevTrustedAuxInfo({
            session,
            wallet,
            participantId: options.participantId,
            participantIndex: recipientIndex,
            reason
          }).catch((fallbackError) => {
            logMpcDebug('aux-info:dev-trusted-fallback-failed', {
              sessionId,
              walletId,
              participantId: options.participantId || '',
              participantIndex: recipientIndex,
              error: fallbackError?.message || String(fallbackError || '')
            });
            return null;
          });
          if (fallback?.wallet?.status === 'active') {
            logMpcDebug('wire-pump:stop', {
              sessionId,
              protocol,
              recipientIndex,
              tickCount,
              idleTicks,
              reason: 'aux-info-dev-trusted-fallback-completed'
            });
            stop();
            return;
          }
          if (session && String(session.auxInfoStatus || '').trim() !== 'completed') {
            await saveMpcSession({
              ...session,
              auxInfoStatus: 'failed',
              result: {
                ...(session.result && typeof session.result === 'object' ? session.result : {}),
                auxInfoStatus: 'failed',
                signingStatus: 'unavailable',
                signingUnavailableReason: reason
              },
              updatedAt: getTimestamp()
            }).catch(() => null);
          }
          if (wallet && String(wallet.auxInfoStatus || '').trim() !== 'completed') {
            await saveMpcWallet({
              ...wallet,
              auxInfoStatus: 'failed',
              signingStatus: 'unavailable',
              signingUnavailableReason: reason,
              updatedAt: getTimestamp()
            }).catch(() => null);
          }
        }
        stop();
        return;
      }
      schedule();
    };

    this._wireSessionPumps.set(pumpKey, { stop, protocol, recipientIndex, startedAt: getTimestamp() });
    logMpcDebug('wire-pump:start', {
      sessionId,
      protocol,
      recipientIndex,
      participantId: options.participantId || '',
      pumpKey
    });
    timer = setTimeout(run, 0);
    timer?.unref?.();
    return { started: true };
  }

  async startWireSession(options = {}) {
    await this.init();
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const session = options.session || await getMpcSession(sessionId);
    const protocol = String(options.protocol || session?.type || 'keygen').trim();
    const senderIndex = await this._resolveLocalParticipantIndex(session, options);
    logMpcDebug('wire-session:start', {
      sessionId,
      protocol,
      requestId: options.requestId || '',
      senderIndex,
      participantId: options.participantId || '',
      participantCount: Array.isArray(session?.participants) ? session.participants.length : 0,
      partiesCount: Array.isArray(options.parties) ? options.parties.length : undefined
    });
    const adapter = this._getWireSessionAdapter({
      sessionId,
      recipientIndex: senderIndex,
      protocol,
      requestId: options.requestId || '',
      adapter: options.adapter
    });
    const participants = Array.isArray(options.parties)
      ? options.parties
      : this._normalizeParticipantIds(session?.participants || []).map((_participant, index) => index);
    let started;
    if (protocol === 'keygen') {
      started = await adapter.startKeygen({
        sessionId,
        senderIndex,
        parties: participants,
        threshold: options.threshold ?? session?.threshold,
        curve: options.curve || session?.curve || 'secp256k1',
        password: options.password
      });
    } else if (protocol === 'aux-info') {
      started = await adapter.startAuxInfo({
        sessionId,
        senderIndex,
        parties: participants,
        curve: options.curve || session?.curve || 'secp256k1',
        maxSteps: options.advanceMaxSteps || 5,
        password: options.password
      });
    } else if (protocol === 'sign') {
      started = await adapter.startSign({
        sessionId,
        requestId: options.requestId || options.signRequestId || '',
        senderIndex,
        parties: participants,
        payload: options.payload,
        keyShareRef: options.keyShareRef,
        password: options.password
      });
    } else {
      throw new Error('UNSUPPORTED_MPC_WIRE_PROTOCOL');
    }
    logMpcDebug('wire-session:started', {
      sessionId,
      protocol,
      senderIndex,
      requestId: options.requestId || '',
      sentCount: Array.isArray(started?.sent) ? started.sent.length : undefined,
      messageCount: Array.isArray(started?.messages) ? started.messages.length : undefined,
      status: started?.status || ''
    });
    const cursorKey = this._buildWireSessionKey({ sessionId, recipientIndex: senderIndex, protocol, requestId: options.requestId });
    const firstSentSequence = getFirstSentWireSequence(started);
    if (protocol === 'aux-info' && Number.isFinite(firstSentSequence)) {
      // A global sequence cannot be seeded from our own first message: the
      // other participant may have published its first aux message earlier,
      // and advancing to our seq would skip that message permanently.
      const afterSequence = this._wireSessionCursors.get(cursorKey) || 0;
      this._wireSessionCursors.set(cursorKey, afterSequence);
      logMpcDebug('wire-session:cursor-preserved-for-aux-info', {
        sessionId,
        protocol,
        senderIndex,
        requestId: options.requestId || '',
        cursorKey,
        firstSentSequence,
        afterSequence
      });
    } else if (!this._wireSessionCursors.has(cursorKey)) {
      this._wireSessionCursors.set(cursorKey, 0);
    }
    return {
      ...started,
      sessionId,
      senderIndex,
      protocol,
      cursorKey
    };
  }

  async tickWireSession(options = {}) {
    await this.init();
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const session = options.session || await getMpcSession(sessionId);
    const recipientIndex = await this._resolveLocalParticipantIndex(session, options);
    const protocol = String(options.protocol || session?.type || '').trim();
    const cursorKey = this._buildWireSessionKey({ sessionId, recipientIndex, protocol, requestId: options.requestId });
    const pending = this._wireTicks.get(cursorKey);
    if (pending) return await pending;
    const tick = this._tickWireSession({ options, sessionId, session, recipientIndex, protocol, cursorKey });
    this._wireTicks.set(cursorKey, tick);
    try {
      return await tick;
    } finally {
      this._wireTicks.delete(cursorKey);
    }
  }

  async _tickWireSession({ options, sessionId, session, recipientIndex, protocol, cursorKey }) {
    const afterSequence = Number.isFinite(Number(options.afterSequence))
      ? Number(options.afterSequence)
      : (this._wireSessionCursors.get(cursorKey) || 0);
    const adapter = this._getWireSessionAdapter({
      sessionId,
      recipientIndex,
      protocol,
      requestId: options.requestId,
      adapter: options.adapter
    });
    const runner = new MpcWireSessionRunner({
      adapter,
      transport: this,
      sessionId,
      recipientIndex,
      protocol,
      requestId: options.requestId || '',
      afterSequence,
      limit: options.limit
    });
    let poll;
    try {
      poll = await runner.pollOnce({
        limit: options.limit,
        password: options.password,
        advanceMaxSteps: options.advanceMaxSteps || (protocol === 'aux-info' ? 5 : undefined)
      });
    } catch (error) {
      if (protocol === 'keygen') {
        const interrupted = await this._markKeygenInterrupted(
          session,
          error?.message || 'MPC keygen wire session failed'
        );
        return {
          sessionId,
          recipientIndex,
          cursorKey,
          messages: [],
          outputs: [],
          nextSequence: afterSequence,
          result: null,
          handledResult: interrupted,
          error: error?.message || String(error || '')
        };
      }
      throw error;
    }
    this._wireSessionCursors.set(cursorKey, poll.nextSequence);
    let result = null;
    if (typeof adapter.getResult === 'function') {
      try {
        result = await adapter.getResult({ sessionId, password: options.password });
      } catch (error) {
        if (String(error?.message || error || '') !== 'MPC_TSS_SESSION_NOT_STARTED') {
          throw error;
        }
      }
    }
    logMpcDebug('wire-session:tick-polled', {
      sessionId,
      protocol,
      requestId: options.requestId || '',
      recipientIndex,
      cursorKey,
      messages: poll.messages?.length || 0,
      skippedMessages: poll.skippedMessages?.length || 0,
      skippedMessageSummary: summarizeMpcWireMessages(poll.skippedMessages),
      outputs: poll.outputs?.length || 0,
      nextSequence: poll.nextSequence,
      resultStatus: result?.status || ''
    });
    let handledResult = null;
    if (protocol === 'keygen' && result?.status === 'completed') {
      const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
      const walletId = String(options.walletId || session?.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId) : null;
      handledResult = await this._handleWireKeygenResult({
        session,
        wallet,
        participantId,
        participantIndex: recipientIndex,
        result,
        password: options.password
      });
      if (handledResult?.session && handledResult?.wallet) {
        const auxInfoResult = await this._startAuxInfoAfterWireKeygen({
          session: handledResult.session,
          wallet: handledResult.wallet,
          participantId,
          participantIndex: recipientIndex,
          password: options.password
        });
        if (auxInfoResult) {
          handledResult = {
            ...handledResult,
            auxInfo: auxInfoResult
          };
        }
      }
      // Keygen completion must always trigger aux-info continuation. Some
      // recovery paths persist the result but return no session object;
      // relying on handledResult then leaves both wallets in "preparing".
      if (!handledResult?.auxInfo) {
        const continuationWalletId = String(options.walletId || session?.walletId || '').trim();
        const continuationWallet = continuationWalletId
          ? await getMpcWallet(continuationWalletId)
          : null;
        const continuation = await this._maybeContinueAuxInfoForWallet({
          session,
          wallet: continuationWallet,
          password: options.password
        });
        if (continuation) {
          handledResult = { ...(handledResult || {}), auxInfo: continuation };
        }
      }
    } else if (protocol === 'aux-info' && result?.status === 'completed') {
      const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
      const walletId = String(options.walletId || session?.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId) : null;
      handledResult = await this._handleWireAuxInfoResult({
        session,
        wallet,
        participantId,
        participantIndex: recipientIndex,
        result
      });
    } else if (protocol === 'sign' && result?.status === 'completed') {
      const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
      handledResult = await this._handleWireSignResult({
        session,
        participantId,
        requestId: options.requestId || options.signRequestId,
        password: options.password,
        result
      });
    }
    return {
      ...poll,
      sessionId,
      recipientIndex,
      cursorKey,
      result,
      handledResult
    };
  }

  async decryptMessage(options = {}) {
    await this.init();
    const messageId = String(options.messageId || '').trim();
    const message = options.message || (messageId ? await getMpcMessage(messageId) : null);
    if (!message) {
      throw new Error('message not found');
    }
    const envelope = message.envelope;
    if (!envelope) {
      throw new Error('message has no envelope');
    }
    const deviceKeys = await this._requireDeviceKeys(options.password);
    let senderE2ePublicKey = envelope.senderPubKey || message.senderE2ePublicKey || '';
    let senderSigningPublicKey = null;
    if (message.from) {
      const participant = await getMpcParticipant(message.sessionId || options.sessionId || '', message.from);
      if (participant?.signingPublicKey) {
        const raw = stripKeyPrefix(participant.signingPublicKey, 'ed25519');
        senderSigningPublicKey = await importPublicKeyRawBase64(raw, MPC_SIGNING_ALG, ['verify']);
      }
      if (!senderE2ePublicKey && participant?.e2ePublicKey) {
        senderE2ePublicKey = participant.e2ePublicKey;
      }
    }
    const result = await decryptEnvelope({
      envelope,
      recipientE2ePrivateKey: deviceKeys.e2ePrivateKey,
      senderE2ePublicKey,
      senderSigningPublicKey,
      parseJson: true
    });
    return {
      payload: result.payload,
      plaintext: result.plaintext,
      verified: Boolean(senderSigningPublicKey)
    };
  }

  async fetchSessionMessages(sessionId, options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const id = String(sessionId || '').trim();
    if (!id) {
      throw new Error('sessionId is required');
    }
    const response = await this._coordinator.fetchMessages(id, options);
    const messages = Array.isArray(response) ? response : (response?.messages || []);
    const stored = [];
    for (const msg of messages) {
      if (!msg?.id) continue;
      const exists = await getMpcMessage(msg.id);
      if (!exists) {
        await saveMpcMessage(msg);
      }
      stored.push(msg);
    }
    if (response?.session) {
      const local = await getMpcSession(id);
      await this._syncSessionSnapshot(response.session, local || { id });
    }
    const processed = options.process === false
      ? []
      : await this.processSessionMessages({ sessionId: id, messages: stored, password: options.password }).catch(() => []);
    return {
      messages: stored,
      processed,
      cursor: response?.nextCursor || response?.cursor || null,
      hasMore: Boolean(response?.hasMore)
    };
  }

  async _resolveMessagePayload(message, options = {}) {
    if (message?.payload !== undefined) return message.payload;
    if (!message?.envelope) return null;
    const decrypted = await this.decryptMessage({
      message,
      sessionId: message.sessionId || options.sessionId,
      password: options.password
    });
    return decrypted.payload;
  }

  _isKeygenMessage(message, payload) {
    const type = String(message?.type || payload?.type || '').trim().toLowerCase();
    return type === 'keygen' || type.startsWith('keygen.');
  }

  _isSignMessage(message, payload) {
    const type = String(message?.type || payload?.type || '').trim().toLowerCase();
    return type === 'sign' || type.startsWith('sign.');
  }

  _resolveSignRequestId(message, payload) {
    return String(
      payload?.requestId
      || payload?.signRequestId
      || payload?.sign_request_id
      || message?.requestId
      || message?.signRequestId
      || ''
    ).trim();
  }

  async _handleSignEngineOutput({ session, participantId, signRequest, output, password }) {
    const result = output && typeof output === 'object' ? output : {};
    const sessionId = String(session?.id || signRequest?.sessionId || '').trim();
    const messages = Array.isArray(result.messages)
      ? result.messages
      : (Array.isArray(result.outboundMessages) ? result.outboundMessages : []);
    for (const message of messages) {
      const payload = message.payload && typeof message.payload === 'object'
        ? { ...message.payload, requestId: signRequest.id }
        : { requestId: signRequest.id, payload: message.payload ?? message };
      await this.sendSessionMessage({
        sessionId,
        from: participantId,
        to: message.to || message.receiver || '',
        toParticipantId: message.toParticipantId || message.to || message.receiver || '',
        round: Number.isFinite(message.round) ? message.round : (Number.isFinite(result.round) ? result.round : 0),
        type: message.type || 'sign',
        seq: message.seq,
        payload,
        password
      });
    }

    const signature = String(result.signature || result.signedPayload || '').trim();
    const status = String(result.status || '').trim();
    if (!signature && status !== 'completed') {
      return result;
    }
    const next = {
      ...signRequest,
      status: 'completed',
      signature,
      result,
      completedAt: getTimestamp(),
      updatedAt: getTimestamp()
    };
    await saveMpcSignRequest(next);
    if (signature && sessionId && participantId && typeof this._coordinator.completeSignRequest === 'function') {
      const payload = {
        requestId: signRequest.id,
        participantId,
        signature,
        result
      };
      const actionSignature = await this._createCoordinatorActionSignature({
        action: 'mpc_sign_request_complete',
        payload,
        password
      });
      const response = await this._coordinator.completeSignRequest(signRequest.id, payload, actionSignature);
      if (response) {
        await saveMpcSignRequest({
          ...next,
          ...response,
          updatedAt: getTimestamp()
        });
      }
    }
    return result;
  }

  async listSignRequests(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({ password: options.password });
    const response = await this._coordinator.listSignRequests({
      signal: options.signal,
      sessionId: String(options.sessionId || '').trim(),
      walletId: String(options.walletId || '').trim(),
      status: String(options.status || '').trim(),
      page: options.page || 1,
      pageSize: options.pageSize || 20
    });
    const items = Array.isArray(response?.items) ? response.items : (Array.isArray(response) ? response : []);
    for (const item of items) {
      if (!item?.id) continue;
      await saveMpcSignRequest({
        ...item,
        updatedAt: item.updatedAt || getTimestamp()
      });
    }
    return {
      items,
      page: response?.page || {
        total: items.length,
        page: Number(options.page || 1),
        pageSize: Number(options.pageSize || 20)
      }
    };
  }

  async _findLocalCompleteKeyShare({ walletId, participantId, shareVersion } = {}) {
    const normalizedWalletId = String(walletId || '').trim();
    const normalizedParticipantId = String(participantId || '').trim().toLowerCase();
    if (!normalizedWalletId || !normalizedParticipantId) {
      return null;
    }
    const shares = Object.values(await getMpcKeyShares());
    const matches = shares
      .filter((share) => String(share?.walletId || '').trim() === normalizedWalletId)
      .filter((share) => String(share?.participantId || '').trim().toLowerCase() === normalizedParticipantId)
      .filter((share) => share?.completeKeyShare)
      .filter((share) => !shareVersion || Number(share?.shareVersion || 0) === Number(shareVersion))
      .sort((a, b) => Number(b?.shareVersion || 0) - Number(a?.shareVersion || 0));
    return matches[0] || null;
  }

  async _findLatestLocalKeyShareForWallet(walletId) {
    const normalizedWalletId = String(walletId || '').trim();
    if (!normalizedWalletId) {
      return null;
    }
    const shares = Object.values(await getMpcKeyShares());
    const matches = shares
      .filter((share) => String(share?.walletId || '').trim() === normalizedWalletId)
      .sort((a, b) => Number(b?.shareVersion || 0) - Number(a?.shareVersion || 0));
    return matches[0] || null;
  }

  async _completeKeyShareFromDevTrustedAuxInfo({
    session,
    wallet,
    participantId,
    participantIndex,
    reason = '',
    allowDevFallback = false
  } = {}) {
    if (!this._isDevVerificationEngine() || !this._isDevFallbackAllowed()) {
      return null;
    }
    if (!allowDevFallback && !String(reason || '').includes('key refresh protocol failed to complete')) {
      return null;
    }
    const sessionId = String(session?.id || wallet?.keygenSessionId || '').trim();
    const walletId = String(wallet?.id || session?.walletId || '').trim();
    const localParticipantId = String(participantId || '').trim();
    const index = Number(participantIndex);
    if (!sessionId || !walletId || !localParticipantId || !Number.isInteger(index) || index < 0) {
      return null;
    }
    const participants = this._normalizeParticipantIds(session?.participants || wallet?.participants || []);
    const partyCount = participants.length || Number(session?.threshold || wallet?.threshold || 0);
    if (!Number.isInteger(partyCount) || partyCount <= index) {
      return null;
    }
    const tssEngine = getMpcTssEngine();
    if (typeof tssEngine?.devTrustedAuxInfo !== 'function') {
      return null;
    }
    const auxInfo = await tssEngine.devTrustedAuxInfo({
      sessionId,
      partyCount,
      participantIndex: index
    });
    if (!auxInfo) {
      return null;
    }
    logMpcDebug('aux-info:dev-trusted-fallback', {
      sessionId,
      walletId,
      participantId: localParticipantId,
      participantIndex: index,
      partyCount,
      securityProfile: 'dev-verification',
      productionSafe: false
    });
    return await this._handleWireAuxInfoResult({
      session,
      wallet,
      participantId: localParticipantId,
      participantIndex: index,
      result: {
        status: 'completed',
        auxInfo,
        curve: session?.curve || wallet?.curve || 'secp256k1',
        keyVersion: normalizeMpcVersion(session?.keyVersion, normalizeMpcVersion(wallet?.keyVersion)),
        shareVersion: normalizeMpcVersion(session?.shareVersion, normalizeMpcVersion(wallet?.shareVersion))
      }
    });
  }

  async _completeKeyShareFromStoredAuxInfo(walletOrId) {
    const wallet = typeof walletOrId === 'string'
      ? await getMpcWallet(walletOrId)
      : walletOrId;
    if (!wallet?.id) {
      return null;
    }
    const keyShare = await this._findLatestLocalKeyShareForWallet(wallet.id);
    if (!keyShare?.share || !keyShare?.auxInfo || keyShare?.completeKeyShare) {
      return null;
    }
    const tssEngine = getMpcTssEngine();
    const canCombineKeyShare = typeof tssEngine?.combineKeyShare === 'function'
      && (typeof tssEngine.isLoaded !== 'function' || tssEngine.isLoaded());
    if (!canCombineKeyShare) {
      return null;
    }

    const combined = await tssEngine.combineKeyShare(keyShare.share, keyShare.auxInfo);
    const completeKeyShare = combined?.keyShare || combined?.key_share || null;
    if (!completeKeyShare) {
      return null;
    }

    const publicMaterial = {
      publicKey: String(combined.compressedPublicKeyHex || combined.publicKey || '').trim(),
      uncompressedPublicKey: String(combined.uncompressedPublicKeyHex || combined.uncompressedPublicKey || '').trim(),
      address: String(combined.ethereumAddress || combined.address || '').trim(),
      curve: combined.curve
    };
    const existingAddress = String(wallet.address || keyShare.address || '').trim().toLowerCase();
    const combinedAddress = publicMaterial.address.toLowerCase();
    if (existingAddress && combinedAddress && existingAddress !== combinedAddress) {
      throw new Error('MPC_COMPLETE_KEY_SHARE_ADDRESS_MISMATCH');
    }
    const now = getTimestamp();
    const shareRecord = {
      ...keyShare,
      completeKeyShare,
      completeKeyShareStatus: 'completed',
      signingStatus: 'available',
      signingUnavailableReason: '',
      updatedAt: now
    };
    await saveMpcKeyShare(shareRecord);

    const nextWallet = {
      ...wallet,
      status: 'active',
      address: publicMaterial.address || wallet.address || '',
      publicKey: publicMaterial.publicKey || wallet.publicKey || '',
      uncompressedPublicKey: publicMaterial.uncompressedPublicKey || wallet.uncompressedPublicKey || '',
      curve: publicMaterial.curve || wallet.curve || keyShare.curve || 'secp256k1',
      auxInfoStatus: 'completed',
      auxInfoCompletedAt: now,
      completeKeyShareStatus: 'completed',
      signingStatus: 'available',
      signingUnavailableReason: '',
      updatedAt: now
    };
    await saveMpcWallet(nextWallet);

    const sessionId = String(wallet.keygenSessionId || keyShare.sessionId || '').trim();
    if (sessionId) {
      const session = await getMpcSession(sessionId);
      if (session) {
        await saveMpcSession({
          ...session,
          status: 'active',
          auxInfoStatus: 'completed',
          auxInfoCompletedAt: now,
          result: {
            ...(session.result && typeof session.result === 'object' ? session.result : {}),
            signingStatus: 'available',
            signingUnavailableReason: '',
            completeKeyShareStatus: 'completed',
            address: nextWallet.address,
            publicKey: nextWallet.publicKey,
            uncompressedPublicKey: nextWallet.uncompressedPublicKey,
            curve: nextWallet.curve
          },
          updatedAt: now
        });
      }
    }

    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: 'mpc-signing-readiness-repaired',
      message: 'MPC 签名材料已基于本地 aux-info 修复'
    });

    return { wallet: nextWallet, keyShare: shareRecord };
  }

  _resolveSignRequestPayload(signRequest) {
    const payload = signRequest?.payload && typeof signRequest.payload === 'object'
      ? signRequest.payload
      : {};
    if (payload.messageHex || payload.dataHex || payload.transactionHash || payload.hash) {
      return payload;
    }
    const nested = payload.payload && typeof payload.payload === 'object' ? payload.payload : null;
    if (nested?.messageHex || nested?.dataHex || nested?.transactionHash || nested?.hash) {
      return nested;
    }
    return payload;
  }

  async resolveSigningParties(wallet, request, participantIndex, password) {
    const members = this._normalizeParticipantIds(wallet.participants);
    const threshold = Number(wallet.threshold || members.length);
    if (threshold === members.length) return members.map((_, index) => index);
    let roster = request.approvals;
    if (!Array.isArray(roster) || roster.length < threshold) {
      await this._ensureCoordinatorToken({ password });
      const signature = await this._createCoordinatorActionSignature({
        action: 'mpc_sign_request_join', payload: { requestId: request.id }, password
      });
      ({ approvals: roster } = await this._coordinator.joinSignRequest(request.id, signature));
    }
    const ids = members.map(member => member.toLowerCase());
    if (!Array.isArray(roster) || roster.length < threshold) {
      // A non-initiator may join before the initiator. Only resume a join
      // acknowledged for this device, never a new request from a wire message.
      if (this._deviceKeys && Array.isArray(roster) &&
          roster.some(member => String(member).toLowerCase() === ids[participantIndex])) {
        this._waitingForSigningParties.add(request.id);
      }
      return null;
    }
    this._waitingForSigningParties.delete(request.id);
    const parties = roster.map(member => ids.indexOf(String(member).toLowerCase()));
    if (parties.length !== threshold || parties.includes(-1) || new Set(parties).size !== threshold) {
      throw new Error('INVALID_MPC_SIGNING_PARTIES');
    }
    return parties.includes(participantIndex) ? parties : null;
  }

  async processPendingWireSignRequests(options = {}) {
    await this.init();
    const syncRemote = options.syncRemote !== false;
    if (syncRemote) {
      await this.listSignRequests({
        sessionId: options.sessionId,
        walletId: options.walletId,
        status: options.status || 'pending',
        page: options.page || 1,
        pageSize: options.pageSize || 20,
        password: options.password
      }).catch(() => null);
    }

    const requestMap = await getMpcSignRequests();
    const requestId = String(options.requestId || options.signRequestId || '').trim();
    const wantedStatus = String(options.status || 'pending').trim().toLowerCase();
    const requests = Object.values(requestMap)
      .filter((request) => !requestId || String(request?.id || '').trim() === requestId)
      .filter((request) => !options.walletId || String(request?.walletId || '').trim() === String(options.walletId).trim())
      .filter((request) => !options.sessionId || String(request?.sessionId || '').trim() === String(options.sessionId).trim())
      .filter((request) => String(request?.status || '').trim().toLowerCase() === wantedStatus);

    const processed = [];
    for (const signRequest of requests) {
      const id = String(signRequest?.id || '').trim();
      let processingStage = 'resolve-signing-inputs';
      try {
        const sessionId = String(signRequest?.sessionId || options.sessionId || '').trim();
        if (!sessionId) {
          throw new Error('MPC_SESSION_NOT_FOUND');
        }
        const session = await getMpcSession(sessionId);
        if (!session) {
          throw new Error('MPC_SESSION_NOT_FOUND');
        }
        const walletId = String(signRequest?.walletId || session.walletId || options.walletId || '').trim();
        const wallet = walletId ? await getMpcWallet(walletId) : null;
        if (!wallet) {
          throw new Error('MPC_WALLET_NOT_FOUND');
        }
        const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
        if (!participantId) {
          throw new Error('MPC_PARTICIPANT_NOT_FOUND');
        }
        const keyShare = await this._findLocalCompleteKeyShare({
          walletId,
          participantId,
          shareVersion: signRequest.shareVersion || wallet.shareVersion || session.shareVersion
        });
        if (!keyShare) {
          throw new Error('MPC_COMPLETE_KEY_SHARE_NOT_FOUND');
        }
        const participantIndex = Number.isInteger(Number(options.recipientIndex))
          ? Number(options.recipientIndex)
          : (Number.isInteger(Number(keyShare.participantIndex)) ? Number(keyShare.participantIndex) : await this._resolveLocalParticipantIndex(session, { participantId }));
        const parties = await this.resolveSigningParties(wallet, signRequest, participantIndex, options.password);
        if (!parties) continue;
        const payload = this._resolveSignRequestPayload(signRequest);
        processingStage = 'restore-or-start-sign-session';
        await this.startWireSession({
          sessionId,
          protocol: 'sign',
          requestId: id,
          recipientIndex: participantIndex,
          parties,
          payload,
          keyShareRef: keyShare,
          password: options.password
        });
        const maxTicks = Math.max(1, Math.min(Number(options.maxTicks) || 5, 20));
        let tick = null;
        let tickCount = 0;
        processingStage = 'advance-sign-session';
        for (let attempt = 0; attempt < maxTicks; attempt += 1) {
          tick = await this.tickWireSession({
            sessionId,
            protocol: 'sign',
            requestId: id,
            participantId,
            recipientIndex: participantIndex,
            password: options.password,
            limit: options.limit
          });
          tickCount += 1;
          if (tick?.result?.status === 'completed' || tick?.handledResult) {
            break;
          }
          const madeProgress = (tick?.messages?.length || 0) > 0 || (tick?.outputs?.length || 0) > 0;
          if (!madeProgress) {
            break;
          }
        }
        const updated = await getMpcSignRequest(id);
        processingStage = 'start-sign-session-pump';

        if (
          String(updated?.status || signRequest.status || '').trim().toLowerCase() === 'pending'
          && (options.password || this._deviceKeys || getCachedPassword())
        ) {
          this._startWireSessionPump({
            sessionId,
            protocol: 'sign',
            requestId: id,
            recipientIndex: participantIndex,
            participantId
          });
        }
        processed.push({
          requestId: id,
          status: updated?.status || signRequest.status,
          sessionId,
          walletId,
          participantId,
          tickCount,
          result: tick.result,
          handledResult: tick.handledResult
        });
      } catch (error) {
        const sessionId = String(signRequest?.sessionId || options.sessionId || '').trim();
        processed.push({
          requestId: id,
          sessionId,
          status: 'skipped',
          error: error?.message || String(error)
        });
        await this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'sign-request-processing-skipped',
          message: error?.message || 'MPC sign request processing skipped',
          metadata: { requestId: id, stage: processingStage }
        }).catch(() => null);
      }
    }
    return {
      processed,
      count: processed.length
    };
  }

  async processSessionMessages(options = {}) {
    await this.init();
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const session = await getMpcSession(sessionId);
    if (!session) {
      throw new Error('MPC_SESSION_NOT_FOUND');
    }
    const walletId = String(options.walletId || session.walletId || '').trim();
    const wallet = walletId ? await getMpcWallet(walletId) : null;
    if (!wallet) {
      throw new Error('MPC_WALLET_NOT_FOUND');
    }
    const participantId = String(options.participantId || await this._resolveLocalParticipantId(session)).trim();
    if (!participantId) {
      throw new Error('MPC_PARTICIPANT_NOT_FOUND');
    }
    const participant = await getMpcParticipant(sessionId, participantId);
    if (!participant) {
      throw new Error('MPC_PARTICIPANT_NOT_JOINED');
    }

    const sourceMessages = Array.isArray(options.messages) ? options.messages : [];
    const processed = [];
    for (const rawMessage of sourceMessages) {
      const messageId = String(rawMessage?.id || '').trim();
      if (!messageId) continue;
      const message = await getMpcMessage(messageId) || rawMessage;
      if (message.processedAt || String(message.from || '').toLowerCase() === participantId.toLowerCase()) {
        continue;
      }
      const payload = await this._resolveMessagePayload(message, {
        sessionId,
        password: options.password
      });
      const isKeygen = this._isKeygenMessage(message, payload);
      const isSign = this._isSignMessage(message, payload);
      if (!isKeygen && !isSign) {
        continue;
      }
      try {
        if (isKeygen) {
          const output = await handleMpcKeygenMessage({
            session,
            wallet,
            participant,
            participantId,
            message,
            payload,
            participants: session.participants || [],
            threshold: session.threshold,
            curve: session.curve || wallet.curve || 'secp256k1'
          });
          await this._handleTssEngineOutput({
            session,
            wallet,
            participantId,
            output,
            password: options.password
          });
        } else {
          const signRequestId = this._resolveSignRequestId(message, payload);
          const signRequest = signRequestId ? await getMpcSignRequest(signRequestId) : null;
          if (!signRequest) {
            throw new Error('MPC_SIGN_REQUEST_NOT_FOUND');
          }
          const output = await handleMpcSignMessage({
            session,
            wallet,
            participant,
            participantId,
            message,
            payload,
            signRequest,
            participants: session.participants || [],
            threshold: session.threshold,
            curve: session.curve || wallet.curve || 'secp256k1'
          });
          await this._handleSignEngineOutput({
            session,
            participantId,
            signRequest,
            output,
            password: options.password
          });
        }
        const updated = {
          ...message,
          processedAt: getTimestamp(),
          processedBy: participantId
        };
        await saveMpcMessage(updated);
        processed.push(updated);
      } catch (error) {
        await this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'message-process-skipped',
          message: error?.message || 'message process skipped',
          metadata: { messageId }
        });
      }
    }
    return processed;
  }

  async getSession(sessionId) {
    const { session } = await this._refreshSessionFromCoordinator(sessionId);
    return session;
  }

  async listInvites(options = {}) {
    await this.init();
    await this._ensureCoordinatorToken({
      endpoint: options.endpoint,
      password: options.password,
      audience: options.audience,
      resource: options.resource,
      action: options.action,
      ttlHours: options.ttlHours,
      forceRefresh: options.forceRefresh
    });
    let response;
    try {
      response = await this._coordinator.listMpcInvites({
        page: options.page || 1,
        pageSize: options.pageSize || 20
      });
    } catch (error) {
      response = await this._coordinator.listNotifications({
        unreadOnly: options.unreadOnly !== false,
        source: 'mpc',
        page: options.page || 1,
        pageSize: options.pageSize || 20
      });
    }
    const items = Array.isArray(response?.items) ? response.items : [];
    const ignoredInviteSetting = await getUserSetting(MPC_IGNORED_INVITES_SETTING, []);
    const ignoredInviteIds = new Set(
      (Array.isArray(ignoredInviteSetting) ? ignoredInviteSetting : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
    );
    const invites = items.filter((item) => String(item?.type || '') === 'mpc.keygen.invited');
    const visible = [];
    for (const item of invites) {
      const sessionId = String(item?.payload?.sessionId || item?.subjectId || '').trim();
      const walletId = String(item?.payload?.walletId || '').trim();
      const notificationUid = String(item?.notificationUid || item?.uid || '').trim();
      if ([notificationUid, sessionId, walletId].some((id) => id && ignoredInviteIds.has(id))) {
        continue;
      }
      if (walletId && await getMpcWallet(walletId)) {
        continue;
      }
      let session = null;
      if (sessionId) {
        try {
          session = await this.getSession(sessionId);
          if (String(session?.status || '').toLowerCase() === 'cancelled') {
            continue;
          }
        } catch (error) {
          if (this.isSessionCancelledError(error)) {
            continue;
          }
        }
      }
      visible.push(this._enrichInviteWithSession(item, session));
    }
    return {
      ...response,
      items: visible
    };
  }

  _enrichInviteWithSession(item, session) {
    if (!session) return item;
    const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
    const enrichedPayload = {
      ...payload,
      sessionId: payload.sessionId || session.id,
      walletId: payload.walletId || session.walletId,
      name: this._resolveWalletName(payload, this._resolveWalletName(session, '')),
      threshold: payload.threshold ?? session.threshold,
      participants: Array.isArray(payload.participants) && payload.participants.length
        ? payload.participants
        : this._normalizeParticipantIds(session.participants),
      curve: payload.curve || session.curve,
      keyVersion: payload.keyVersion ?? session.keyVersion,
      shareVersion: payload.shareVersion ?? session.shareVersion
    };
    return {
      ...item,
      payload: enrichedPayload,
      session
    };
  }

  async markInviteRead(notificationUid) {
    await this.init();
    const uid = String(notificationUid || '').trim();
    if (!uid) {
      return null;
    }
    return await this._coordinator.markNotificationRead(uid);
  }

  async getSessions(walletId = '', options = {}) {
    const sessions = await getMpcSessionList();
    const normalizedWalletId = String(walletId || '').trim();
    if (!normalizedWalletId) return sessions;
    const matched = sessions.filter(session => String(session?.walletId || '').trim() === normalizedWalletId);
    if (options?.localOnly) {
      return matched;
    }
    const refreshed = [];
    for (const session of matched) {
      try {
        options.signal?.throwIfAborted();
        const result = await this._refreshSessionFromCoordinator(session.id, options.signal);
        refreshed.push(result.session || session);
      } catch (error) {
        options.onRefreshError?.(error);
        refreshed.push(session);
      }
    }
    return refreshed;
  }

  async startEventStream(sessionId, options = {}) {
    const id = String(sessionId || '').trim();
    if (!id) throw new Error('sessionId is required');
    if (this._streams.has(id)) return { started: false, running: true };
    if (this._streamStarts.has(id)) return this._streamStarts.get(id).promise;
    const controller = new AbortController();
    this._streamControllers.set(id, controller);
    const entry = { controller, promise: null };
    entry.promise = this._openEventStream(id, options, controller.signal)
      .finally(() => {
        if (this._streamStarts.get(id) === entry) this._streamStarts.delete(id);
        if (!this._streams.has(id) && this._streamControllers.get(id) === controller) {
          this._streamControllers.delete(id);
        }
      });
    this._streamStarts.set(id, entry);
    return entry.promise;
  }

  async _openEventStream(id, options, signal) {
    await this.init();
    const tokenResult = await this._ensureCoordinatorToken({ password: options.password });
    signal.throwIfAborted();
    const cursor = options.cursor || this._streamCursors.get(id) || '';
    await this._appendAuditLog({
      sessionId: id,
      level: 'info',
      action: 'stream-start',
      message: '开始订阅协调器事件流'
    });

    let stream;
    let ended = false;
    const cleanup = () => {
      ended = true;
      if (this._streams.get(id) === stream) this._streams.delete(id);
      if (this._streamControllers.get(id)?.signal === signal) this._streamControllers.delete(id);
    };

    try {
      stream = await this._coordinator.openSessionStream(id, {
        token: tokenResult.token,
        signal,
        cursor,
        onEvent: (event) => {
          if (signal.aborted || ended) return;
          if (event?.type === 'connected') this._streamReconnectAttempts.delete(id);
          this._enqueueStreamEvent(id, event).catch(() => {});
        },
        onError: (error) => {
          const message = error instanceof Error ? error.message : 'stream error';
          this._appendAuditLog({
            sessionId: id,
            level: 'error',
            action: 'stream-error',
            message
          }).catch(() => {});
          cleanup();
          if (!signal.aborted) this._scheduleStreamReconnect(id);
        },
        onClose: () => {
          this._appendAuditLog({
            sessionId: id,
            level: 'warn',
            action: 'stream-close',
            message: '事件流已断开'
          }).catch(() => {});
          cleanup();
          if (!signal.aborted) this._scheduleStreamReconnect(id);
        }
      });
      if (signal.aborted || ended) {
        stream.close?.();
        return { started: false, stopped: true };
      }
      this._streams.set(id, stream);
      return { started: true };
    } catch (error) {
      if (!signal.aborted) this._scheduleStreamReconnect(id);
      throw error;
    }
  }

  _scheduleStreamReconnect(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id || !this._isUnlocked || this._streamReconnectTimers.has(id)) return;
    const attempt = (this._streamReconnectAttempts.get(id) || 0) + 1;
    this._streamReconnectAttempts.set(id, attempt);
    const delay = Math.min(1000 * (2 ** Math.min(attempt - 1, 5)), 30_000);
    const timer = setTimeout(() => {
      this._streamReconnectTimers.delete(id);
      const cursor = this._streamCursors.get(id) || '';
      (async () => {
        const session = await getMpcSession(id);
        if (!session || !await getMpcWallet(session.walletId)) return;
        await this.startEventStream(id, { cursor });
      })().catch(() => {});
    }, delay);
    timer?.unref?.();
    this._streamReconnectTimers.set(id, timer);
  }

  _enqueueStreamEvent(sessionId, event) {
    const id = String(sessionId || '').trim();
    const previous = this._streamEventChains.get(id) || Promise.resolve();
    const current = previous
      .catch(() => null)
      .then(() => this._handleStreamEvent(id, event));
    this._streamEventChains.set(id, current);
    current.finally(() => {
      if (this._streamEventChains.get(id) === current) {
        this._streamEventChains.delete(id);
      }
    }).catch(() => {});
    return current;
  }

  async stopEventStream(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) {
      throw new Error('sessionId is required');
    }
    this._streamControllers.get(id)?.abort();
    this._streamControllers.delete(id);
    const opening = this._streamStarts.get(id);
    this._streamStarts.delete(id);
    opening?.controller.abort();
    const stream = this._streams.get(id);
    this._streams.delete(id);
    const reconnectTimer = this._streamReconnectTimers.get(id);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    this._streamReconnectTimers.delete(id);
    this._streamReconnectAttempts.delete(id);
    if (stream?.close) {
      stream.close();
    }
    this._streams.delete(id);
    await this._appendAuditLog({
      sessionId: id,
      level: 'info',
      action: 'stream-stop',
      message: '已停止事件流'
    });
    return { stopped: true };
  }

  async preparePasswordChange(oldPassword, newPassword, snapshot) {
    await this.init();
    const deviceId = this._deviceId || (await getMpcDeviceId());
    const deviceKeys = snapshot ? snapshot[MpcStorageKeys.MPC_DEVICE_KEYS] ?? {} : await getMpcDeviceKeys();
    const deviceRecord = deviceId ? deviceKeys[deviceId] : null;
    if (Object.keys(deviceKeys).length && !deviceRecord) throw new Error('MPC_DEVICE_KEYS_NOT_FOUND');
    const wireKeyRecord = snapshot ? snapshot[MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY] : await getMpcWireStateEncryptionKey();
    const wireStates = snapshot ? Object.values(snapshot[MpcStorageKeys.MPC_WIRE_STATES] ?? {}) : await getMpcWireStateList();
    let wireKey = '';

    if (wireKeyRecord) {
      const candidates = Array.isArray(wireKeyRecord?.encryptedKeys)
        ? wireKeyRecord.encryptedKeys
        : [wireKeyRecord];
      for (const candidate of candidates) {
        try {
          const material = await decryptObject(candidate, oldPassword);
          if (typeof material?.key === 'string' && material.key) {
            wireKey = material.key;
            break;
          }
        } catch { /* Try the other wrapper retained by an interrupted older rotation. */ }
      }
      if (!wireKey) throw new Error('MPC_WIRE_STATE_KEY_PASSWORD_MISMATCH');
    } else if (this._wireStateEncryptionPassword) {
      wireKey = this._wireStateEncryptionPassword;
    } else {
      if (wireStates.some(record => record?.encryptedSnapshot)) {
        throw new Error('MPC_WIRE_STATE_ENCRYPTION_KEY_NOT_FOUND');
      }
      if (!deviceRecord) return { updated: false, storageItems: {} };
      const random = crypto.getRandomValues(new Uint8Array(32));
      wireKey = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    const storageItems = {};
    const updatedDeviceId = deviceRecord ? deviceId : '';
    if (deviceRecord) {
      const [signingJwk, e2eJwk] = await Promise.all([
        decryptObject(deviceRecord.encryptedSigningPrivateKey, oldPassword),
        decryptObject(deviceRecord.encryptedE2ePrivateKey, oldPassword)
      ]);
      storageItems[MpcStorageKeys.MPC_DEVICE_KEYS] = {
        ...deviceKeys,
        [deviceId]: {
          ...deviceRecord,
          encryptedSigningPrivateKey: await encryptObject(signingJwk, newPassword),
          encryptedE2ePrivateKey: await encryptObject(e2eJwk, newPassword),
          updatedAt: getTimestamp()
        }
      };
    }

    if (wireKeyRecord || deviceRecord || this._wireStateEncryptionPassword) {
      storageItems[MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY] = await encryptObject({ key: wireKey }, newPassword);
    }

    return {
      updated: Object.keys(storageItems).length > 0,
      deviceId: updatedDeviceId || deviceId || '',
      wireKey,
      storageItems
    };
  }

  completePasswordChange(prepared) {
    if (!prepared?.updated) return;
    if (prepared.deviceId) this._deviceId = prepared.deviceId;
    this._wireStateEncryptionPassword = prepared.wireKey || '';
    this._wireStateEncryptionKeyPersisted = Boolean(prepared.wireKey);
    this._wireStateEncryptionKeyPromise = null;
  }

  async reencryptDeviceKeys(oldPassword, newPassword) {
    const prepared = await this.preparePasswordChange(oldPassword, newPassword);
    if (!prepared.updated) return { updated: false };
    await withStorageWrite(() => setStorage(prepared.storageItems));
    this.completePasswordChange(prepared);
    return { updated: true };
  }

  async _ensureWireStateEncryptionKey(password) {
    if (!password) throw new Error('MPC_WIRE_STATE_PASSWORD_REQUIRED');
    if (this._wireStateEncryptionPassword && this._wireStateEncryptionKeyPersisted) {
      return this._wireStateEncryptionPassword;
    }
    if (this._wireStateEncryptionKeyPromise) return await this._wireStateEncryptionKeyPromise;
    const loadKey = async () => {
      const record = await getMpcWireStateEncryptionKey();
      if (this._wireStateEncryptionPassword && !this._wireStateEncryptionKeyPersisted && !record) {
        const key = this._wireStateEncryptionPassword;
        await setMpcWireStateEncryptionKey(await encryptObject({ key }, password));
        this._wireStateEncryptionKeyPersisted = true;
        return key;
      }
      if (record) {
        const candidates = Array.isArray(record?.encryptedKeys)
          ? record.encryptedKeys
          : [record];
        for (const candidate of candidates) {
          try {
            const material = await decryptObject(candidate, password);
            if (typeof material?.key === 'string' && material.key) {
              this._wireStateEncryptionPassword = material.key;
              this._wireStateEncryptionKeyPersisted = true;
              return material.key;
            }
          } catch { /* password rotation may temporarily contain both wraps */ }
        }
        throw new Error('MPC_WIRE_STATE_KEY_PASSWORD_MISMATCH');
      }
      const random = crypto.getRandomValues(new Uint8Array(32));
      const key = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
      await setMpcWireStateEncryptionKey(await encryptObject({ key }, password));
      this._wireStateEncryptionPassword = key;
      this._wireStateEncryptionKeyPersisted = true;
      return key;
    };
    this._wireStateEncryptionKeyPromise = loadKey();
    try {
      return await this._wireStateEncryptionKeyPromise;
    } finally {
      this._wireStateEncryptionKeyPromise = null;
    }
  }

  async getAuditExportConfig() {
    const config = await getMpcAuditExportConfig();
    if (config && typeof config === 'object') {
      return {
        enabled: Boolean(config.enabled),
        endpoint: String(config.endpoint || '').trim(),
        headers: config.headers && typeof config.headers === 'object' ? config.headers : {},
        lastStatus: config.lastStatus && typeof config.lastStatus === 'object' ? config.lastStatus : null
      };
    }
    return { enabled: false, endpoint: '', headers: {}, lastStatus: null };
  }

  async updateAuditExportConfig(updates = {}) {
    const stored = await getMpcAuditExportConfig();
    const current = stored && typeof stored === 'object' ? stored : {};
    const next = {
      ...current,
      enabled: 'enabled' in updates ? Boolean(updates.enabled) : current.enabled,
      endpoint: 'endpoint' in updates ? String(updates.endpoint || '').trim() : current.endpoint,
      headers: 'headers' in updates && updates.headers && typeof updates.headers === 'object'
        ? updates.headers
        : current.headers
    };
    await saveMpcAuditExportConfig(next);
    return await this.getAuditExportConfig();
  }

  async exportAuditLogsNow(logs = []) {
    const config = await this.getAuditExportConfig();
    if (!config.endpoint) {
      throw new Error('Export endpoint is required');
    }
    const payload = Array.isArray(logs) ? logs : [];
    try {
      await this._sendAuditLogs(config, payload);
      await this._updateAuditExportStatus({ status: 'success', sent: payload.length });
      return { sent: payload.length };
    } catch (error) {
      await this._updateAuditExportStatus({
        status: 'error',
        sent: payload.length,
        error: error?.message || 'export failed'
      });
      throw error;
    }
  }

  async flushAuditExportQueue() {
    if (this._exportInFlight) {
      return { skipped: true };
    }
    const config = await this.getAuditExportConfig();
    if (!config.enabled || !config.endpoint) {
      return { skipped: true };
    }
    const queue = await getMpcAuditExportQueue();
    if (!Array.isArray(queue) || queue.length === 0) {
      return { sent: 0 };
    }
    this._exportInFlight = true;
    try {
      await this._sendAuditLogs(config, queue);
      await setMpcAuditExportQueue([]);
      await this._updateAuditExportStatus({ status: 'success', sent: queue.length });
      return { sent: queue.length };
    } catch (error) {
      await this._updateAuditExportStatus({
        status: 'error',
        sent: queue.length,
        error: error?.message || 'export failed'
      });
      throw error;
    } finally {
      this._exportInFlight = false;
    }
  }

  async _updateAuditExportStatus({ status, sent, error }) {
    const stored = await getMpcAuditExportConfig();
    const current = stored && typeof stored === 'object' ? stored : {};
    const now = getTimestamp();
    const nextStatus = {
      status,
      time: now,
      sent: Number.isFinite(sent) ? sent : null,
      error: error || ''
    };
    const next = {
      ...current,
      lastStatus: nextStatus
    };
    await saveMpcAuditExportConfig(next);
    return nextStatus;
  }

  async _resolveRecipientKey({ sessionId, toParticipantId, recipientE2ePublicKey }) {
    if (recipientE2ePublicKey) {
      return String(recipientE2ePublicKey);
    }
    if (!toParticipantId) return '';
    const participant = await getMpcParticipant(sessionId || '', toParticipantId);
    return participant?.e2ePublicKey || '';
  }

  async _handleStreamEvent(sessionId, event) {
    if (!event) return;
    const payload = event.data || {};
    const eventType = payload?.type || event.type || 'message';
    if (eventType === 'ping' || eventType === 'connected') return;
    const data = payload?.data ?? payload;
    const time = payload?.timestamp || getTimestamp();

    if (eventType === 'message' && data?.id) {
      const existing = await getMpcMessage(data.id);
      if (!existing) {
        await saveMpcMessage(data);
      }
      await this._tickWireSessionForStreamMessage(sessionId, data).catch((error) => this._appendAuditLog({
        sessionId,
        level: 'warn',
        action: 'wire-message-process-skipped',
        message: error?.message || 'MPC wire message processing skipped',
        metadata: { messageId: data.id }
      }));
    }

    if (eventType === 'session-update') {
      const session = await getMpcSession(sessionId);
      if (session) {
        const nextSession = {
          ...session,
          status: data?.status || session.status,
          round: Number.isFinite(data?.round) ? data.round : session.round,
          updatedAt: getTimestamp()
        };
        await saveMpcSession(nextSession);
        await this._syncWalletFromSession(nextSession, data);
        await this._maybeStartKeygen(nextSession).catch(() => {});
      }
    }

    if ((eventType === 'sign-request' || eventType === 'sign-request-completed') && data?.id) {
      const existing = await getMpcSignRequest(data.id);
      const stalePending = existing && existing.status !== 'pending' && data.status === 'pending';
      if (!stalePending) await saveMpcSignRequest({
        ...(existing || {}),
        ...data,
        updatedAt: getTimestamp()
      });
      if (!stalePending && eventType === 'sign-request-completed') {
        await this._clearSignRequestWireState(sessionId, data.id).catch(() => null);
      }
      if (!stalePending && eventType === 'sign-request' && String(data.status || '').trim().toLowerCase() === 'pending') {
        await this.processPendingWireSignRequests({
          syncRemote: false,
          sessionId,
          requestId: data.id
        }).catch((error) => this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'sign-request-process-skipped',
          message: error?.message || 'MPC sign request processing skipped',
          metadata: { requestId: data.id }
        }));
      }
    }

    if (eventType === 'participant-joined') {
      await this._refreshSessionFromCoordinator(sessionId).catch(() => {});
    }

    const message = eventType === 'message'
      ? `收到会话消息 ${data?.type || ''}`.trim()
      : `收到事件 ${eventType}`;
    if (event.id) {
      this._streamCursors.set(sessionId, event.id);
      const session = await getMpcSession(sessionId).catch(() => null);
      if (session && String(session.streamCursor || '') !== String(event.id)) {
        await saveMpcSession({ ...session, streamCursor: String(event.id) }).catch(() => null);
      }
    }
    await this._appendAuditLog({
      sessionId,
      level: 'info',
      action: `event-${eventType}`,
      message,
      time,
      metadata: {
        eventId: event.id || '',
        eventType,
        requestId: eventType.startsWith('sign-request') ? String(data?.id || '') : (
          data?.envelope?.protocol === 'sign' ? String(data.envelope.request_id || '') : ''
        ),
        protocol: data?.envelope?.protocol || '',
        status: data?.status || '',
        round: Number.isFinite(data?.round) ? data.round : undefined
      }
    });
  }

  async _tickWireSessionForStreamMessage(sessionId, message) {
    const envelope = message?.envelope && typeof message.envelope === 'object' ? message.envelope : null;
    if (!envelope || String(envelope.engine || '').trim() !== 'cggmp24') {
      return null;
    }
    const protocol = String(envelope.protocol || message?.type || '').trim();
    const requestId = String(
      envelope?.request_id
      || envelope?.payload?.requestId
      || envelope?.payload?.signRequestId
      || envelope?.payload?.sign_request_id
      || message?.requestId
      || message?.signRequestId
      || ''
    ).trim();
    const session = await getMpcSession(sessionId);

    if (protocol === 'aux-info') {
      const walletId = String(session?.walletId || '').trim();
      const wallet = walletId ? await getMpcWallet(walletId) : null;
      if (!session || !wallet) return null;
      const remoteGeneration = this._parseAuxInfoGeneration(requestId, session, wallet);
      if (!remoteGeneration) return null;
      const senderIndexValue = Number(envelope?.sender_index ?? message?.sender);
      const remoteSenderIndex = Number.isInteger(senderIndexValue) ? senderIndexValue : -1;
      const continuation = await this._maybeContinueAuxInfoForWallet({
        session,
        wallet,
        remoteGeneration,
        remoteSenderIndex
      }).catch((error) => {
        void this._appendAuditLog({
          sessionId,
          level: 'warn',
          action: 'wire-aux-info-remote-trigger-failed',
          message: error?.message || 'MPC aux-info remote trigger failed',
          metadata: { requestId, remoteGeneration, remoteSenderIndex }
        });
        return null;
      });
      if (continuation && !continuation.resumed) {
        await this._appendAuditLog({
          sessionId,
          level: 'info',
          action: 'wire-aux-info-remote-triggered',
          message: '收到对端 Aux-info 消息，已自动继续签名材料准备',
          metadata: { requestId, remoteGeneration, remoteSenderIndex }
        }).catch(() => null);
      }
      return continuation;
    }

    // Keygen/sign messages can be ticked directly. Aux-info is handled above
    // because it must first start or resume the local protocol session.
    if (!['keygen', 'sign'].includes(protocol)) {
      return null;
    }
    if (protocol === 'sign') {
      if (!envelope.request_id || envelope.session_id !== sessionId) return null;
      const request = await getMpcSignRequest(requestId);
      if (request?.sessionId !== sessionId || request.status !== 'pending') return null;
      // A first-round message can arrive before we have a local signing
      // session. Re-check the coordinator's roster before consuming the round.
      if (this._deviceKeys && this._waitingForSigningParties.has(requestId)) {
        return this.processPendingWireSignRequests({ sessionId, requestId, syncRemote: false });
      }
    }
    if (protocol === 'keygen' && session) {
      const hasLocalState = await this._hasWireSessionAdapterForLocalParticipant(session, protocol);
      if (!hasLocalState) {
        await this._markKeygenInterrupted(session, '收到远端 keygen 消息，但本地密钥生成状态已丢失');
        return null;
      }
    }
    const tickOptions = {
      sessionId,
      protocol,
      requestId,
      signRequestId: requestId,
      limit: 50
    };
    if (session) {
      tickOptions.session = session;
    }
    return await this.tickWireSession(tickOptions);
  }

  async _appendAuditLog(entry) {
    const now = getTimestamp();
    const record = {
      id: generateId('mpc_audit'),
      level: entry?.level || 'info',
      action: entry?.action || 'event',
      message: entry?.message || '',
      sessionId: entry?.sessionId || '',
      time: entry?.time || now,
      ...(entry?.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
        ? { metadata: entry.metadata }
        : {})
    };
    await appendMpcAuditLog(record);

    const exportConfig = await this.getAuditExportConfig();
    if (exportConfig.enabled && exportConfig.endpoint) {
      const queue = await getMpcAuditExportQueue();
      const nextQueue = Array.isArray(queue) ? [...queue, record] : [record];
      await setMpcAuditExportQueue(nextQueue);
      this.flushAuditExportQueue().catch(() => {});
    }
  }

  async _sendAuditLogs(config, logs) {
    const endpoint = String(config?.endpoint || '').trim();
    if (!endpoint) {
      throw new Error('Export endpoint is required');
    }
    const headers = {
      'Content-Type': 'application/json',
      ...(config?.headers || {})
    };
    const body = {
      type: 'mpc_audit_logs',
      exportedAt: getTimestamp(),
      logs
    };
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(`Export failed: ${response.status}`);
    }
  }

  async _createDeviceKeys(deviceId, password) {
    const now = getTimestamp();
    const signingKeys = await generateSigningKeyPair();
    const e2eKeys = await generateE2eKeyPair();

    const [signingPublicKeyBase64, e2ePublicKeyBase64] = await Promise.all([
      exportPublicKeyRawBase64(signingKeys.publicKey),
      exportPublicKeyRawBase64(e2eKeys.publicKey)
    ]);
    const [signingPrivateJwk, e2ePrivateJwk] = await Promise.all([
      exportPrivateKeyJwk(signingKeys.privateKey),
      exportPrivateKeyJwk(e2eKeys.privateKey)
    ]);

    const record = {
      id: deviceId,
      signingPublicKey: formatKeyWithPrefix('ed25519', signingPublicKeyBase64),
      e2ePublicKey: formatKeyWithPrefix('x25519', e2ePublicKeyBase64),
      encryptedSigningPrivateKey: await encryptObject(signingPrivateJwk, password),
      encryptedE2ePrivateKey: await encryptObject(e2ePrivateJwk, password),
      createdAt: now,
      updatedAt: now
    };

    await saveMpcDeviceKey(record);

    this._deviceKeys = {
      signingPrivateKey: signingKeys.privateKey,
      e2ePrivateKey: e2eKeys.privateKey,
      signingPublicKey: signingKeys.publicKey,
      e2ePublicKey: e2eKeys.publicKey,
      signingPublicKeyRaw: record.signingPublicKey,
      e2ePublicKeyRaw: record.e2ePublicKey
    };

    return record;
  }
}

export const mpcService = new MpcService();

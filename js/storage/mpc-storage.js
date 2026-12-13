/**
 * MPC storage
 * Manage MPC-related data in chrome.storage.local.
 */

import { MpcStorageKeys } from './storage-keys.js';
import {
  getStorage,
  getMap,
  setMapItem,
  getMapItem,
  deleteMapItem,
  getArray,
  setArray,
  getValue,
  setValue
} from './storage-base.js';
import { logError } from '../common/errors/index.js';

// ==================== Device ====================

export async function getMpcDeviceId() {
  try {
    return await getValue(MpcStorageKeys.MPC_DEVICE_ID, null);
  } catch (error) {
    logError('mpc-storage-get-device-id', error);
    return null;
  }
}

export async function setMpcDeviceId(deviceId) {
  try {
    await setValue(MpcStorageKeys.MPC_DEVICE_ID, deviceId || null);
  } catch (error) {
    logError('mpc-storage-set-device-id', error);
    throw error;
  }
}

export async function getMpcDeviceKeys() {
  try {
    return await getMap(MpcStorageKeys.MPC_DEVICE_KEYS);
  } catch (error) {
    logError('mpc-storage-get-device-keys', error);
    return {};
  }
}

export async function getMpcDeviceKey(deviceId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_DEVICE_KEYS, deviceId);
  } catch (error) {
    logError('mpc-storage-get-device-key', error);
    return null;
  }
}

export async function saveMpcDeviceKey(record) {
  try {
    if (!record || !record.id) {
      throw new Error('Invalid device key record');
    }
    await setMapItem(MpcStorageKeys.MPC_DEVICE_KEYS, record.id, record);
  } catch (error) {
    logError('mpc-storage-save-device-key', error);
    throw error;
  }
}

export async function deleteMpcDeviceKey(deviceId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_DEVICE_KEYS, deviceId);
  } catch (error) {
    logError('mpc-storage-delete-device-key', error);
    throw error;
  }
}

// ==================== Wallets ====================

export async function getMpcWallets() {
  try {
    return await getMap(MpcStorageKeys.MPC_WALLETS);
  } catch (error) {
    logError('mpc-storage-get-wallets', error);
    return {};
  }
}

export async function getMpcWallet(walletId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_WALLETS, walletId);
  } catch (error) {
    logError('mpc-storage-get-wallet', error);
    return null;
  }
}

export async function saveMpcWallet(wallet) {
  try {
    if (!wallet || !wallet.id) {
      throw new Error('Invalid MPC wallet');
    }
    await setMapItem(MpcStorageKeys.MPC_WALLETS, wallet.id, wallet);
  } catch (error) {
    logError('mpc-storage-save-wallet', error);
    throw error;
  }
}

export async function deleteMpcWallet(walletId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_WALLETS, walletId);
  } catch (error) {
    logError('mpc-storage-delete-wallet', error);
    throw error;
  }
}

export async function getMpcWalletList() {
  try {
    const wallets = await getMpcWallets();
    return Object.values(wallets);
  } catch (error) {
    logError('mpc-storage-get-wallet-list', error);
    return [];
  }
}

// ==================== Participants ====================

export async function getMpcParticipants() {
  try {
    return await getMap(MpcStorageKeys.MPC_PARTICIPANTS);
  } catch (error) {
    logError('mpc-storage-get-participants', error);
    return {};
  }
}

function buildParticipantStorageKey(sessionId, participantId) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedParticipantId = String(participantId || '').trim();
  if (!normalizedParticipantId) {
    return '';
  }
  return normalizedSessionId ? `${normalizedSessionId}:${normalizedParticipantId}` : normalizedParticipantId;
}

export async function getMpcParticipant(sessionId, participantId) {
  try {
    const key = buildParticipantStorageKey(sessionId, participantId);
    if (!key) return null;
    return await getMapItem(MpcStorageKeys.MPC_PARTICIPANTS, key);
  } catch (error) {
    logError('mpc-storage-get-participant', error);
    return null;
  }
}

export async function saveMpcParticipant(participant) {
  try {
    const key = buildParticipantStorageKey(participant?.sessionId, participant?.id);
    if (!participant || !key) {
      throw new Error('Invalid MPC participant');
    }
    await setMapItem(MpcStorageKeys.MPC_PARTICIPANTS, key, participant);
  } catch (error) {
    logError('mpc-storage-save-participant', error);
    throw error;
  }
}

export async function deleteMpcParticipant(sessionId, participantId) {
  try {
    const key = buildParticipantStorageKey(sessionId, participantId);
    if (!key) return;
    await deleteMapItem(MpcStorageKeys.MPC_PARTICIPANTS, key);
  } catch (error) {
    logError('mpc-storage-delete-participant', error);
    throw error;
  }
}

export async function getMpcParticipantList(sessionId = '') {
  try {
    const participants = await getMpcParticipants();
    const list = Object.values(participants);
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      return list;
    }
    return list.filter(participant => String(participant?.sessionId || '').trim() === normalizedSessionId);
  } catch (error) {
    logError('mpc-storage-get-participant-list', error);
    return [];
  }
}

// ==================== Key Shares ====================

export async function getMpcKeyShares() {
  try {
    return await getMap(MpcStorageKeys.MPC_KEY_SHARES);
  } catch (error) {
    logError('mpc-storage-get-key-shares', error);
    return {};
  }
}

export async function getMpcKeyShare(shareId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_KEY_SHARES, shareId);
  } catch (error) {
    logError('mpc-storage-get-key-share', error);
    return null;
  }
}

export async function saveMpcKeyShare(share) {
  try {
    if (!share || !share.id) {
      throw new Error('Invalid MPC key share');
    }
    await setMapItem(MpcStorageKeys.MPC_KEY_SHARES, share.id, share);
  } catch (error) {
    logError('mpc-storage-save-key-share', error);
    throw error;
  }
}

export async function deleteMpcKeyShare(shareId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_KEY_SHARES, shareId);
  } catch (error) {
    logError('mpc-storage-delete-key-share', error);
    throw error;
  }
}

// ==================== Sessions ====================

export async function getMpcSessions() {
  try {
    return await getMap(MpcStorageKeys.MPC_SESSIONS);
  } catch (error) {
    logError('mpc-storage-get-sessions', error);
    return {};
  }
}

export async function getMpcSession(sessionId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_SESSIONS, sessionId);
  } catch (error) {
    logError('mpc-storage-get-session', error);
    return null;
  }
}

export async function saveMpcSession(session) {
  try {
    if (!session || !session.id) {
      throw new Error('Invalid MPC session');
    }
    await setMapItem(MpcStorageKeys.MPC_SESSIONS, session.id, session);
  } catch (error) {
    logError('mpc-storage-save-session', error);
    throw error;
  }
}

export async function deleteMpcSession(sessionId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_SESSIONS, sessionId);
  } catch (error) {
    logError('mpc-storage-delete-session', error);
    throw error;
  }
}

export async function getMpcSessionList() {
  try {
    const sessions = await getMpcSessions();
    return Object.values(sessions);
  } catch (error) {
    logError('mpc-storage-get-session-list', error);
    return [];
  }
}

// ==================== Wire States ====================

function buildWireStateStorageKey({ sessionId, participantIndex, protocol, requestId = '' } = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedParticipantIndex = String(participantIndex ?? '').trim();
  const normalizedProtocol = String(protocol || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (!normalizedSessionId || !normalizedParticipantIndex || !normalizedProtocol) {
    return '';
  }
  return [normalizedSessionId, normalizedParticipantIndex, normalizedProtocol, normalizedRequestId].join(':');
}

export async function getMpcWireStates() {
  try {
    return await getMap(MpcStorageKeys.MPC_WIRE_STATES);
  } catch (error) {
    logError('mpc-storage-get-wire-states', error);
    return {};
  }
}

export async function getMpcWireStateEncryptionKey() {
  try {
    const records = await getStorage(MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY);
    return records[MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY] || null;
  } catch (error) {
    logError('mpc-storage-get-wire-state-encryption-key', error);
    throw error;
  }
}

export async function setMpcWireStateEncryptionKey(record) {
  await setValue(MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY, record || null);
}

export async function getMpcWireState(keyOrInput) {
  try {
    const key = typeof keyOrInput === 'string' ? keyOrInput : buildWireStateStorageKey(keyOrInput);
    if (!key) return null;
    // A failed read must not look like a new round to the signing engine.
    const records = await getStorage(MpcStorageKeys.MPC_WIRE_STATES);
    return records[MpcStorageKeys.MPC_WIRE_STATES]?.[key] || null;
  } catch (error) {
    logError('mpc-storage-get-wire-state', error);
    throw error;
  }
}

export async function saveMpcWireState(record) {
  try {
    const key = record?.id || buildWireStateStorageKey(record);
    if (!record || !key) {
      throw new Error('Invalid MPC wire state');
    }
    await setMapItem(MpcStorageKeys.MPC_WIRE_STATES, key, { ...record, id: key });
  } catch (error) {
    logError('mpc-storage-save-wire-state', error);
    throw error;
  }
}

export async function deleteMpcWireState(keyOrInput) {
  try {
    const key = typeof keyOrInput === 'string' ? keyOrInput : buildWireStateStorageKey(keyOrInput);
    if (!key) return;
    await deleteMapItem(MpcStorageKeys.MPC_WIRE_STATES, key);
  } catch (error) {
    logError('mpc-storage-delete-wire-state', error);
    throw error;
  }
}

export async function getMpcWireStateList(sessionId = '') {
  try {
    const states = await getMpcWireStates();
    const list = Object.values(states);
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) return list;
    return list.filter(item => String(item?.sessionId || '').trim() === normalizedSessionId);
  } catch (error) {
    logError('mpc-storage-get-wire-state-list', error);
    return [];
  }
}

// ==================== Sign Requests ====================

export async function getMpcSignRequests() {
  try {
    return await getMap(MpcStorageKeys.MPC_SIGN_REQUESTS);
  } catch (error) {
    logError('mpc-storage-get-sign-requests', error);
    return {};
  }
}

export async function getMpcSignRequest(requestId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_SIGN_REQUESTS, requestId);
  } catch (error) {
    logError('mpc-storage-get-sign-request', error);
    return null;
  }
}

export async function saveMpcSignRequest(request) {
  try {
    if (!request || !request.id) {
      throw new Error('Invalid MPC sign request');
    }
    await setMapItem(MpcStorageKeys.MPC_SIGN_REQUESTS, request.id, request);
  } catch (error) {
    logError('mpc-storage-save-sign-request', error);
    throw error;
  }
}

export async function deleteMpcSignRequest(requestId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_SIGN_REQUESTS, requestId);
  } catch (error) {
    logError('mpc-storage-delete-sign-request', error);
    throw error;
  }
}

// ==================== Messages ====================

export async function getMpcMessages() {
  try {
    return await getMap(MpcStorageKeys.MPC_MESSAGES);
  } catch (error) {
    logError('mpc-storage-get-messages', error);
    return {};
  }
}

export async function getMpcMessage(messageId) {
  try {
    return await getMapItem(MpcStorageKeys.MPC_MESSAGES, messageId);
  } catch (error) {
    logError('mpc-storage-get-message', error);
    return null;
  }
}

export async function saveMpcMessage(message) {
  try {
    if (!message || !message.id) {
      throw new Error('Invalid MPC message');
    }
    await setMapItem(MpcStorageKeys.MPC_MESSAGES, message.id, message);
  } catch (error) {
    logError('mpc-storage-save-message', error);
    throw error;
  }
}

export async function deleteMpcMessage(messageId) {
  try {
    await deleteMapItem(MpcStorageKeys.MPC_MESSAGES, messageId);
  } catch (error) {
    logError('mpc-storage-delete-message', error);
    throw error;
  }
}

export async function getMpcMessageList() {
  try {
    const messages = await getMpcMessages();
    return Object.values(messages);
  } catch (error) {
    logError('mpc-storage-get-message-list', error);
    return [];
  }
}

// ==================== Audit Logs ====================

export async function getMpcAuditLogs() {
  try {
    return await getArray(MpcStorageKeys.MPC_AUDIT_LOGS);
  } catch (error) {
    logError('mpc-storage-get-audit-logs', error);
    return [];
  }
}

export async function setMpcAuditLogs(logs = []) {
  try {
    await setArray(MpcStorageKeys.MPC_AUDIT_LOGS, Array.isArray(logs) ? logs : []);
  } catch (error) {
    logError('mpc-storage-set-audit-logs', error);
    throw error;
  }
}

export async function appendMpcAuditLog(entry) {
  try {
    const logs = await getMpcAuditLogs();
    logs.push(entry);
    await setArray(MpcStorageKeys.MPC_AUDIT_LOGS, logs);
  } catch (error) {
    logError('mpc-storage-append-audit-log', error);
    throw error;
  }
}

export async function clearMpcAuditLogs() {
  try {
    await setArray(MpcStorageKeys.MPC_AUDIT_LOGS, []);
  } catch (error) {
    logError('mpc-storage-clear-audit-logs', error);
    throw error;
  }
}

// ==================== Audit Export ====================

export async function getMpcAuditExportConfig() {
  try {
    const config = await getValue(MpcStorageKeys.MPC_AUDIT_EXPORT_CONFIG, null);
    return config || null;
  } catch (error) {
    logError('mpc-storage-get-audit-export-config', error);
    return null;
  }
}

export async function saveMpcAuditExportConfig(config) {
  try {
    await setValue(MpcStorageKeys.MPC_AUDIT_EXPORT_CONFIG, config || null);
  } catch (error) {
    logError('mpc-storage-save-audit-export-config', error);
    throw error;
  }
}

export async function getMpcAuditExportQueue() {
  try {
    return await getArray(MpcStorageKeys.MPC_AUDIT_EXPORT_QUEUE);
  } catch (error) {
    logError('mpc-storage-get-audit-export-queue', error);
    return [];
  }
}

export async function setMpcAuditExportQueue(queue = []) {
  try {
    await setArray(MpcStorageKeys.MPC_AUDIT_EXPORT_QUEUE, Array.isArray(queue) ? queue : []);
  } catch (error) {
    logError('mpc-storage-set-audit-export-queue', error);
    throw error;
  }
}

export async function enqueueMpcAuditExport(entry) {
  try {
    const queue = await getMpcAuditExportQueue();
    queue.push(entry);
    await setArray(MpcStorageKeys.MPC_AUDIT_EXPORT_QUEUE, queue);
  } catch (error) {
    logError('mpc-storage-enqueue-audit-export', error);
    throw error;
  }
}

export async function dequeueMpcAuditExport() {
  try {
    const queue = await getMpcAuditExportQueue();
    const item = queue.shift() || null;
    await setArray(MpcStorageKeys.MPC_AUDIT_EXPORT_QUEUE, queue);
    return item;
  } catch (error) {
    logError('mpc-storage-dequeue-audit-export', error);
    throw error;
  }
}

export async function clearMpcAuditExportQueue() {
  try {
    await setArray(MpcStorageKeys.MPC_AUDIT_EXPORT_QUEUE, []);
  } catch (error) {
    logError('mpc-storage-clear-audit-export-queue', error);
    throw error;
  }
}

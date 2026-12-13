import { ethers } from '../../lib/ethers-6.16.esm.min.js';
import { canonicalize } from '../common/identity/identity-document.js';

// Each participant derives the EVM digest from the request it received.
function signingDigest(payload) {
  let digest;
  if (payload?.transaction) {
    digest = ethers.Transaction.from(payload.transaction).unsignedHash;
  } else if (payload?.domain && payload?.types && payload?.value) {
    digest = ethers.TypedDataEncoder.hash(payload.domain, payload.types, payload.value);
  } else if (typeof payload?.message === 'string') {
    const message = payload.message;
    digest = ethers.hashMessage(ethers.isHexString(message, true) ? ethers.getBytes(message) : message);
  } else {
    throw new Error('MPC_SIGNING_PAYLOAD_REQUIRED');
  }
  if (digest !== payload.messageHex) throw new Error('MPC_SIGNING_DIGEST_MISMATCH');
  return digest;
}

const REQUIRED_WASM_EXPORTS = [
  'Cggmp24ThresholdKeygenSession',
  'Cggmp24AuxInfoSession',
  'Cggmp24SigningSession',
  'cggmp24EngineMetadataJson',
  'normalizeWireMessageJson',
  'normalizeSigningPayloadJson',
  'normalizeThresholdKeygenPayloadJson',
  'normalizeAuxInfoPayloadJson',
  'coreKeySharePublicMaterialJson',
  'combineKeyShareJson',
];

function requireFunction(target, name) {
  if (!target || typeof target[name] !== 'function') {
    throw new Error('MPC_CGGMP24_WASM_NOT_LOADED');
  }
  return target[name].bind(target);
}

function requireExport(target, name) {
  if (!target || typeof target[name] !== 'function') {
    throw new Error('MPC_CGGMP24_WASM_NOT_LOADED');
  }
  return target[name];
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  return JSON.parse(String(value));
}

function stringifyJson(value) {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {});
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function generateSeedHex() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createSessionWithSeed(Session, args, seedHex) {
  if (typeof Session.newWithSeed === 'function') {
    return Session.newWithSeed(...args, seedHex);
  }
  return new Session(...args);
}

function supportsSeededSession(Session) {
  return typeof Session?.newWithSeed === 'function';
}

function supportsPreGeneratedPrimes(Session) {
  return typeof Session?.newWithPrimes === 'function';
}

function createSessionWithPrimes(Session, args, primesJson, seedHex) {
  return Session.newWithPrimes(...args, primesJson, seedHex);
}

export function logMpcCggmpDebug(event, data = {}) {
  console.info('[MPC_DEBUG]', event, data);
}

function isBlockingWasmBindgenAuxInfoSession(Session) {
  const source = String(Session?.newWithSeed || Session || '');
  return source.includes('cggmp24auxinfosession_newWithSeed');
}

function isRemoteAuxInfoState(state) {
  return Boolean(state?.remoteAuxInfo && state?.protocol === 'aux-info');
}

function engineSessionKey(sessionId, state = {}) {
  return JSON.stringify([
    String(sessionId || state?.sessionId || '').trim(),
    String(state?.protocol || '').trim(),
    String(state?.requestId || '').trim()
  ]);
}

export class Cggmp24WasmEngine {
  constructor({ wasm, auxInfoDelegate = null, allowBlockingAuxInfo = false } = {}) {
    this._wasm = wasm || null;
    this._auxInfoDelegate = auxInfoDelegate || null;
    this._allowBlockingAuxInfo = Boolean(allowBlockingAuxInfo);
    this._sessions = new Map();
    this._latestSessionKey = new Map();
  }

  isLoaded() {
    return REQUIRED_WASM_EXPORTS.every((name) => typeof this._wasm?.[name] === 'function');
  }

  getMetadata() {
    const metadataJson = requireFunction(this._wasm, 'cggmp24EngineMetadataJson')();
    return parseJson(metadataJson, {});
  }

  normalizeWireMessage(message) {
    const normalized = requireFunction(this._wasm, 'normalizeWireMessageJson')(stringifyJson(message));
    return parseJson(normalized, {});
  }

  normalizeSigningPayload(payload) {
    const normalized = requireFunction(this._wasm, 'normalizeSigningPayloadJson')(stringifyJson(payload));
    return parseJson(normalized, {});
  }

  normalizeThresholdKeygenPayload(payload) {
    const normalized = requireFunction(this._wasm, 'normalizeThresholdKeygenPayloadJson')(stringifyJson(payload));
    return parseJson(normalized, {});
  }

  normalizeAuxInfoPayload(payload) {
    const normalized = requireFunction(this._wasm, 'normalizeAuxInfoPayloadJson')(stringifyJson(payload));
    return parseJson(normalized, {});
  }

  coreKeySharePublicMaterial(keyShare) {
    const material = requireFunction(this._wasm, 'coreKeySharePublicMaterialJson')(stringifyJson(keyShare));
    return parseJson(material, {});
  }

  combineKeyShare(coreKeyShare, auxInfo) {
    const combined = requireFunction(this._wasm, 'combineKeyShareJson')(
      stringifyJson(coreKeyShare),
      stringifyJson(auxInfo)
    );
    return parseJson(combined, {});
  }

  devTrustedAuxInfo({ sessionId, partyCount, participantIndex } = {}) {
    const buildAuxInfo = requireFunction(this._wasm, 'devTrustedAuxInfoJson');
    return parseJson(buildAuxInfo(
      String(sessionId || ''),
      Number(partyCount),
      Number(participantIndex)
    ), {});
  }

  async startKeygen({ sessionId, senderIndex, parties, threshold, curve = 'secp256k1', maxSteps } = {}) {
    if (curve !== 'secp256k1') {
      throw new Error('MPC_CGGMP24_UNSUPPORTED_CURVE');
    }
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      throw new Error('MPC_SESSION_ID_REQUIRED');
    }
    const normalizedSenderIndex = Number(senderIndex);
    const partyCount = Array.isArray(parties) ? parties.length : Number(parties || 0);
    const normalizedThreshold = Number(threshold);
    if (!Number.isInteger(normalizedSenderIndex) || normalizedSenderIndex < 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_INDEX');
    }
    if (!Number.isInteger(partyCount) || partyCount <= 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_COUNT');
    }
    if (!Number.isInteger(normalizedThreshold) || normalizedThreshold < 2 || normalizedThreshold > partyCount) {
      throw new Error('INVALID_MPC_THRESHOLD');
    }
    const Session = requireExport(this._wasm, 'Cggmp24ThresholdKeygenSession');
    const seedHex = generateSeedHex();
    const seeded = supportsSeededSession(Session);
    const wasmSession = createSessionWithSeed(
      Session,
      [normalizedSessionId, normalizedSenderIndex, partyCount, normalizedThreshold],
      seedHex
    );
    const state = {
      protocol: 'keygen',
      sessionId: normalizedSessionId,
      senderIndex: normalizedSenderIndex,
      parties: Array.isArray(parties) ? [...parties] : [],
      partyCount,
      threshold: normalizedThreshold,
      curve,
      seedHex,
      seeded,
      processedMessages: [],
      wasmSession
    };
    this._rememberSession(state);
    await this.advance({ sessionId: normalizedSessionId, state, maxSteps });
    return state;
  }

  async startSign({ sessionId, requestId = '', senderIndex, parties, payload, keyShareRef, maxSteps } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      throw new Error('MPC_SESSION_ID_REQUIRED');
    }
    const normalizedSenderIndex = Number(senderIndex);
    const normalizedParties = Array.isArray(parties) ? parties.map((item) => Number(item)) : [];
    if (!Number.isInteger(normalizedSenderIndex) || normalizedSenderIndex < 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_INDEX');
    }
    if (!normalizedParties.includes(normalizedSenderIndex)) {
      throw new Error('INVALID_MPC_PARTICIPANT_COUNT');
    }
    const keyShare = keyShareRef?.completeKeyShare || keyShareRef?.keyShare || keyShareRef?.share || null;
    if (!keyShare) {
      throw new Error('MPC_CGGMP24_COMPLETE_KEY_SHARE_REQUIRED');
    }
    const messageHex = signingDigest(payload);
    const Session = requireExport(this._wasm, 'Cggmp24SigningSession');
    const normalizedRequestId = String(requestId || '');
    const seedHex = generateSeedHex();
    const seeded = supportsSeededSession(Session);
    const wasmSession = createSessionWithSeed(
      Session,
      [
        normalizedSessionId,
        normalizedRequestId,
        normalizedParties.indexOf(normalizedSenderIndex),
        stringifyJson(normalizedParties),
        stringifyJson(keyShare),
        messageHex
      ],
      seedHex
    );
    const state = {
      protocol: 'sign',
      sessionId: normalizedSessionId,
      requestId: normalizedRequestId,
      senderIndex: normalizedSenderIndex,
      parties: normalizedParties,
      payload: cloneJson(payload),
      keyShareRef: cloneJson(keyShareRef),
      seedHex,
      seeded,
      processedMessages: [],
      wasmSession
    };
    this._rememberSession(state);
    await this.advance({ sessionId: normalizedSessionId, state, maxSteps });
    return state;
  }

  async startAuxInfo({ sessionId, senderIndex, parties, curve = 'secp256k1', maxSteps = 5, requestId = '', primes = null } = {}) {
    if (this._auxInfoDelegate && typeof this._auxInfoDelegate.startAuxInfo === 'function') {
      return await this._auxInfoDelegate.startAuxInfo({
        sessionId,
        senderIndex,
        parties,
        curve,
        maxSteps,
        requestId
      });
    }
    if (curve !== 'secp256k1') {
      throw new Error('MPC_CGGMP24_UNSUPPORTED_CURVE');
    }
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      throw new Error('MPC_SESSION_ID_REQUIRED');
    }
    const normalizedSenderIndex = Number(senderIndex);
    const partyCount = Array.isArray(parties) ? parties.length : Number(parties || 0);
    if (!Number.isInteger(normalizedSenderIndex) || normalizedSenderIndex < 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_INDEX');
    }
    if (!Number.isInteger(partyCount) || partyCount <= 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_COUNT');
    }
    const Session = requireExport(this._wasm, 'Cggmp24AuxInfoSession');
    if (!this._allowBlockingAuxInfo && isBlockingWasmBindgenAuxInfoSession(Session)) {
      throw new Error('MPC_CGGMP24_AUX_INFO_BROWSER_BLOCKING');
    }
    const seedHex = generateSeedHex();
    const seeded = supportsSeededSession(Session);
    const hasPreGeneratedPrimes = Array.isArray(primes)
      && primes.length === 4
      && supportsPreGeneratedPrimes(Session);
    const createStartedAt = Date.now();
    logMpcCggmpDebug('cggmp24:start-aux-info:before-create', {
      sessionId: normalizedSessionId,
      senderIndex: normalizedSenderIndex,
      partyCount,
      seeded,
      preGeneratedPrimes: hasPreGeneratedPrimes
    });
    const wasmSession = hasPreGeneratedPrimes
      ? createSessionWithPrimes(
          Session,
          [normalizedSessionId, normalizedSenderIndex, partyCount],
          `[${primes.join(',')}]`,
          seedHex
        )
      : createSessionWithSeed(
          Session,
          [normalizedSessionId, normalizedSenderIndex, partyCount],
          seedHex
        );
    logMpcCggmpDebug('cggmp24:start-aux-info:after-create', {
      sessionId: normalizedSessionId,
      senderIndex: normalizedSenderIndex,
      durationMs: Date.now() - createStartedAt
    });
    const state = {
      protocol: 'aux-info',
      sessionId: normalizedSessionId,
      senderIndex: normalizedSenderIndex,
      parties: Array.isArray(parties) ? [...parties] : [],
      partyCount,
      curve,
      requestId: String(requestId || '').trim(),
      seedHex,
      seeded,
      processedMessages: [],
      wasmSession
    };
    this._rememberSession(state);
    await this.advance({ sessionId: normalizedSessionId, state, maxSteps });
    return state;
  }

  async receiveMessage({ sessionId, state, message } = {}) {
    if (isRemoteAuxInfoState(state)) {
      await this._auxInfoDelegate.receiveMessage({ sessionId, state, message });
      return state;
    }
    const sessionState = this._resolveSessionState(sessionId, state);
    if (!['keygen', 'aux-info', 'sign'].includes(sessionState.protocol)) {
      throw new Error('MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED');
    }
    const wireMessage = cloneJson(message);
    if (sessionState.protocol === 'sign') {
      // The coordinator authenticates keygen indices. CGGMP numbers only this signing subset.
      const index = sessionState.parties.indexOf(wireMessage.sender_index);
      if (index < 0) throw new Error('INVALID_MPC_SIGNING_SENDER');
      wireMessage.sender_index = index;
      if (wireMessage.audience !== 'all-parties') {
        wireMessage.audience['one-party'].recipient_index = sessionState.parties.indexOf(wireMessage.audience['one-party'].recipient_index);
      }
      // A restart can repeat a fetch, or retry an accepted send with a new coordinator sequence.
      // Compare the protocol input in signing-subset indices, just as it was saved for replay.
      const duplicate = sessionState.processedMessages.some(previous =>
        previous.sender_index === wireMessage.sender_index
        && canonicalize(previous.audience) === canonicalize(wireMessage.audience)
        && canonicalize(previous.payload) === canonicalize(wireMessage.payload));
      if (duplicate) return sessionState;
    }
    sessionState.wasmSession.receiveWireMessageJson(stringifyJson(wireMessage));
    sessionState.processedMessages = Array.isArray(sessionState.processedMessages)
      ? sessionState.processedMessages
      : [];
    sessionState.processedMessages.push(wireMessage);
    return sessionState;
  }

  async advance({ sessionId, state, maxSteps = 100 } = {}) {
    if (isRemoteAuxInfoState(state)) {
      await this._auxInfoDelegate.advance({ sessionId, state, maxSteps });
      return state;
    }
    const sessionState = this._resolveSessionState(sessionId, state);
    if (!['keygen', 'aux-info', 'sign'].includes(sessionState.protocol)) {
      throw new Error('MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED');
    }
    const normalizedMaxSteps = Math.max(1, Math.min(Number(maxSteps) || 100, 100));
    const startedAt = Date.now();
    logMpcCggmpDebug('cggmp24:advance:before', {
      sessionId: sessionState.sessionId,
      protocol: sessionState.protocol,
      senderIndex: sessionState.senderIndex,
      maxSteps: normalizedMaxSteps
    });
    sessionState.lastAdvance = parseJson(sessionState.wasmSession.advanceJson(normalizedMaxSteps), {});
    logMpcCggmpDebug('cggmp24:advance:after', {
      sessionId: sessionState.sessionId,
      protocol: sessionState.protocol,
      senderIndex: sessionState.senderIndex,
      maxSteps: normalizedMaxSteps,
      durationMs: Date.now() - startedAt,
      hasError: Boolean(sessionState.lastAdvance?.error)
    });
    if (sessionState.lastAdvance?.error) {
      throw new Error(String(sessionState.lastAdvance.error));
    }
    return sessionState;
  }

  async getOutgoingMessages({ sessionId, state } = {}) {
    if (isRemoteAuxInfoState(state)) {
      return await this._auxInfoDelegate.getOutgoingMessages({ sessionId, state });
    }
    const sessionState = this._resolveSessionState(sessionId, state);
    if (!['keygen', 'aux-info', 'sign'].includes(sessionState.protocol)) {
      throw new Error('MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED');
    }
    const outgoing = parseJson(sessionState.wasmSession.drainOutgoingJson(), []);
    return (Array.isArray(outgoing) ? outgoing : []).map((message) => ({
      protocol: sessionState.protocol,
      senderIndex: sessionState.senderIndex,
      audience: sessionState.protocol === 'sign' && message.audience !== 'all-parties'
        ? { 'one-party': { recipient_index: sessionState.parties[message.audience['one-party'].recipient_index] } }
        : message.audience,
      payload: message.payload,
      requestId: sessionState.requestId || ''
    }));
  }

  async getResult({ sessionId, state } = {}) {
    if (isRemoteAuxInfoState(state)) {
      return await this._auxInfoDelegate.getResult({ sessionId, state });
    }
    const sessionState = this._resolveSessionState(sessionId, state);
    if (!['keygen', 'aux-info', 'sign'].includes(sessionState.protocol)) {
      throw new Error('MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED');
    }
    const result = parseJson(sessionState.wasmSession.resultJson(), null);
    if (!result) {
      return null;
    }
    if (sessionState.protocol === 'aux-info') {
      return {
        status: 'completed',
        auxInfo: result,
        curve: sessionState.curve,
      };
    }
    if (sessionState.protocol === 'sign') {
      const address = sessionState.keyShareRef.address
        || this.coreKeySharePublicMaterial(sessionState.keyShareRef.share).ethereumAddress;
      const digest = sessionState.payload.messageHex;
      // CGGMP24 returns canonical r || s without an Ethereum recovery byte.
      for (const suffix of ['1b', '1c']) {
        const signatureHex = result.signatureHex + suffix;
        if (ethers.recoverAddress(digest, signatureHex).toLowerCase() === address.toLowerCase()) {
          return { status: 'completed', signature: result.signature, signatureHex, requestId: sessionState.requestId };
        }
      }
      throw new Error('MPC_SIGNATURE_ADDRESS_MISMATCH');
    }
    const material = this.coreKeySharePublicMaterial(result);
    const publicKey = String(material.compressedPublicKeyHex || '').trim();
    const uncompressedPublicKey = String(material.uncompressedPublicKeyHex || '').trim();
    const address = String(material.ethereumAddress || '').trim();
    return {
      status: 'completed',
      keyShare: result,
      share: result,
      publicKey,
      groupPublicKey: publicKey,
      uncompressedPublicKey,
      address,
      walletAddress: address,
      curve: material.curve || sessionState.curve,
      threshold: sessionState.threshold
    };
  }

  async exportState({ sessionId, state } = {}) {
    if (isRemoteAuxInfoState(state)) {
      return {
        protocol: 'aux-info',
        sessionId: String(sessionId || state.sessionId || ''),
        senderIndex: state.senderIndex,
        parties: Array.isArray(state.parties) ? [...state.parties] : [],
        partyCount: state.partyCount,
        curve: state.curve || 'secp256k1',
        requestId: state.requestId || '',
        engine: 'cggmp24',
        version: 1,
        remoteAuxInfo: true,
        persistable: false,
        requiresEngineImport: true,
        reason: 'MPC_REMOTE_AUX_INFO_STATE_NOT_PERSISTABLE',
        updatedAt: Date.now()
      };
    }
    const sessionState = this._resolveSessionState(sessionId, state);
    const {
      wasmSession,
      lastAdvance,
      ...persistable
    } = sessionState;
    return {
      ...cloneJson(persistable),
      engine: 'cggmp24',
      version: sessionState.protocol === 'sign' ? 2 : 1,
      persistable: Boolean(sessionState.seedHex && sessionState.seeded),
      requiresEngineImport: true,
      updatedAt: Date.now()
    };
  }

  async importState(snapshot) {
    if (!snapshot || snapshot.engine !== 'cggmp24') {
      throw new Error('MPC_CGGMP24_INVALID_STATE_SNAPSHOT');
    }
    if (!snapshot.seedHex) {
      throw new Error('MPC_CGGMP24_STATE_SEED_REQUIRED');
    }
    if (!snapshot.seeded) {
      throw new Error('MPC_CGGMP24_STATE_SEEDED_SESSION_REQUIRED');
    }
    const state = this._createStateFromSnapshot(snapshot);
    this._rememberSession(state);

    await this.advance({ sessionId: state.sessionId, state });
    state.wasmSession.drainOutgoingJson();

    const processedMessages = Array.isArray(snapshot.processedMessages)
      ? cloneJson(snapshot.processedMessages)
      : [];
    state.processedMessages = [];
    for (const message of processedMessages) {
      state.wasmSession.receiveWireMessageJson(stringifyJson(message));
      await this.advance({ sessionId: state.sessionId, state });
      state.wasmSession.drainOutgoingJson();
    }
    state.processedMessages = processedMessages;
    return state;
  }

  _resolveSessionState(sessionId, state) {
    const normalizedSessionId = String(sessionId || state?.sessionId || '').trim();
    if (!normalizedSessionId) {
      throw new Error('MPC_SESSION_ID_REQUIRED');
    }
    const keyedState = this._sessions.get(engineSessionKey(normalizedSessionId, state));
    const sessionState = state?.wasmSession
      ? state
      : (keyedState || this._sessions.get(this._latestSessionKey.get(normalizedSessionId)));
    if (!sessionState?.wasmSession) {
      throw new Error('MPC_TSS_SESSION_NOT_STARTED');
    }
    return sessionState;
  }

  _rememberSession(state) {
    const key = engineSessionKey(state?.sessionId, state);
    this._sessions.set(key, state);
    this._latestSessionKey.set(String(state?.sessionId || '').trim(), key);
    return state;
  }

  clearSession(sessionId, { protocol = '', requestId = '' } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    for (const [key, state] of this._sessions) {
      if (String(state?.sessionId || '').trim() !== normalizedSessionId) continue;
      if (protocol && state.protocol !== protocol) continue;
      if (requestId && state.requestId !== requestId) continue;
      this._sessions.delete(key);
      if (this._latestSessionKey.get(normalizedSessionId) === key) {
        this._latestSessionKey.delete(normalizedSessionId);
      }
    }
  }

  _createStateFromSnapshot(snapshot) {
    const protocol = String(snapshot.protocol || '').trim();
    const sessionId = String(snapshot.sessionId || '').trim();
    const senderIndex = Number(snapshot.senderIndex);
    if (!sessionId) {
      throw new Error('MPC_SESSION_ID_REQUIRED');
    }
    if (!Number.isInteger(senderIndex) || senderIndex < 0) {
      throw new Error('INVALID_MPC_PARTICIPANT_INDEX');
    }
    if (protocol === 'keygen') {
      const Session = requireExport(this._wasm, 'Cggmp24ThresholdKeygenSession');
      if (!supportsSeededSession(Session)) {
        throw new Error('MPC_CGGMP24_STATE_SEEDED_SESSION_REQUIRED');
      }
      const partyCount = Number(snapshot.partyCount || snapshot.parties?.length || 0);
      const threshold = Number(snapshot.threshold);
      const wasmSession = createSessionWithSeed(
        Session,
        [sessionId, senderIndex, partyCount, threshold],
        snapshot.seedHex
      );
      return {
        ...cloneJson(snapshot),
        protocol,
        sessionId,
        senderIndex,
        partyCount,
        threshold,
        processedMessages: [],
        wasmSession
      };
    }
    if (protocol === 'aux-info') {
      const Session = requireExport(this._wasm, 'Cggmp24AuxInfoSession');
      if (!supportsSeededSession(Session)) {
        throw new Error('MPC_CGGMP24_STATE_SEEDED_SESSION_REQUIRED');
      }
      const partyCount = Number(snapshot.partyCount || snapshot.parties?.length || 0);
      const wasmSession = createSessionWithSeed(
        Session,
        [sessionId, senderIndex, partyCount],
        snapshot.seedHex
      );
      return {
        ...cloneJson(snapshot),
        protocol,
        sessionId,
        senderIndex,
        partyCount,
        processedMessages: [],
        wasmSession
      };
    }
    if (protocol === 'sign') {
      const Session = requireExport(this._wasm, 'Cggmp24SigningSession');
      if (!supportsSeededSession(Session)) {
        throw new Error('MPC_CGGMP24_STATE_SEEDED_SESSION_REQUIRED');
      }
      const requestId = String(snapshot.requestId || '');
      const parties = Array.isArray(snapshot.parties) ? snapshot.parties.map((item) => Number(item)) : [];
      const keyShare = snapshot.keyShareRef?.completeKeyShare
        || snapshot.keyShareRef?.keyShare
        || snapshot.keyShareRef?.share
        || null;
      // Older signing snapshots used SHA-256 on the input. Never replay their
      // randomness under a different signing digest.
      if (snapshot.version !== 2) throw new Error('MPC_SIGNING_SNAPSHOT_VERSION_MISMATCH');
      const messageHex = signingDigest(snapshot.payload);
      const wasmSession = createSessionWithSeed(
        Session,
        [
          sessionId,
          requestId,
          parties.indexOf(senderIndex),
          stringifyJson(parties),
          stringifyJson(keyShare),
          messageHex
        ],
        snapshot.seedHex
      );
      return {
        ...cloneJson(snapshot),
        protocol,
        sessionId,
        requestId,
        senderIndex,
        parties,
        processedMessages: [],
        wasmSession
      };
    }
    throw new Error('MPC_CGGMP24_UNKNOWN_PROTOCOL');
  }
}

let cggmp24WasmEngine = new Cggmp24WasmEngine();

export function getCggmp24WasmEngine() {
  return cggmp24WasmEngine;
}

export function setCggmp24WasmModuleForTests(wasm, options = {}) {
  cggmp24WasmEngine = new Cggmp24WasmEngine({ wasm, ...options });
  return cggmp24WasmEngine;
}

export function resetCggmp24WasmEngineForTests() {
  cggmp24WasmEngine = new Cggmp24WasmEngine();
}

export async function installCggmp24WasmEngine({ wasm, auxInfoDelegate = null, setEngine } = {}) {
  const engine = new Cggmp24WasmEngine({ wasm, auxInfoDelegate });
  if (!engine.isLoaded()) {
    throw new Error('MPC_CGGMP24_WASM_NOT_LOADED');
  }
  if (typeof setEngine !== 'function') {
    throw new Error('MPC_TSS_ENGINE_INSTALLER_REQUIRED');
  }
  setEngine(engine);
  cggmp24WasmEngine = engine;
  return engine.getMetadata();
}

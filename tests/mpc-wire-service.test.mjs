import test from 'node:test';
import assert from 'node:assert/strict';

const store = {};
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return structuredClone(store);
        if (typeof keys === 'string') return { [keys]: structuredClone(store[keys]) };
        if (Array.isArray(keys)) {
          return Object.fromEntries(keys.map((key) => [key, structuredClone(store[key])]));
        }
        return Object.fromEntries(
          Object.keys(keys).map((key) => [key, store[key] !== undefined ? structuredClone(store[key]) : keys[key]])
        );
      },
      async set(items) {
        Object.assign(store, structuredClone(items || {}));
      },
      async remove(keys) {
        (Array.isArray(keys) ? keys : [keys]).forEach((key) => delete store[key]);
      },
      async clear() {
        Object.keys(store).forEach((key) => delete store[key]);
      }
    },
    onChanged: {
      addListener() {},
      removeListener() {}
    }
  }
};

const { mpcService } = await import('../js/background/mpc-service.js');
const {
  MpcTssStateMachineAdapter,
  resetMpcTssEngineForTests,
  setMpcTssEngineForTests,
} = await import('../js/background/mpc-tss-engine.js');
const { Cggmp24WasmEngine } = await import('../js/background/mpc-cggmp24-wasm-engine.js');
const { createMpcWireMessage } = await import('../js/background/mpc-wire-protocol.js');
const { encryptObject, decryptObject } = await import('../js/common/crypto/index.js');
const {
  MpcStorageKeys,
  getMpcDeviceKey,
  getMpcDeviceKeys,
  getMpcKeyShare,
  getMpcMessage,
  getMpcSession,
  getMpcSignRequest,
  getMpcWireState,
  getMpcWireStateEncryptionKey,
  getMpcWallet,
  saveMpcDeviceKey,
  saveMpcKeyShare,
  saveMpcSession,
  saveMpcSignRequest,
  saveMpcWireState,
  saveMpcWallet,
  setMpcDeviceId,
  setStorage
} = await import('../js/storage/index.js');

test.beforeEach(async () => {
  await chrome.storage.local.clear();
  mpcService._wireSessionCursors.clear();
  mpcService._wireSessionAdapters.clear();
  mpcService._streamCursors.clear();
  mpcService._streamReconnectAttempts.clear();
  mpcService._isUnlocked = false;
  mpcService._deviceId = null;
  mpcService._deviceKeys = null;
  mpcService._wireStateEncryptionPassword = 'unit-test-wire-state-key';
  mpcService._wireStateEncryptionKeyPersisted = true;
  mpcService._wireStateEncryptionKeyPromise = null;
  for (const pump of mpcService._wireSessionPumps.values()) {
    pump.stop?.();
  }
  mpcService._wireSessionPumps.clear();
  mpcService._waitingForSigningParties.clear();
  resetMpcTssEngineForTests();
});

test('MpcTssStateMachineAdapter persists and restores wire session state', async () => {
  const stateStore = {
    load: async ({ sessionId, protocol, senderIndex, requestId = '' }) => {
      return await getMpcWireState({
        sessionId,
        protocol,
        participantIndex: senderIndex,
        requestId
      });
    },
    save: async ({ sessionId, protocol, senderIndex, requestId = '', snapshot }) => {
      await saveMpcWireState({
        sessionId,
        protocol,
        participantIndex: senderIndex,
        requestId,
        snapshot,
        updatedAt: 1
      });
    }
  };
  const received = [];
  const engine = {
    async startKeygen(input) {
      return {
        sessionId: input.sessionId,
        protocol: 'keygen',
        senderIndex: input.senderIndex,
        parties: input.parties,
        threshold: input.threshold,
        counter: 1,
        outgoing: []
      };
    },
    async receiveMessage({ state, message }) {
      received.push(message);
      return {
        ...state,
        counter: Number(state.counter || 0) + 1,
        result: { status: 'waiting' }
      };
    },
    async advance({ state }) {
      return state;
    },
    async getOutgoingMessages({ state }) {
      const outgoing = state.outgoing || [];
      state.outgoing = [];
      return outgoing;
    },
    async getResult({ state }) {
      return state.result || null;
    }
  };
  const firstAdapter = new MpcTssStateMachineAdapter({
    engine,
    stateStore,
    protocol: 'keygen',
    senderIndex: 1
  });
  await firstAdapter.startKeygen({
    sessionId: 'session-restore',
    senderIndex: 1,
    parties: [0, 1],
    threshold: 1
  });
  const saved = await getMpcWireState({
    sessionId: 'session-restore',
    protocol: 'keygen',
    participantIndex: 1
  });
  assert.equal(saved.snapshot.counter, 1);

  const restoredAdapter = new MpcTssStateMachineAdapter({
    engine,
    stateStore,
    protocol: 'keygen',
    senderIndex: 1
  });
  await restoredAdapter.receiveMessage({
    sessionId: 'session-restore',
    message: createMpcWireMessage({
      sessionId: 'session-restore',
      protocol: 'keygen',
      senderIndex: 0,
      audience: { 'one-party': { recipient_index: 1 } },
      payload: { Round1: { from: 0 } },
      sequence: 2
    })
  });
  const updated = await getMpcWireState({
    sessionId: 'session-restore',
    protocol: 'keygen',
    participantIndex: 1
  });
  assert.equal(received.length, 1);
  assert.equal(updated.snapshot.counter, 2);
});

test('wire state store encrypts protocol snapshots and migrates older plaintext snapshots', async () => {
  const stateStore = mpcService._createWireStateStore({
    protocol: 'sign', senderIndex: 1, requestId: 'request-secret'
  });
  const snapshot = {
    seedHex: 'private-seed',
    keyShareRef: { completeKeyShare: { privateShare: 'sensitive' } }
  };
  await stateStore.save({
    sessionId: 'session-protected',
    snapshot
  });
  const stored = await getMpcWireState({
    sessionId: 'session-protected', protocol: 'sign', participantIndex: 1, requestId: 'request-secret'
  });
  assert.equal(stored.snapshot, undefined);
  assert.equal(stored.encryptedSnapshot.includes('private-seed'), false);
  assert.deepEqual((await stateStore.load({
    sessionId: 'session-protected', protocol: 'sign', senderIndex: 1, requestId: 'request-secret'
  })).snapshot, snapshot);

  await saveMpcWireState({
    sessionId: 'session-legacy', protocol: 'keygen', participantIndex: 0,
    snapshot: { seedHex: 'legacy-secret', protocol: 'keygen' }
  });
  await mpcService._migrateLegacyWireSnapshots();
  const migrated = await getMpcWireState({
    sessionId: 'session-legacy', protocol: 'keygen', participantIndex: 0
  });
  assert.equal(migrated.snapshot, undefined);
  assert.equal(migrated.encryptedSnapshot.includes('legacy-secret'), false);
  const legacyStateStore = mpcService._createWireStateStore({ protocol: 'keygen', senderIndex: 0 });
  const legacy = await legacyStateStore.load({
    sessionId: 'session-legacy', protocol: 'keygen', senderIndex: 0
  });
  assert.equal(legacy.snapshot.seedHex, 'legacy-secret');
});

test('wire snapshots use the supplied wallet password and persist an earlier temporary key on unlock', async () => {
  const password = 'mpc-wire-snapshot-wallet-password';
  mpcService._wireStateEncryptionPassword = 'legacy-temporary-wire-key';
  mpcService._wireStateEncryptionKeyPersisted = false;
  await mpcService._ensureWireStateEncryptionKey(password);
  const stateStore = mpcService._createWireStateStore({
    protocol: 'sign', senderIndex: 0, requestId: 'request-password-bound'
  });
  const temporaryKey = mpcService._wireStateEncryptionPassword;
  await stateStore.save({
    sessionId: 'session-password-bound',
    snapshot: { protocol: 'sign', seedHex: 'restart-recovery-seed' },
    password
  });

  const storedKey = await getMpcWireStateEncryptionKey();
  assert.deepEqual(await decryptObject(storedKey, password), { key: temporaryKey });
  mpcService._wireStateEncryptionPassword = '';
  mpcService._wireStateEncryptionKeyPersisted = false;
  assert.deepEqual((await stateStore.load({
    sessionId: 'session-password-bound',
    protocol: 'sign',
    senderIndex: 0,
    requestId: 'request-password-bound',
    password
  })).snapshot, { protocol: 'sign', seedHex: 'restart-recovery-seed' });
});

test('wire snapshots are not written while the wallet is locked without a cached encryption key', async () => {
  mpcService._wireStateEncryptionPassword = '';
  mpcService._wireStateEncryptionKeyPersisted = false;
  const stateStore = mpcService._createWireStateStore({ protocol: 'sign', senderIndex: 0 });

  await assert.rejects(stateStore.save({
    sessionId: 'session-locked-snapshot',
    snapshot: { seedHex: 'must-not-become-unrecoverable' }
  }), /MPC_WIRE_STATE_PASSWORD_REQUIRED/);
  assert.equal(await getMpcWireState({
    sessionId: 'session-locked-snapshot', protocol: 'sign', participantIndex: 0
  }), null);
});

test('wire state never replaces a password-wrapped key with an unwrapped temporary key', async () => {
  const password = 'mpc-wire-state-existing-key-password';
  await mpcService._ensureWireStateEncryptionKey(password);
  mpcService._wireStateEncryptionPassword = '';
  mpcService._wireStateEncryptionKeyPersisted = false;
  const stateStore = mpcService._createWireStateStore({ protocol: 'keygen', senderIndex: 0 });

  await assert.rejects(stateStore.save({
    sessionId: 'session-requires-unlock',
    snapshot: { seedHex: 'do-not-encrypt-with-unknown-key' }
  }), /MPC_WIRE_STATE_PASSWORD_REQUIRED/);
  assert.equal(await getMpcWireState({
    sessionId: 'session-requires-unlock', protocol: 'keygen', participantIndex: 0
  }), null);
});

test('wire-state encryption key initialization shares one key across concurrent unlock work', async () => {
  mpcService._wireStateEncryptionPassword = '';
  const keys = await Promise.all(Array.from({ length: 8 }, () =>
    mpcService._ensureWireStateEncryptionKey('concurrent-password')));

  assert.ok(keys.every(key => key === keys[0]));
  const stored = await getMpcWireStateEncryptionKey();
  assert.deepEqual(await decryptObject(stored, 'concurrent-password'), { key: keys[0] });
});

test('a wrong wallet password cannot unlock the wire-state key or leave MPC marked unlocked', async () => {
  const originalEnsureDeviceKeys = mpcService.ensureDeviceKeys;
  const originalMigrateSnapshots = mpcService._migrateLegacyWireSnapshots;
  mpcService._wireStateEncryptionPassword = '';
  await mpcService._ensureWireStateEncryptionKey('correct-wallet-password');
  mpcService._wireStateEncryptionPassword = '';
  mpcService.ensureDeviceKeys = async () => ({});
  mpcService._migrateLegacyWireSnapshots = async () => {};

  try {
    await assert.rejects(mpcService.onUnlocked('wrong-wallet-password'), /MPC_WIRE_STATE_KEY_PASSWORD_MISMATCH/);
    assert.equal(mpcService._isUnlocked, false);
    assert.equal(mpcService._wireStateEncryptionPassword, '');
  } finally {
    mpcService.ensureDeviceKeys = originalEnsureDeviceKeys;
    mpcService._migrateLegacyWireSnapshots = originalMigrateSnapshots;
  }
});

test('password rotation stages device keys and snapshot key for one atomic storage write', async () => {
  const oldPassword = 'mpc-old-wallet-password';
  const newPassword = 'mpc-new-wallet-password';
  const deviceId = 'mpc-device-password-rotation';
  const signingJwk = { kty: 'test-signing', d: 'signing-private-material' };
  const e2eJwk = { kty: 'test-e2e', d: 'e2e-private-material' };
  const wireKey = await mpcService._ensureWireStateEncryptionKey(oldPassword);
  await setMpcDeviceId(deviceId);
  mpcService._deviceId = deviceId;
  await saveMpcDeviceKey({
    id: deviceId,
    signingPublicKey: 'ed25519:test',
    e2ePublicKey: 'x25519:test',
    encryptedSigningPrivateKey: await encryptObject(signingJwk, oldPassword),
    encryptedE2ePrivateKey: await encryptObject(e2eJwk, oldPassword),
    createdAt: '1',
    updatedAt: '1'
  });

  const oldDeviceRecord = await getMpcDeviceKey(deviceId);
  const oldWireRecord = await getMpcWireStateEncryptionKey();
  const prepared = await mpcService.preparePasswordChange(oldPassword, newPassword);
  const stagedDeviceRecord = prepared.storageItems[MpcStorageKeys.MPC_DEVICE_KEYS][deviceId];
  const stagedWireKey = prepared.storageItems[MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY];

  assert.equal(prepared.updated, true);
  assert.deepEqual(await getMpcDeviceKey(deviceId), oldDeviceRecord);
  assert.deepEqual(await getMpcWireStateEncryptionKey(), oldWireRecord);
  assert.deepEqual(await decryptObject(stagedDeviceRecord.encryptedSigningPrivateKey, newPassword), signingJwk);
  assert.deepEqual(await decryptObject(stagedDeviceRecord.encryptedE2ePrivateKey, newPassword), e2eJwk);
  assert.deepEqual(await decryptObject(stagedWireKey, newPassword), { key: wireKey });

  await setStorage(prepared.storageItems);
  mpcService.completePasswordChange(prepared);
  mpcService._wireStateEncryptionPassword = '';
  assert.equal(await mpcService._ensureWireStateEncryptionKey(newPassword), wireKey);
  mpcService._wireStateEncryptionPassword = '';
  await assert.rejects(mpcService._ensureWireStateEncryptionKey(oldPassword), /MPC_WIRE_STATE_KEY_PASSWORD_MISMATCH/);
  assert.deepEqual((await getMpcDeviceKeys())[deviceId], stagedDeviceRecord);
});

test('event streams reconnect with the last cursor while unlocked and stop reconnecting on lock', async () => {
  await saveMpcWallet({ id: 'stream-wallet', type: 'mpc' });
  await saveMpcSession({ id: 'stream-resume', walletId: 'stream-wallet', type: 'keygen' });
  const originalSetTimeout = globalThis.setTimeout;
  const originalCoordinator = mpcService._coordinator;
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const opened = [];
  const timers = [];
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, unref() {} };
    timers.push(timer);
    return timer;
  };
  mpcService._isUnlocked = true;
  mpcService._streamCursors.set('stream-resume', 'event-cursor-9');
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    openSessionStream: async (_sessionId, options) => {
      opened.push(options);
      return { close() {} };
    }
  };
  try {
    await mpcService.startEventStream('stream-resume');
    const firstStream = mpcService._streams.get('stream-resume');
    assert.equal(opened[0].cursor, 'event-cursor-9');
    mpcService._streams.delete('stream-resume');
    firstStream.close();
    mpcService._scheduleStreamReconnect('stream-resume');
    assert.equal(timers[0].delay, 1000);
    timers[0].callback();
    await new Promise(resolve => originalSetTimeout(resolve, 0));
    assert.equal(opened.length, 2);
    assert.equal(opened[1].cursor, 'event-cursor-9');

    await mpcService.onLocked();
    mpcService._scheduleStreamReconnect('stream-resume');
    assert.equal(timers.length, 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    mpcService._coordinator = originalCoordinator;
    mpcService._ensureCoordinatorToken = originalEnsure;
    await mpcService.onLocked();
  }
});

test('cold signing resumes the same transcript and retries the saved outbound message after a lost acknowledgement', async () => {
  const input = {
    sessionId: 'session-resume', requestId: 'sign-resume', senderIndex: 1, parties: [0, 1],
    payload: { message: 'resume me' }, keyShareRef: { shareVersion: 2, keyVersion: 1 },
    password: 'resumption-wallet-password'
  };
  const messages = [];
  let starts = 0;
  let record;
  const engine = {
    startSign: async () => {
      starts++;
      return { ...input, outgoing: [{ payload: { Round1a: 'first' } }] };
    },
    getOutgoingMessages: async ({ state }) => state.outgoing.splice(0),
  };
  const adapter = () => new MpcTssStateMachineAdapter({
    engine, protocol: 'sign', senderIndex: 1, requestId: input.requestId,
    stateStore: {
      load: async options => {
        assert.equal(options.password, input.password);
        return structuredClone(record);
      },
      save: async next => {
        assert.equal(next.password, input.password);
        record = structuredClone(next);
      }
    },
    transport: { sendWireMessage: async message => {
      assert.equal(record.snapshot.pendingSignMessages.length, 1);
      messages.push(message);
      if (messages.length === 1) throw new Error('connection closed');
    } }
  });
  await assert.rejects(adapter().startSign(input), /connection closed/);
  for (const changed of [{ payload: { message: 'changed' } }, { parties: [1, 0] }, { keyShareRef: { shareVersion: 3 } }]) {
    await assert.rejects(adapter().startSign({ ...input, ...changed }), /MPC_SIGNING_SNAPSHOT_MISMATCH/);
  }
  await adapter().startSign(input);
  await adapter().startSign(input);
  assert.equal(starts, 1);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], messages[1]);
  assert.deepEqual(record.snapshot.pendingSignMessages, []);
});

test('tickWireSession polls wire messages, advances adapter, and stores sequence cursor', async () => {
  const sent = [];
  const received = [];
  const fetchQueries = [];
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  const originalSendWireMessage = mpcService.sendWireMessage;

  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async (_sessionId, query) => {
      fetchQueries.push(query);
      if (Number(query.after || 0) > 0) {
        return { messages: [], nextSequence: query.after };
      }
      return {
        messages: [{
          id: 'wire-4',
          sessionId: 'session-1',
          sender: '0',
          receiver: '1',
          round: 1,
          type: 'sign',
          seq: 4,
          envelope: createMpcWireMessage({
            sessionId: 'session-1',
            protocol: 'sign',
            senderIndex: 0,
            audience: { 'one-party': { recipient_index: 1 } },
            payload: { Round1a: { from: 0 } },
            sequence: 4
          }),
          createdAt: '4'
        }],
        nextSequence: 4
      };
    }
  };
  mpcService.sendWireMessage = async (message) => {
    sent.push(message);
    return { message: { id: `sent-${sent.length}`, ...message } };
  };

  const adapter = new MpcTssStateMachineAdapter({
    engine: {
      async startSign(input) {
        return {
          senderIndex: input.senderIndex,
          protocol: 'sign',
          outgoing: [],
          result: null
        };
      },
      async receiveMessage({ state, message }) {
        received.push(message);
        return {
          ...state,
          outgoing: [{ recipientIndex: 0, payload: { Round1b: { from: 1 } } }],
          result: { status: 'waiting' }
        };
      },
      async advance({ state }) {
        return state;
      },
      async getOutgoingMessages({ state }) {
        const outgoing = state.outgoing || [];
        state.outgoing = [];
        return outgoing;
      },
      async getResult({ state }) {
        return state.result;
      }
    },
    transport: mpcService
  });

  try {
    await adapter.startSign({
      sessionId: 'session-1',
      requestId: 'request-1',
      senderIndex: 1,
      parties: [0, 1],
      payload: { message: 'hello' }
    });

    const first = await mpcService.tickWireSession({
      sessionId: 'session-1',
      recipientIndex: 1,
      protocol: 'sign',
      adapter
    });
    assert.equal(first.messages.length, 1);
    assert.equal(first.nextSequence, 4);
    assert.deepEqual(received[0].payload, { Round1a: { from: 0 } });
    assert.deepEqual(sent[0], {
      sessionId: 'session-1',
      protocol: 'sign',
      senderIndex: 1,
      audience: { 'one-party': { recipient_index: 0 } },
      payload: { Round1b: { from: 1 } },
      sequence: 0
    });
    assert.equal((await getMpcMessage('wire-4')).seq, 4);

    const second = await mpcService.tickWireSession({
      sessionId: 'session-1',
      recipientIndex: 1,
      protocol: 'sign',
      adapter
    });
    assert.equal(second.messages.length, 0);
    assert.equal(fetchQueries[0].after, 0);
    assert.equal(fetchQueries[1].after, 4);
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
    mpcService.sendWireMessage = originalSendWireMessage;
  }
});

test('startWireSession starts keygen and sign adapters through service transport', async () => {
  const sent = [];
  const originalSendWireMessage = mpcService.sendWireMessage;
  mpcService.sendWireMessage = async (message) => {
    sent.push(message);
    return { message: { id: `sent-${sent.length}`, ...message } };
  };

  const adapter = new MpcTssStateMachineAdapter({
    engine: {
      async startKeygen(input) {
        assert.equal(input.sessionId, 'session-1');
        assert.equal(input.senderIndex, 1);
        assert.deepEqual(input.parties, [0, 1]);
        assert.equal(input.threshold, 1);
        return {
          senderIndex: input.senderIndex,
          protocol: 'keygen',
          outgoing: [{ payload: { Round1a: { keygen: true } } }]
        };
      },
      async startAuxInfo(input) {
        assert.equal(input.sessionId, 'session-1');
        assert.equal(input.senderIndex, 1);
        assert.deepEqual(input.parties, [0, 1]);
        return {
          senderIndex: input.senderIndex,
          protocol: 'aux-info',
          outgoing: [{ payload: { Round1: { aux: true } } }]
        };
      },
      async startSign(input) {
        assert.equal(input.requestId, 'sign-request-1');
        assert.deepEqual(input.payload, { digest: '0xabc' });
        return {
          senderIndex: input.senderIndex,
          protocol: 'sign',
          outgoing: [{ recipientIndex: 0, payload: { Round1a: { sign: true } } }]
        };
      },
      async getOutgoingMessages({ state }) {
        const outgoing = state.outgoing || [];
        state.outgoing = [];
        return outgoing;
      }
    },
    transport: mpcService
  });

  try {
    const keygen = await mpcService.startWireSession({
      sessionId: 'session-1',
      protocol: 'keygen',
      recipientIndex: 1,
      parties: [0, 1],
      threshold: 1,
      adapter
    });
    assert.equal(keygen.protocol, 'keygen');
    assert.equal(keygen.senderIndex, 1);
    assert.deepEqual(sent[0], {
      sessionId: 'session-1',
      protocol: 'keygen',
      senderIndex: 1,
      audience: 'all-parties',
      payload: { Round1a: { keygen: true } },
      sequence: 0
    });

    const auxInfo = await mpcService.startWireSession({
      sessionId: 'session-1',
      protocol: 'aux-info',
      recipientIndex: 1,
      parties: [0, 1],
      adapter
    });
    assert.equal(auxInfo.protocol, 'aux-info');
    assert.deepEqual(sent[1], {
      sessionId: 'session-1',
      protocol: 'aux-info',
      senderIndex: 1,
      audience: 'all-parties',
      payload: { Round1: { aux: true } },
      sequence: 0
    });

    const sign = await mpcService.startWireSession({
      sessionId: 'session-1',
      protocol: 'sign',
      recipientIndex: 1,
      parties: [0, 1],
      requestId: 'sign-request-1',
      payload: { digest: '0xabc' },
      adapter
    });
    assert.equal(sign.protocol, 'sign');
    assert.deepEqual(sent[2], {
      sessionId: 'session-1',
      protocol: 'sign',
      senderIndex: 1,
      audience: { 'one-party': { recipient_index: 0 } },
      payload: { Round1a: { sign: true } },
      sequence: 0
    });
  } finally {
    mpcService.sendWireMessage = originalSendWireMessage;
  }
});

test('aux-info restart seeds wire cursor from current start message sequence', async () => {
  const fetchCalls = [];
  const originalSendWireMessage = mpcService.sendWireMessage;
  const originalFetchWireMessages = mpcService.fetchWireMessages;
  mpcService.sendWireMessage = async (message) => {
    return {
      message: {
        id: 'aux-current-start',
        sessionId: message.sessionId,
        from: String(message.senderIndex),
        to: '',
        type: message.protocol,
        seq: 18,
        envelope: {
          session_id: message.sessionId,
          protocol: message.protocol,
          sender_index: message.senderIndex,
          sequence: 18,
          payload: message.payload,
          request_id: message.requestId || ''
        },
        createdAt: 18
      }
    };
  };
  mpcService.fetchWireMessages = async (_sessionId, options = {}) => {
    fetchCalls.push(options);
    return { messages: [], nextSequence: Number(options.after || 0) };
  };

  const adapter = new MpcTssStateMachineAdapter({
    engine: {
      async startAuxInfo(input) {
        return {
          sessionId: input.sessionId,
          senderIndex: input.senderIndex,
          protocol: 'aux-info',
          outgoing: [{ payload: { Round1: { aux: true } } }]
        };
      },
      async advance({ state }) {
        return state;
      },
      async getOutgoingMessages({ state }) {
        const outgoing = state.outgoing || [];
        state.outgoing = [];
        return outgoing;
      },
      async getResult() {
        return null;
      }
    },
    transport: mpcService
  });

  try {
    await mpcService.startWireSession({
      sessionId: 'session-stale-aux-restart',
      protocol: 'aux-info',
      recipientIndex: 0,
      parties: [0, 1],
      requestId: 'aux-info:v2:session-stale-aux-restart:1:1',
      adapter
    });

    const runtime = mpcService.getWireRuntimeState({
      sessionId: 'session-stale-aux-restart',
      protocol: 'aux-info',
      participantIndex: 0
    });
    assert.equal(runtime.cursor, 0);

    await mpcService.tickWireSession({
      sessionId: 'session-stale-aux-restart',
      protocol: 'aux-info',
      recipientIndex: 0,
      requestId: 'aux-info:v2:session-stale-aux-restart:1:1',
      adapter
    });

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].after, 0);
  } finally {
    mpcService.sendWireMessage = originalSendWireMessage;
    mpcService.fetchWireMessages = originalFetchWireMessages;
  }
});

test('wire session pump keeps ticking until protocol state completes', async () => {
  const originalTickWireSession = mpcService.tickWireSession;
  const ticks = [];
  mpcService.tickWireSession = async (options) => {
    ticks.push(options);
    return ticks.length >= 3
      ? { messages: [], outputs: [], handledResult: { wallet: { status: 'keygen_completed' } } }
      : { messages: [{ id: `message-${ticks.length}` }], outputs: [] };
  };

  try {
    const started = mpcService._startWireSessionPump({
      sessionId: 'session-pump',
      protocol: 'keygen',
      recipientIndex: 1,
      intervalMs: 1,
      maxTicks: 5,
      maxIdleTicks: 5
    });
    assert.equal(started.started, true);

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(ticks.length, 3);
    assert.equal(ticks[0].sessionId, 'session-pump');
    assert.equal(ticks[0].protocol, 'keygen');
    assert.equal(ticks[0].recipientIndex, 1);
  } finally {
    mpcService.tickWireSession = originalTickWireSession;
    for (const pump of mpcService._wireSessionPumps.values()) {
      pump.stop?.();
    }
    mpcService._wireSessionPumps.clear();
  }
});

test('tickWireSession persists completed cggmp24 wire keygen result without marking wallet signable', async () => {
  await saveMpcSession({
    id: 'session-1',
    type: 'keygen',
    name: 'mpc10',
    walletId: 'mpc-wallet-1',
    status: 'running',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-1',
    name: 'mpc10',
    type: 'mpc',
    status: 'keygen_running',
    keygenSessionId: 'session-1',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    createdAt: 1,
    updatedAt: 1
  });

  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async () => ({ messages: [], nextSequence: 0 })
  };

  const adapter = {
    async getResult() {
      return {
        status: 'completed',
        keyShare: { shared_public_key: '03abcdef', i: 1 },
        share: { shared_public_key: '03abcdef', i: 1 },
        address: '0x2222222222222222222222222222222222222222',
        walletAddress: '0x2222222222222222222222222222222222222222',
        uncompressedPublicKey: `04${'22'.repeat(64)}`,
        curve: 'secp256k1',
        threshold: 1
      };
    },
    async receiveMessage() {},
    async advance() {
      return { messages: [] };
    }
  };

  try {
    const result = await mpcService.tickWireSession({
      sessionId: 'session-1',
      protocol: 'keygen',
      participantId: '0x2222222222222222222222222222222222222222',
      recipientIndex: 1,
      adapter
    });

    assert.equal(result.result.status, 'completed');
    assert.equal(result.handledResult.wallet.status, 'keygen_completed');
    const share = await getMpcKeyShare('mpc-wallet-1:0x2222222222222222222222222222222222222222:1');
    assert.deepEqual(share.share, { shared_public_key: '03abcdef', i: 1 });
    assert.equal(share.publicKey, '03abcdef');
    assert.equal(share.address, '0x2222222222222222222222222222222222222222');
    assert.equal(share.uncompressedPublicKey, `04${'22'.repeat(64)}`);
    assert.equal(share.engine, 'cggmp24');
    assert.equal(share.signingStatus, 'unavailable');

    const session = await getMpcSession('session-1');
    assert.equal(session.status, 'keygen_completed');
    assert.equal(session.result.publicKey, '03abcdef');
    assert.equal(session.result.address, '0x2222222222222222222222222222222222222222');
    assert.equal(session.result.signingUnavailableReason, 'MPC_TSS_ENGINE_NOT_CONFIGURED');

    const wallet = await getMpcWallet('mpc-wallet-1');
    assert.equal(wallet.status, 'keygen_completed');
    assert.equal(wallet.publicKey, '03abcdef');
    assert.equal(wallet.address, '0x2222222222222222222222222222222222222222');
    assert.equal(wallet.signingStatus, 'unavailable');
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
  }
});

test('tickWireSession starts aux-info wire session after cggmp24 keygen completes', async () => {
  await saveMpcSession({
    id: 'session-auto-aux',
    type: 'keygen',
    name: 'mpc-auto',
    walletId: 'mpc-wallet-auto-aux',
    status: 'running',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-auto-aux',
    name: 'mpc-auto',
    type: 'mpc',
    status: 'keygen_running',
    keygenSessionId: 'session-auto-aux',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    createdAt: 1,
    updatedAt: 1
  });

  const sent = [];
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  const originalSendWireMessage = mpcService.sendWireMessage;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async () => ({ messages: [], nextSequence: 0 })
  };
  mpcService.sendWireMessage = async (message) => {
    sent.push(message);
    return { message: { id: `auto-aux-${sent.length}`, ...message } };
  };
  setMpcTssEngineForTests({
    async startAuxInfo(input) {
      assert.equal(input.sessionId, 'session-auto-aux');
      assert.equal(input.senderIndex, 1);
      assert.deepEqual(input.parties, [0, 1]);
      return {
        sessionId: input.sessionId,
        senderIndex: input.senderIndex,
        protocol: 'aux-info',
        outgoing: [{ audience: 'all-parties', payload: { Round1: { aux: true } } }]
      };
    },
    async getOutgoingMessages({ state }) {
      const outgoing = state.outgoing || [];
      state.outgoing = [];
      return outgoing;
    }
  });

  const keygenAdapter = {
    async getResult() {
      return {
        status: 'completed',
        keyShare: { shared_public_key: '03abcdef', i: 1 },
        share: { shared_public_key: '03abcdef', i: 1 },
        address: '0x2222222222222222222222222222222222222222',
        walletAddress: '0x2222222222222222222222222222222222222222',
        curve: 'secp256k1',
        threshold: 1
      };
    },
    async receiveMessage() {},
    async advance() {
      return { messages: [] };
    }
  };

  try {
    const result = await mpcService.tickWireSession({
      sessionId: 'session-auto-aux',
      protocol: 'keygen',
      participantId: '0x2222222222222222222222222222222222222222',
      recipientIndex: 1,
      adapter: keygenAdapter
    });

    assert.equal(result.handledResult.wallet.status, 'keygen_completed');
    assert.ok(result.handledResult.auxInfo);
    assert.deepEqual(sent[0], {
      sessionId: 'session-auto-aux',
      protocol: 'aux-info',
      senderIndex: 1,
      audience: 'all-parties',
      payload: { Round1: { aux: true } },
      sequence: 0,
      requestId: 'aux-info:v3:session-auto-aux:1:1:1'
    });
    const session = await getMpcSession('session-auto-aux');
    assert.equal(session.auxInfoStatus, 'running');
    const wallet = await getMpcWallet('mpc-wallet-auto-aux');
    assert.equal(wallet.auxInfoStatus, 'running');
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
    mpcService.sendWireMessage = originalSendWireMessage;
    resetMpcTssEngineForTests();
  }
});

test('tickWireSession persists completed cggmp24 aux-info result and marks wallet signable', async () => {
  await saveMpcSession({
    id: 'session-aux-1',
    type: 'keygen',
    name: 'mpc10',
    walletId: 'mpc-wallet-aux-1',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    result: {
      status: 'keygen_completed',
      publicKey: '03abcdef',
      address: '0x3333333333333333333333333333333333333333',
      signingStatus: 'unavailable',
      signingUnavailableReason: 'MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED'
    },
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-aux-1',
    name: 'mpc10',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-aux-1',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'mpc-wallet-aux-1:0x2222222222222222222222222222222222222222:1',
    walletId: 'mpc-wallet-aux-1',
    sessionId: 'session-aux-1',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    publicKey: '03abcdef',
    address: '0x3333333333333333333333333333333333333333',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    engine: 'cggmp24',
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED',
    createdAt: 1,
    updatedAt: 1
  });

  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async () => ({ messages: [], nextSequence: 0 })
  };
  setMpcTssEngineForTests({
    isLoaded: () => true,
    combineKeyShare(coreKeyShare, auxInfo) {
      return {
        status: 'completed',
        curve: 'secp256k1',
        keyShare: {
          core: coreKeyShare,
          aux: auxInfo
        },
        compressedPublicKeyHex: '03abcdef',
        uncompressedPublicKeyHex: `04${'44'.repeat(64)}`,
        ethereumAddress: '0x4444444444444444444444444444444444444444'
      };
    }
  });

  const adapter = {
    async getResult() {
      return {
        status: 'completed',
        auxInfo: { paillier: 'aux-1', rid: 'rid-1' },
        curve: 'secp256k1'
      };
    },
    async receiveMessage() {},
    async advance() {
      return { messages: [] };
    }
  };

  try {
    const result = await mpcService.tickWireSession({
      sessionId: 'session-aux-1',
      protocol: 'aux-info',
      participantId: '0x2222222222222222222222222222222222222222',
      recipientIndex: 1,
      adapter
    });

    assert.equal(result.result.status, 'completed');
    assert.equal(result.handledResult.wallet.status, 'active');
    const share = await getMpcKeyShare('mpc-wallet-aux-1:0x2222222222222222222222222222222222222222:1');
    assert.deepEqual(share.auxInfo, { paillier: 'aux-1', rid: 'rid-1' });
    assert.equal(share.auxInfoStatus, 'completed');
    assert.equal(share.completeKeyShareStatus, 'completed');
    assert.deepEqual(share.completeKeyShare, {
      core: { shared_public_key: '03abcdef', i: 1 },
      aux: { paillier: 'aux-1', rid: 'rid-1' }
    });
    assert.equal(share.signingStatus, 'available');
    assert.equal(share.signingUnavailableReason, '');

    const session = await getMpcSession('session-aux-1');
    assert.equal(session.status, 'active');
    assert.equal(session.auxInfoStatus, 'completed');
    assert.equal(session.result.auxInfoStatus, 'completed');
    assert.equal(session.result.completeKeyShareStatus, 'completed');
    assert.equal(session.result.signingStatus, 'available');
    assert.equal(session.result.signingUnavailableReason, '');

    const wallet = await getMpcWallet('mpc-wallet-aux-1');
    assert.equal(wallet.status, 'active');
    assert.equal(wallet.address, '0x4444444444444444444444444444444444444444');
    assert.equal(wallet.publicKey, '03abcdef');
    assert.equal(wallet.uncompressedPublicKey, `04${'44'.repeat(64)}`);
    assert.equal(wallet.auxInfoStatus, 'completed');
    assert.equal(wallet.completeKeyShareStatus, 'completed');
    assert.equal(wallet.signingStatus, 'available');
    assert.equal(wallet.signingUnavailableReason, '');
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
    resetMpcTssEngineForTests();
  }
});

test('dev trusted aux-info fallback completes key share after cggmp24 aux proof failure', async () => {
  await saveMpcSession({
    id: 'session-aux-fallback',
    type: 'keygen',
    walletId: 'mpc-wallet-aux-fallback',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-aux-fallback',
    name: 'mpc10',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-aux-fallback',
    threshold: 2,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'mpc-wallet-aux-fallback:0x2222222222222222222222222222222222222222:1',
    walletId: 'mpc-wallet-aux-fallback',
    sessionId: 'session-aux-fallback',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    publicKey: '03abcdef',
    address: '0x3333333333333333333333333333333333333333',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    engine: 'cggmp24',
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_CGGMP24_SIGNING_STATE_MACHINE_NOT_IMPLEMENTED',
    createdAt: 1,
    updatedAt: 1
  });
  setMpcTssEngineForTests({
    isLoaded: () => true,
    getMetadata: () => ({
      securityProfile: 'dev-verification',
      productionSafe: false
    }),
    devTrustedAuxInfo(input) {
      assert.equal(input.sessionId, 'session-aux-fallback');
      assert.equal(input.partyCount, 2);
      assert.equal(input.participantIndex, 1);
      return { devTrustedAuxInfo: true, participantIndex: input.participantIndex };
    },
    combineKeyShare(coreKeyShare, auxInfo) {
      return {
        status: 'completed',
        curve: 'secp256k1',
        keyShare: { core: coreKeyShare, aux: auxInfo },
        compressedPublicKeyHex: '03abcdef',
        uncompressedPublicKeyHex: `04${'44'.repeat(64)}`,
        ethereumAddress: '0x4444444444444444444444444444444444444444'
      };
    }
  });

  try {
    const session = await getMpcSession('session-aux-fallback');
    const wallet = await getMpcWallet('mpc-wallet-aux-fallback');
    const result = await mpcService._startAuxInfoAfterWireKeygen({
      session,
      wallet,
      participantId: '0x2222222222222222222222222222222222222222',
      participantIndex: 1
    });

    assert.equal(result.wallet.status, 'active');
    assert.equal(result.wallet.signingStatus, 'available');
    const share = await getMpcKeyShare('mpc-wallet-aux-fallback:0x2222222222222222222222222222222222222222:1');
    assert.equal(share.auxInfo.devTrustedAuxInfo, true);
    assert.equal(share.completeKeyShareStatus, 'completed');
    assert.equal(share.signingStatus, 'available');

    const readiness = await mpcService.reconcileWalletSigningReadiness('mpc-wallet-aux-fallback');
    assert.equal(readiness.canSign, false);
    assert.equal(readiness.reason, 'MPC_CGGMP24_DEV_PROFILE_NOT_SIGNABLE');
    assert.equal(readiness.wallet.signingStatus, 'unavailable');
  } finally {
    resetMpcTssEngineForTests();
  }
});

test('tickWireSession persists completed cggmp24 sign result to local sign request', async () => {
  await saveMpcSession({
    id: 'session-sign-1',
    type: 'keygen',
    walletId: 'mpc-wallet-sign-1',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcSignRequest({
    id: 'sign-request-wire-1',
    walletId: 'mpc-wallet-sign-1',
    sessionId: 'session-sign-1',
    type: 'message',
    status: 'pending',
    payload: { messageHex: '0x68656c6c6f' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async () => ({ messages: [], nextSequence: 0 })
  };

  const adapter = {
    async getResult() {
      return {
        status: 'completed',
        requestId: 'sign-request-wire-1',
        signature: { r: 'r1', s: 's1' },
        signatureHex: `0x${'11'.repeat(64)}`,
        recoveryId: 0
      };
    },
    async receiveMessage() {},
    async advance() {
      return { messages: [] };
    }
  };

  try {
    const result = await mpcService.tickWireSession({
      sessionId: 'session-sign-1',
      protocol: 'sign',
      requestId: 'sign-request-wire-1',
      participantId: '0x2222222222222222222222222222222222222222',
      recipientIndex: 1,
      adapter
    });

    assert.equal(result.result.status, 'completed');
    assert.equal(result.handledResult.signRequest.status, 'completed');
    const signRequest = await getMpcSignRequest('sign-request-wire-1');
    assert.equal(signRequest.status, 'completed');
    assert.equal(signRequest.signature, `0x${'11'.repeat(64)}`);
    assert.equal(signRequest.signatureHex, `0x${'11'.repeat(64)}`);
    assert.deepEqual(signRequest.result.signature, { r: 'r1', s: 's1' });
    assert.ok(signRequest.completedAt);
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
  }
});

test('processPendingWireSignRequests starts and ticks local pending sign requests', async () => {
  await saveMpcSession({
    id: 'session-process-sign-1',
    type: 'keygen',
    walletId: 'mpc-wallet-process-sign-1',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-process-sign-1',
    name: 'mpc10',
    type: 'mpc',
    status: 'active',
    keygenSessionId: 'session-process-sign-1',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'mpc-wallet-process-sign-1:0x2222222222222222222222222222222222222222:1',
    walletId: 'mpc-wallet-process-sign-1',
    sessionId: 'session-process-sign-1',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    share: { core: 'core-share' },
    completeKeyShare: { complete: 'complete-share' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcSignRequest({
    id: 'sign-request-process-1',
    walletId: 'mpc-wallet-process-sign-1',
    sessionId: 'session-process-sign-1',
    type: 'message',
    status: 'pending',
    payload: { message: 'hello', messageHex: '0x68656c6c6f' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async () => ({ messages: [], nextSequence: 0 })
  };
  setMpcTssEngineForTests({
    async startSign(input) {
      assert.equal(input.sessionId, 'session-process-sign-1');
      assert.equal(input.requestId, 'sign-request-process-1');
      assert.equal(input.senderIndex, 1);
      assert.deepEqual(input.parties, [0, 1]);
      assert.deepEqual(input.payload, { message: 'hello', messageHex: '0x68656c6c6f' });
      assert.deepEqual(input.keyShareRef.completeKeyShare, { complete: 'complete-share' });
      return {
        sessionId: input.sessionId,
        requestId: input.requestId,
        senderIndex: input.senderIndex,
        protocol: 'sign',
        result: {
          status: 'completed',
          requestId: input.requestId,
          signatureHex: '0xmpcsig'
        }
      };
    },
    async receiveMessage({ state }) {
      return state;
    },
    async advance({ state }) {
      return state;
    },
    async getOutgoingMessages() {
      return [];
    },
    async getResult({ state }) {
      return state.result;
    }
  });

  try {
    const result = await mpcService.processPendingWireSignRequests({
      syncRemote: false,
      participantId: '0x2222222222222222222222222222222222222222'
    });

    assert.equal(result.count, 1);
    assert.equal(result.processed[0].requestId, 'sign-request-process-1');
    assert.equal(result.processed[0].status, 'completed');
    const signRequest = await getMpcSignRequest('sign-request-process-1');
    assert.equal(signRequest.status, 'completed');
    assert.equal(signRequest.signature, '0xmpcsig');
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
    resetMpcTssEngineForTests();
  }
});

test('processPendingWireSignRequests keeps an incomplete unlocked request on a request-scoped pump', async () => {
  const participants = [
    '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222'
  ];
  await saveMpcSession({
    id: 'session-process-sign-pump',
    type: 'keygen',
    walletId: 'mpc-wallet-process-sign-pump',
    status: 'active',
    threshold: 2,
    participants,
    keyVersion: 1,
    shareVersion: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-process-sign-pump',
    type: 'mpc',
    status: 'active',
    keygenSessionId: 'session-process-sign-pump',
    threshold: 2,
    participants,
    keyVersion: 1,
    shareVersion: 1
  });
  await saveMpcKeyShare({
    id: 'mpc-wallet-process-sign-pump:0x2222222222222222222222222222222222222222:1',
    walletId: 'mpc-wallet-process-sign-pump',
    sessionId: 'session-process-sign-pump',
    participantId: participants[1],
    participantIndex: 1,
    completeKeyShare: { complete: 'pump-share' },
    keyVersion: 1,
    shareVersion: 1
  });
  await saveMpcSignRequest({
    id: 'sign-request-process-pump',
    walletId: 'mpc-wallet-process-sign-pump',
    sessionId: 'session-process-sign-pump',
    status: 'pending',
    payload: { messageHex: '0x68656c6c6f' },
    keyVersion: 1,
    shareVersion: 1
  });

  const originalStartWireSession = mpcService.startWireSession;
  const originalTickWireSession = mpcService.tickWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  const started = [];
  mpcService.startWireSession = async () => ({ started: true });
  mpcService.tickWireSession = async () => ({
    messages: [],
    outputs: [],
    result: { status: 'waiting' },
    handledResult: null
  });
  mpcService._startWireSessionPump = (options) => {
    started.push(options);
    return { started: true };
  };

  try {
    const result = await mpcService.processPendingWireSignRequests({
      syncRemote: false,
      participantId: participants[1],
      password: 'unlock-password'
    });

    assert.equal(result.count, 1);
    assert.equal(result.processed[0].status, 'pending');
    assert.equal(started.length, 1);
    assert.equal(started[0].sessionId, 'session-process-sign-pump');
    assert.equal(started[0].protocol, 'sign');
    assert.equal(started[0].requestId, 'sign-request-process-pump');
    assert.equal(started[0].recipientIndex, 1);
    assert.equal(started[0].password, undefined);
  } finally {
    mpcService.startWireSession = originalStartWireSession;
    mpcService.tickWireSession = originalTickWireSession;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('a completed sign request stops its pump without submitting another completion', async (t) => {
  const sessionId = 'session-concurrent-pumps';
  const requests = ['pending-local', 'already-completed'];
  const ticks = [];
  t.mock.method(mpcService, 'tickWireSession', async ({ requestId }) => {
    ticks.push(requestId);
    return { result: { status: 'completed' } };
  });
  for (const requestId of requests) {
    await saveMpcSignRequest({ id: requestId, status: requestId === 'pending-local' ? 'pending' : 'completed' });
    const pump = mpcService._startWireSessionPump({
      sessionId, protocol: 'sign', recipientIndex: 0, requestId, intervalMs: 1
    });
    assert.equal(pump.started, true);
  }
  const deadline = Date.now() + 2000;
  while (mpcService._wireSessionPumps.size && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(mpcService._wireSessionPumps.size, 0);
  assert.deepEqual(ticks, ['pending-local']);
});

test('processPendingWireSignRequests continues bounded ticks while wire messages make progress', async () => {
  await saveMpcSession({
    id: 'session-process-sign-loop',
    type: 'keygen',
    walletId: 'mpc-wallet-process-sign-loop',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'mpc-wallet-process-sign-loop',
    name: 'mpc-loop',
    type: 'mpc',
    status: 'active',
    keygenSessionId: 'session-process-sign-loop',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'mpc-wallet-process-sign-loop:0x2222222222222222222222222222222222222222:1',
    walletId: 'mpc-wallet-process-sign-loop',
    sessionId: 'session-process-sign-loop',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    completeKeyShare: { complete: 'loop-share' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcSignRequest({
    id: 'sign-request-process-loop',
    walletId: 'mpc-wallet-process-sign-loop',
    sessionId: 'session-process-sign-loop',
    type: 'message',
    status: 'pending',
    payload: { messageHex: '0x68656c6c6f' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalCoordinator = mpcService._coordinator;
  const fetchQueries = [];
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator = {
    setEndpoint() {},
    fetchMessages: async (_sessionId, query) => {
      fetchQueries.push(query);
      if (Number(query.after || 0) > 0) {
        return { messages: [], nextSequence: query.after };
      }
      return {
        messages: [{
          id: 'wire-loop-1',
          sessionId: 'session-process-sign-loop',
          sender: '0',
          receiver: '1',
          round: 1,
          type: 'sign',
          seq: 1,
          envelope: createMpcWireMessage({
            sessionId: 'session-process-sign-loop',
            protocol: 'sign',
            requestId: 'sign-request-process-loop',
            senderIndex: 0,
            audience: { 'one-party': { recipient_index: 1 } },
            payload: { Round1: { from: 0 } },
            sequence: 1
          }),
          createdAt: '1'
        }],
        nextSequence: 1
      };
    }
  };
  let getResultCalls = 0;
  setMpcTssEngineForTests({
    async startSign(input) {
      return {
        sessionId: input.sessionId,
        requestId: input.requestId,
        senderIndex: input.senderIndex,
        protocol: 'sign',
        result: { status: 'waiting' }
      };
    },
    async receiveMessage({ state }) {
      return { ...state, received: true };
    },
    async advance({ state }) {
      return state;
    },
    async getOutgoingMessages() {
      return [];
    },
    async getResult({ state }) {
      getResultCalls += 1;
      if (state.received && getResultCalls > 1) {
        return {
          status: 'completed',
          requestId: 'sign-request-process-loop',
          signatureHex: '0xloopsig'
        };
      }
      return { status: 'waiting' };
    }
  });

  try {
    const result = await mpcService.processPendingWireSignRequests({
      syncRemote: false,
      participantId: '0x2222222222222222222222222222222222222222',
      maxTicks: 5
    });

    assert.equal(fetchQueries.length, 2);
    assert.equal(result.processed[0].tickCount, 2);
    assert.equal(result.processed[0].status, 'completed');
    const signRequest = await getMpcSignRequest('sign-request-process-loop');
    assert.equal(signRequest.status, 'completed');
    assert.equal(signRequest.signature, '0xloopsig');
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator = originalCoordinator;
    resetMpcTssEngineForTests();
  }
});

test('stream wire message event ticks matching cggmp24 protocol session', async () => {
  await saveMpcSignRequest({ id: 'sign-42', sessionId: 'session-stream-sign', status: 'pending' });
  const originalTickWireSession = mpcService.tickWireSession;
  const ticks = [];
  mpcService.tickWireSession = async (options) => {
    ticks.push(options);
    return { result: null };
  };

  try {
    await mpcService._handleStreamEvent('session-stream-sign', {
      id: 'event-stream-sign-1',
      type: 'message',
      data: {
        type: 'message',
        data: {
          id: 'wire-stream-sign-1',
          sessionId: 'session-stream-sign',
          from: '0',
          to: '1',
          type: 'sign',
          envelope: {
            protocol_version: 1,
            engine: 'cggmp24',
            session_id: 'session-stream-sign',
            protocol: 'sign',
            request_id: 'sign-42',
            sender_index: 0,
            audience: 'all-parties',
            sequence: 1,
            payload: { Round1: { aux: true } }
          },
          createdAt: 1
        },
        timestamp: 2
      }
    });

    const stored = await getMpcMessage('wire-stream-sign-1');
    assert.equal(stored.type, 'sign');
    assert.equal(ticks.length, 1);
    assert.deepEqual(ticks[0], {
      sessionId: 'session-stream-sign',
      protocol: 'sign',
      requestId: 'sign-42',
      signRequestId: 'sign-42',
      limit: 50
    });
  } finally {
    mpcService.tickWireSession = originalTickWireSession;
  }
});

test('service wire sessions can drive two cggmp24 keygen participants through the message log', async () => {
  class FakeKeygenSession {
    constructor(sessionId, senderIndex, partyCount, threshold) {
      this.sessionId = sessionId;
      this.senderIndex = senderIndex;
      this.partyCount = partyCount;
      this.threshold = threshold;
      this.inbox = [];
      this.completed = false;
      this.outgoing = [{
        audience: 'all-parties',
        payload: { Round1: { from: senderIndex } }
      }];
      this.result = null;
    }

    advanceJson() {
      if (!this.completed && this.inbox.length > 0) {
        const last = this.inbox[this.inbox.length - 1];
        this.outgoing.push({
          audience: { 'one-party': { recipient_index: last.sender_index } },
          payload: { Round2Uni: { from: this.senderIndex, to: last.sender_index } }
        });
        this.completed = true;
        this.result = {
          shared_public_key: '03shared',
          participant_index: this.senderIndex,
          party_count: this.partyCount,
          threshold: this.threshold
        };
      }
      return JSON.stringify({
        status: this.completed ? 'completed' : 'waiting',
        outgoing: this.outgoing,
        result: this.result,
        error: null
      });
    }

    receiveWireMessageJson(json) {
      const message = JSON.parse(json);
      if (!this.completed) {
        this.inbox.push(message);
      }
      return JSON.stringify({
        status: this.completed ? 'completed' : 'running',
        outgoing: this.outgoing,
        result: this.result,
        error: null
      });
    }

    drainOutgoingJson() {
      const outgoing = this.outgoing;
      this.outgoing = [];
      return JSON.stringify(outgoing);
    }

    resultJson() {
      return JSON.stringify(this.result);
    }
  }

  function makeEngine() {
    return new Cggmp24WasmEngine({
      wasm: {
        Cggmp24ThresholdKeygenSession: FakeKeygenSession,
        Cggmp24AuxInfoSession: class {},
        Cggmp24SigningSession: class {},
        cggmp24EngineMetadataJson: () => JSON.stringify({ engine: 'cggmp24' }),
        normalizeWireMessageJson: (json) => json,
        normalizeSigningPayloadJson: (json) => json,
        normalizeThresholdKeygenPayloadJson: (json) => json,
        normalizeAuxInfoPayloadJson: (json) => json,
        coreKeySharePublicMaterialJson: () => JSON.stringify({
          curve: 'secp256k1',
          compressedPublicKeyHex: '03shared',
          uncompressedPublicKeyHex: `04${'33'.repeat(64)}`,
          ethereumAddress: '0x3333333333333333333333333333333333333333',
        }),
        combineKeyShareJson: () => JSON.stringify({ status: 'completed' }),
      },
    });
  }

  let sequence = 0;
  const log = [];
  const originalSendWireMessage = mpcService.sendWireMessage;
  const originalFetchWireMessages = mpcService.fetchWireMessages;
  mpcService.sendWireMessage = async (input) => {
    sequence += 1;
    const envelope = createMpcWireMessage({ ...input, sequence });
    const receiver = envelope.audience === 'all-parties'
      ? ''
      : String(envelope.audience['one-party'].recipient_index);
    const message = {
      id: `wire-${sequence}`,
      sessionId: envelope.session_id,
      sender: String(envelope.sender_index),
      receiver,
      round: sequence,
      type: envelope.protocol,
      seq: sequence,
      envelope,
      createdAt: String(sequence)
    };
    log.push(message);
    return { message, response: message };
  };
  mpcService.fetchWireMessages = async (sessionId, { after = 0, recipientIndex, limit = 50 } = {}) => {
    const recipient = String(recipientIndex);
    const messages = log
      .filter((message) => {
        if (message.sessionId !== sessionId) return false;
        if (message.seq <= Number(after || 0)) return false;
        if (message.receiver) return message.receiver === recipient;
        return message.sender !== recipient;
      })
      .slice(0, Number(limit || 50));
    const last = messages[messages.length - 1];
    return {
      messages,
      nextSequence: last?.seq ?? Number(after || 0)
    };
  };

  const party0 = new MpcTssStateMachineAdapter({
    engine: makeEngine(),
    transport: mpcService
  });
  const party1 = new MpcTssStateMachineAdapter({
    engine: makeEngine(),
    transport: mpcService
  });

  try {
    await mpcService.startWireSession({
      sessionId: 'session-keygen',
      protocol: 'keygen',
      recipientIndex: 0,
      parties: [0, 1],
      threshold: 2,
      adapter: party0
    });
    await mpcService.startWireSession({
      sessionId: 'session-keygen',
      protocol: 'keygen',
      recipientIndex: 1,
      parties: [0, 1],
      threshold: 2,
      adapter: party1
    });

    let result0 = null;
    let result1 = null;
    for (let i = 0; i < 8; i += 1) {
      result0 = (await mpcService.tickWireSession({
        sessionId: 'session-keygen',
        recipientIndex: 0,
        protocol: 'keygen',
        adapter: party0,
        limit: 1
      })).result;
      result1 = (await mpcService.tickWireSession({
        sessionId: 'session-keygen',
        recipientIndex: 1,
        protocol: 'keygen',
        adapter: party1,
        limit: 1
      })).result;
      if (result0?.status === 'completed' && result1?.status === 'completed') {
        break;
      }
    }

    assert.equal(result0?.status, 'completed');
    assert.equal(result1?.status, 'completed');
    assert.equal(result0.keyShare.shared_public_key, '03shared');
    assert.equal(result1.keyShare.shared_public_key, '03shared');
    assert.equal(result0.address, '0x3333333333333333333333333333333333333333');
    assert.equal(result1.address, '0x3333333333333333333333333333333333333333');
    assert.equal(result0.keyShare.participant_index, 0);
    assert.equal(result1.keyShare.participant_index, 1);
    assert.ok(log.some((message) => message.receiver === '0'));
    assert.ok(log.some((message) => message.receiver === '1'));
  } finally {
    mpcService.sendWireMessage = originalSendWireMessage;
    mpcService.fetchWireMessages = originalFetchWireMessages;
  }
});

test('concurrent event subscriptions open one connection and stopping cancels reconnect callbacks', async () => {
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalOpen = mpcService._coordinator.openSessionStream;
  let release;
  let count = 0;
  let options;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator.openSessionStream = async (_id, input) => {
    count++;
    options = input;
    await new Promise(resolve => { release = resolve; });
    return { close() {} };
  };
  try {
    const first = mpcService.startEventStream('concurrent-stream');
    const second = mpcService.startEventStream('concurrent-stream');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count, 1);
    release();
    await Promise.all([first, second]);
    assert.equal(mpcService._streams.has('concurrent-stream'), true);
    await mpcService.stopEventStream('concurrent-stream');
    assert.equal(options.signal.aborted, true);
    options.onError(new Error('late close error'));
    assert.equal(mpcService._streamReconnectTimers.has('concurrent-stream'), false);
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator.openSessionStream = originalOpen;
    await mpcService.stopEventStream('concurrent-stream');
  }
});

test('locking aborts an opening subscription and a late response cannot restore the stream', async () => {
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalOpen = mpcService._coordinator.openSessionStream;
  let release;
  let closed = false;
  let signal;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator.openSessionStream = async (_id, input) => {
    signal = input.signal;
    await new Promise(resolve => { release = resolve; });
    return { close() { closed = true; } };
  };
  try {
    const opening = mpcService.startEventStream('lock-opening');
    await new Promise(resolve => setImmediate(resolve));
    await mpcService.onLocked();
    assert.equal(signal.aborted, true);
    release();
    const result = await opening;
    assert.equal(result.stopped, true);
    assert.equal(closed, true);
    assert.equal(mpcService._streams.has('lock-opening'), false);
    assert.equal(mpcService._streamStarts.size, 0);
  } finally {
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator.openSessionStream = originalOpen;
  }
});

test('a subscription that closes before opening resolves is not registered as running', async () => {
  const originalEnsure = mpcService._ensureCoordinatorToken;
  const originalOpen = mpcService._coordinator.openSessionStream;
  const wasUnlocked = mpcService._isUnlocked;
  mpcService._isUnlocked = true;
  let closed = false;
  mpcService._ensureCoordinatorToken = async () => ({ token: 'token' });
  mpcService._coordinator.openSessionStream = async (_id, options) => {
    options.onClose();
    return { close() { closed = true; } };
  };
  try {
    const result = await mpcService.startEventStream('closed-before-open');
    assert.equal(result.stopped, true);
    assert.equal(closed, true);
    assert.equal(mpcService._streams.has('closed-before-open'), false);
    assert.equal(mpcService._streamControllers.has('closed-before-open'), false);
    assert.equal(mpcService._streamStarts.has('closed-before-open'), false);
    assert.equal(mpcService._streamReconnectTimers.has('closed-before-open'), true);
  } finally {
    await mpcService.stopEventStream('closed-before-open');
    mpcService._isUnlocked = wasUnlocked;
    mpcService._ensureCoordinatorToken = originalEnsure;
    mpcService._coordinator.openSessionStream = originalOpen;
  }
});

test('first 2-of-3 joiner starts signing when the other member sends its first round', async t => {
  const sessionId = 'threshold-session';
  const walletId = 'threshold-wallet';
  const requestId = 'threshold-request';
  const participants = ['0x1111', '0x2222', '0x3333'];
  const membership = { threshold: 2, participants, shareVersion: 1, keyVersion: 1 };
  await saveMpcSession({ ...membership, id: sessionId, walletId, type: 'keygen', status: 'active' });
  await saveMpcWallet({ ...membership, id: walletId, keygenSessionId: sessionId, status: 'active' });
  await saveMpcKeyShare({
    id: 'threshold-share', walletId, sessionId, participantId: participants[0], participantIndex: 0,
    completeKeyShare: { complete: 'fixture' }, keyVersion: 1, shareVersion: 1
  });
  const request = { id: requestId, sessionId, walletId, status: 'pending', payload: { messageHex: '0x01' } };
  await saveMpcSignRequest(request);
  mpcService._deviceKeys = {};
  t.mock.method(mpcService, '_resolveLocalParticipantId', async () => participants[0]);
  t.mock.method(mpcService, '_ensureCoordinatorToken', async () => {});
  t.mock.method(mpcService, '_createCoordinatorActionSignature', async () => ({}));
  let approvals = [participants[0]];
  const join = t.mock.method(mpcService._coordinator, 'joinSignRequest', async () => ({ approvals }));
  const start = t.mock.method(mpcService, 'startWireSession', async () => ({}));
  const tick = t.mock.method(mpcService, 'tickWireSession', async () => ({ messages: [], outputs: [] }));
  const pump = t.mock.method(mpcService, '_startWireSessionPump', () => {});
  const message = { envelope: {
    engine: 'cggmp24', session_id: sessionId, request_id: requestId, protocol: 'sign', sender_index: 2
  } };
  await mpcService.processPendingWireSignRequests({ requestId, syncRemote: false });
  assert.equal(join.mock.callCount(), 1);
  assert.equal(start.mock.callCount(), 0);
  // A message alone cannot replace a missing approval.
  await mpcService._tickWireSessionForStreamMessage(sessionId, message);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(tick.mock.callCount(), 0);
  assert.equal(pump.mock.callCount(), 0);
  approvals = [participants[0], participants[2]];
  await mpcService._tickWireSessionForStreamMessage(sessionId, message);
  assert.equal(start.mock.callCount(), 1);
  assert.deepEqual(start.mock.calls[0].arguments[0].parties, [0, 2]);
  assert.equal(tick.mock.callCount(), 1);
  assert.equal(pump.mock.callCount(), 1);
  await saveMpcSignRequest({ ...request, status: 'completed' });
  await mpcService._tickWireSessionForStreamMessage(sessionId, message);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(tick.mock.callCount(), 1);
});

test('locking the wallet discards any outstanding partial signing roster', async t => {
  const participants = ['0x1111', '0x2222', '0x3333'];
  const request = { id: 'waiting-before-lock' };
  mpcService._deviceKeys = {};
  t.mock.method(mpcService, '_ensureCoordinatorToken', async () => {});
  t.mock.method(mpcService, '_createCoordinatorActionSignature', async () => ({}));
  t.mock.method(mpcService._coordinator, 'joinSignRequest', async () => ({ approvals: [participants[0]] }));
  const wallet = { participants, threshold: 2 };
  assert.equal(await mpcService.resolveSigningParties(wallet, request, 0), null);
  assert.equal(mpcService._waitingForSigningParties.has(request.id), true);
  await mpcService.onLocked();
  assert.equal(mpcService._waitingForSigningParties.has(request.id), false);
});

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
const { MpcAuxInfoOffscreenClient } = await import('../js/background/mpc-cggmp24-aux-offscreen-client.js');
const {
  getMpcAuditLogs,
  getMpcKeyShare,
  getMpcSession,
  getMpcWallet,
  setMpcAuditLogs,
  saveMpcKeyShare,
  saveMpcMessage,
  saveMpcSession,
  saveMpcWallet
} = await import('../js/storage/index.js');

test.beforeEach(async () => {
  await chrome.storage.local.clear();
  await setMpcAuditLogs([]);
  mpcService._deviceKeys = null;
  mpcService._streamEventChains.clear();
  mpcService._wireSessionCursors.clear();
  mpcService._wireSessionAdapters.clear();
  for (const pump of mpcService._wireSessionPumps.values()) {
    pump.stop?.();
  }
  mpcService._wireSessionPumps.clear();
});

test('_buildAuxInfoRequestId returns v3 with generation; missing generation defaults to 1', () => {
  const id = mpcService._buildAuxInfoRequestId({
    session: { id: 'sid-1', keyVersion: 1, shareVersion: 1 },
    wallet: { keyVersion: 1, shareVersion: 1 }
  });
  assert.equal(id, 'aux-info:v3:sid-1:1:1:1');

  const idWithGeneration = mpcService._buildAuxInfoRequestId({
    session: { id: 'sid-1', keyVersion: 1, shareVersion: 1, auxInfoGeneration: 2 },
    wallet: { keyVersion: 1, shareVersion: 1 }
  });
  assert.equal(idWithGeneration, 'aux-info:v3:sid-1:1:1:2');
});

test('aux-info pump converges to failed on wall-clock deadline with MPC_AUX_INFO_DEADLINE_EXCEEDED', async () => {
  await saveMpcSession({
    id: 'session-deadline',
    type: 'keygen',
    walletId: 'wallet-deadline',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: 1,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-deadline',
    name: 'deadline',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-deadline',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'running',
    auxInfoStartedAt: 1,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-deadline:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-deadline',
    sessionId: 'session-deadline',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    createdAt: 1,
    updatedAt: 1
  });

  // Wire state at the original generation should be deleted by the deadline
  // failure path.
  await chrome.storage.local.set({
    mpc_wire_states: {
      'session-deadline:1:aux-info:aux-info:v3:session-deadline:1:1:1': {
        id: 'session-deadline:1:aux-info:aux-info:v3:session-deadline:1:1:1',
        sessionId: 'session-deadline',
        protocol: 'aux-info',
        participantIndex: 1,
        requestId: 'aux-info:v3:session-deadline:1:1:1',
        snapshot: { persistable: false, counter: 1 },
        updatedAt: 1
      }
    }
  });

  // Use an aux-info engine stub so `_completeKeyShareFromDevTrustedAuxInfo`
  // never runs (it is permanently gated for production builds).
  const originalTickWireSession = mpcService.tickWireSession;
  mpcService.tickWireSession = async () => ({
    messages: [],
    outputs: [],
    handledResult: null
  });

  try {
    const started = mpcService._startWireSessionPump({
      sessionId: 'session-deadline',
      protocol: 'aux-info',
      recipientIndex: 1,
      intervalMs: 1,
      maxTicks: 100000,
      maxIdleTicks: 100000,
      deadlineMs: 10,
      auxInfoGeneration: 1,
      requestId: 'aux-info:v3:session-deadline:1:1:1'
    });
    assert.equal(started.started, true);

    await new Promise((resolve) => setTimeout(resolve, 80));

    const session = await getMpcSession('session-deadline');
    const wallet = await getMpcWallet('wallet-deadline');
    assert.equal(session.auxInfoStatus, 'failed');
    assert.equal(session.signingUnavailableReason, 'MPC_AUX_INFO_DEADLINE_EXCEEDED');
    assert.equal(wallet.auxInfoStatus, 'failed');
    assert.equal(wallet.signingUnavailableReason, 'MPC_AUX_INFO_DEADLINE_EXCEEDED');
    assert.ok(session.auxInfoFailedAt);

    const share = await getMpcKeyShare('wallet-deadline:0x2222222222222222222222222222222222222222:1');
    assert.equal(share.auxInfoStatus, 'failed');
    assert.equal(share.signingUnavailableReason, 'MPC_AUX_INFO_DEADLINE_EXCEEDED');

    // Stored MPC_WIRE_STATES for this attempt should be cleared by the failure path.
    const wireStates = await chrome.storage.local.get('mpc_wire_states');
    assert.equal(Object.keys(wireStates.mpc_wire_states || {}).length, 0);

    const audit = await getMpcAuditLogs();
    const timeout = audit.find((entry) => entry.action === 'wire-aux-info-timeout');
    assert.ok(timeout, 'wire-aux-info-timeout audit should be appended');
    assert.equal(timeout.message, 'MPC_AUX_INFO_DEADLINE_EXCEEDED');
  } finally {
    mpcService.tickWireSession = originalTickWireSession;
    for (const pump of mpcService._wireSessionPumps.values()) {
      pump.stop?.();
    }
    mpcService._wireSessionPumps.clear();
  }
});

test('aux-info pump exhaust budget and idle ticks are routed to failed', async () => {
  await saveMpcSession({
    id: 'session-budget',
    type: 'keygen',
    walletId: 'wallet-budget',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: Date.now(),
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-budget',
    name: 'budget',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-budget',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'running',
    auxInfoStartedAt: Date.now(),
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalTickWireSession = mpcService.tickWireSession;
  mpcService.tickWireSession = async () => ({
    messages: [],
    outputs: [],
    handledResult: null
  });

  try {
    const started = mpcService._startWireSessionPump({
      sessionId: 'session-budget',
      protocol: 'aux-info',
      recipientIndex: 0,
      intervalMs: 1,
      maxTicks: 3,
      maxIdleTicks: 100000,
      deadlineMs: 60_000_000,
      auxInfoGeneration: 1
    });
    assert.equal(started.started, true);

    await new Promise((resolve) => setTimeout(resolve, 60));

    const session = await getMpcSession('session-budget');
    const wallet = await getMpcWallet('wallet-budget');
    assert.equal(session.auxInfoStatus, 'failed');
    assert.equal(session.signingUnavailableReason, 'MPC_AUX_INFO_PUMP_BUDGET_EXCEEDED');
    assert.equal(wallet.auxInfoStatus, 'failed');
    assert.equal(wallet.signingUnavailableReason, 'MPC_AUX_INFO_PUMP_BUDGET_EXCEEDED');
  } finally {
    mpcService.tickWireSession = originalTickWireSession;
    for (const pump of mpcService._wireSessionPumps.values()) {
      pump.stop?.();
    }
    mpcService._wireSessionPumps.clear();
  }
});

test('MPC wire pump continues polling while participants are idle when no expiry is configured', async () => {
  const originalTickWireSession = mpcService.tickWireSession;
  let tickCount = 0;
  mpcService.tickWireSession = async () => {
    tickCount += 1;
    return { messages: [], outputs: [], handledResult: null };
  };
  try {
    const started = mpcService._startWireSessionPump({
      sessionId: 'session-unbounded-wait',
      protocol: 'sign',
      recipientIndex: 0,
      intervalMs: 1
    });
    assert.equal(started.started, true);
    const deadline = Date.now() + 2000;
    while (tickCount <= 12 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(tickCount > 12, `expected the idle pump to continue, observed ${tickCount} ticks`);
  } finally {
    mpcService.tickWireSession = originalTickWireSession;
    const pumpKey = mpcService._buildWireSessionKey({
      sessionId: 'session-unbounded-wait',
      recipientIndex: 0,
      protocol: 'sign'
    });
    mpcService._wireSessionPumps.get(pumpKey)?.stop?.();
    mpcService._wireSessionPumps.delete(pumpKey);
  }
});

test('_maybeContinueAuxInfoForWallet retries with bumped generation on failed', async () => {
  await saveMpcSession({
    id: 'session-retry',
    type: 'keygen',
    walletId: 'wallet-retry',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    auxInfoFailedAt: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-retry',
    name: 'retry',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-retry',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    auxInfoFailedAt: 1,
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_AUX_INFO_DEADLINE_EXCEEDED',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-retry:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-retry',
    sessionId: 'session-retry',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    createdAt: 1,
    updatedAt: 1
  });

  // Track what generation the next attempt will use, and short-circuit the
  // WASM session start so we don't depend on the bundled CGGMP24 engine.
  const originalStart = mpcService.startWireSession;
  mpcService.startWireSession = async (input) => {
    mpcService._observedRequestId = input.requestId;
    return {
      protocol: 'aux-info',
      sessionId: input.sessionId,
      senderIndex: input.recipientIndex,
      outgoing: []
    };
  };
  // Avoid pumping the WASM loop — we just want to verify the retry entry
  // point bumps the generation and restarts.
  const originalStartPump = mpcService._startWireSessionPump;
  mpcService._startWireSessionPump = () => ({ started: true });

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-retry'),
      wallet: await getMpcWallet('wallet-retry'),
      participantId: '0x2222222222222222222222222222222222222222'
    });

    // `_startAuxInfoAfterWireKeygen` returns `{ session, wallet, started, pending }`
    // where `started` is the `startWireSession` return value; the stubbed pump
    // was a sibling of that and returns its own `{ started }` shape, which the
    // retry path forwards through.
    assert.ok(result?.started, 'retry should call _startAuxInfoAfterWireKeygen');
    assert.equal(mpcService._observedRequestId, 'aux-info:v3:session-retry:1:1:2');

    const session = await getMpcSession('session-retry');
    const wallet = await getMpcWallet('wallet-retry');
    assert.equal(session.auxInfoGeneration, 2);
    assert.equal(session.auxInfoStatus, 'running');
    assert.ok(session.auxInfoStartedAt);
    assert.equal(wallet.auxInfoGeneration, 2);
    assert.equal(wallet.auxInfoStatus, 'running');
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
    delete mpcService._observedRequestId;
  }
});

test('_maybeContinueAuxInfoForWallet stays failed and emits retry-exhausted at MAX generations', async () => {
  await saveMpcSession({
    id: 'session-exhaust',
    type: 'keygen',
    walletId: 'wallet-exhaust',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    auxInfoFailedAt: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-exhaust',
    name: 'exhaust',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-exhaust',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    auxInfoFailedAt: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-exhaust:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-exhaust',
    sessionId: 'session-exhaust',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  mpcService.startWireSession = async () => {
    throw new Error('MPC_AUX_INFO_START_FAILED');
  };

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-exhaust'),
      wallet: await getMpcWallet('wallet-exhaust'),
      participantId: '0x2222222222222222222222222222222222222222'
    });

    assert.equal(result?.exhausted, true);
    assert.equal(result?.generation, 3);

    const audit = await getMpcAuditLogs();
    const exhausted = audit.find((entry) => entry.action === 'wire-aux-info-retry-exhausted');
    assert.ok(exhausted, 'wire-aux-info-retry-exhausted audit should be appended');
  } finally {
    mpcService.startWireSession = originalStart;
  }
});

test('_recoverStaleAuxInfoSessions converges overdue running wallets and retries them', async () => {
  const staleStartedAt = Date.now() - 25 * 60 * 60 * 1000; // 25 h ago, beyond the 24 h wait window
  await saveMpcSession({
    id: 'session-stale',
    type: 'keygen',
    walletId: 'wallet-stale',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: staleStartedAt,
    auxInfoWaitTimeoutMs: 24 * 60 * 60 * 1000,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-stale',
    name: 'stale',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-stale',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'running',
    auxInfoStartedAt: staleStartedAt,
    auxInfoWaitTimeoutMs: 24 * 60 * 60 * 1000,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-stale:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-stale',
    sessionId: 'session-stale',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: staleStartedAt,
    createdAt: 1,
    updatedAt: 1
  });

  // Stash a fresh `running` wallet whose deadline hasn't passed; watchdog
  // must leave it alone.
  const freshStartedAt = Date.now() - 30 * 1000; // 30 s ago
  await saveMpcSession({
    id: 'session-fresh',
    type: 'keygen',
    walletId: 'wallet-fresh',
    status: 'keygen_completed',
    threshold: 1,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: freshStartedAt,
    auxInfoWaitTimeoutMs: 24 * 60 * 60 * 1000,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-fresh',
    name: 'fresh',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-fresh',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x4444444444444444444444444444444444444444',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'running',
    auxInfoStartedAt: freshStartedAt,
    auxInfoWaitTimeoutMs: 24 * 60 * 60 * 1000,
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-fresh:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-fresh',
    sessionId: 'session-fresh',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: freshStartedAt,
    createdAt: 1,
    updatedAt: 1
  });

  // Stub the WASM session start + pump to capture the bumped-generation retry.
  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  let observedRequestId = null;
  mpcService.startWireSession = async (input) => {
    observedRequestId = input.requestId;
    return {
      protocol: 'aux-info',
      sessionId: input.sessionId,
      senderIndex: input.recipientIndex,
      outgoing: []
    };
  };
  mpcService._startWireSessionPump = () => ({ started: false });

  try {
    const summary = await mpcService._recoverStaleAuxInfoSessions('password123');
    assert.ok(summary.checked >= 1, 'watchdog should check at least the stale wallet');
    assert.ok(summary.recovered >= 1, 'watchdog should recover the stale wallet');

    const staleSession = await getMpcSession('session-stale');
    const staleWallet = await getMpcWallet('wallet-stale');
    // The watchdog failed it first, then `_maybeContinueAuxInfoForWallet` retried
    // it under generation 2 with status `running`.
    assert.equal(staleSession.auxInfoGeneration, 2);
    assert.equal(staleSession.auxInfoStatus, 'running');
    assert.equal(staleWallet.auxInfoGeneration, 2);
    assert.equal(staleWallet.auxInfoStatus, 'running');
    assert.equal(observedRequestId, 'aux-info:v3:session-stale:1:1:2');

    // Fresh wallet must remain untouched.
    const freshSession = await getMpcSession('session-fresh');
    const freshWallet = await getMpcWallet('wallet-fresh');
    assert.equal(freshSession.auxInfoStatus, 'running');
    assert.equal(freshSession.auxInfoGeneration, 1);
    assert.equal(freshWallet.auxInfoStatus, 'running');
    assert.equal(freshWallet.auxInfoGeneration, 1);
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('locked watchdog defers an overdue Aux-info retry without changing wallet state', async () => {
  const staleStartedAt = Date.now() - 25 * 60 * 60 * 1000;
  await saveMpcSession({
    id: 'session-locked-watchdog',
    type: 'keygen',
    walletId: 'wallet-locked-watchdog',
    status: 'keygen_completed',
    participants: ['0x1111111111111111111111111111111111111111'],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoStartedAt: staleStartedAt,
    auxInfoGeneration: 2,
    auxInfoWaitTimeoutMs: 1000,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-locked-watchdog',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-locked-watchdog',
    address: '0x3333333333333333333333333333333333333333',
    participants: ['0x1111111111111111111111111111111111111111'],
    auxInfoStatus: 'running',
    auxInfoStartedAt: staleStartedAt,
    auxInfoGeneration: 2,
    auxInfoWaitTimeoutMs: 1000,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-locked-watchdog:0x1111111111111111111111111111111111111111:1',
    walletId: 'wallet-locked-watchdog',
    sessionId: 'session-locked-watchdog',
    participantId: '0x1111111111111111111111111111111111111111',
    participantIndex: 0,
    share: { shared_public_key: '03abcdef' },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoGeneration: 2,
    createdAt: 1,
    updatedAt: 1
  });

  const result = await mpcService._recoverStaleAuxInfoSessions();
  const session = await getMpcSession('session-locked-watchdog');
  const wallet = await getMpcWallet('wallet-locked-watchdog');

  assert.equal(result.deferred, true);
  assert.equal(session.auxInfoStatus, 'running');
  assert.equal(session.auxInfoGeneration, 2);
  assert.equal(wallet.auxInfoStatus, 'running');
  assert.equal(wallet.auxInfoGeneration, 2);
});

test('aux-info start writes auxInfoStartedAt and auxInfoGeneration; resume preserves startedAt', async () => {
  await saveMpcSession({
    id: 'session-start-fields',
    type: 'keygen',
    walletId: 'wallet-start-fields',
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
  await saveMpcWallet({
    id: 'wallet-start-fields',
    name: 'startfields',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-start-fields',
    threshold: 1,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-start-fields:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-start-fields',
    sessionId: 'session-start-fields',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  mpcService.startWireSession = async () => ({
    protocol: 'aux-info',
    sessionId: 'session-start-fields',
    senderIndex: 1,
    outgoing: []
  });
  mpcService._startWireSessionPump = () => ({ started: false });

  try {
    const result = await mpcService._startAuxInfoAfterWireKeygen({
      session: await getMpcSession('session-start-fields'),
      wallet: await getMpcWallet('wallet-start-fields'),
      participantId: '0x2222222222222222222222222222222222222222',
      participantIndex: 1
    });

    assert.ok(result.started);
    const session = await getMpcSession('session-start-fields');
    const wallet = await getMpcWallet('wallet-start-fields');
    assert.ok(Number(session.auxInfoStartedAt) > 0);
    assert.equal(session.auxInfoGeneration, 1);
    assert.ok(Number(wallet.auxInfoStartedAt) > 0);
    assert.equal(wallet.auxInfoGeneration, 1);

    // Simulate a Service Worker restart: clear in-memory maps so `_maybeContinueAuxInfoForWallet`
    // takes the restart-stale-running path; the deadline should still be respected
    // (we set startedAt far enough in the past to not re-converge here).
    const firstStartedAt = session.auxInfoStartedAt;
    await saveMpcSession({
      ...session,
      auxInfoStartedAt: Date.now() - 5 * 60 * 1000 // still within deadline (10 min)
    });
    await saveMpcWallet({
      ...wallet,
      auxInfoStartedAt: Date.now() - 5 * 60 * 1000
    });

    const refreshedSession = await getMpcSession('session-start-fields');
    const refreshedWallet = await getMpcWallet('wallet-start-fields');
    // Aux-info status is currently `running`; resume path is taken only if the
    // in-memory pump map still has the cursor (it does not in this test). The
    // restart-stale-running path therefore bumps generation, then re-enters
    // `_startAuxInfoAfterWireKeygen` with the bumped generation.
    const continueResult = await mpcService._maybeContinueAuxInfoForWallet({
      session: refreshedSession,
      wallet: refreshedWallet,
      participantId: '0x2222222222222222222222222222222222222222'
    });
    assert.ok(continueResult?.started, 'restart-stale-running should restart');
    const afterRetrySession = await getMpcSession('session-start-fields');
    assert.equal(afterRetrySession.auxInfoGeneration, 2);
    assert.ok(Number(afterRetrySession.auxInfoStartedAt) > 0);
    // The retry writes a fresh auxInfoStartedAt timestamp; verify it's later
    // than the very first start we wrote above.
    assert.ok(Number(afterRetrySession.auxInfoStartedAt) >= Number(firstStartedAt));
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('MpcAuxInfoOffscreenClient onmessageerror rejects pending requests', async () => {
  // Polyfill BroadcastChannel from node:worker_threads if the host does not
  // provide one (the offscreen client only needs a working channel object
  // surface — we will trigger `onmessageerror` directly).
  const { BroadcastChannel: NodeBroadcastChannel } = await import('node:worker_threads');
  if (typeof globalThis.BroadcastChannel === 'undefined') {
    globalThis.BroadcastChannel = NodeBroadcastChannel;
  }
  const liveClient = new MpcAuxInfoOffscreenClient({ timeoutMs: 5000 });
  // Issue a request, then simulate a structured-clone failure by invoking
  // `onmessageerror` on the channel with the in-flight request id. Node's
  // BroadcastChannel rejects non-Event `dispatchEvent` arguments, so we call
  // the handler directly — it accepts a plain object with `.data`.
  const pending = liveClient._request('startAuxInfo', { sessionId: 'sid-x' });
  // Give the channel a tick to record the pending entry.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const pendingId = liveClient.pending.keys().next().value;
  liveClient.channel.onmessageerror({ data: { id: pendingId } });
  await assert.rejects(pending, /MPC_AUX_INFO_OFFSCREEN_MESSAGE_ERROR/);
});
test('_parseAuxInfoGeneration extracts the generation from wire request ids', () => {
  assert.equal(mpcService._parseAuxInfoGeneration('aux-info:v3:session-a:1:1:4'), 4);
  assert.equal(mpcService._parseAuxInfoGeneration('aux-info:v2:session-a:1:1'), 0);
  assert.equal(mpcService._parseAuxInfoGeneration('keygen:v3:session-a:1:1:4'), 0);
  const session = { id: 'session-a', keyVersion: 1, shareVersion: 2 };
  assert.equal(mpcService._parseAuxInfoGeneration('aux-info:v3:session-b:1:2:9', session), 0);
  assert.equal(mpcService._parseAuxInfoGeneration('aux-info:v3:session-a:1:1:9', session), 0);
  assert.equal(mpcService._parseAuxInfoGeneration('aux-info:v3:session-a:1:2:9', session), 9);
  assert.equal(mpcService._parseAuxInfoGeneration(''), 0);
});

test('首次收到对端 Aux-info 消息时按对端 generation 启动本地 Aux-info', async () => {
  await saveMpcSession({
    id: 'session-remote-start',
    type: 'keygen',
    walletId: 'wallet-remote-start',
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
    id: 'wallet-remote-start',
    name: 'remote-start',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-remote-start',
    threshold: 2,
    curve: 'secp256k1',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-remote-start:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-remote-start',
    sessionId: 'session-remote-start',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  let observedRequestId = '';
  mpcService.startWireSession = async (input) => {
    observedRequestId = input.requestId;
    return { protocol: 'aux-info', sessionId: input.sessionId, senderIndex: input.recipientIndex, outgoing: [] };
  };
  mpcService._startWireSessionPump = () => ({ started: true });

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-remote-start'),
      wallet: await getMpcWallet('wallet-remote-start'),
      participantId: '0x2222222222222222222222222222222222222222',
      remoteGeneration: 2,
      remoteSenderIndex: 0
    });

    assert.ok(result?.started);
    assert.equal(observedRequestId, 'aux-info:v3:session-remote-start:1:1:2');
    const session = await getMpcSession('session-remote-start');
    const wallet = await getMpcWallet('wallet-remote-start');
    assert.equal(session.auxInfoStatus, 'running');
    assert.equal(session.auxInfoGeneration, 2);
    assert.equal(wallet.auxInfoStatus, 'running');
    assert.equal(wallet.auxInfoGeneration, 2);
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('本地 Aux-info 已失败时采用对端 generation，而不是再次单边递增', async () => {
  await saveMpcSession({
    id: 'session-remote-adopt',
    type: 'keygen',
    walletId: 'wallet-remote-adopt',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    auxInfoFailedAt: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-remote-adopt',
    name: 'remote-adopt',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-remote-adopt',
    threshold: 2,
    curve: 'secp256k1',
    address: '0x4444444444444444444444444444444444444444',
    publicKey: '03abcdef',
    participants: [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222'
    ],
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    auxInfoFailedAt: 1,
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_AUX_INFO_IDLE_TIMEOUT',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-remote-adopt:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-remote-adopt',
    sessionId: 'session-remote-adopt',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    curve: 'secp256k1',
    share: { shared_public_key: '03abcdef', i: 1 },
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    signingUnavailableReason: 'MPC_AUX_INFO_IDLE_TIMEOUT',
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  let observedRequestId = '';
  mpcService.startWireSession = async (input) => {
    observedRequestId = input.requestId;
    return { protocol: 'aux-info', sessionId: input.sessionId, senderIndex: input.recipientIndex, outgoing: [] };
  };
  mpcService._startWireSessionPump = () => ({ started: true });

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-remote-adopt'),
      wallet: await getMpcWallet('wallet-remote-adopt'),
      participantId: '0x2222222222222222222222222222222222222222',
      remoteGeneration: 2,
      remoteSenderIndex: 0
    });

    assert.ok(result?.started);
    assert.equal(observedRequestId, 'aux-info:v3:session-remote-adopt:1:1:2');
    const session = await getMpcSession('session-remote-adopt');
    assert.equal(session.auxInfoGeneration, 2);
    assert.equal(session.auxInfoStatus, 'running');
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('running Aux-info 不会采用较旧的对端 generation 或复用旧 request id', async () => {
  const participants = [
    '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222'
  ];
  await saveMpcSession({
    id: 'session-stale-remote-generation',
    type: 'keygen',
    walletId: 'wallet-stale-remote-generation',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants,
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'running',
    auxInfoGeneration: 4,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-stale-remote-generation',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-stale-remote-generation',
    address: '0x3333333333333333333333333333333333333333',
    publicKey: '03abcdef',
    participants,
    auxInfoStatus: 'running',
    auxInfoGeneration: 4,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-stale-remote-generation:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-stale-remote-generation',
    sessionId: 'session-stale-remote-generation',
    participantId: participants[1],
    participantIndex: 1,
    share: { shared_public_key: '03abcdef', i: 1 },
    auxInfoGeneration: 4,
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  let observedRequestId = '';
  mpcService.startWireSession = async (input) => {
    observedRequestId = input.requestId;
    return { protocol: 'aux-info', sessionId: input.sessionId, senderIndex: input.recipientIndex, outgoing: [] };
  };
  mpcService._startWireSessionPump = () => ({ started: true });

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-stale-remote-generation'),
      wallet: await getMpcWallet('wallet-stale-remote-generation'),
      remoteGeneration: 2,
      remoteSenderIndex: 0
    });

    assert.ok(result?.started);
    assert.equal(observedRequestId, 'aux-info:v3:session-stale-remote-generation:1:1:5');
    assert.equal((await getMpcSession('session-stale-remote-generation')).auxInfoGeneration, 5);
    assert.equal((await getMpcWallet('wallet-stale-remote-generation')).auxInfoGeneration, 5);
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('aux-info stream message triggers local continuation with remote generation and sender index', async () => {
  await saveMpcSession({
    id: 'session-stream-aux',
    type: 'keygen',
    walletId: 'wallet-stream-aux',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-stream-aux',
    name: 'stream-aux',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-stream-aux',
    address: '0x5555555555555555555555555555555555555555',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    createdAt: 1,
    updatedAt: 1
  });

  const originalContinue = mpcService._maybeContinueAuxInfoForWallet;
  let observed = null;
  mpcService._maybeContinueAuxInfoForWallet = async (input) => {
    observed = input;
    return { started: true };
  };
  try {
    await mpcService._tickWireSessionForStreamMessage('session-stream-aux', {
      id: 'message-aux',
      sessionId: 'session-stream-aux',
      type: 'aux-info',
      sender: '0',
      envelope: {
        engine: 'cggmp24',
        protocol: 'aux-info',
        sender_index: 0,
        request_id: 'aux-info:v3:session-stream-aux:1:1:2'
      }
    });
    assert.equal(observed?.remoteGeneration, 2);
    assert.equal(observed?.remoteSenderIndex, 0);
    assert.equal(observed?.session?.id, 'session-stream-aux');
    assert.equal(observed?.wallet?.id, 'wallet-stream-aux');
  } finally {
    mpcService._maybeContinueAuxInfoForWallet = originalContinue;
  }
});

test('解锁/重试前会从 node 发现对端更新的 Aux-info generation', async () => {
  await saveMpcMessage({
    id: 'msg-local-9',
    sessionId: 'session-remote-discovery',
    sender: '0',
    receiver: '',
    round: 1,
    type: 'aux-info',
    seq: 9,
    envelope: {
      engine: 'cggmp24',
      protocol: 'aux-info',
      sender_index: 0,
      request_id: 'aux-info:v3:session-remote-discovery:1:1:1'
    },
    createdAt: '1'
  });

  const originalFetch = mpcService._coordinator.fetchMessages;
  const pages = [];
  mpcService._coordinator.fetchMessages = async (_sessionId, { after, limit }) => {
    pages.push(after);
    if (!after) return { messages: Array.from({ length: limit }, (_, i) => ({ seq: i + 1 })), nextSequence: limit };
    assert.equal(after, limit);
    return {
      messages: [{
        id: 'msg-remote-latest',
        sessionId: 'session-remote-discovery',
        sender: '0',
        receiver: '',
        round: 1,
        type: 'aux-info',
        seq: after + 1,
        envelope: {
          engine: 'cggmp24',
          protocol: 'aux-info',
          sender_index: 0,
          request_id: 'aux-info:v3:session-remote-discovery:1:1:3'
        },
        createdAt: '2'
      }],
      nextSequence: after + 1
    };
  };
  try {
    const context = await mpcService._resolveLatestRemoteAuxInfoContext({
      session: { id: 'session-remote-discovery' },
      keyShare: { participantIndex: 1 }
    });
    assert.deepEqual(context, { remoteGeneration: 3, remoteSenderIndex: 0 });
    assert.deepEqual(pages, [0, 500]);
  } finally {
    mpcService._coordinator.fetchMessages = originalFetch;
  }
});

test('unlock 后自动扫描 keygen 已完成但缺 completeKeyShare 的钱包并继续 Aux-info', async () => {
  await saveMpcSession({
    id: 'session-unlock-resume',
    type: 'keygen',
    walletId: 'wallet-unlock-resume',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-unlock-resume',
    name: 'unlock-resume',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-unlock-resume',
    address: '0x6666666666666666666666666666666666666666',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-unlock-resume:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-unlock-resume',
    sessionId: 'session-unlock-resume',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    share: { secret: 'share' },
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalContinue = mpcService._maybeContinueAuxInfoForWallet;
  let observedWalletId = '';
  mpcService._maybeContinueAuxInfoForWallet = async ({ wallet }) => {
    observedWalletId = wallet?.id || '';
    return { started: true };
  };
  try {
    const result = await mpcService._resumePendingAuxInfoWallets('password123');
    assert.equal(observedWalletId, 'wallet-unlock-resume');
    assert.equal(result.resumed, 1);
  } finally {
    mpcService._maybeContinueAuxInfoForWallet = originalContinue;
  }
});

test('unlock 自动恢复不会消耗已失败钱包的重试 generation', async () => {
  await saveMpcSession({
    id: 'session-unlock-failed',
    type: 'keygen',
    walletId: 'wallet-unlock-failed',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-unlock-failed',
    name: 'unlock-failed',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-unlock-failed',
    address: '0x7777777777777777777777777777777777777777',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    signingUnavailableReason: 'MPC_AUX_INFO_IDLE_TIMEOUT',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-unlock-failed:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-unlock-failed',
    sessionId: 'session-unlock-failed',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    share: { secret: 'share' },
    auxInfoStatus: 'failed',
    auxInfoGeneration: 1,
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalContinue = mpcService._maybeContinueAuxInfoForWallet;
  let called = false;
  mpcService._maybeContinueAuxInfoForWallet = async () => {
    called = true;
    return { started: true };
  };
  try {
    const result = await mpcService._resumePendingAuxInfoWallets('password123');
    assert.equal(called, false);
    assert.equal(result.resumed, 0);
    const wallet = await getMpcWallet('wallet-unlock-failed');
    assert.equal(wallet.auxInfoGeneration, 1);
  } finally {
    mpcService._maybeContinueAuxInfoForWallet = originalContinue;
  }
});

test('unlock resumes pending session streams from the persisted cursor and restarts ready keygen', async () => {
  for (const id of ['wallet-unlock-stream', 'wallet-unlock-active-stream']) {
    await saveMpcWallet({ id, type: 'mpc', status: 'keygen_pending' });
  }
  await saveMpcSession({ id: 'orphan-session', walletId: 'deleted-wallet', type: 'keygen', status: 'ready' });
  await saveMpcSession({
    id: 'session-unlock-stream',
    type: 'keygen',
    walletId: 'wallet-unlock-stream',
    status: 'ready',
    streamCursor: 'event-cursor-7',
    participants: ['0x1111111111111111111111111111111111111111'],
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcSession({
    id: 'session-unlock-active-stream',
    type: 'keygen',
    walletId: 'wallet-unlock-active-stream',
    status: 'active',
    streamCursor: 'event-cursor-12',
    participants: ['0x1111111111111111111111111111111111111111'],
    createdAt: 2,
    updatedAt: 2
  });

  const originalStartStream = mpcService.startEventStream;
  const originalMaybeStartKeygen = mpcService._maybeStartKeygen;
  const originalList = mpcService.listSignRequests;
  mpcService.listSignRequests = async () => ({ items: [{ id: 'offline-request' }], page: { total: 1 } });
  const originalProcessPending = mpcService.processPendingWireSignRequests;
  const observed = [];
  mpcService.startEventStream = async (sessionId, options) => {
    observed.push({ kind: 'stream', sessionId, cursor: options.cursor, password: options.password });
    return { started: true };
  };
  mpcService._maybeStartKeygen = async (session, options) => {
    observed.push({ kind: 'keygen', sessionId: session.id, password: options.password });
  };
  mpcService.processPendingWireSignRequests = async (options) => {
    observed.push({ kind: 'sign-requests', requestId: options.requestId, syncRemote: options.syncRemote, password: options.password });
    return { count: 1 };
  };
  try {
    const result = await mpcService._resumePendingMpcSessions('unlock-password');
    assert.equal(result.resumed, 2);
    assert.equal(result.pendingSignRequests, 1);
    assert.deepEqual(observed, [
      { kind: 'stream', sessionId: 'session-unlock-stream', cursor: 'event-cursor-7', password: 'unlock-password' },
      { kind: 'keygen', sessionId: 'session-unlock-stream', password: 'unlock-password' },
      { kind: 'stream', sessionId: 'session-unlock-active-stream', cursor: 'event-cursor-12', password: 'unlock-password' },
      { kind: 'sign-requests', requestId: 'offline-request', syncRemote: false, password: 'unlock-password' }
    ]);
  } finally {
    mpcService.startEventStream = originalStartStream;
    mpcService._maybeStartKeygen = originalMaybeStartKeygen;
    mpcService.processPendingWireSignRequests = originalProcessPending;
    mpcService.listSignRequests = originalList;
  }
});

test('session stream cursor is persisted with event audit metadata', async () => {
  await saveMpcSession({
    id: 'session-stream-cursor',
    type: 'keygen',
    walletId: 'wallet-stream-cursor',
    status: 'created',
    createdAt: 1,
    updatedAt: 1
  });

  await mpcService._handleStreamEvent('session-stream-cursor', {
    id: 'event-cursor-9',
    data: {
      type: 'session-update',
      data: { status: 'created', round: 0 },
      timestamp: Date.now()
    }
  });

  const session = await getMpcSession('session-stream-cursor');
  const auditLogs = await getMpcAuditLogs();
  const eventAudit = auditLogs.find(item => item.sessionId === 'session-stream-cursor' && item.action === 'event-session-update');
  assert.equal(session.streamCursor, 'event-cursor-9');
  assert.equal(eventAudit.metadata.eventId, 'event-cursor-9');
  assert.equal(eventAudit.metadata.status, 'created');
});

test('stream events are processed in arrival order before advancing their persisted cursor', async () => {
  const originalHandleStreamEvent = mpcService._handleStreamEvent;
  const events = [];
  let releaseFirst;
  let firstStarted;
  const firstEventStarted = new Promise(resolve => {
    firstStarted = resolve;
  });
  const firstEventGate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  mpcService._handleStreamEvent = async (_sessionId, event) => {
    events.push(`start:${event.id}`);
    if (event.id === 'event-1') {
      firstStarted();
      await firstEventGate;
    }
    events.push(`end:${event.id}`);
  };

  try {
    const first = mpcService._enqueueStreamEvent('session-ordered-stream', { id: 'event-1' });
    await firstEventStarted;
    const second = mpcService._enqueueStreamEvent('session-ordered-stream', { id: 'event-2' });
    await Promise.resolve();
    assert.deepEqual(events, ['start:event-1']);

    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(events, [
      'start:event-1',
      'end:event-1',
      'start:event-2',
      'end:event-2'
    ]);
    assert.equal(mpcService._streamEventChains.has('session-ordered-stream'), false);
  } finally {
    releaseFirst();
    mpcService._handleStreamEvent = originalHandleStreamEvent;
    mpcService._streamEventChains.delete('session-ordered-stream');
  }
});

test('用户手动重试可以在自动重试预算耗尽后开启新的 Aux-info generation', async () => {
  await saveMpcSession({
    id: 'session-manual-reset',
    type: 'keygen',
    walletId: 'wallet-manual-reset',
    status: 'keygen_completed',
    threshold: 2,
    curve: 'secp256k1',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    keyVersion: 1,
    shareVersion: 1,
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    auxInfoFailedAt: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcWallet({
    id: 'wallet-manual-reset',
    name: 'manual-reset',
    type: 'mpc',
    status: 'keygen_completed',
    keygenSessionId: 'session-manual-reset',
    address: '0x8888888888888888888888888888888888888888',
    publicKey: '03abcdef',
    participants: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    signingStatus: 'unavailable',
    signingUnavailableReason: 'MPC_AUX_INFO_RETRY_EXHAUSTED',
    createdAt: 1,
    updatedAt: 1
  });
  await saveMpcKeyShare({
    id: 'wallet-manual-reset:0x2222222222222222222222222222222222222222:1',
    walletId: 'wallet-manual-reset',
    sessionId: 'session-manual-reset',
    participantId: '0x2222222222222222222222222222222222222222',
    participantIndex: 1,
    share: { secret: 'share' },
    auxInfoStatus: 'failed',
    auxInfoGeneration: 3,
    keyVersion: 1,
    shareVersion: 1,
    createdAt: 1,
    updatedAt: 1
  });

  const originalStart = mpcService.startWireSession;
  const originalStartPump = mpcService._startWireSessionPump;
  let observedRequestId = '';
  mpcService.startWireSession = async (input) => {
    observedRequestId = input.requestId;
    return { protocol: 'aux-info', sessionId: input.sessionId, senderIndex: input.recipientIndex, outgoing: [] };
  };
  mpcService._startWireSessionPump = () => ({ started: true });

  try {
    const result = await mpcService._maybeContinueAuxInfoForWallet({
      session: await getMpcSession('session-manual-reset'),
      wallet: await getMpcWallet('wallet-manual-reset'),
      participantId: '0x2222222222222222222222222222222222222222',
      manualRetry: true
    });
    assert.ok(result?.started);
    assert.equal(observedRequestId, 'aux-info:v3:session-manual-reset:1:1:4');
    const session = await getMpcSession('session-manual-reset');
    assert.equal(session.auxInfoGeneration, 4);
    assert.equal(session.auxInfoStatus, 'running');
  } finally {
    mpcService.startWireSession = originalStart;
    mpcService._startWireSessionPump = originalStartPump;
  }
});

test('orphaned session subscriptions are closed without deleting history or live wallet streams', async () => {
  await saveMpcWallet({ id: 'live-wallet', type: 'mpc' });
  await saveMpcSession({ id: 'live-session', walletId: 'live-wallet', type: 'keygen' });
  await saveMpcSession({ id: 'orphan-stream', walletId: 'deleted-wallet', type: 'keygen' });
  let closed = 0;
  mpcService._streams.set('live-session', { close() { throw new Error('live stream closed'); } });
  mpcService._streams.set('orphan-stream', { close() { closed++; } });
  const controller = new AbortController();
  mpcService._streamStarts.set('orphan-opening', { controller, promise: Promise.resolve() });
  mpcService._streamReconnectTimers.set('orphan-reconnect', setTimeout(() => {}, 60000));
  try {
    const ids = await mpcService._stopOrphanedSessionStreams();
    assert.deepEqual([...ids], ['live-wallet']);
    assert.equal(closed, 1);
    assert.equal(controller.signal.aborted, true);
    assert.equal(mpcService._streamStarts.has('orphan-opening'), false);
    assert.equal(mpcService._streamReconnectTimers.has('orphan-reconnect'), false);
    assert.equal(mpcService._streams.has('live-session'), true);
    assert.ok(await getMpcSession('orphan-stream'));
  } finally {
    mpcService._streams.clear();
    mpcService._streamStarts.clear();
  }
});

test('remote auxiliary generation discovery aborts a stalled fetch and retains local peer progress', async () => {
  await saveMpcMessage({
    id: 'peer-progress', sessionId: 'discovery-timeout', sender: '0',
    envelope: { protocol: 'aux-info', sender_index: 0, request_id: 'aux-info:v3:discovery-timeout:1:1:4' }
  });
  const originalFetch = mpcService._coordinator.fetchMessages;
  const originalSetTimeout = globalThis.setTimeout;
  let signal;
  mpcService._coordinator.fetchMessages = async (_id, options) => {
    signal = options.signal;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  globalThis.setTimeout = callback => originalSetTimeout(callback, 10);
  try {
    const result = await mpcService._resolveLatestRemoteAuxInfoContext({
      session: { id: 'discovery-timeout', keyVersion: 1, shareVersion: 1 },
      keyShare: { participantIndex: 1, keyVersion: 1, shareVersion: 1 }
    });
    assert.equal(signal.aborted, true);
    assert.equal(result.remoteGeneration, 4);
    assert.equal(result.remoteSenderIndex, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    mpcService._coordinator.fetchMessages = originalFetch;
  }
});

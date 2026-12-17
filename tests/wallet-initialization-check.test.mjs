import test from 'node:test';
import assert from 'node:assert/strict';

const values = {};
let rejectReads = false;
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (rejectReads) throw new Error('storage unavailable');
        return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, values[key]]));
      }
    }
  }
};

const { isWalletInitialized } = await import('../js/background/operations/wallet.js');
const { WalletStorageKeys, MpcStorageKeys } = await import('../js/storage/storage-keys.js');

test.beforeEach(() => {
  for (const key of Object.keys(values)) delete values[key];
  rejectReads = false;
});

test('empty wallet stores are reported as uninitialized', async () => {
  assert.deepEqual(await isWalletInitialized(), { success: true, initialized: false });
});

test('MPC-only wallet storage is reported as initialized', async () => {
  values[MpcStorageKeys.MPC_WALLETS] = { 'mpc-wallet-1': { id: 'mpc-wallet-1' } };
  assert.deepEqual(await isWalletInitialized(), { success: true, initialized: true });
});

test('a storage read failure is distinguishable from an empty wallet', async () => {
  rejectReads = true;
  const result = await isWalletInitialized();
  assert.equal(result.success, false);
  assert.equal(result.initialized, null);
  assert.match(result.error, /storage unavailable/);
});

test('invalid wallet storage shape is not treated as an empty store', async () => {
  values[WalletStorageKeys.WALLETS] = [];
  const result = await isWalletInitialized();
  assert.equal(result.success, false);
  assert.equal(result.initialized, null);
  assert.match(result.error, /invalid format/i);
});

test('a null wallet map or orphaned accounts cannot trigger onboarding', async () => {
  values[WalletStorageKeys.WALLETS] = null;
  assert.equal((await isWalletInitialized()).initialized, null);
  values[WalletStorageKeys.WALLETS] = {};
  values[WalletStorageKeys.ACCOUNTS] = { a: { walletId: 'w' } };
  assert.equal((await isWalletInitialized()).initialized, null);
  values[WalletStorageKeys.WALLETS].w = { id: 'w' };
  assert.deepEqual(await isWalletInitialized(), { success: true, initialized: true });
});

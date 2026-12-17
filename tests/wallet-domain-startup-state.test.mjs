import test from 'node:test';
import assert from 'node:assert/strict';
import { WalletDomain, WalletMessageType } from '../js/domain/wallet-domain.js';

test('getStartupState retains an unknown initialization state when the response is missing', async () => {
  const domain = new WalletDomain();
  domain._sendMessage = async type => {
    if (type === WalletMessageType.IS_WALLET_INITIALIZED) return undefined;
    return { unlocked: false };
  };

  const result = await domain.getStartupState();

  assert.equal(result.initialized, null);
  assert.equal(result.unlocked, false);
  assert.ok(result.errors.some(error => error.type === WalletMessageType.IS_WALLET_INITIALIZED));
});

test('getStartupState accepts an explicit empty store response', async () => {
  const domain = new WalletDomain();
  domain._sendMessage = async type => type === WalletMessageType.IS_WALLET_INITIALIZED
    ? { success: true, initialized: false }
    : { unlocked: false };

  const result = await domain.getStartupState();

  assert.equal(result.initialized, false);
  assert.equal(result.unlocked, false);
  assert.deepEqual(result.errors, []);
});

test('an explicit failure never overrides the unknown state with false', async () => {
  const domain = new WalletDomain();
  domain._sendMessage = async () => ({ success: false, initialized: false, unlocked: false });
  const state = await domain.getStartupState();
  assert.equal(state.initialized, null);
  assert.equal(state.unlocked, null);
  assert.equal(state.errors.length, 2);
  assert.equal(await domain.isInitialized(), null);
});

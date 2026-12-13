import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTargetUcanAudience } from '../js/background/target-ucan-manager.js';

test('local target audience follows the endpoint instead of a cached remote audience', () => {
  assert.equal(resolveTargetUcanAudience({
    endpoint: 'http://localhost:8100',
    storedAudience: 'did:web:node.yeying.pub'
  }), 'did:web:localhost:8100');
  assert.equal(resolveTargetUcanAudience({
    endpoint: 'http://127.0.0.1:8100/',
    storedAudience: 'did:web:node.yeying.pub'
  }), 'did:web:127.0.0.1:8100');
});

test('explicit and stored audiences remain available for non-local targets', () => {
  assert.equal(resolveTargetUcanAudience({
    endpoint: 'https://node.example',
    explicitAudience: 'did:web:custom.example',
    storedAudience: 'did:web:stored.example'
  }), 'did:web:custom.example');
  assert.equal(resolveTargetUcanAudience({
    endpoint: 'https://node.example',
    storedAudience: 'did:web:stored.example'
  }), 'did:web:stored.example');
});

import * as ethers from '../lib/ethers-6.16.esm.min.js';
import { buildSiweMessage } from '../js/common/ucan-utils.js';
import {
  inspectUcanRootProof,
  isUcanRootProofSignedBy
} from '../js/background/target-ucan-manager.js';

function encodePayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8')
    .toString('base64url');
}

async function makeUcan({ declaredIssuer, signer }) {
  const now = Date.now();
  const statement = {
    aud: 'did:key:test-invocation',
    cap: [{ resource: 'mpc', action: 'coordinate' }],
    exp: now + 60_000,
    nbf: now
  };
  const message = buildSiweMessage('http://localhost:8100', signer.address, statement);
  const signature = await signer.signMessage(message);
  const payload = {
    iss: 'did:key:test-invocation',
    aud: 'did:web:localhost:8100',
    cap: [{ resource: 'mpc', action: 'coordinate' }],
    exp: now + 60_000,
    nbf: now,
    prf: [{
      type: 'siwe',
      iss: declaredIssuer,
      aud: statement.aud,
      cap: statement.cap,
      exp: statement.exp,
      nbf: statement.nbf,
      siwe: { message, signature }
    }]
  };
  return `eyJhbGciOiJFZERTQSJ9.${encodePayload(payload)}.signature`;
}

test('MPC UCAN root proof must be signed by its declared issuer', async () => {
  const signer = ethers.Wallet.createRandom();
  const other = ethers.Wallet.createRandom();
  const signerDid = `did:pkh:eth:${signer.address.toLowerCase()}`;

  const valid = await makeUcan({ declaredIssuer: signerDid, signer });
  const wrongDeclaredIssuer = await makeUcan({
    declaredIssuer: `did:pkh:eth:${other.address.toLowerCase()}`,
    signer
  });

  assert.deepEqual(inspectUcanRootProof(valid), {
    valid: true,
    reason: '',
    signer: signer.address.toLowerCase(),
    declaredIssuer: signerDid
  });
  assert.equal(isUcanRootProofSignedBy(valid, signer.address), true);
  assert.equal(isUcanRootProofSignedBy(valid, other.address), false);

  const invalid = inspectUcanRootProof(wrongDeclaredIssuer);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.reason, 'root-issuer-mismatch');
  assert.equal(invalid.signer, signer.address.toLowerCase());
});

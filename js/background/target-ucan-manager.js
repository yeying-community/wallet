import { ethers } from '../../lib/ethers-6.16.esm.min.js';
import { signMessage } from '../chain/signing-service.js';
import {
  getUserSetting,
  updateUserSettings
} from '../storage/index.js';
import { getUnlockedCoordinatorSigningAccount, ensureCoordinatorSigningAccountUnlocked } from './coordinator-signing-account.js';
import { normalizeAddressForFamily, addressDidMethod } from '../common/chain/address-normalize.js';
import {
  normalizeBearerToken,
  decodeJwtPayload,
  deriveUcanAudience,
  getUcanExpiresAt,
  isUcanExpiringSoon,
  buildSiweMessage,
  createUcanInvocationKey,
  createUcanInvocationToken
} from '../common/ucan-utils.js';

const DEFAULT_UCAN_TTL_HOURS = 24;

function isLocalEndpoint(endpoint) {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

export function resolveTargetUcanAudience({ endpoint, explicitAudience = '', storedAudience = '' } = {}) {
  const endpointAudience = deriveUcanAudience(endpoint);
  return String(explicitAudience || '').trim()
    || (isLocalEndpoint(endpoint) ? endpointAudience : '')
    || String(storedAudience || '').trim()
    || endpointAudience;
}

/**
 * Recover the actual SIWE signer from a cached UCAN token and compare it with
 * the root proof's declared issuer. The node rejects tokens whose declared
 * root issuer does not match the recovered signature address, so the wallet
 * must not silently reuse such a cache entry.
 */
export function inspectUcanRootProof(value) {
  const payload = decodeJwtPayload(value);
  const proof = Array.isArray(payload?.prf) ? payload.prf[0] : null;
  const root = proof?.type === 'siwe' ? proof : null;
  const message = String(root?.siwe?.message || '');
  const signature = String(root?.siwe?.signature || '');
  const declaredIssuer = String(root?.iss || '').trim().toLowerCase();
  if (!message || !signature) {
    return { valid: false, reason: 'missing-root-proof', signer: '', declaredIssuer };
  }
  try {
    const signer = ethers.verifyMessage(message, signature).toLowerCase();
    const recoveredIssuer = `did:pkh:eth:${signer}`;
    const valid = !declaredIssuer || declaredIssuer === recoveredIssuer;
    return {
      valid,
      reason: valid ? '' : 'root-issuer-mismatch',
      signer,
      declaredIssuer
    };
  } catch {
    return { valid: false, reason: 'invalid-root-signature', signer: '', declaredIssuer };
  }
}

export function isUcanRootProofSignedBy(value, expectedAddress) {
  const expected = String(expectedAddress || '').trim().toLowerCase();
  if (!expected) return true;
  const inspected = inspectUcanRootProof(value);
  return inspected.valid && inspected.signer === expected;
}

export async function ensureTargetUcanToken(options = {}) {
  const endpoint = String(options.endpoint || '').trim();
  if (!endpoint) {
    throw new Error('MPC coordinator endpoint not set');
  }

  const tokenSettingKey = String(options.tokenSettingKey || '').trim();
  const audienceSettingKey = String(options.audienceSettingKey || '').trim();
  const resourceSettingKey = String(options.resourceSettingKey || '').trim();
  const actionSettingKey = String(options.actionSettingKey || '').trim();

  if (!tokenSettingKey || !audienceSettingKey || !resourceSettingKey || !actionSettingKey) {
    throw new Error('UCAN target settings keys are required');
  }

  const defaultResource = String(options.defaultResource || '').trim();
  const defaultAction = String(options.defaultAction || '').trim();
  const ttlHours = Number(options.ttlHours || DEFAULT_UCAN_TTL_HOURS);
  const ttlMs = (Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : DEFAULT_UCAN_TTL_HOURS) * 60 * 60 * 1000;
  const explicitAudience = String(options.audience || '').trim();
  const explicitResource = String(options.resource || '').trim();
  const explicitAction = String(options.action || '').trim();
  const forceRefresh = Boolean(options.forceRefresh);

  // Optional issuer pinning: callers that must anchor the token to a specific
  // signer address (e.g. custody → wallet-identity bound address) pass
  // expectedIssuerAddress + issuerSettingKey so a cached token signed by a
  // different account is not silently reused.
  const issuerSettingKey = String(options.issuerSettingKey || '').trim();
  const expectedIssuerAddress = String(options.expectedIssuerAddress || '').trim().toLowerCase();

  const storedToken = normalizeBearerToken(await getUserSetting(tokenSettingKey, ''));
  const storedAudience = String(await getUserSetting(audienceSettingKey, '') || '').trim();
  const storedResource = String(await getUserSetting(resourceSettingKey, '') || '').trim();
  const storedAction = String(await getUserSetting(actionSettingKey, '') || '').trim();
  const storedIssuer = issuerSettingKey ? String(await getUserSetting(issuerSettingKey, '') || '').trim().toLowerCase() : '';

  const audience = resolveTargetUcanAudience({ endpoint, explicitAudience, storedAudience });
  const resource = explicitResource || storedResource || defaultResource;
  const action = explicitAction || storedAction || defaultAction;

  if (!audience) {
    throw new Error('无法推导 UCAN audience');
  }
  if (!resource || !action) {
    throw new Error('MPC UCAN capability is incomplete');
  }

  const payload = decodeJwtPayload(storedToken);
  const payloadAud = String(payload?.aud || '').trim();
  const payloadCap = Array.isArray(payload?.cap) ? payload.cap[0] : null;
  const issuerMatchesTarget = !expectedIssuerAddress || storedIssuer === expectedIssuerAddress;
  const rootSignerMatchesTarget = !expectedIssuerAddress || isUcanRootProofSignedBy(storedToken, expectedIssuerAddress);
  const tokenMatchesTarget = Boolean(
    storedToken &&
    payloadAud === audience &&
    String(payloadCap?.resource || payloadCap?.with || '').trim() === resource &&
    String(payloadCap?.action || payloadCap?.can || '').trim() === action &&
    issuerMatchesTarget &&
    rootSignerMatchesTarget
  );

  if (!forceRefresh && tokenMatchesTarget && !isUcanExpiringSoon(storedToken)) {
    return {
      token: storedToken,
      audience,
      resource,
      action,
      expiresAt: getUcanExpiresAt(storedToken)
    };
  }

  const account = options.signingAccount
    ? await ensureCoordinatorSigningAccountUnlocked(options.signingAccount, options.password)
    : await getUnlockedCoordinatorSigningAccount(options.password);

  const now = Date.now();
  const expiresAt = now + ttlMs;
  const { did, keys } = await createUcanInvocationKey();
  const statement = {
    aud: did,
    cap: [{ resource, action }],
    exp: expiresAt,
    nbf: now
  };
  const message = buildSiweMessage(endpoint, account.address, statement);
  const signature = await signMessage(account.id, message);
  const rootProof = {
    type: 'siwe',
    iss: `did:pkh:${addressDidMethod(account.namespace)}:${normalizeAddressForFamily(account.address, account.namespace) || String(account.address || '')}`,
    aud: did,
    cap: [{ resource, action }],
    exp: expiresAt,
    nbf: now,
    siwe: {
      message,
      signature
    }
  };

  const { token } = await createUcanInvocationToken({
    audience,
    capability: { resource, action },
    proof: rootProof,
    expiresAt,
    notBefore: now,
    keys,
    did
  });

  const normalizedToken = normalizeBearerToken(token);
  const issuerAddress = (normalizeAddressForFamily(account.address, account.namespace) || String(account.address || '')).toLowerCase();
  if (expectedIssuerAddress) {
    const generatedRoot = inspectUcanRootProof(normalizedToken);
    if (!generatedRoot.valid || generatedRoot.signer !== expectedIssuerAddress) {
      throw new Error('当前签名账户的私钥与地址不一致，请重新导入该钱包账户');
    }
  }
  await updateUserSettings({
    [audienceSettingKey]: audience,
    [resourceSettingKey]: resource,
    [actionSettingKey]: action,
    [tokenSettingKey]: normalizedToken,
    ...(issuerSettingKey ? { [issuerSettingKey]: issuerAddress } : {})
  });

  return {
    token: normalizedToken,
    audience,
    resource,
    action,
    expiresAt
  };
}

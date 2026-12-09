/**
 * YeYing Wallet - 钱包/账户操作
 * 负责：初始化检查、钱包列表、创建/导入钱包、子账户、切换账户、
 *       账户增删改查、导出私钥/助记词、修改密码、重置钱包
 */
import { EventType } from '../../protocol/dapp-protocol.js';
import { state } from '../state.js';
import { ed25519KeypairFromSecp256k1Hex } from '../../chain/adapters/solana/ed25519-keypair.js';
import {
  createHDWallet,
  importHDWallet,
  importPrivateKeyWallet,
  deriveSubAccount,
  createTronHDWallet,
  importTronHDWallet,
  importTronPrivateKeyWallet,
  deriveTronSubAccount,
  createSolanaHDWallet,
  importSolanaHDWallet,
  importSolanaPrivateKeyWallet,
  createZhixingWallet,
  importZhixingMnemonicWallet,
  importZhixingPrivateKeyWallet,
  deriveSolanaSubAccount,
  createBitcoinHDWallet,
  importBitcoinHDWallet,
  importBitcoinPrivateKeyWallet,
  deriveBitcoinSubAccount,
  WALLET_TYPE,
  createWalletInstance,
  getAccountPrivateKey,
  getWalletMnemonic,
  changeWalletPassword
} from '../vault.js';
import { encryptObject, decryptObject, decryptString, encryptString } from '../../common/crypto/index.js';
import {
  getAccount,
  setSelectedAccountId,
  getSelectedAccountId,
  getAccountList,
  getSelectedAccount,
  saveWallet,
  saveAccount,
  getWallet,
  getWallets,
  getAccounts,
  getWalletAccounts,
  toPublicAccount,
  updateAccount,
  deleteAccount,
  deleteWallet,
  clearSelectedAccount,
  setStorage,
  WalletStorageKeys,
  clearAllData,
  getMpcWallet,
  getMpcWalletList,
  getMpcSessionList,
  saveMpcWallet,
  clearTransactionsByAddress,
  ensureDefaultNetworks,
  saveSelectedNetworkName,
  getNetworkConfigByKey
} from '../../storage/index.js';
import { validateAccountName, validateUsername } from '../../config/validation-rules.js';
import { encryptZhixingKeystore } from '../../chain/adapters/zhixing/keystore.js';
import { getCachedPassword, cachePassword, refreshPasswordCache, clearPasswordCache } from '../password-cache.js';
import { resetLockTimer, lockWallet } from '../keyring.js';
import { normalizeChainId } from '../../common/chain/index.js';
import { normalizeAddressForFamily, compareAddresses } from '../../common/chain/address-normalize.js';
import { setCurrentChainKey, chainIdToChainKey } from '../../chain/current-chain.js';
import { broadcastEvent } from '../connection.js';
import { TIMEOUTS, NETWORKS, DEFAULT_NETWORK } from '../../config/index.js';
import { notifyUnlocked } from '../unlock-flow.js';
import { updateKeepAlive } from '../offscreen.js';
import { getTimestamp } from '../../common/utils/time-utils.js';
import { mpcService } from '../mpc-service.js';
import { decryptIdentityKeyMaterial, getIdentities, saveIdentity } from '../../storage/identity-storage.js';
import { IdentityStorageKeys } from '../../storage/storage-keys.js';
import { getValue, setValue } from '../../storage/storage-base.js';

function identityIsLinkedToWalletAccounts(credentials, accounts) {
  for (const item of Array.isArray(credentials) ? credentials : []) {
    const token = item?.credential || item?.jwt || (typeof item === 'string' ? item : '');
    const encoded = String(token).split('.')[1];
    if (!encoded) continue;
    try {
      const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(`${normalized}${'='.repeat((4 - normalized.length % 4) % 4)}`));
      const types = Array.isArray(payload?.vc?.type) ? payload.vc.type : [payload?.vc?.type];
      if (!types.includes('WalletAccountCredential')) continue;
      const subject = payload?.vc?.credentialSubject || {};
      if (accounts.some(account => subject.chainKey === (account.chainKey || `eip155:${account.chainId || 1}`)
        && compareAddresses(subject.address, account.address, account.namespace || 'eip155'))) return true;
    } catch { /* malformed credentials do not establish a wallet association */ }
  }
  return false;
}
import { validateIdentityDocument } from '../../common/identity/identity-document.js';
import { normalizeIdentityNodeEndpoint } from '../../config/identity-config.js';

const MIN_PASSWORD_LENGTH = 8;
const INVALID_MPC_WALLET_NAMES = new Set(['', 'MPC 钱包创建邀请', 'MPC 钱包邀请', '名称缺失']);
const MPC_ACCOUNT_ID_PREFIX = 'mpc:';
const MPC_SESSION_WALLET_STATUS = {
  ready: 'keygen_ready',
  rounds: 'keygen_running',
  running: 'keygen_running',
  in_progress: 'keygen_running',
  'in-progress': 'keygen_running',
  interrupted: 'keygen_interrupted',
  keygen_interrupted: 'keygen_interrupted',
  keygen_completed: 'keygen_completed',
  completed: 'active',
  complete: 'active',
  succeeded: 'active',
  success: 'active',
  active: 'active',
  failed: 'failed',
  error: 'failed',
};

function validateIdentityKeyMaterial(identity, keyMaterial) {
  const identityId = identity?.document?.walletIdentityId || 'unknown';
  const privateJwk = keyMaterial?.privateJwk;
  const recoveryPrivateJwk = keyMaterial?.recoveryPrivateJwk;
  if (!privateJwk?.d || !privateJwk?.x || !recoveryPrivateJwk?.d || !recoveryPrivateJwk?.x) {
    throw new Error(`钱包身份 ${identityId} 的密钥材料不完整`);
  }
  if (privateJwk.kty !== 'OKP' || privateJwk.crv !== 'Ed25519'
    || recoveryPrivateJwk.kty !== 'OKP' || recoveryPrivateJwk.crv !== 'Ed25519') {
    throw new Error(`钱包身份 ${identityId} 的密钥算法无效`);
  }
  const controller = identity.document.controllers?.find(item => item.controllerId === identity.controllerId)
    || identity.document.controllers?.find(item => item.status === 'active' && item.purposes?.includes('manage'));
  if (!identity.publicJwk?.x || identity.publicJwk.x !== privateJwk.x || controller?.publicKey !== privateJwk.x) {
    throw new Error(`钱包身份 ${identityId} 的控制密钥与公钥不匹配`);
  }
  if (!identity.recoveryPublicJwk?.x
    || identity.recoveryPublicJwk.x !== recoveryPrivateJwk.x
    || identity.document.recovery?.publicKey !== recoveryPrivateJwk.x) {
    throw new Error(`钱包身份 ${identityId} 的恢复密钥与公钥不匹配`);
  }
  return { privateJwk, recoveryPrivateJwk };
}

async function decryptIdentityForBackup(identity, primaryPassword, legacyPassword = '') {
  let primaryKeyMaterial;
  try {
    primaryKeyMaterial = await decryptIdentityKeyMaterial(identity, primaryPassword);
  } catch (primaryError) {
    if (!legacyPassword || legacyPassword === primaryPassword) {
      return { error: primaryError, passwordRequired: true };
    }
    let legacyKeyMaterial;
    try {
      legacyKeyMaterial = await decryptIdentityKeyMaterial(identity, legacyPassword);
    } catch (legacyError) {
      return { error: legacyError, passwordRequired: true };
    }
    try {
      return {
        keyMaterial: validateIdentityKeyMaterial(identity, legacyKeyMaterial),
        usedLegacyPassword: true
      };
    } catch (error) {
      return { error, passwordRequired: false };
    }
  }
  try {
    return {
      keyMaterial: validateIdentityKeyMaterial(identity, primaryKeyMaterial),
      usedLegacyPassword: false
    };
  } catch (error) {
    return { error, passwordRequired: false };
  }
}

function identityWarning(count) {
  return `已恢复钱包账户，但有 ${count} 个 Wallet Identity 未恢复；其签名能力不可用，可使用修改前的钱包密码重新导入`;
}

function getMpcAccountId(walletId) {
  const id = String(walletId || '').trim();
  return id ? `${MPC_ACCOUNT_ID_PREFIX}${id}` : '';
}

function isMpcAccountId(accountId) {
  return String(accountId || '').startsWith(MPC_ACCOUNT_ID_PREFIX);
}

function getMpcWalletIdFromAccountId(accountId) {
  return isMpcAccountId(accountId)
    ? String(accountId || '').slice(MPC_ACCOUNT_ID_PREFIX.length).trim()
    : '';
}

function buildMpcAccountView(wallet, selectedAccountId = '') {
  const address = String(wallet?.address || '').trim();
  const walletId = String(wallet?.id || '').trim();
  if (!walletId || !address) return null;
  const id = getMpcAccountId(walletId);
  return {
    id,
    walletId,
    walletType: 'mpc',
    type: 'mpc',
    name: wallet.name || 'MPC Wallet',
    address,
    status: wallet.status || '',
    publicKey: wallet.publicKey || '',
    keygenSessionId: wallet.keygenSessionId || '',
    keyVersion: wallet.keyVersion,
    shareVersion: wallet.shareVersion,
    isSelected: id === selectedAccountId,
  };
}

function isInvalidMpcWalletName(name) {
  return INVALID_MPC_WALLET_NAMES.has(String(name || '').trim());
}

async function repairMpcWalletNamesFromLocalSessions(mpcWallets = []) {
  const sessions = await getMpcSessionList();
  const sessionsById = new Map();
  const sessionsByWalletId = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const name = String(session?.name || '').trim();
    if (isInvalidMpcWalletName(name)) continue;
    const sessionId = String(session?.id || session?.sessionId || '').trim();
    const walletId = String(session?.walletId || '').trim();
    if (sessionId && !sessionsById.has(sessionId)) sessionsById.set(sessionId, session);
    if (walletId && !sessionsByWalletId.has(walletId)) sessionsByWalletId.set(walletId, session);
  }

  const repaired = [];
  for (const wallet of Array.isArray(mpcWallets) ? mpcWallets : []) {
    if (!wallet?.id) {
      repaired.push(wallet);
      continue;
    }
    const sessionId = String(wallet.keygenSessionId || wallet.sessionId || '').trim();
    const session = (sessionId && sessionsById.get(sessionId)) || sessionsByWalletId.get(String(wallet.id || '').trim());
    const name = String(session?.name || '').trim();
    const next = { ...wallet };
    let changed = false;
    if (isInvalidMpcWalletName(next.name) && !isInvalidMpcWalletName(name) && next.name !== name) {
      next.name = name;
      changed = true;
    }
    const hasLocalKeygenMaterial = Boolean(
      String(next.address || '').trim()
      || String(next.publicKey || '').trim()
      || String(next.status || '').trim() === 'keygen_completed'
      || String(next.status || '').trim() === 'active'
    );
    const mappedStatus = MPC_SESSION_WALLET_STATUS[String(session?.status || '').trim().toLowerCase()];
    if (mappedStatus && next.status !== mappedStatus) {
      if (hasLocalKeygenMaterial && ['keygen_ready', 'keygen_running'].includes(mappedStatus)) {
        if (!['active', 'keygen_completed'].includes(String(next.status || '').trim())) {
          next.status = 'keygen_completed';
          changed = true;
        }
      } else {
        next.status = mappedStatus;
        changed = true;
      }
    }
    if (changed) {
      next.updatedAt = getTimestamp();
      await saveMpcWallet(next);
    }
    repaired.push(next);
  }
  return repaired;
}

function isIncompleteMpcWallet(wallet) {
  if (!wallet || wallet.type !== 'mpc') return false;
  if (String(wallet.address || '').trim()) return false;
  return String(wallet.keygenSessionId || wallet.sessionId || '').trim() !== '';
}

async function syncIncompleteMpcWalletsFromCoordinator(mpcWallets = []) {
  const syncedWallets = [];
  for (const wallet of Array.isArray(mpcWallets) ? mpcWallets : []) {
    if (!isIncompleteMpcWallet(wallet)) {
      syncedWallets.push(wallet);
      continue;
    }
    try {
      const sessions = await mpcService.getSessions(wallet.id);
      const syncedWallet = sessions?.wallet && typeof sessions.wallet === 'object'
        ? sessions.wallet
        : await getMpcWalletList().then(list => list.find(item => item?.id === wallet.id));
      syncedWallets.push(syncedWallet || wallet);
    } catch (error) {
      console.warn('[WalletOperations] MPC 钱包状态自动同步失败:', wallet.id, error?.message || error);
      syncedWallets.push(wallet);
    }
  }
  return syncedWallets;
}

async function reconcileMpcWalletSigningReadiness(mpcWallets = []) {
  const reconciled = [];
  for (const wallet of Array.isArray(mpcWallets) ? mpcWallets : []) {
    if (!wallet?.id || !String(wallet?.address || '').trim()) {
      reconciled.push(wallet);
      continue;
    }
    try {
      const result = await mpcService.reconcileWalletSigningReadiness(wallet);
      reconciled.push(result?.wallet || wallet);
    } catch (error) {
      console.warn('[WalletOperations] MPC 钱包签名能力状态检查失败:', wallet.id, error?.message || error);
      reconciled.push({
        ...wallet,
        signingStatus: 'unavailable',
        signingUnavailableReason: error?.message || 'MPC_SIGNING_READINESS_CHECK_FAILED'
      });
    }
  }
  return reconciled;
}

async function rememberUnlockedAccount(account, password) {
  if (!account?.id || !password) {
    return;
  }

  const walletInstance = await createWalletInstance(account, password);
  if (!state.keyring) {
    state.keyring = new Map();
  }
  state.keyring.set(account.id, walletInstance);

  // Solana（ed25519 曲线）账户：与 unlockWallet 一致，把同一私钥字节派生 ed25519
  // keypair 缓存到 state.ed25519Keyring，否则导入后立即签名会因 keyring 为空而
  // 抛 “Wallet is locked”。
  // 知行图账户同理:私钥字段就是 ed25519 种子
  if ((account.namespace === 'solana' || account.namespace === 'zhixing') && walletInstance && walletInstance.privateKey) {
    if (!state.ed25519Keyring) {
      state.ed25519Keyring = new Map();
    }
    state.ed25519Keyring.set(account.id, ed25519KeypairFromSecp256k1Hex(walletInstance.privateKey));
  }

  cachePassword(password, TIMEOUTS.PASSWORD);
  resetLockTimer();
  updateKeepAlive();
}

/**
 * 检查钱包是否已初始化
 * @returns {Promise<Object>} { success, initialized }
 */
export async function isWalletInitialized() {
  try {
    const wallets = await getWallets();
    const mpcWallets = await repairMpcWalletNamesFromLocalSessions(await getMpcWalletList());
    const obj = wallets || {};
    const hasHdWallet = Object.keys(obj).length > 0;
    const hasMpcWallet = Array.isArray(mpcWallets) && mpcWallets.length > 0;
    return { success: true, initialized: hasHdWallet || hasMpcWallet };
  } catch (error) {
    console.error('❌ Check wallet initialization failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * 获取钱包列表（按助记词分组）
 * @returns {Promise<Object>} { success, wallets, totalAccounts }
 */
export async function HandleGetWalletList() {
  try {
    const accounts = await getAccountList();
    const selectedAccountId = await getSelectedAccountId();
    const walletsData = await getWallets();
    const repairedMpcWallets = await repairMpcWalletNamesFromLocalSessions(await getMpcWalletList());
    const mpcWallets = await reconcileMpcWalletSigningReadiness(
      await syncIncompleteMpcWalletsFromCoordinator(repairedMpcWallets)
    );

    // 按 walletId 分组
    const walletMap = new Map();

    accounts.forEach(account => {
      const walletId = account.walletId;

      if (!walletMap.has(walletId)) {
        const wallet = walletsData[walletId];
        if (!wallet) {
          return;
        }
        wallet.accounts = [];
        walletMap.set(walletId, wallet);
      }

      walletMap.get(walletId).accounts.push({
        ...account,
        isSelected: account.id === selectedAccountId
      });
    });

    Object.values(walletsData || {}).forEach(wallet => {
      if (!wallet?.id) return;
      if (walletMap.has(wallet.id)) return;
      walletMap.set(wallet.id, { ...wallet, accounts: [] });
    });

    if (Array.isArray(mpcWallets)) {
      mpcWallets.forEach(wallet => {
        if (!wallet?.id) return;
        if (walletMap.has(wallet.id)) return;
        const mpcAccount = buildMpcAccountView(wallet, selectedAccountId);
        walletMap.set(wallet.id, { ...wallet, type: 'mpc', accounts: mpcAccount ? [mpcAccount] : [] });
      });
    }

    // 转换为数组并排序
    const wallets = Array.from(walletMap.values()).sort((a, b) => {
      const aTime = a?.createdAt || 0;
      const bTime = b?.createdAt || 0;
      return bTime - aTime;
    });

    return {
      success: true,
      wallets,
      totalAccounts: accounts.length + wallets.filter(wallet => wallet?.type === 'mpc' && wallet.accounts?.length).length
    };

  } catch (error) {
    console.error('❌ Get wallet list failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * 创建 HD 钱包
 * @param {string} accountName - 账户名称
 * @param {string} password - 密码
 * @returns {Promise<Object>} { success, wallet, account, mnemonic }
 */
export async function handleCreateHDWallet(accountName, password) {
  try {
    console.log('🔄 Creating HD wallet...');

    // 调用 vault.js 创建钱包
    const { wallet, mainAccount, mnemonic } = await createHDWallet(accountName, password);

    // 保存到存储
    await saveWallet(wallet);
    await saveAccount(mainAccount);

    // 设置为当前账户
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);

    console.log('✅ HD wallet created and saved:', wallet.id);

    return {
      success: true,
      wallet,
      account: mainAccount,
      mnemonic // 返回助记词供用户备份
    };

  } catch (error) {
    console.error('❌ Handle create HD wallet failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * 导入助记词钱包
 * @param {string} accountName - 账户名称
 * @param {string} mnemonic - 助记词
 * @param {string} password - 密码
 * @returns {Promise<Object>} { success, wallet, account }
 */
export async function handleImportHDWallet(accountName, mnemonic, password) {
  try {
    console.log('🔄 Importing HD wallet...');

    // 导入钱包
    const { wallet, mainAccount } = await importHDWallet(accountName, mnemonic, password);

    // 保存到存储
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);

    console.log('✅ HD wallet imported and saved:', wallet.id);

    return {
      success: true,
      wallet,
      account: mainAccount
    };

  } catch (error) {
    console.error('❌ Handle import HD wallet failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * 导入私钥钱包
 * @param {string} accountName - 账户名称
 * @param {string} privateKey - 私钥
 * @param {string} password - 密码
 * @returns {Promise<Object>} { success, wallet, account }
 */
export async function handleImportPrivateKeyWallet(accountName, privateKey, password) {
  try {
    console.log('🔄 Importing private key wallet...');

    // 导入钱包
    const { wallet, mainAccount } = await importPrivateKeyWallet(accountName, privateKey, password);

    // 保存到存储
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);

    console.log('✅ Private key wallet imported and saved:', wallet.id);

    return {
      success: true,
      wallet,
      account: mainAccount
    };

  } catch (error) {
    console.error('❌ Handle import private key wallet failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * 创建子账户
 * @param {string} walletId - 钱包 ID
 * @param {string} accountName - 账户名称
 * @param {string} password - 密码
 * @returns {Promise<Object>} { success, account }
 */
export async function handleCreateSubAccount(walletId, accountName, password) {
  try {
    // 检查是否已解锁
    const passwordToUse = password || state.passwordCache;
    if (!passwordToUse) {
      return {
        success: false,
        error: '需要密码以继续创建',
        requirePassword: true
      };
    }

    console.log('🔄 Creating sub account for wallet:', walletId);

    // 获取钱包信息
    const wallet = await getWallet(walletId);
    if (!wallet) {
      return { success: false, error: '钱包不存在' };
    }

    if (wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: '只有 HD 钱包支持创建子账户' };
    }

    // 计算新账户索引：取现有最大 index + 1，避免删除中间子账户后用 length 复用
    // 已存在的 index（相同 derivationPath/地址/account-id 会覆盖旧账户）。
    const walletAccounts = await getWalletAccounts(walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;

    // 调用 vault.js 派生子账户
    const subAccount = await deriveSubAccount(
      wallet,
      newIndex,
      accountName,
      passwordToUse,
    );

    // 保存账户
    await saveAccount(subAccount);

    // 更新钱包的账户数量
    wallet.accountCount = (wallet.accountCount || 0) + 1;
    await saveWallet(wallet);

    console.log('✅ Sub account created and saved:', subAccount.name);

    if (password) {
      cachePassword(password, TIMEOUTS.PASSWORD);
    } else {
      refreshPasswordCache();
    }

    resetLockTimer();

    return {
      success: true,
      account: subAccount
    };

  } catch (error) {
    console.error('❌ Handle create sub account failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

// ==================== Tron 钱包 / 子账户（v1：secp256k1 / native TRX） ====================

/**
 * 创建 Tron HD 钱包（生成新助记词）
 * @param {string} accountName
 * @param {string} password
 * @param {{tronReference?: string}} [options]
 * @returns {Promise<Object>} { success, wallet, account, mnemonic }
 */
export async function handleCreateTronHDWallet(accountName, password, options = {}) {
  try {
    const { wallet, mainAccount, mnemonic } = await createTronHDWallet(accountName, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Tron HD wallet created and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount, mnemonic };
  } catch (error) {
    console.error('❌ Handle create Tron HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * 导入 Tron HD 钱包（从助记词）
 * @param {string} accountName
 * @param {string} mnemonic
 * @param {string} password
 * @param {{tronReference?: string}} [options]
 * @returns {Promise<Object>} { success, wallet, account }
 */
export async function handleImportTronHDWallet(accountName, mnemonic, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importTronHDWallet(accountName, mnemonic, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Tron HD wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Tron HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * 导入 Tron 私钥
 * @param {string} accountName
 * @param {string} privateKey
 * @param {string} password
 * @param {{tronReference?: string}} [options]
 * @returns {Promise<Object>} { success, wallet, account }
 */
export async function handleImportTronPrivateKeyWallet(accountName, privateKey, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importTronPrivateKeyWallet(accountName, privateKey, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Tron private key wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Tron private key wallet failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * 派生 Tron 子账户（仅 Tron HD 钱包）
 * @param {string} walletId
 * @param {string|null} password
 * @returns {Promise<Object>} { success, account }
 */
// 子账户与主账户在同一个网络上:从钱包已有账户的 chainKey 取 reference(调用方显式给出的优先)。
// 否则测试网钱包派生的子账户会落到主网(地址前缀不同,资产也在另一条链上)。
function referenceOfWallet(walletAccounts, namespace) {
  const main = walletAccounts.find(a => (a.namespace || 'eip155') === namespace && (a.index ?? 0) === 0)
    || walletAccounts.find(a => (a.namespace || 'eip155') === namespace);
  return String(main?.chainKey || '').split(':')[1] || '';
}

export async function handleCreateTronSubAccount(walletId, password) {
  try {
    const wallet = await getWallet(walletId);
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Tron HD wallet not found' };
    }

    // 计算新索引：与 EVM 路径一致，避免 index 复用
    const walletAccounts = await getWalletAccounts(walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;

    const tronReference = referenceOfWallet(walletAccounts, 'tron');
    const subAccount = await deriveTronSubAccount(wallet, newIndex, undefined, password, tronReference ? { tronReference } : {});
    await saveAccount(subAccount);

    wallet.accountCount = (wallet.accountCount || 0) + 1;
    await saveWallet(wallet);

    if (password) {
      cachePassword(password, TIMEOUTS.PASSWORD);
    } else {
      refreshPasswordCache();
    }
    resetLockTimer();

    console.log('✅ Tron sub account created and saved:', subAccount.name);
    return { success: true, account: subAccount };
  } catch (error) {
    console.error('❌ Handle create Tron sub account failed:', error);
    return { success: false, error: error.message };
  }
}

// ==================== Solana 钱包 / 子账户（v1：ed25519 / native SOL） ====================

export async function handleCreateSolanaHDWallet(accountName, password, options = {}) {
  try {
    const { wallet, mainAccount, mnemonic } = await createSolanaHDWallet(accountName, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Solana HD wallet created and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount, mnemonic };
  } catch (error) {
    console.error('❌ Handle create Solana HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleImportSolanaHDWallet(accountName, mnemonic, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importSolanaHDWallet(accountName, mnemonic, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Solana HD wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Solana HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleImportSolanaPrivateKeyWallet(accountName, privateKey, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importSolanaPrivateKeyWallet(accountName, privateKey, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Solana private key wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Solana private key wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleCreateSolanaSubAccount(walletId, password, options = {}) {
  try {
    const wallet = await getWallet(walletId);
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Solana HD wallet not found' };
    }
    const walletAccounts = await getWalletAccounts(walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;
    const solanaReference = options?.solanaReference || referenceOfWallet(walletAccounts, 'solana');
    const subAccount = await deriveSolanaSubAccount(wallet, newIndex, undefined, password, solanaReference ? { ...options, solanaReference } : (options || {}));
    await saveAccount(subAccount);
    wallet.accountCount = (wallet.accountCount || 0) + 1;
    await saveWallet(wallet);
    if (password) {
      cachePassword(password, TIMEOUTS.PASSWORD);
    } else {
      refreshPasswordCache();
    }
    resetLockTimer();
    return { success: true, account: subAccount };
  } catch (error) {
    console.error('❌ Handle create Solana sub account failed:', error);
    return { success: false, error: error.message };
  }
}

// ==================== 知行图钱包(一把种子一个账户,无子账户) ====================

/**
 * 导入知行图钱包。source 三选一:
 *   { mnemonic, passphrase? }                 助记词
 *   { privateKey }                            64 位十六进制种子 / node keygen 明文种子文件内容
 *   { privateKey: <keystore JSON>, filePassword }  node keygen --encrypt 的加密密钥文件
 */
/**
 * 创建知行图钱包(标准派生):钱包自己生成助记词,不需要命令行。
 * 返回的 mnemonic 由界面展示给用户抄写(加密后随钱包保存,之后可在「查看助记词」里再看)。
 */
export async function handleCreateZhixingWallet(accountName, password, options = {}) {
  try {
    const { wallet, mainAccount, mnemonic } = await createZhixingWallet(accountName, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Zhixing wallet created and saved:', wallet.id, mainAccount.address);
    return { success: true, wallet, account: mainAccount, mnemonic };
  } catch (error) {
    console.error('❌ Handle create Zhixing wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleImportZhixingWallet(accountName, source, password, options = {}) {
  try {
    const built = source?.mnemonic
      ? await importZhixingMnemonicWallet(accountName, source.mnemonic, password, { passphrase: source.passphrase, ...options })
      : await importZhixingPrivateKeyWallet(accountName, source?.privateKey, password, { filePassword: source?.filePassword });
    const { wallet, mainAccount } = built;
    const existing = await getAccountList();
    if ((existing || []).some((a) => a?.namespace === 'zhixing' && String(a.address).toLowerCase() === mainAccount.address)) {
      return { success: false, error: '这个知行图账户已经在钱包里了' };
    }
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Zhixing wallet imported and saved:', wallet.id, mainAccount.address);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Zhixing wallet failed:', error);
    return { success: false, error: error.message };
  }
}

// ==================== Bitcoin 钱包 / 子账户（v1：secp256k1 / native BTC P2WPKH） ====================

export async function handleCreateBitcoinHDWallet(accountName, password, options = {}) {
  try {
    const { wallet, mainAccount, mnemonic } = await createBitcoinHDWallet(accountName, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Bitcoin HD wallet created and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount, mnemonic };
  } catch (error) {
    console.error('❌ Handle create Bitcoin HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleImportBitcoinHDWallet(accountName, mnemonic, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importBitcoinHDWallet(accountName, mnemonic, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Bitcoin HD wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Bitcoin HD wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleImportBitcoinPrivateKeyWallet(accountName, privateKey, password, options = {}) {
  try {
    const { wallet, mainAccount } = await importBitcoinPrivateKeyWallet(accountName, privateKey, password, options);
    await saveWallet(wallet);
    await saveAccount(mainAccount);
    await setSelectedAccountId(mainAccount.id);
    await rememberUnlockedAccount(mainAccount, password);
    console.log('✅ Bitcoin private key wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Bitcoin private key wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleCreateBitcoinSubAccount(walletId, password, options = {}) {
  try {
    const wallet = await getWallet(walletId);
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Bitcoin HD wallet not found' };
    }
    const walletAccounts = await getWalletAccounts(walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;
    const bip122Reference = options?.bip122Reference || referenceOfWallet(walletAccounts, 'bip122');
    const subAccount = await deriveBitcoinSubAccount(wallet, newIndex, undefined, password, bip122Reference ? { ...options, bip122Reference } : (options || {}));
    await saveAccount(subAccount);
    wallet.accountCount = (wallet.accountCount || 0) + 1;
    await saveWallet(wallet);
    if (password) {
      cachePassword(password, TIMEOUTS.PASSWORD);
    } else {
      refreshPasswordCache();
    }
    resetLockTimer();
    return { success: true, account: subAccount };
  } catch (error) {
    console.error('❌ Handle create Bitcoin sub account failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * 切换账户
 * @param {string} accountId - 要切换到的账户 ID
 * @param {string|null} password - 密码（可选，如果有缓存则不需要）
 * @returns {Promise<Object>} { success, account, requirePassword }
 */
export async function handleSwitchAccount(accountId, password = null) {
  try {
    console.log('🔄 Switching account:', accountId);

    if (isMpcAccountId(accountId)) {
      const walletId = getMpcWalletIdFromAccountId(accountId);
      const wallet = walletId ? await getMpcWalletList().then(list => list.find(item => item?.id === walletId)) : null;
      const account = buildMpcAccountView(wallet, accountId);
      if (!account) {
        throw new Error('MPC wallet not found or address not generated');
      }
      await setSelectedAccountId(accountId);
      if (!state.keyring) {
        state.keyring = new Map();
      }
      state.keyring.set(accountId, { type: 'mpc', walletId });
      resetLockTimer();
      broadcastEvent(EventType.ACCOUNTS_CHANGED, { accounts: [account.address] });
      console.log('✅ MPC account switched:', account.name);
      return {
        success: true,
        account
      };
    }

    // 获取账户信息
    const account = await getAccount(accountId);
    if (!account) {
      throw new Error('Account not found');
    }

    // 检查 keyring 中是否有该账户的私钥
    if (!state.keyring || !state.keyring.has(accountId)) {
      console.log('🔓 Account not unlocked, attempting to unlock...');

      // 尝试使用缓存的密码
      const cachedPassword = getCachedPassword();
      const passwordToUse = password || cachedPassword;

      if (!passwordToUse) {
        // 没有密码，需要用户输入
        console.log('⚠️ No password available, user input required');
        return {
          success: false,
          error: 'Password required to unlock account',
          requirePassword: true
        };
      }

      // 使用密码解锁该账户
      try {
        console.log('🔓 Unlocking account with', password ? 'provided password' : 'cached password');
        const walletInstance = await createWalletInstance(account, passwordToUse);

        if (!state.keyring) {
          state.keyring = new Map();
        }
        state.keyring.set(accountId, walletInstance);

        // 如果使用的是缓存的密码，刷新缓存时间
        if (!password && cachedPassword) {
          refreshPasswordCache();
        }

        // 如果提供了新密码，更新缓存
        if (password) {
          cachePassword(password, TIMEOUTS.PASSWORD);
        }

        console.log('✅ Account unlocked successfully');
        notifyUnlocked('internal');

      } catch (error) {
        console.error('❌ Failed to unlock account:', error);

        // 如果使用缓存密码失败，清除缓存
        if (!password && cachedPassword) {
          console.log('🔒 Cached password invalid, clearing cache');
          clearPasswordCache();
        }

        // 返回需要密码的错误
        return {
          success: false,
          error: 'Invalid password or failed to unlock account',
          requirePassword: true
        };
      }
    } else {
      console.log('✅ Account already unlocked');

      // 刷新密码缓存时间
      refreshPasswordCache();
    }

    // 更新当前选择的账户 ID
    await setSelectedAccountId(accountId);

    // 重置锁定计时器
    resetLockTimer();

    // 通知所有连接的页面
    broadcastEvent(EventType.ACCOUNTS_CHANGED, { accounts: [account.address] });

    console.log('✅ Account switched:', account.name);

    return {
      success: true,
      account: toPublicAccount(account)
    };

  } catch (error) {
    console.error('❌ Switch account failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * 获取当前选中的账户
 * @returns {Promise<Object>} { success, account }
 */
export async function handleGetCurrentAccount() {
  try {
    let account = await getSelectedAccount();
    if (!account) {
      const accounts = await getAccountList();
      account = accounts.length > 0 ? accounts[0] : null;
    }

    return { success: true, account: toPublicAccount(account) };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to get current account' };
  }
}

/**
 * 获取账户信息
 * @param {string} accountId
 * @returns {Promise<Object>} { success, account }
 */
export async function handleGetAccountById(accountId) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }

  try {
    const mpcWalletId = getMpcWalletIdFromAccountId(accountId);
    if (mpcWalletId) {
      const account = buildMpcAccountView(await getMpcWallet(mpcWalletId));
      return { success: true, account };
    }
    const account = await getAccount(accountId);
    return { success: true, account: account || null };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to get account' };
  }
}

/**
 * 更新账户名称
 * @param {string} accountId
 * @param {string} newName
 * @returns {Promise<Object>} { success, account }
 */
export async function handleUpdateAccountName(accountId, newName) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }

  if (!newName || !newName.trim()) {
    return { success: false, error: 'newName is required' };
  }

  const nameValidation = validateAccountName(newName.trim());
  if (!nameValidation.valid) {
    return { success: false, error: nameValidation.error || 'invalid account name' };
  }

  try {
    const mpcWalletId = getMpcWalletIdFromAccountId(accountId);
    if (mpcWalletId) {
      const wallet = await getMpcWallet(mpcWalletId);
      if (!wallet) {
        return { success: false, error: 'account not found' };
      }
      const updatedWallet = {
        ...wallet,
        name: newName.trim(),
        updatedAt: getTimestamp()
      };
      await saveMpcWallet(updatedWallet);
      return { success: true, account: buildMpcAccountView(updatedWallet) };
    }
    const account = await getAccount(accountId);
    if (!account) {
      return { success: false, error: 'account not found' };
    }

    const updatedAccount = {
      ...account,
      name: newName.trim(),
      nameUpdatedAt: getTimestamp()
    };

    await updateAccount(updatedAccount);

    return { success: true, account: updatedAccount };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to update account name' };
  }
}

export async function handleUpdateAccountUsername(accountId, username) {
  const value = String(username || '').trim();
  if (!accountId) return { success: false, error: 'accountId is required' };
  const validation = validateUsername(value);
  if (!validation.valid) return { success: false, error: validation.error };
  try {
    const account = await getAccount(accountId);
    if (!account) return { success: false, error: 'account not found' };
    const updatedAccount = { ...account, username: value, usernameUpdatedAt: getTimestamp() };
    await updateAccount(updatedAccount);
    return { success: true, account: updatedAccount };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to update username' };
  }
}

export async function handleGetProfile() {
  return { success: true, profile: { email: '', emailUpdatedAt: 0, emailVerified: false } };
}

// Re-derive an HD sub-account using the chain that matches its namespace.
// Used when restoring an account-backup file so non-EVM (Tron/Solana/Bitcoin)
// sub-accounts are not mis-derived as EVM. reference (BTC testnet / Solana
// devnet / Tron shasta…) is parsed from chainKey; v1 entries without namespace
// fall back to EVM. Returns null for unknown namespaces (caller skips).
// 按主账户的链恢复 HD 钱包(与 deriveSubAccountByNamespace 对应);v1 备份没有 namespace,按以太坊处理。
function importHDWalletByNamespace(name, mnemonic, password, meta) {
  const namespace = String(meta?.namespace || 'eip155').toLowerCase();
  const reference = String(meta?.chainKey || '').split(':')[1] || '';
  switch (namespace) {
    case 'tron':
      return importTronHDWallet(name, mnemonic, password, reference ? { tronReference: reference } : {});
    case 'solana':
      return importSolanaHDWallet(name, mnemonic, password, reference ? { solanaReference: reference } : {});
    case 'bip122':
    case 'utxo':
      return importBitcoinHDWallet(name, mnemonic, password, reference ? { bip122Reference: reference } : {});
    case 'zhixing':
      // 知行图的 HD 钱包:按记下来的派生规则与账户序号恢复,才能得到同一把钥匙
      return importZhixingMnemonicWallet(name, mnemonic, password, {
        passphrase: meta?.passphrase || '',
        account: Number.isInteger(meta?.zhixingAccount) ? meta.zhixingAccount : 0
      });
    case 'eip155':
      return importHDWallet(name, mnemonic, password);
    default:
      console.warn(`[ImportAccounts] unknown HD wallet namespace "${namespace}", skipping`);
      return null;
  }
}

function deriveSubAccountByNamespace(wallet, index, meta, password) {
  const namespace = String(meta?.namespace || 'eip155').toLowerCase();
  const name = meta?.name;
  const reference = String(meta?.chainKey || '').split(':')[1] || '';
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
      console.warn(`[ImportAccounts] unknown account namespace "${namespace}" at index ${index}, skipping`);
      return null;
  }
}
export { deriveSubAccountByNamespace };

// Restore a single-key (IMPORTED) wallet using the chain that matches its
// namespace, so a non-EVM private-key wallet (Tron/Solana/Bitcoin) isn't
// re-imported as EVM. reference is parsed from chainKey; v1 entries without
// namespace fall back to EVM. Returns null for unknown namespaces (caller skips).
function importPrivateKeyWalletByNamespace(name, privateKey, password, meta) {
  const namespace = String(meta?.namespace || 'eip155').toLowerCase();
  const reference = String(meta?.chainKey || '').split(':')[1] || '';
  switch (namespace) {
    case 'tron':
      return importTronPrivateKeyWallet(name, privateKey, password, reference ? { tronReference: reference } : {});
    case 'solana':
      return importSolanaPrivateKeyWallet(name, privateKey, password, reference ? { solanaReference: reference } : {});
    case 'bip122':
    case 'utxo':
      return importBitcoinPrivateKeyWallet(name, privateKey, password, reference ? { bip122Reference: reference } : {});
    case 'zhixing':
      return importZhixingPrivateKeyWallet(name, privateKey, password);
    case 'eip155':
      return importPrivateKeyWallet(name, privateKey, password);
    default:
      console.warn(`[ImportAccounts] unknown wallet namespace "${namespace}", skipping private-key import`);
      return null;
  }
}

// Family-aware single-key wallet import that returns the handler envelope
// ({ success, wallet, account }). Used by custody restore so a non-EVM
// private-key wallet is re-imported on the correct chain.
export function handleImportPrivateKeyWalletByNamespace(name, privateKey, password, meta) {
  const namespace = String(meta?.namespace || 'eip155').toLowerCase();
  const reference = String(meta?.chainKey || '').split(':')[1] || '';
  switch (namespace) {
    case 'tron':
      return handleImportTronPrivateKeyWallet(name, privateKey, password, reference ? { tronReference: reference } : {});
    case 'solana':
      return handleImportSolanaPrivateKeyWallet(name, privateKey, password, reference ? { solanaReference: reference } : {});
    case 'bip122':
    case 'utxo':
      return handleImportBitcoinPrivateKeyWallet(name, privateKey, password, reference ? { bip122Reference: reference } : {});
    case 'zhixing':
      return handleImportZhixingWallet(name, { privateKey }, password);
    case 'eip155':
      return handleImportPrivateKeyWallet(name, privateKey, password);
    default:
      return Promise.resolve({ success: false, error: `不支持的账户类型: ${namespace}` });
  }
}

/**
 * 导出账户备份文件(`yeying-wallet-accounts` v2)。
 *
 * `options.walletId` 给了就**只导那一个钱包**(「⋯」菜单里单个钱包的「加密导出」用这个);
 * 不给就导全部本地钱包(页面头部「导出钱包」用这个)。
 * `options.identityPassword` 是 Wallet Identity 的旧口令(改过密码的钱包要)。
 */
export async function handleExportAccountsFile(password, identityEndpoint = '', options = {}) {
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    return { success: false, error: 'password is required' };
  }
  const onlyWalletId = String(options?.walletId || '').trim();
  try {
    const wallets = await getWallets();
    const identities = await getIdentities();
    const selectedIdentityId = await getValue(IdentityStorageKeys.SELECTED_IDENTITY, null);
    const selectedAccount = await getSelectedAccount();
    const exportedWallets = [];
    const exportedIdentities = [];
    let selectedWalletAccounts = [];
    for (const wallet of Object.values(wallets || {})) {
      if (wallet.type !== WALLET_TYPE.HD && wallet.type !== WALLET_TYPE.IMPORTED) continue;
      if (onlyWalletId && wallet.id !== onlyWalletId) continue;
      const accounts = (await getWalletAccounts(wallet.id)).sort((a, b) => (a.index || 0) - (b.index || 0));
      if (accounts.length === 0) continue;
      if (onlyWalletId) selectedWalletAccounts = accounts;
      const entry = {
        type: wallet.type,
        name: wallet.name || '',
        accounts: accounts.map(account => ({
          index: Number.isInteger(account.index) ? account.index : 0,
          name: account.name || '',
          namespace: account.namespace || 'eip155',
          chainKey: account.chainKey || '',
          coinType: Number.isInteger(account.coinType) ? account.coinType : undefined,
          zhixingAccount: Number.isInteger(account.zhixingAccount) ? account.zhixingAccount : undefined,
          address: account.address || '',
          username: account.username || '',
          usernameUpdatedAt: account.usernameUpdatedAt || 0
        }))
      };
      if (wallet.type === WALLET_TYPE.HD) {
        entry.mnemonic = await getWalletMnemonic(wallet, password);
      } else {
        entry.privateKeys = [];
        for (const account of accounts) {
          entry.privateKeys.push(await getAccountPrivateKey(account, password));
        }
      }
      exportedWallets.push(entry);
    }
    if (exportedWallets.length === 0) {
      return { success: false, error: onlyWalletId ? '这个钱包没有可导出的本地账户' : '没有可导出的本地账户' };
    }
    const legacyIdentityPassword = String(options?.identityPassword || '');
    let repairedIdentities = 0;
    for (const identity of Object.values(identities || {})) {
      if (!identity?.document?.walletIdentityId) continue;
      if (onlyWalletId && !identityIsLinkedToWalletAccounts(identity.credentials, selectedWalletAccounts)) continue;
      if (!identity.encryptedKeyMaterial) {
        return { success: false, error: `钱包身份 ${identity.document.walletIdentityId} 缺少加密密钥材料` };
      }
      validateIdentityDocument(identity.document);
      const decrypted = await decryptIdentityForBackup(identity, password, legacyIdentityPassword);
      if (!decrypted.keyMaterial) {
        const needsLegacyPassword = Boolean(decrypted.passwordRequired);
        return {
          success: false,
          error: needsLegacyPassword
            ? (legacyIdentityPassword ? '修改前的钱包密码不正确，无法恢复 Wallet Identity' : 'Wallet Identity 仍由修改前的钱包密码保护，请输入旧钱包密码后重试')
            : (decrypted.error?.message || 'Wallet Identity 密钥材料无效'),
          requirePassword: needsLegacyPassword,
          identityPasswordRequired: needsLegacyPassword
        };
      }
      const { privateJwk, recoveryPrivateJwk } = decrypted.keyMaterial;
      const {
        encryptedKeyMaterial: _encryptedKeyMaterial,
        privateJwk: _privateJwk,
        recoveryPrivateJwk: _recoveryPrivateJwk,
        ...publicRecord
      } = identity;
      exportedIdentities.push({
        ...publicRecord,
        encryptedKeyMaterial: await encryptObject({ privateJwk, recoveryPrivateJwk }, password)
      });
      if (decrypted.usedLegacyPassword) repairedIdentities += 1;
    }
    const payload = {
      format: 'yeying-wallet-accounts',
      version: 2,
      exportedAt: getTimestamp(),
      wallets: exportedWallets,
      identities: exportedIdentities,
      selectedIdentityId: onlyWalletId
        ? (exportedIdentities.some(identity => identity.document.walletIdentityId === selectedIdentityId)
          ? selectedIdentityId
          : exportedIdentities[0]?.document?.walletIdentityId || '')
        : selectedIdentityId,
      selectedAddress: onlyWalletId
        ? (selectedWalletAccounts.some(account => account.id === selectedAccount?.id)
          ? selectedAccount.address
          : selectedWalletAccounts[0]?.address || '')
        : selectedAccount?.address || ''
    };
    const normalizedIdentityEndpoint = normalizeIdentityNodeEndpoint(identityEndpoint);
    if (normalizedIdentityEndpoint) payload.identityEndpoint = normalizedIdentityEndpoint;
    return {
      success: true,
      file: {
        format: payload.format,
        version: payload.version,
        cipher: 'AES-GCM',
        ciphertext: await encryptObject(payload, password)
      },
      walletCount: exportedWallets.length,
      accountCount: exportedWallets.reduce((sum, wallet) => sum + wallet.accounts.length, 0),
      identityCount: exportedIdentities.length,
      repairedIdentities
    };
  } catch (error) {
    return { success: false, error: error.message || '导出账户失败' };
  }
}

/**
 * 钱包里已有本地钱包时,确认 password 就是当前钱包密码:能解开任意一个已有钱包的助记词或私钥即可。
 * 钱包为空时返回 true(首次导入由这次的密码决定钱包密码)。
 */
async function isCurrentWalletPassword(password) {
  const wallets = Object.values(await getWallets() || {});
  const local = wallets.filter(w => w?.type === WALLET_TYPE.HD || w?.type === WALLET_TYPE.IMPORTED);
  if (local.length === 0) return true;
  for (const wallet of local) {
    try {
      if (wallet.type === WALLET_TYPE.HD && wallet.encryptedMnemonic) {
        await decryptString(wallet.encryptedMnemonic, password);
        return true;
      }
      const [account] = await getWalletAccounts(wallet.id);
      if (account?.encryptedPrivateKey) {
        await decryptString(account.encryptedPrivateKey, password);
        return true;
      }
    } catch {
      return false; // 已有密文解不开:不是当前钱包密码
    }
  }
  return false;
}

// 导入去重用的键:规整失败时(返回空串)退回「链 + 原地址」,不能让所有认不出的地址共用一个空键,
// 否则第一个之后的账户都会被当成重复而静默跳过。
function importDedupeKey(address, namespace) {
  return normalizeAddressForFamily(address, namespace) || `${namespace || 'eip155'}:${String(address || '')}`;
}

function normalizeMnemonicForComparison(mnemonic) {
  return String(mnemonic || '').trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

export async function handleImportAccountsFile(file, localPassword, options = {}) {
  if (!file || file.format !== 'yeying-wallet-accounts' || ![1, 2].includes(file.version) || !file.ciphertext) {
    return { success: false, error: '不支持的账户备份文件' };
  }
  // Older callers supplied one password for both the file and the local wallet.
  const backupPassword = options?.backupPassword ?? localPassword;
  if (typeof localPassword !== 'string' || localPassword.length < MIN_PASSWORD_LENGTH) {
    return { success: false, error: '本机钱包密码至少需要8位字符' };
  }
  if (typeof backupPassword !== 'string' || backupPassword.length < MIN_PASSWORD_LENGTH) {
    return { success: false, error: '备份文件密码至少需要8位字符' };
  }
  try {
    if (!(await isCurrentWalletPassword(localPassword))) {
      return { success: false, error: '本机钱包密码不正确' };
    }
    let payload;
    try {
      payload = await decryptObject(file.ciphertext, backupPassword);
    } catch {
      return { success: false, error: '备份文件密码不正确或文件已损坏' };
    }
    if (payload?.format !== 'yeying-wallet-accounts' || ![1, 2].includes(payload?.version) || !Array.isArray(payload.wallets)) {
      return { success: false, error: '账户备份内容无效' };
    }
    const existingAccounts = Object.values(await getAccounts())
      .filter(account => account?.address);
    const existingAddresses = new Set(
      existingAccounts
        .map(account => importDedupeKey(account.address, account.namespace))
    );
    let imported = 0;
    let skipped = 0;
    let firstImportedAccountId = '';
    const identitiesToImport = [];
    const identityFailures = [];
    const legacyIdentityPassword = String(options?.identityPassword || '');
    const skipInvalidIdentities = Boolean(options?.skipInvalidIdentities);
    for (const identity of Array.isArray(payload.identities) ? payload.identities : []) {
      if (!identity?.document?.walletIdentityId) continue;
      const identityId = identity.document.walletIdentityId;
      try {
        if (!identity.encryptedKeyMaterial) {
          throw new Error(`钱包身份 ${identityId} 缺少加密密钥材料`);
        }
        validateIdentityDocument(identity.document);
        const decrypted = await decryptIdentityForBackup(identity, backupPassword, legacyIdentityPassword);
        if (!decrypted.keyMaterial) {
          if (decrypted.passwordRequired && !skipInvalidIdentities) {
            return {
              success: false,
              error: legacyIdentityPassword
                ? '修改前的钱包密码不正确，无法恢复 Wallet Identity'
                : '备份中的 Wallet Identity 仍由修改前的钱包密码保护',
              requirePassword: true,
              identityPasswordRequired: true
            };
          }
          throw decrypted.error || new Error(`钱包身份 ${identityId} 无法解密`);
        }
        const { privateJwk, recoveryPrivateJwk } = decrypted.keyMaterial;
        const {
          encryptedKeyMaterial: _encryptedKeyMaterial,
          privateJwk: _privateJwk,
          recoveryPrivateJwk: _recoveryPrivateJwk,
          ...publicRecord
        } = identity;
        identitiesToImport.push({
          ...publicRecord,
          encryptedKeyMaterial: await encryptObject({ privateJwk, recoveryPrivateJwk }, localPassword)
        });
      } catch (error) {
        identityFailures.push({ identityId, error: error?.message || '身份材料无效' });
      }
    }
    for (const source of payload.wallets) {
      const sourceAccounts = Array.isArray(source.accounts) ? source.accounts : [];
      if (source.type === WALLET_TYPE.HD && source.mnemonic) {
        const firstMeta = sourceAccounts.find(account => account.index === 0) || sourceAccounts[0] || {};
        // 按主账户的链恢复:波场 / 索拉纳 / 比特币 HD 钱包不能被当成以太坊 HD 钱包重建
        const preview = await importHDWalletByNamespace(firstMeta.name || '导入账户', source.mnemonic, localPassword, firstMeta);
        if (!preview) { skipped += sourceAccounts.length || 1; continue; }
        const mainAccountKey = importDedupeKey(preview.mainAccount.address, preview.mainAccount.namespace);
        let matchingExistingWallet = null;
        if (existingAddresses.has(mainAccountKey)) {
          for (const account of existingAccounts) {
            if (importDedupeKey(account.address, account.namespace) !== mainAccountKey || account.index !== 0) continue;
            const wallet = await getWallet(account.walletId);
            if (!wallet || wallet.type !== WALLET_TYPE.HD) continue;
            try {
              const localMnemonic = await getWalletMnemonic(wallet, localPassword);
              if (normalizeMnemonicForComparison(localMnemonic) === normalizeMnemonicForComparison(source.mnemonic)) {
                matchingExistingWallet = wallet;
                break;
              }
            } catch {
              // An address match alone is insufficient to merge accounts into a wallet
              // whose local mnemonic cannot be verified with the current password.
            }
          }
        }

        if (existingAddresses.has(mainAccountKey) && !matchingExistingWallet) {
          skipped += sourceAccounts.length || 1;
          continue;
        }

        const targetWallet = matchingExistingWallet || preview.wallet;
        const mergingExistingWallet = Boolean(matchingExistingWallet);
        if (!mergingExistingWallet) {
          targetWallet.name = source.name || targetWallet.name;
          await saveWallet(targetWallet);
          Object.assign(preview.mainAccount, {
            name: firstMeta.name || preview.mainAccount.name,
            username: firstMeta.username || '',
            usernameUpdatedAt: firstMeta.usernameUpdatedAt || 0
          });
          await saveAccount(preview.mainAccount);
          existingAccounts.push(preview.mainAccount);
          if (!firstImportedAccountId) firstImportedAccountId = preview.mainAccount.id;
          existingAddresses.add(mainAccountKey);
          imported += 1;
        } else {
          // Reuse the matching local HD wallet so missing derived accounts join
          // its existing walletId instead of creating a second wallet record.
          skipped += 1;
          if (!targetWallet.name && source.name) targetWallet.name = source.name;
        }

        const walletAccountsByIndex = new Map(
          existingAccounts
            .filter(account => account.walletId === targetWallet.id && Number.isInteger(account.index))
            .map(account => [account.index, account])
        );
        for (const meta of sourceAccounts.filter(account => Number.isInteger(account.index) && account.index > 0).sort((a, b) => a.index - b.index)) {
          const account = await deriveSubAccountByNamespace(targetWallet, meta.index, meta, localPassword);
          if (!account) { skipped += 1; continue; }
          const accountAtIndex = walletAccountsByIndex.get(meta.index);
          if (accountAtIndex) {
            // Keep an existing account at this HD index intact. A matching address
            // is a duplicate, while a mismatch needs manual resolution.
            skipped += 1;
            continue;
          }
          if (existingAddresses.has(importDedupeKey(account.address, account.namespace))) { skipped += 1; continue; }
          account.username = meta.username || '';
          account.usernameUpdatedAt = meta.usernameUpdatedAt || 0;
          await saveAccount(account);
          existingAccounts.push(account);
          walletAccountsByIndex.set(account.index, account);
          existingAddresses.add(importDedupeKey(account.address, account.namespace));
          imported += 1;
          if (!firstImportedAccountId) firstImportedAccountId = account.id;
          targetWallet.accountCount = Math.max(targetWallet.accountCount || 1, meta.index + 1);
        }
        const highestAccountIndex = Array.from(walletAccountsByIndex.keys())
          .reduce((highest, index) => Math.max(highest, index), 0);
        targetWallet.accountCount = Math.max(targetWallet.accountCount || 1, highestAccountIndex + 1);
        await saveWallet(targetWallet);
      } else if (source.type === WALLET_TYPE.IMPORTED && Array.isArray(source.privateKeys)) {
        for (let index = 0; index < source.privateKeys.length; index += 1) {
          const meta = sourceAccounts[index] || {};
          const preview = await importPrivateKeyWalletByNamespace(meta.name || '导入账户', source.privateKeys[index], localPassword, meta);
          if (!preview) { skipped += 1; continue; }
          if (existingAddresses.has(importDedupeKey(preview.mainAccount.address, preview.mainAccount.namespace))) { skipped += 1; continue; }
          preview.wallet.name = source.name || preview.wallet.name;
          preview.mainAccount.username = meta.username || '';
          preview.mainAccount.usernameUpdatedAt = meta.usernameUpdatedAt || 0;
          await saveWallet(preview.wallet);
          await saveAccount(preview.mainAccount);
          if (!firstImportedAccountId) firstImportedAccountId = preview.mainAccount.id;
          existingAddresses.add(importDedupeKey(preview.mainAccount.address, preview.mainAccount.namespace));
          imported += 1;
        }
      }
    }
    if (imported === 0 && skipped === 0) return { success: false, error: '备份文件中没有可导入的账户' };
    for (const identity of identitiesToImport) {
      await saveIdentity(identity.document.walletIdentityId, identity);
    }
    let selectedImportedAccount = null;
    if (payload.selectedAddress) {
      const importedAccounts = await getAccountList();
      selectedImportedAccount = importedAccounts.find(item =>
        compareAddresses(item?.address, payload.selectedAddress, item?.namespace || 'eip155')) || null;
      if (selectedImportedAccount?.id) await setSelectedAccountId(selectedImportedAccount.id);
    }
    const selectedNamespace = selectedImportedAccount?.namespace || 'eip155';
    const selectedRawAddress = String(selectedImportedAccount?.address || payload.selectedAddress || '');
    const selectedChainKey = selectedImportedAccount?.chainKey || `eip155:${selectedImportedAccount?.chainId || 1}`;
    const linkedIdentity = identitiesToImport.find(identity => (identity.credentials || []).some(item => {
      const token = item?.credential || item?.jwt || (typeof item === 'string' ? item : '');
      const encoded = String(token).split('.')[1];
      if (!encoded) return false;
      try {
        const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const credentialPayload = JSON.parse(atob(`${normalized}${'='.repeat((4 - normalized.length % 4) % 4)}`));
        const types = Array.isArray(credentialPayload?.vc?.type)
          ? credentialPayload.vc.type
          : [credentialPayload?.vc?.type];
        const subject = credentialPayload?.vc?.credentialSubject || {};
        return types.includes('WalletAccountCredential')
          && subject.chainKey === selectedChainKey
          && compareAddresses(subject.address, selectedRawAddress, selectedNamespace);
      } catch { return false; }
    }));
    const preferredIdentityId = linkedIdentity?.document?.walletIdentityId
      || (payload.selectedIdentityId && identitiesToImport.some(item => item?.document?.walletIdentityId === payload.selectedIdentityId)
        ? payload.selectedIdentityId
        : '');
    if (preferredIdentityId) {
      await setValue(IdentityStorageKeys.SELECTED_IDENTITY, preferredIdentityId);
    }
    const result = {
      success: true,
      imported,
      skipped,
      importedIdentities: identitiesToImport.length,
      skippedIdentities: identityFailures.length,
      warnings: identityFailures.length > 0 ? [identityWarning(identityFailures.length)] : []
    };
    const importedIdentityEndpoint = normalizeIdentityNodeEndpoint(payload.identityEndpoint);
    if (importedIdentityEndpoint) result.identityEndpoint = importedIdentityEndpoint;
    return result;
  } catch (error) {
    return { success: false, error: error.message || '密码错误或备份文件损坏' };
  }
}

/**
 * 删除账户
 * @param {string} accountId
 * @param {string} password
 * @returns {Promise<Object>} { success }
 */
export async function handleDeleteAccount(accountId, password) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }

  if (!password) {
    return { success: false, error: 'password is required' };
  }

  try {
    const account = await getAccount(accountId);
    if (!account) {
      return { success: false, error: 'account not found' };
    }

    await getAccountPrivateKey(account, password);

    await deleteAccount(accountId);

    if (state.keyring?.has(accountId)) {
      state.keyring.delete(accountId);
      if (state.keyring.size === 0) {
        state.keyring = null;
      }
    }

    const selectedAccountId = await getSelectedAccountId();
    if (selectedAccountId === accountId) {
      const accounts = await getAccountList();
      if (accounts.length > 0) {
        await setSelectedAccountId(accounts[0].id);
      } else {
        await clearSelectedAccount();
      }
    }

    if (account.walletId) {
      const wallet = await getWallet(account.walletId);
      if (wallet) {
        const walletAccounts = await getWalletAccounts(account.walletId);
        if (walletAccounts.length === 0) {
          await deleteWallet(account.walletId);
        } else {
          wallet.accountCount = walletAccounts.length;
          await saveWallet(wallet);
        }
      }
    }

    return { success: true };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to delete account' };
  }
}

/**
 * 导出账户私钥
 * @param {string} accountId
 * @param {string} password
 * @returns {Promise<Object>} { success, privateKey }
 */
export async function handleExportPrivateKey(accountId, password) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }

  if (!password) {
    return { success: false, error: 'password is required' };
  }

  try {
    const account = await getAccount(accountId);
    if (!account) {
      return { success: false, error: 'account not found' };
    }

    const privateKey = await getAccountPrivateKey(account, password);
    return { success: true, privateKey };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to export private key' };
  }
}

/**
 * 导出钱包助记词
 * @param {string} walletId
 * @param {string} password
 * @returns {Promise<Object>} { success, mnemonic }
 */
export async function handleExportMnemonic(walletId, password) {
  if (!walletId) {
    return { success: false, error: 'walletId is required' };
  }

  if (!password) {
    return { success: false, error: 'password is required' };
  }

  try {
    const wallet = await getWallet(walletId);
    if (!wallet) {
      return { success: false, error: 'wallet not found' };
    }

    const mnemonic = await getWalletMnemonic(wallet, password);
    return { success: true, mnemonic };
  } catch (error) {
    return { success: false, error: error.message || 'Failed to export mnemonic' };
  }
}

/** 文件名里用的名字:去掉路径分隔符与控制字符,其余原样(中文名也能用)。 */
function sanitizeFileNamePart(name) {
  return String(name || '')
    .replace(/[\/\x00-\x1f<>:"|?*]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * 导出一个账户的**加密密钥文件**(通用格式)。
 *
 * 适用所有链:所有链的私钥都是 `0x` + 64 位小写十六进制(EVM/Tron/Bitcoin 是
 * secp256k1 标量,Solana 与知行图是 ed25519 种子),所以不需要按链分支——
 * 只要把 namespace/chainKey 一起带上,消费方才知道怎么解释。
 *
 * 文件格式:
 *   { format: "yeying-wallet-key", version: 1, chain: {namespace, chainKey, curve},
 *     address, derivationPath?, cipher: "AES-GCM", ciphertext: "v2.<base64>" }
 * 密文用钱包自己的 `encryptString`(AES-256-GCM + PBKDF2),口令是**文件自己的**
 * 口令(与钱包密码无关)。
 *
 * 知行图账户另有专用格式(Web3 Secret Storage v3,链侧工具只认那个)——
 * 见 `handleExportZhixingKeystore`。这个通用格式**不能**给知行图用:
 * 链侧工具读不了。
 *
 * @param {string} accountId 账户 id
 * @param {string} password 钱包密码(用来解开账户的私钥)
 * @param {string} filePassword 密钥文件的口令(至少 8 个字符)
 * @returns {Promise<Object>} { success, keystore, filename, address }
 */
export async function handleExportAccountKeyfile(accountId, password, filePassword) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }
  if (!password) {
    return { success: false, error: 'password is required' };
  }
  if (!filePassword || filePassword.length < 8) {
    return { success: false, error: '密钥文件的口令至少需要8位字符' };
  }

  try {
    const account = await getAccount(accountId);
    if (!account) {
      return { success: false, error: 'account not found' };
    }
    // MPC 钱包的密钥分片不在这里(在 MPC_KEY_SHARES),导不出单个私钥
    if (!account.encryptedPrivateKey) {
      return { success: false, error: '这个账户没有可导出的私钥' };
    }
    const secret = await getAccountPrivateKey(account, password);
    const bare = String(secret).replace(/^0x/i, '').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(bare)) {
      return { success: false, error: '账户的私钥格式不对,无法导出' };
    }
    const namespace = String(account.namespace || 'eip155').toLowerCase();
    const payload = {
      format: 'yeying-wallet-key',
      version: 1,
      chain: {
        namespace,
        chainKey: String(account.chainKey || ''),
        // 曲线只是提示:Solana 与知行图是 ed25519 种子,其余是 secp256k1 标量
        curve: (namespace === 'solana' || namespace === 'zhixing') ? 'ed25519-seed' : 'secp256k1'
      },
      address: String(account.address || '').toLowerCase(),
      exportedAt: getTimestamp()
    };
    if (account.derivationPath) payload.derivationPath = account.derivationPath;
    const file = {
      format: payload.format,
      version: payload.version,
      chain: payload.chain,
      address: payload.address,
      ...(payload.derivationPath ? { derivationPath: payload.derivationPath } : {}),
      cipher: 'AES-GCM',
      ciphertext: await encryptString(secret, filePassword)
    };
    const date = new Date().toISOString().slice(0, 10);
    const label = sanitizeFileNamePart(account.name || '') || sanitizeFileNamePart(file.address) || 'account';
    return {
      success: true,
      keystore: JSON.stringify(file, null, 2),
      address: file.address,
      filename: `wallet-key-${label}-${date}.json`
    };
  } catch (error) {
    return { success: false, error: error.message || '导出密钥文件失败' };
  }
}

/**
 * 导出一个知行图账户的**加密密钥文件**(Web3 Secret Storage v3),
 * 格式与知行图节点的 `node keygen --encrypt` / `node encrypt-key` 完全一致。
 *
 * 为什么要有这个:链侧的签名工具(`node encode-knowledge-op --key-file`、
 * 命令行 `zx`)认的是这个格式或裸 64 位十六进制种子。之前钱包只能导出自己的
 * 备份格式(`yeying-wallet-accounts`),链侧读不了——从钱包到链侧工具只能手工
 * 复制私钥。有了这个,钱包可以直接导出链侧能用的文件。
 *
 * 口令是**这个密钥文件自己的**口令(与钱包密码无关):用户拿着文件和口令去链侧,
 * 链侧用这个口令解开。链侧不会知道钱包密码,钱包也不需要知道链侧的口令。
 *
 * @param {string} accountId 知行图账户 id
 * @param {string} password 钱包密码(用来解开账户的私钥)
 * @param {string} filePassword 密钥文件的口令(至少 8 个字符)
 * @returns {Promise<Object>} { success, keystore, filename, pubkey }
 */
export async function handleExportZhixingKeystore(accountId, password, filePassword) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }
  if (!password) {
    return { success: false, error: 'password is required' };
  }
  if (!filePassword || filePassword.length < 8) {
    return { success: false, error: '密钥文件的口令至少需要8位字符' };
  }

  try {
    const account = await getAccount(accountId);
    if (!account) {
      return { success: false, error: 'account not found' };
    }
    if (account.namespace !== 'zhixing') {
      return { success: false, error: '只有知行图账户可以导出知行图密钥文件' };
    }
    const seedHex = await getAccountPrivateKey(account, password);
    // 钱包里存的是 `0x` 开头的十六进制;密钥文件里要的是裸 32 字节
    const bare = String(seedHex).replace(/^0x/i, '').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(bare)) {
      return { success: false, error: '账户的私钥格式不对,无法导出' };
    }
    const seed = new Uint8Array(32);
    for (let i = 0; i < 32; i++) seed[i] = parseInt(bare.slice(i * 2, i * 2 + 2), 16);
    const keystore = await encryptZhixingKeystore(seed, filePassword);
    seed.fill(0);
    const date = new Date().toISOString().slice(0, 10);
    // 文件名带上账户名称,便于一个人导多个账户时分辨(也便于组织者对上是谁的密钥)
    const label = sanitizeFileNamePart(account.name || '') || account.address || 'account';
    return {
      success: true,
      keystore,
      pubkey: String(account.address || '').toLowerCase(),
      filename: `zhixing-keystore-${label}-${date}.json`
    };
  } catch (error) {
    return { success: false, error: error.message || '导出知行图密钥文件失败' };
  }
}

/**
 * 修改密码
 * @param {string} oldPassword
 * @param {string} newPassword
 * @returns {Promise<Object>} { success, updatedWallets, updatedAccounts }
 */
export async function changePassword(oldPassword, newPassword) {
  if (!oldPassword || oldPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error('旧密码至少需要8位字符');
  }
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error('新密码至少需要8位字符');
  }
  if (oldPassword === newPassword) {
    throw new Error('新密码不能与旧密码相同');
  }

  const walletsMap = await getWallets();
  const wallets = Object.values(walletsMap || {});
  if (wallets.length === 0) {
    throw new Error('钱包不存在');
  }

  // 1) 先在内存中重加密所有钱包与账户。任一步失败立即抛出，此时尚未写入任何存储，
  //    状态保持旧密码不变（天然回滚）。
  const nextWalletsMap = { ...walletsMap };
  const nextAccountsMap = { ...(await getAccounts()) };
  const identitiesMap = await getIdentities();
  const nextIdentitiesMap = { ...identitiesMap };
  let updatedWallets = 0;
  let updatedAccounts = 0;

  // Identity controller keys are protected by the same wallet password. Re-wrap
  // them before the atomic storage write so a password change cannot leave an
  // identity that only accepts the old password.
  for (const [identityId, identity] of Object.entries(identitiesMap || {})) {
    if (!identity?.encryptedKeyMaterial) {
      throw new Error(`钱包身份 ${identityId} 缺少加密密钥材料`);
    }
    const keyMaterial = await decryptIdentityKeyMaterial(identity, oldPassword);
    if (!keyMaterial?.privateJwk || !keyMaterial?.recoveryPrivateJwk) {
      throw new Error(`钱包身份 ${identityId} 的密钥材料不完整`);
    }
    nextIdentitiesMap[identityId] = {
      ...identity,
      encryptedKeyMaterial: await encryptObject({
        privateJwk: keyMaterial.privateJwk,
        recoveryPrivateJwk: keyMaterial.recoveryPrivateJwk
      }, newPassword)
    };
  }

  for (const wallet of wallets) {
    if (!wallet?.id) continue;
    const accounts = await getWalletAccounts(wallet.id);
    if (!accounts || accounts.length === 0) {
      throw new Error('没有账户需要更新');
    }

    const updated = await changeWalletPassword(
      wallet,
      accounts,
      oldPassword,
      newPassword
    );

    if (updated?.wallet) {
      nextWalletsMap[updated.wallet.id] = updated.wallet;
      updatedWallets += 1;
    }
    for (const account of updated?.accounts || []) {
      nextAccountsMap[account.id] = account;
      updatedAccounts += 1;
    }
  }

  // 2) 一次性原子写入钱包与账户，避免逐账户写入被 Service Worker 回收打断、
  //    造成新旧密码混杂导致导出/解锁失败。chrome.storage.local.set 单次写多个 key 即为原子。
  await setStorage({
    [WalletStorageKeys.WALLETS]: nextWalletsMap,
    [WalletStorageKeys.ACCOUNTS]: nextAccountsMap,
    [IdentityStorageKeys.IDENTITIES]: nextIdentitiesMap
  });

  // 3) 钱包密钥一致后再迁移 MPC 设备密钥。MPC 为独立存储，失败不应回退已成功的钱包改密，
  //    仅记录告警，由 MPC 流程单独重试。
  try {
    await mpcService.reencryptDeviceKeys(oldPassword, newPassword);
  } catch (error) {
    console.warn('[ChangePassword] MPC 设备密钥重加密失败，钱包密码已更新:', error?.message || error);
  }

  cachePassword(newPassword, TIMEOUTS.PASSWORD);
  resetLockTimer();

  return { success: true, updatedWallets, updatedAccounts };
}

/**
 * 重置钱包（清空所有数据）
 * @returns {Promise<Object>} { success }
 */
export async function handleResetWallet() {
  try {
    const pendingWindowIds = new Set();
    state.pendingRequests.forEach((request) => {
      if (request?.windowId) {
        pendingWindowIds.add(request.windowId);
      }
    });
    pendingWindowIds.forEach((windowId) => {
      chrome.windows.remove(windowId).catch(() => { });
    });

    state.connectedSites.clear();

    await lockWallet();
    await clearAllData();
    await clearTransactionsByAddress();

    state.popupBounds = null;

    await ensureDefaultNetworks(NETWORKS);
    await saveSelectedNetworkName(DEFAULT_NETWORK);

    const defaultConfig = await getNetworkConfigByKey(DEFAULT_NETWORK);
    if (defaultConfig) {
      // 默认网络可能是非 EVM(知行图):有 chainKey 就直接用,不要去推导数字 chainId
      if (defaultConfig.chainKey) {
        setCurrentChainKey(defaultConfig.chainKey);
      } else {
        const chainIdHex = defaultConfig.chainIdHex || normalizeChainId(defaultConfig.chainId);
        setCurrentChainKey(chainIdToChainKey(chainIdHex));
      }
      state.currentRpcUrl = defaultConfig.rpcUrl || defaultConfig.rpc || null;
    } else {
      state.currentChainKey = null;
      state.currentRpcUrl = null;
    }

    await updateKeepAlive();

    return { success: true };
  } catch (error) {
    console.error('❌ Reset wallet failed:', error);
    return { success: false, error: error.message || 'Failed to reset wallet' };
  }
}

/**
 * YeYing Wallet - 钱包/账户操作
 * 负责：初始化检查、钱包列表、创建/导入钱包、子账户、切换账户、
 *       账户增删改查、导出私钥/助记词、修改密码、重置钱包
 */
import { EventType } from '../../protocol/dapp-protocol.js';
import { assertCurrent, readWalletSnapshot, commitWalletSnapshot, pauseImportedBackups } from '../wallet-snapshot.js';
import { storedAccount } from '../../storage/account-storage.js';
import { canonicalize, validateIdentityDocument } from '../../common/identity/identity-document.js';
import { state } from '../state.js';
import { ed25519KeypairFromSecp256k1Hex } from '../../chain/adapters/solana/ed25519-keypair.js';
import {
  createHDWallet,
  generateAccountId,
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
import { encryptObject, decryptObject, encryptString } from '../../common/crypto/index.js';
import {
  getAccount,
  setSelectedAccountId,
  getSelectedAccountId,
  getAccountList,
  getSelectedAccount,
  getWallet,
  getWallets,
  toPublicAccount,
  updateAccount,
  WalletStorageKeys,
  clearAllData,
  getMpcWallet,
  getMpcWalletList,
  getMpcSessionList,
  saveMpcWallet,
  clearTransactionsByAddress,
  ensureDefaultNetworks,
  saveSelectedNetworkName,
  getNetworkConfigByKey,
  getStorage,
  MpcStorageKeys
} from '../../storage/index.js';
import { validateAccountName, validateUsername } from '../../config/validation-rules.js';
import { encryptZhixingKeystore } from '../../chain/adapters/zhixing/keystore.js';
import { getCachedPassword, cachePassword, refreshPasswordCache, clearPasswordCache } from '../password-cache.js';
import { resetLockTimer, lockWallet } from '../keyring.js';
import { normalizeChainId } from '../../common/chain/index.js';
import { compareAddresses } from '../../common/chain/address-normalize.js';
import { setCurrentChainKey, chainIdToChainKey } from '../../chain/current-chain.js';
import { broadcastEvent } from '../connection.js';
import { TIMEOUTS, NETWORKS, DEFAULT_NETWORK } from '../../config/index.js';
import { notifyUnlocked } from '../unlock-flow.js';
import { updateKeepAlive } from '../offscreen.js';
import { getTimestamp } from '../../common/utils/time-utils.js';
import { mpcService } from '../mpc-service.js';
import { decryptIdentityKeyMaterial } from '../../storage/identity-storage.js';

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

export function validateIdentityKeyMaterial(identity, keyMaterial) {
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

export async function rememberUnlockedAccount(account, password, prepared = null) {
  if (!account?.id || !password) {
    return;
  }

  const walletInstance = prepared || await createWalletInstance(account, password);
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
    // Initialization must distinguish a genuinely empty store from a failed
    // read. getWallets()/getMpcWalletList() intentionally swallow read errors
    // for best-effort UI use, so use the strict storage API here.
    const keys = [WalletStorageKeys.WALLETS, MpcStorageKeys.MPC_WALLETS, WalletStorageKeys.ACCOUNTS];
    const stored = await getStorage(keys);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('Wallet storage has an invalid format');
    }
    const [wallets, mpcWallets, accounts] = keys.map(key => {
      const map = stored[key];
      if (map === undefined) return {};
      if (!map || typeof map !== 'object' || Array.isArray(map)) {
        throw new Error('Wallet storage has an invalid format');
      }
      return map;
    });
    const initialized = Object.keys(wallets).length > 0 || Object.keys(mpcWallets).length > 0;
    if (!initialized && Object.keys(accounts).length > 0) {
      throw new Error('Wallet storage is incomplete');
    }
    return { success: true, initialized };
  } catch (error) {
    console.error('❌ Check wallet initialization failed:', error);
    return { success: false, initialized: null, error: error.message || 'Failed to read wallet storage' };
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
      repairedMpcWallets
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

async function persistNewWallet(wallet, account, password) {
  const snapshot = await readWalletSnapshot();
  await assertLocalPassword(snapshot, password);
  if (snapshot.wallets[wallet.id] || snapshot.accounts[account.id]) throw new Error('钱包标识冲突');
  snapshot.wallets[wallet.id] = wallet;
  snapshot.accounts[account.id] = storedAccount(account);
  snapshot.selectedAccount = account.id;
  const instance = await createWalletInstance(account, password);
  await commitWalletSnapshot(snapshot);
  await rememberUnlockedAccount(account, password, instance);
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
    await persistNewWallet(wallet, mainAccount, password);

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
    await persistNewWallet(wallet, mainAccount, password);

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
    await persistNewWallet(wallet, mainAccount, password);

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
    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet) {
      return { success: false, error: '钱包不存在' };
    }

    if (wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: '只有 HD 钱包支持创建子账户' };
    }

    // 计算新账户索引：取现有最大 index + 1，避免删除中间子账户后用 length 复用
    // 已存在的 index（相同 derivationPath/地址/account-id 会覆盖旧账户）。
    const walletAccounts = Object.values(snapshot.accounts).filter(a => a.walletId === walletId);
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
    if (snapshot.accounts[subAccount.id]) throw new Error('账户序号已被占用，请重试。');
    snapshot.accounts[subAccount.id] = storedAccount(subAccount);
    wallet.accountCount = walletAccounts.length + 1;
    await commitWalletSnapshot(snapshot);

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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Tron HD wallet not found' };
    }

    // 计算新索引：与 EVM 路径一致，避免 index 复用
    const walletAccounts = Object.values(snapshot.accounts).filter(a => a.walletId === walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;

    const tronReference = referenceOfWallet(walletAccounts, 'tron');
    const subAccount = await deriveTronSubAccount(wallet, newIndex, undefined, password, tronReference ? { tronReference } : {});
    if (snapshot.accounts[subAccount.id]) throw new Error('账户序号已被占用，请重试。');
    snapshot.accounts[subAccount.id] = storedAccount(subAccount);
    wallet.accountCount = walletAccounts.length + 1;
    await commitWalletSnapshot(snapshot);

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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
    console.log('✅ Solana private key wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Solana private key wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleCreateSolanaSubAccount(walletId, password, options = {}) {
  try {
    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Solana HD wallet not found' };
    }
    const walletAccounts = Object.values(snapshot.accounts).filter(a => a.walletId === walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;
    const solanaReference = options?.solanaReference || referenceOfWallet(walletAccounts, 'solana');
    const subAccount = await deriveSolanaSubAccount(wallet, newIndex, undefined, password, solanaReference ? { ...options, solanaReference } : (options || {}));
    if (snapshot.accounts[subAccount.id]) throw new Error('账户序号已被占用，请重试。');
    snapshot.accounts[subAccount.id] = storedAccount(subAccount);
    wallet.accountCount = walletAccounts.length + 1;
    await commitWalletSnapshot(snapshot);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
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
    await persistNewWallet(wallet, mainAccount, password);
    console.log('✅ Bitcoin private key wallet imported and saved:', wallet.id);
    return { success: true, wallet, account: mainAccount };
  } catch (error) {
    console.error('❌ Handle import Bitcoin private key wallet failed:', error);
    return { success: false, error: error.message };
  }
}

export async function handleCreateBitcoinSubAccount(walletId, password, options = {}) {
  try {
    const snapshot = await readWalletSnapshot();
    const wallet = snapshot.wallets[walletId];
    if (!wallet || wallet.type !== WALLET_TYPE.HD) {
      return { success: false, error: 'Bitcoin HD wallet not found' };
    }
    const walletAccounts = Object.values(snapshot.accounts).filter(a => a.walletId === walletId);
    const maxIndex = walletAccounts.reduce(
      (max, account) => Math.max(max, Number.isFinite(account.index) ? account.index : 0),
      -1
    );
    const newIndex = maxIndex + 1;
    const bip122Reference = options?.bip122Reference || referenceOfWallet(walletAccounts, 'bip122');
    const subAccount = await deriveBitcoinSubAccount(wallet, newIndex, undefined, password, bip122Reference ? { ...options, bip122Reference } : (options || {}));
    if (snapshot.accounts[subAccount.id]) throw new Error('账户序号已被占用，请重试。');
    snapshot.accounts[subAccount.id] = storedAccount(subAccount);
    wallet.accountCount = walletAccounts.length + 1;
    await commitWalletSnapshot(snapshot);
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
    const snapshot = await readWalletSnapshot();
    const { wallets, identities, selectedIdentity: selectedIdentityId = null } = snapshot;
    const selectedAccount = snapshot.accounts[snapshot.selectedAccount];
    const exportedWallets = [];
    const exportedIdentities = [];
    let selectedWalletAccounts = [];
    for (const wallet of Object.values(wallets || {})) {
      if (wallet.type !== WALLET_TYPE.HD && wallet.type !== WALLET_TYPE.IMPORTED) continue;
      if (onlyWalletId && wallet.id !== onlyWalletId) continue;
      const accounts = Object.values(snapshot.accounts).filter(a => a.walletId === wallet.id).sort((a, b) => (a.index || 0) - (b.index || 0));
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
          derivationPath: account.derivationPath || '',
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
    const ciphertext = await encryptObject(payload, password);
    const check = await decryptObject(ciphertext, password);
    if (canonicalize(check) !== canonicalize(JSON.parse(JSON.stringify(payload)))) {
      throw new Error('备份文件完整性校验失败');
    }
    await assertCurrent(snapshot);
    return {
      success: true,
      file: {
        format: payload.format,
        version: payload.version,
        cipher: 'AES-GCM',
        ciphertext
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

export async function assertLocalPassword(snapshot, password) {
  try {
    const [account] = Object.values(snapshot.accounts);
    if (account) await getAccountPrivateKey(account, password);
    else {
      const [identity] = Object.values(snapshot.identities).filter(item => item?.encryptedKeyMaterial);
      if (identity) await decryptIdentityKeyMaterial(identity, password);
    }
  } catch {
    throw new Error('本机钱包密码不正确');
  }
}

// Prepare every account on the caller's private copy. No storage writes,
// selection changes or keyring updates until all records have been checked.
export async function planWalletRestore(snapshot, source, password) {
  const hd = source?.type === WALLET_TYPE.HD;
  const rows = source?.accounts;
  if (!Array.isArray(rows) || !rows.length ||
      (hd ? !source.mnemonic : source?.type !== WALLET_TYPE.IMPORTED ||
        rows.length !== 1 || !Array.isArray(source.privateKeys) || source.privateKeys.length !== 1)) {
    throw new Error('钱包备份内容不完整');
  }
  const seen = new Set();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.index) || row.index < 0 || row.index >= 0x80000000 ||
        seen.has(row.index) || (!hd && row.index !== 0)) throw new Error('账户索引无效或重复');
    seen.add(row.index);
  }
  const sorted = [...rows].sort((a, b) => a.index - b.index);
  const first = sorted[0];
  const name = first.name || '导入账户';
  const preview = hd
    ? await importHDWalletByNamespace(name, source.mnemonic, password, first)
    : await importPrivateKeyWalletByNamespace(name, source.privateKeys[0], password, first);
  if (!preview) throw new Error('不支持备份中的账户类型');
  const find = account => Object.values(snapshot.accounts).find(item =>
    (item.namespace || 'eip155') === (account.namespace || 'eip155') &&
    compareAddresses(item.address, account.address, account.namespace || 'eip155'));
  const firstAccount = first.index === 0 ? preview.mainAccount
    : await deriveSubAccountByNamespace(preview.wallet, first.index, first, password);
  if (!firstAccount) throw new Error('无法恢复账户');
  const match = find(firstAccount);
  let matchingWallet = match ? snapshot.wallets[match.walletId] : null;
  if (!match && hd) {
    const phrase = normalizeMnemonicForComparison(source.mnemonic);
    const scopes = rows.map(row => ({
      namespace: row.namespace || 'eip155',
      chainKey: row.chainKey || '',
      derivationPath: row.derivationPath || ''
    }));
    const candidates = [];
    for (const candidate of Object.values(snapshot.wallets)) {
      if (candidate?.type !== WALLET_TYPE.HD) continue;
      const localAccounts = Object.values(snapshot.accounts).filter(item => item.walletId === candidate.id);
      const sharesAccountScope = localAccounts.some(local => scopes.some(scope =>
        (local.namespace || 'eip155') === scope.namespace &&
        (!scope.chainKey || local.chainKey === scope.chainKey) &&
        (!scope.derivationPath || !local.derivationPath ||
          normalizeDerivationPathFamily(local.derivationPath) === normalizeDerivationPathFamily(scope.derivationPath))));
      if (!sharesAccountScope) continue;
      try {
        if (normalizeMnemonicForComparison(await getWalletMnemonic(candidate, password)) === phrase) {
          candidates.push(candidate);
        }
      } catch {
        // A wallet whose seed cannot be verified with the current password is
        // never a merge candidate. Its records remain untouched.
      }
    }
    if (candidates.length > 1) throw new Error('本机存在多个相同助记词钱包，已停止自动合并');
    matchingWallet = candidates[0] || null;
  }
  const wallet = matchingWallet || preview.wallet;
  if (matchingWallet) {
    if (wallet.type !== source.type || (hd && normalizeMnemonicForComparison(await getWalletMnemonic(wallet, password)) !==
        normalizeMnemonicForComparison(source.mnemonic))) throw new Error('已有账户的钱包来源不一致');
  } else {
    if (snapshot.wallets[wallet.id]) throw new Error('钱包标识冲突');
    wallet.name = source.name || wallet.name;
    snapshot.wallets[wallet.id] = wallet;
  }
  const local = Object.values(snapshot.accounts).filter(item => item.walletId === wallet.id);
  const restored = [];
  let imported = 0;
  for (const meta of sorted) {
    const derived = meta.index === 0 ? preview.mainAccount
      : await deriveSubAccountByNamespace(wallet, meta.index, meta, password);
    if (!derived) throw new Error('无法恢复账户');
    const account = storedAccount(derived);
    if (meta.index === 0 && matchingWallet) {
      // The preview was imported under a temporary wallet ID. A local HD
      // wallet may have retained only its children after deleting index 0.
      account.walletId = wallet.id;
      account.id = generateAccountId(wallet.id, 0);
    }
    if ((!meta.address && !source.legacy) ||
        (meta.address && !compareAddresses(meta.address, account.address, account.namespace)) ||
        (meta.chainKey && meta.chainKey !== account.chainKey) ||
        (meta.derivationPath && meta.derivationPath !== account.derivationPath) ||
        (meta.privateKey && await getAccountPrivateKey(account, password) !== meta.privateKey)) {
      throw new Error('备份账户地址、链或派生路径校验失败');
    }
    const current = local.find(item => item.index === meta.index);
    if (current) {
      if (find(account)?.id !== current.id || (current.chainKey && current.chainKey !== account.chainKey) ||
          await getAccountPrivateKey(current, password) !== await getAccountPrivateKey(account, password)) {
        throw new Error('本机已有相同索引的不同账户，已停止恢复');
      }
      restored.push(current);
      continue;
    }
    if (find(account) || snapshot.accounts[account.id] ||
        restored.some(item => item.namespace === account.namespace && compareAddresses(item.address, account.address, account.namespace))) {
      throw new Error('账户地址或标识冲突，已停止恢复');
    }
    account.name = meta.name || account.name;
    account.username = meta.username || '';
    account.usernameUpdatedAt = meta.usernameUpdatedAt || 0;
    if (meta.nameUpdatedAt) account.nameUpdatedAt = meta.nameUpdatedAt;
    snapshot.accounts[account.id] = account;
    restored.push(account);
    imported++;
  }
  wallet.accountCount = local.length + imported;
  return { success: true, wallet, account: restored[0], restored, reused: Boolean(matchingWallet), imported, skipped: rows.length - imported };
}

export async function planIdentityRestore(snapshot, identity, keys, password) {
  const id = identity.document.walletIdentityId;
  const { encryptedKeyMaterial, privateJwk, recoveryPrivateJwk, ...profile } = identity;
  if (Object.hasOwn(snapshot.identities, id)) {
    const existing = snapshot.identities[id];
    if (existing.encryptedKeyMaterial) {
      const localKeys = validateIdentityKeyMaterial(existing, await decryptIdentityKeyMaterial(existing, password));
      if (canonicalize(localKeys) !== canonicalize(keys)) throw new Error('本机与备份的身份密钥不一致，已停止恢复');
    } else if (
      (existing.publicJwk?.x && existing.publicJwk.x !== keys.privateJwk.x) ||
      (existing.recoveryPublicJwk?.x && existing.recoveryPublicJwk.x !== keys.recoveryPrivateJwk.x) ||
      (existing.document?.controllers || []).some(item => item?.status === 'active' &&
        item?.purposes?.includes('manage') && item.publicKey !== keys.privateJwk.x) ||
      (existing.document?.recovery?.publicKey && existing.document.recovery.publicKey !== keys.recoveryPrivateJwk.x)
    ) {
      throw new Error('本机与备份的身份密钥不一致，已停止恢复');
    }
    const localCipher = existing.encryptedKeyMaterial;
    const localProfile = { ...existing };
    delete localProfile.encryptedKeyMaterial;
    delete localProfile.privateJwk;
    delete localProfile.recoveryPrivateJwk;
    const record = { ...profile, ...localProfile };
    const remoteCredentials = Array.isArray(profile.credentials) ? profile.credentials : [];
    const localCredentials = Array.isArray(localProfile.credentials) ? localProfile.credentials : [];
    const credentialKey = item => {
      const token = item?.credential || item?.jwt || (typeof item === 'string' ? item : '');
      return typeof token === 'string' && token ? 'token:' + token : 'record:' + canonicalize(item);
    };
    const remoteByKey = new Map(remoteCredentials.map(item => [credentialKey(item), item]));
    const preservedCredentials = localCredentials.some(item => {
      const key = credentialKey(item);
      return !remoteByKey.has(key) || canonicalize(remoteByKey.get(key)) !== canonicalize(item);
    });
    // Keep local order and metadata. Only append records missing from this
    // device, so a repeated import does not invalidate the custody digest.
    for (const item of localCredentials) remoteByKey.delete(credentialKey(item));
    if (remoteByKey.size) record.credentials = [...localCredentials, ...remoteByKey.values()];
    try {
      validateIdentityDocument(record.document);
    } catch {
      record.document = profile.document;
    }
    record.encryptedKeyMaterial = localCipher || await encryptObject(keys, password);
    validateIdentityKeyMaterial(record, keys);
    const comparableLocal = { ...localProfile };
    const comparableRemote = { ...profile };
    delete comparableLocal.credentials;
    delete comparableRemote.credentials;
    const preserved = preservedCredentials || Object.keys(comparableLocal).some(key =>
      Object.hasOwn(comparableRemote, key) && canonicalize(comparableLocal[key]) !== canonicalize(comparableRemote[key]));
    const comparableRecord = { ...record };
    delete comparableRecord.encryptedKeyMaterial;
    const updated = !localCipher || canonicalize(comparableRecord) !== canonicalize(localProfile);
    snapshot.identities[id] = record;
    return { record, preserved, added: false, updated };
  }
  const record = { ...profile, encryptedKeyMaterial: await encryptObject(keys, password) };
  snapshot.identities[id] = record;
  return { record, preserved: false, added: true };
}

function normalizeMnemonicForComparison(mnemonic) {
  return String(mnemonic || '').trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

function normalizeDerivationPathFamily(path) {
  return String(path || '').trim().replace(/\/\d+'?$/, '/*');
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
    const snapshot = await readWalletSnapshot();
    await assertLocalPassword(snapshot, localPassword);
    let payload;
    try {
      payload = await decryptObject(file.ciphertext, backupPassword);
    } catch {
      return { success: false, error: '备份文件密码不正确或文件已损坏' };
    }
    if (payload?.format !== 'yeying-wallet-accounts' || ![1, 2].includes(payload?.version) || !Array.isArray(payload.wallets)) {
      return { success: false, error: '账户备份内容无效' };
    }
    if (payload.identities != null && !Array.isArray(payload.identities)) throw new Error('身份备份格式无效');
    let imported = 0;
    let skipped = 0;
    const changed = new Set();
    const restored = [];
    let preserved = false;
    let identitiesChanged = false;
    let importedIdentities = 0;
    const identityIds = new Set();
    const identitiesToImport = [];
    const identityFailures = [];
    const legacyIdentityPassword = String(options?.identityPassword || '');
    const skipInvalidIdentities = Boolean(options?.skipInvalidIdentities);
    for (const identity of Array.isArray(payload.identities) ? payload.identities : []) {
      const identityId = identity?.document?.walletIdentityId;
      if (!identityId || identityIds.has(identityId)) throw new Error('身份标识缺失或重复');
      identityIds.add(identityId);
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
        const plan = await planIdentityRestore(snapshot, identity, decrypted.keyMaterial, localPassword);
        preserved ||= plan.preserved;
        identitiesChanged ||= plan.added || plan.updated;
        if (plan.added) importedIdentities++;
        identitiesToImport.push(plan.record);
      } catch (error) {
        if (!skipInvalidIdentities) throw error;
        identityFailures.push({ identityId, error: error?.message || '身份材料无效' });
      }
    }
    if (payload.selectedIdentityId && !identityIds.has(payload.selectedIdentityId)) throw new Error('备份缺少所选身份');
    for (const source of payload.wallets) {
      const plan = await planWalletRestore(snapshot, { ...source, legacy: payload.version === 1 }, localPassword);
      if (plan.imported) changed.add(plan.wallet.id);
      restored.push(...plan.restored);
      imported += plan.imported;
      skipped += plan.skipped;
    }
    if (!restored.length) throw new Error('备份文件中没有可导入的账户');
    const selectedImportedAccount = restored.find(item =>
      compareAddresses(item.address, payload.selectedAddress, item.namespace || 'eip155')) || restored[0];
    snapshot.selectedAccount = selectedImportedAccount.id;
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
    if (preferredIdentityId && !snapshot.selectedIdentity) {
      snapshot.selectedIdentity = preferredIdentityId;
      identitiesChanged = true;
    }
    pauseImportedBackups(snapshot, changed, identitiesChanged);
    await commitWalletSnapshot(snapshot);
    const result = {
      success: true,
      imported,
      skipped,
      importedIdentities,
      skippedIdentities: identityFailures.length,
      warnings: identityFailures.length > 0 ? [identityWarning(identityFailures.length)] : []
    };
    if (preserved) result.warnings.push('已有身份资料与备份不同，已保留本机资料。');
    const importedIdentityEndpoint = !preserved && normalizeIdentityNodeEndpoint(payload.identityEndpoint);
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
export async function handleDeleteAccount(accountId, password, confirmedWalletId = null) {
  if (!accountId) {
    return { success: false, error: 'accountId is required' };
  }

  if (!password) {
    return { success: false, error: 'password is required' };
  }

  try {
    const snapshot = await readWalletSnapshot();
    const account = snapshot.accounts[accountId];
    if (!account) return { success: false, error: 'account not found' };
    await getAccountPrivateKey(account, password);
    delete snapshot.accounts[accountId];
    const remaining = Object.values(snapshot.accounts);
    const count = remaining.filter(item => item.walletId === account.walletId).length;
    if (count) snapshot.wallets[account.walletId].accountCount = count;
    else {
      if (confirmedWalletId !== account.walletId) throw new Error('这是最后一个账户，请确认删除整个钱包。');
      delete snapshot.wallets[account.walletId];
    }
    if (snapshot.selectedAccount === accountId) snapshot.selectedAccount = remaining[0]?.id || null;
    await commitWalletSnapshot(snapshot);
    state.keyring?.delete(accountId);
    state.ed25519Keyring?.delete(accountId);
    if (!state.keyring?.size) state.keyring = null;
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

  await mpcService.init();
  const snapshot = await readWalletSnapshot();
  const wallets = Object.values(snapshot.wallets);
  if (wallets.length === 0) {
    throw new Error('钱包不存在');
  }

  // 1) 先在内存中重加密所有钱包与账户。任一步失败立即抛出，此时尚未写入任何存储，
  //    状态保持旧密码不变（天然回滚）。
  const { wallets: nextWalletsMap, accounts: nextAccountsMap, identities: identitiesMap } = snapshot;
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
    identitiesMap[identityId] = {
      ...identity,
      encryptedKeyMaterial: await encryptObject({
        privateJwk: keyMaterial.privateJwk,
        recoveryPrivateJwk: keyMaterial.recoveryPrivateJwk
      }, newPassword)
    };
  }

  for (const wallet of wallets) {
    if (!wallet?.id) continue;
    const accounts = Object.values(snapshot.accounts).filter(a => a.walletId === wallet.id);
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

  // 2) 先准备 MPC 密钥的重加密结果，但不单独写入。
  //    钱包、身份和 MPC 密钥在同一次 storage.set 中切换，避免中断后密码新旧不一致。
  // Device setup may have finished during the wallet re-encryption above.
  // Use one strict read for both preparation and the final version check.
  const mpcFields = [MpcStorageKeys.MPC_DEVICE_KEYS, MpcStorageKeys.MPC_WIRE_STATE_ENCRYPTION_KEY,
    MpcStorageKeys.MPC_DEVICE_ID, MpcStorageKeys.MPC_WIRE_STATES];
  const mpcData = await getStorage(mpcFields);
  for (const field of mpcFields) snapshot.original[field] = mpcData[field];
  const mpcPasswordChange = await mpcService.preparePasswordChange(oldPassword, newPassword, mpcData);

  // 3) 一次性原子写入钱包、账户、身份和 MPC 密钥，避免 Service Worker 中断后
  //    只有部分数据切换到新密码。
  await commitWalletSnapshot(snapshot, mpcPasswordChange.storageItems);
  mpcService.completePasswordChange(mpcPasswordChange);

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

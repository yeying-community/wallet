/**
 * 钱包域 - 封装钱包相关操作
 * 
 * 职责：
 * 1. 钱包创建、导入、导出
 * 2. 账户管理（创建子账户、切换、删除）
 * 3. 密钥导出（私钥、助记词）
 * 4. 授权网站管理
 * 
 * 通信协议：{ type, data }
 */

import { WalletMessageType } from '../protocol/extension-protocol.js';
import { validateAccountName, validateUsername } from '../config/validation-rules.js';
import { BaseDomain } from './base-domain.js';
import { getTimestamp } from '../common/utils/time-utils.js';
import { t } from '../common/i18n/index.js';
export { WalletMessageType };

export class WalletDomain extends BaseDomain {
  constructor() {
    super();
    this._currentAccount = null;
    this._accounts = [];
  }

  // ==================== 状态管理 ====================

  /**
   * 检查钱包是否已初始化
   * @returns {Promise<boolean|null>} 读取失败时返回 null
   */
  async isInitialized() {
    try {
      const result = await this._sendMessage(WalletMessageType.IS_WALLET_INITIALIZED);
      return result?.success !== false && typeof result?.initialized === 'boolean' ? result.initialized : null;
    } catch (error) {
      console.error('[WalletDomain] 检查初始化状态失败:', error);
      return null;
    }
  }

  /**
   * 缓存当前账户。只缓存带链身份(namespace + chainKey)的完整账户;缺字段的(旧版后台只回 id / 名称 / 地址)
   * 不缓存,下次读时向后台重取——否则首页会把比特币、波场账户当成以太坊账户(网络菜单、发送、链族判断)。
   */
  _cacheAccount(account) {
    this._currentAccount = account && account.namespace && account.chainKey ? account : null;
  }

  /** 后台换了当前账户(popup 之外发生的):下次读时重取。 */
  invalidateCurrentAccount() {
    this._currentAccount = null;
  }

  // ==================== 知行图(KnowDoGraph) ====================

  /**
   * 导入知行图钱包。source:{ mnemonic, passphrase? } | { privateKey } | { privateKey: <密钥文件 JSON>, filePassword }
   */
  async importZhixingWallet(accountName, source, password, options = {}) {
    const result = await this._sendMessage(WalletMessageType.IMPORT_ZHIXING_WALLET, { accountName, source, password, options });
    this._cacheAccount(result.account);
    return result;
  }

  async getZhixingStatus(force = false) {
    return (await this._sendMessage(WalletMessageType.ZHIXING_GET_STATUS, { force })).status || null;
  }

  async createIdentity(password) {
    return this._sendMessage(WalletMessageType.IDENTITY_CREATE, { password });
  }

  async listIdentities() {
    return this._sendMessage(WalletMessageType.IDENTITY_LIST);
  }

  async getIdentity(identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_GET, { identityId });
  }

  async selectIdentity(identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_SELECT, { identityId });
  }

  async deleteIdentity(identityId, password) {
    return this._sendMessage(WalletMessageType.IDENTITY_DELETE, { identityId, password });
  }

  async exportIdentityDocument(identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_EXPORT_DOCUMENT, { identityId });
  }

  async signIdentityDocument(document, password, identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_SIGN_DOCUMENT, { document, password, identityId });
  }

  async signIdentityAction(signingPayload, password, identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_SIGN_ACTION, { signingPayload, password, identityId });
  }

  async saveIdentityCredentials(credentials, identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_SAVE_CREDENTIALS, { credentials, identityId });
  }

  async listIdentityCredentials(identityId) {
    return this._sendMessage(WalletMessageType.IDENTITY_LIST_CREDENTIALS, { identityId });
  }

  async requestIdentityVerification(endpoint, request) {
    return this._sendMessage(WalletMessageType.IDENTITY_VERIFICATION_REQUEST, { endpoint, ...request });
  }

  async confirmIdentityVerification(endpoint, verificationId, code, types) {
    return this._sendMessage(WalletMessageType.IDENTITY_VERIFICATION_CONFIRM, { endpoint, verificationId, code, types });
  }

  async getStartupState() {
    const [initializedResult, walletStateResult] = await Promise.allSettled([
      this._sendMessage(WalletMessageType.IS_WALLET_INITIALIZED),
      this._sendMessage(WalletMessageType.GET_WALLET_STATE)
    ]);

    const errors = [];
    let initialized = null;
    let unlocked = null;
    let chainId = null;
    let lastUnlockRequest = null;

    if (initializedResult.status === 'fulfilled') {
      if (initializedResult.value?.success !== false && typeof initializedResult.value?.initialized === 'boolean') {
        initialized = initializedResult.value.initialized;
      } else {
        errors.push({
          type: WalletMessageType.IS_WALLET_INITIALIZED,
          message: initializedResult.value?.error || 'Invalid initialization status response'
        });
      }
    } else {
      errors.push({
        type: WalletMessageType.IS_WALLET_INITIALIZED,
        message: initializedResult.reason?.message || 'Unknown error'
      });
    }

    if (walletStateResult.status === 'fulfilled') {
      if (walletStateResult.value?.success !== false && typeof walletStateResult.value?.unlocked === 'boolean') {
        unlocked = walletStateResult.value.unlocked;
        chainId = walletStateResult.value?.chainId || null;
        lastUnlockRequest = walletStateResult.value?.lastUnlockRequest || null;
      } else {
        errors.push({
          type: WalletMessageType.GET_WALLET_STATE,
          message: 'Invalid wallet state response'
        });
      }
    } else {
      errors.push({
        type: WalletMessageType.GET_WALLET_STATE,
        message: walletStateResult.reason?.message || 'Unknown error'
      });
    }

    return {
      initialized,
      unlocked,
      chainId,
      lastUnlockRequest,
      errors
    };
  }

  /**
   * 获取钱包状态
   * @returns {Promise<Object>} 钱包状态
   */
  async getWalletState() {
    const result = await this._sendMessage(WalletMessageType.GET_WALLET_STATE);
    return {
      unlocked: result.unlocked,
      chainId: result.chainId,
      lastUnlockRequest: result.lastUnlockRequest || null
    };
  }

  /**
   * 获取账户余额（ETH）
   * @param {string} address - 地址
   * @returns {Promise<string>} 余额字符串
   */
  async getBalance(address) {
    if (!address) {
      throw new Error('地址不能为空');
    }

    const result = await this._sendMessage(WalletMessageType.GET_BALANCE, {
      address
    });

    return result.balance;
  }

  // ==================== 钱包创建 ====================

  /**
   * 创建 HD 钱包
   * @param {string} accountName - 账户名称
   * @param {string} password - 密码
   * @returns {Promise<Object>} 创建结果
   */
  async createHDWallet(accountName, password) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.CREATE_HD_WALLET, {
      accountName: accountName || '主钱包',
      password
    });

    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 创建 Tron HD 钱包（secp256k1, m/44'/195'/0'/0/0）
   * @param {string} accountName
   * @param {string} password
   * @param {{tronReference?: 'mainnet'|'shasta'|'nile'}} [options]
   */
  async createTronHDWallet(accountName, password, options = {}) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.CREATE_TRON_HD_WALLET, {
      accountName: accountName || '波场钱包',
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 创建 Solana HD 钱包（ed25519, m/44'/501'/0'/0/0）
   * @param {string} accountName
   * @param {string} password
   * @param {{solanaReference?: 'mainnet-beta'|'devnet'|'testnet'}} [options]
   */
  async createSolanaHDWallet(accountName, password, options = {}) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.CREATE_SOLANA_HD_WALLET, {
      accountName: accountName || '索拉纳钱包',
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 创建 Bitcoin HD 钱包（secp256k1, m/44'/0'/0'/0/0；testnet 用 coin type 1'）
   * @param {string} accountName
   * @param {string} password
   * @param {{bitcoinReference?: 'mainnet'|'testnet'}} [options]
   */
  /** 创建知行图钱包(标准派生):钱包自己生成助记词,返回 mnemonic 让用户抄写。 */
  async createZhixingWallet(accountName, password, options = {}) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.CREATE_ZHIXING_WALLET, {
      accountName: accountName || '知行图钱包',
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  async createBitcoinHDWallet(accountName, password, options = {}) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.CREATE_BITCOIN_HD_WALLET, {
      accountName: accountName || '比特币钱包',
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 创建 MPC 钱包
   * @param {Object} options - 配置
   * @returns {Promise<Object>} 创建结果
   */
  async createMpcWallet(options = {}) {
    const result = await this._sendMessage(WalletMessageType.CREATE_MPC_WALLET, options);
    return result;
  }

  /**
   * 从助记词导入钱包
   * @param {string} accountName - 账户名称
   * @param {string} mnemonic - 助记词
   * @param {string} password - 密码
   * @returns {Promise<Object>} 导入结果
   */
  async importFromMnemonic(accountName, mnemonic, password) {
    if (!mnemonic || mnemonic.trim().split(' ').length < 12) {
      throw new Error('助记词无效，至少需要12个单词');
    }

    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.IMPORT_HD_WALLET, {
      accountName: accountName || '导入钱包',
      mnemonic: mnemonic.trim(),
      password
    });

    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 从助记词导入 Tron HD 钱包
   */
  async importTronFromMnemonic(accountName, mnemonic, password, options = {}) {
    if (!mnemonic || mnemonic.trim().split(' ').length < 12) {
      throw new Error('助记词无效，至少需要12个单词');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_TRON_HD_WALLET, {
      accountName: accountName || '波场导入钱包',
      mnemonic: mnemonic.trim(),
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  async importSolanaFromMnemonic(accountName, mnemonic, password, options = {}) {
    if (!mnemonic || mnemonic.trim().split(' ').length < 12) {
      throw new Error('助记词无效，至少需要12个单词');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_SOLANA_HD_WALLET, {
      accountName: accountName || '索拉纳导入钱包',
      mnemonic: mnemonic.trim(),
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  async importBitcoinFromMnemonic(accountName, mnemonic, password, options = {}) {
    if (!mnemonic || mnemonic.trim().split(' ').length < 12) {
      throw new Error('助记词无效，至少需要12个单词');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_BITCOIN_HD_WALLET, {
      accountName: accountName || '比特币导入钱包',
      mnemonic: mnemonic.trim(),
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 从私钥导入钱包
   * @param {string} accountName - 账户名称
   * @param {string} privateKey - 私钥
   * @param {string} password - 密码
   * @returns {Promise<Object>} 导入结果
   */
  async importFromPrivateKey(accountName, privateKey, password) {
    if (!privateKey || !privateKey.startsWith('0x')) {
      throw new Error('私钥格式无效，需要以 0x 开头');
    }

    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.IMPORT_PRIVATE_KEY_WALLET, {
      accountName: accountName || '导入钱包',
      privateKey: privateKey.trim(),
      password
    });

    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 从私钥导入 Tron 钱包（Base58 私钥，不带 0x 前缀）
   */
  async importTronFromPrivateKey(accountName, privateKey, password, options = {}) {
    const trimmed = String(privateKey || '').trim();
    if (!trimmed) {
      throw new Error('请输入波场私钥');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_TRON_PRIVATE_KEY_WALLET, {
      accountName: accountName || '波场私钥钱包',
      privateKey: trimmed,
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  async importSolanaFromPrivateKey(accountName, privateKey, password, options = {}) {
    const trimmed = String(privateKey || '').trim();
    if (!trimmed) {
      throw new Error('请输入索拉纳私钥');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_SOLANA_PRIVATE_KEY_WALLET, {
      accountName: accountName || '索拉纳私钥钱包',
      privateKey: trimmed,
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  async importBitcoinFromPrivateKey(accountName, privateKey, password, options = {}) {
    const trimmed = String(privateKey || '').trim();
    if (!trimmed) {
      throw new Error('请输入比特币私钥');
    }
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    const result = await this._sendMessage(WalletMessageType.IMPORT_BITCOIN_PRIVATE_KEY_WALLET, {
      accountName: accountName || '比特币私钥钱包',
      privateKey: trimmed,
      password,
      options
    });
    this._cacheAccount(result.account);
    return result;
  }

  // ==================== 账户管理 ====================

  /**
   * 创建子账户
   * @param {string} walletId - 钱包 ID
   * @param {string} accountName - 账户名称
   * @param {string} password - 密码
   * @returns {Promise<Object>} 创建结果
   */
  async createSubAccount(walletId, accountName, password) {
    const result = await this._sendMessage(WalletMessageType.CREATE_SUB_ACCOUNT, {
      walletId,
      accountName: accountName || `账户 ${getTimestamp()}`,
      password
    });

    return result;
  }

  /**
   * 派生 Tron 子账户
   */
  async createTronSubAccount(walletId, password) {
    const result = await this._sendMessage(WalletMessageType.CREATE_TRON_SUB_ACCOUNT, {
      walletId,
      password
    });
    return result;
  }

  /**
   * 切换账户
   * @param {string} accountId - 账户 ID
   * @param {string} password - 密码（如果需要解锁）
   * @returns {Promise<Object>} 切换结果
   */
  async switchAccount(accountId, password) {
    const result = await this._sendMessage(WalletMessageType.SWITCH_ACCOUNT, {
      accountId,
      password
    });

    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 删除账户
   * @param {string} accountId - 账户 ID
   * @param {string} password - 密码
   * @returns {Promise<Object>} 删除结果
   */
  async deleteAccount(accountId, password, confirmedWalletId = null) {
    const result = await this._sendMessage(WalletMessageType.DELETE_ACCOUNT, {
      accountId, confirmedWalletId,
      password
    });

    // 如果删除的是当前账户，清除缓存
    if (this._currentAccount?.id === accountId) {
      this._currentAccount = null;
    }

    return result;
  }

  /**
   * 更新账户名称
   * @param {string} accountId - 账户 ID
   * @param {string} newName - 新名称
   * @returns {Promise<Object>} 更新结果
   */
  async updateAccountName(accountId, newName) {
    if (!accountId) {
      throw new Error('缺少账户 ID');
    }
    const trimmedName = (newName || '').trim();
    const nameValidation = validateAccountName(trimmedName);
    if (!nameValidation.valid) {
      throw new Error(nameValidation.error || '账户名称不合法');
    }

    const result = await this._sendMessage(WalletMessageType.UPDATE_ACCOUNT_NAME, {
      accountId,
      newName: trimmedName
    });

    if (this._currentAccount?.id === accountId) {
      this._currentAccount = {
        ...this._currentAccount,
        name: trimmedName
      };
    }

    return result;
  }

  async updateAccountUsername(accountId, username) {
    const value = String(username || '').trim();
    const validation = validateUsername(value);
    if (!validation.valid) throw new Error(validation.error || '用户名不合法');
    return this._sendMessage(WalletMessageType.UPDATE_ACCOUNT_USERNAME, { accountId, username: value });
  }

  async getProfile() {
    const result = await this._sendMessage(WalletMessageType.GET_PROFILE);
    return result.profile || {};
  }

  // ==================== 获取账户信息 ====================

  /**
   * 获取当前账户
   * @returns {Promise<Object|null>} 当前账户
   */
  async getCurrentAccount() {
    // 优先返回缓存
    if (this._currentAccount) {
      return this._currentAccount;
    }

    try {
      const result = await this._sendMessage(WalletMessageType.GET_CURRENT_ACCOUNT);
      this._cacheAccount(result.account);
      return this._currentAccount;
    } catch (error) {
      console.error('[WalletDomain] 获取当前账户失败:', error);
      return null;
    }
  }

  /**
   * 获取所有钱包
   * @returns {Promise<Array>} 钱包列表
   */
  async getWalletList() {
    try {
      const result = await this._sendMessage(WalletMessageType.GET_ALL_WALLETS);
      return result.wallets || [];
    } catch (error) {
      console.error('[WalletDomain] 获取账户列表失败:', error);
      return [];
    }
  }

  /**
   * 根据 ID 获取账户
   * @param {string} accountId - 账户 ID
   * @returns {Promise<Object|null>} 账户信息
   */
  async getAccountById(accountId) {
    try {
      const result = await this._sendMessage(WalletMessageType.GET_ACCOUNT_BY_ID, {
        accountId
      });
      return result.account;
    } catch (error) {
      console.error('[WalletDomain] 获取账户失败:', error);
      return null;
    }
  }

  // ==================== 解锁/锁定 ====================

  /**
   * 解锁钱包
   * @param {string} password - 密码
   * @param {string} accountId - 可选的账户 ID
   * @param {Object} options - 可选项
   * @returns {Promise<Object>} 解锁结果
   */
  async unlock(password, accountId, options = {}) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.UNLOCK_WALLET, {
      password,
      accountId,
      source: typeof options?.source === 'string' ? options.source : 'unknown'
    });

    this._cacheAccount(result.account);
    return result;
  }

  /**
   * 锁定钱包
   * @returns {Promise<Object>} 锁定结果
   */
  async lock() {
    const result = await this._sendMessage(WalletMessageType.LOCK_WALLET);
    this._currentAccount = null;
    return result;
  }

  // ==================== 密钥导出 ====================

  /**
   * 导出私钥
   * @param {string} accountId - 账户 ID
   * @param {string} password - 密码
   * @returns {Promise<string>} 私钥
   */
  async exportPrivateKey(accountId, password) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.EXPORT_PRIVATE_KEY, {
      accountId,
      password
    });

    return result.privateKey;
  }

  /**
   * 导出一个知行图账户的**加密密钥文件**(Web3 Secret Storage v3),
   * 格式与知行图节点的 `node keygen --encrypt` 完全一致。
   *
   * 链侧的签名工具(`node encode-knowledge-op --key-file`、命令行 `zx`)认这个格式,
   * 所以导出的文件可以直接拿去用,不用手工复制私钥。
   *
   * `filePassword` 是**这个密钥文件自己的**口令(与钱包密码无关):
   * 用户拿着文件和口令去链侧,链侧用这个口令解开。
   *
   * @param {string} accountId - 知行图账户 ID
   * @param {string} password - 钱包密码
   * @param {string} filePassword - 密钥文件的口令(至少 8 个字符)
   * @returns {Promise<Object>} { keystore, filename, pubkey }
   */
  async exportZhixingKeystore(accountId, password, filePassword) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    if (!filePassword || filePassword.length < 8) {
      throw new Error(t('zhixing.exportKeystoreFilePasswordHint'));
    }
    const result = await this._sendMessage(WalletMessageType.EXPORT_ZHIXING_KEYSTORE, {
      accountId,
      password,
      filePassword
    });
    if (!result?.success) throw new Error(result?.error || t('zhixing.exportKeystoreFailed', { message: '' }));
    return { keystore: result.keystore, filename: result.filename, pubkey: result.pubkey };
  }

  /**
   * 导出一个账户的**加密密钥文件**(通用格式,适用所有链)。
   *
   * 与 `exportZhixingKeystore` 的区别:那个是知行图专用的 Web3 Secret Storage v3
   * 格式,链侧工具(`node encode-knowledge-op --key-file`、`zx`)只认那个;
   * 这个是钱包自己的格式,别的链用。
   *
   * `filePassword` 是**这个文件自己的**口令(与钱包密码无关)。
   *
   * @param {string} accountId - 账户 ID
   * @param {string} password - 钱包密码
   * @param {string} filePassword - 文件口令(至少 8 个字符)
   * @returns {Promise<Object>} { keystore, filename, address }
   */
  async exportAccountKeyfile(accountId, password, filePassword) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }
    if (!filePassword || filePassword.length < 8) {
      throw new Error(t('zhixing.exportKeystoreFilePasswordHint'));
    }
    const result = await this._sendMessage(WalletMessageType.EXPORT_ACCOUNT_KEYFILE, {
      accountId,
      password,
      filePassword
    });
    if (!result?.success) throw new Error(result?.error || t('zhixing.exportKeystoreFailed', { message: '' }));
    return { keystore: result.keystore, filename: result.filename, address: result.address };
  }

  /**
   * 导出助记词
   * @param {string} walletId - 钱包 ID
   * @param {string} password - 密码
   * @returns {Promise<string>} 助记词
   */
  async exportMnemonic(walletId, password) {
    if (!password || password.length < 8) {
      throw new Error('密码至少需要8位字符');
    }

    const result = await this._sendMessage(WalletMessageType.EXPORT_MNEMONIC, {
      walletId,
      password
    });

    return result.mnemonic;
  }

  /**
   * 导出账户备份文件。
   * @param {string} password - 钱包密码
   * @param {string} identityEndpoint - 身份节点地址
   * @param {Object} [options] - { walletId: 只导这一个钱包; identityPassword: 旧口令 }
   */
  async exportAccountsFile(password, identityEndpoint = '', options = {}) {
    if (!password || password.length < 8) throw new Error('密码至少需要8位字符');
    return this._sendMessage(WalletMessageType.EXPORT_ACCOUNTS_FILE, {
      password,
      identityEndpoint,
      walletId: options?.walletId || '',
      identityPassword: options?.identityPassword || ''
    });
  }

  async importAccountsFile(file, password, options = {}) {
    if (!password || password.length < 8) throw new Error('密码至少需要8位字符');
    return this._sendMessage(WalletMessageType.IMPORT_ACCOUNTS_FILE, {
      file,
      password,
      backupPassword: options?.backupPassword,
      identityPassword: options?.identityPassword || '',
      skipInvalidIdentities: Boolean(options?.skipInvalidIdentities)
    });
  }

  // ==================== 密码管理 ====================

  /**
   * 修改密码
   * @param {string} oldPassword - 旧密码
   * @param {string} newPassword - 新密码
   * @returns {Promise<Object>} 修改结果
   */
  async changePassword(oldPassword, newPassword) {
    if (!oldPassword || oldPassword.length < 8) {
      throw new Error('旧密码至少需要8位字符');
    }

    if (!newPassword || newPassword.length < 8) {
      throw new Error('新密码至少需要8位字符');
    }

    if (oldPassword === newPassword) {
      throw new Error('新密码不能与旧密码相同');
    }

    return await this._sendMessage(WalletMessageType.CHANGE_PASSWORD, {
      oldPassword,
      newPassword
    });
  }

  // ==================== 诊断（可观测） ====================

  /** 获取诊断日志（含开关状态与最近条目）。 */
  async getDiagnostics() {
    return await this._sendMessage(WalletMessageType.GET_DIAGNOSTICS);
  }

  /** 清空诊断日志。 */
  async clearDiagnostics() {
    return await this._sendMessage(WalletMessageType.CLEAR_DIAGNOSTICS);
  }

  /** 获取诊断开关状态。 */
  async getDiagnosticsSettings() {
    return await this._sendMessage(WalletMessageType.GET_DIAGNOSTICS_SETTINGS);
  }

  /** 开启/关闭诊断（关闭会清空已记录条目）。 */
  async setDiagnosticsEnabled(enabled) {
    return await this._sendMessage(WalletMessageType.UPDATE_DIAGNOSTICS_SETTINGS, { enabled: Boolean(enabled) });
  }

  // ==================== 授权管理 ====================

  /**
   * 获取授权网站列表
   * @returns {Promise<Array>} 授权网站列表
   */
  async getAuthorizedSites() {
    try {
      const result = await this._sendMessage(WalletMessageType.GET_AUTHORIZED_SITES);
      return result.sites || [];
    } catch (error) {
      console.error('[WalletDomain] 获取授权网站失败:', error);
      return [];
    }
  }

  /**
   * 获取指定网站的 UCAN 会话信息
   * @param {string} origin - 网站 origin
   * @param {string} address - 地址
   * @returns {Promise<Object|null>} UCAN 会话
   */
  async getSiteUcanSession(origin, address) {
    try {
      const result = await this._sendMessage(WalletMessageType.GET_SITE_UCAN_SESSION, {
        origin,
        address
      });
      return result.session || null;
    } catch (error) {
      console.error('[WalletDomain] 获取 UCAN 会话失败:', error);
      return null;
    }
  }

  /**
   * 撤销网站授权
   * @param {string} origin - 网站 origin
   * @returns {Promise<Object>} 撤销结果
   */
  async revokeSite(origin) {
    return await this._sendMessage(WalletMessageType.REVOKE_SITE, { origin });
  }

  /**
   * 清除所有授权
   * @returns {Promise<Object>} 清除结果
   */
  async clearAllAuthorizations() {
    return await this._sendMessage(WalletMessageType.CLEAR_ALL_AUTHORIZATIONS);
  }

  // ==================== 联系人管理 ====================

  /**
   * 获取联系人列表
   * @returns {Promise<Array>}
   */
  async getContacts() {
    const result = await this._sendMessage(WalletMessageType.GET_CONTACTS);
    return result.contacts || [];
  }

  /**
   * 添加联系人
   * @param {Object} contact - { name, address, note }
   * @returns {Promise<Object>}
   */
  async addContact(contact) {
    return await this._sendMessage(WalletMessageType.ADD_CONTACT, contact);
  }

  /**
   * 更新联系人
   * @param {Object} contact - { id, name?, address?, note? }
   * @returns {Promise<Object>}
   */
  async updateContact(contact) {
    return await this._sendMessage(WalletMessageType.UPDATE_CONTACT, contact);
  }

  /**
   * 删除联系人
   * @param {string} id
   * @returns {Promise<Object>}
   */
  async deleteContact(id) {
    return await this._sendMessage(WalletMessageType.DELETE_CONTACT, { id });
  }

  // ==================== Backup & Sync ====================

  /**
   * 获取 Backup & Sync 配置
   * @returns {Promise<Object>}
   */
  async getBackupSyncSettings() {
    const result = await this._sendMessage(WalletMessageType.GET_BACKUP_SYNC_SETTINGS);
    return result.settings || {};
  }

  /**
   * 更新 Backup & Sync 配置
   * @param {Object} updates
   * @returns {Promise<Object>}
   */
  async updateBackupSyncSettings(updates) {
    return await this._sendMessage(WalletMessageType.UPDATE_BACKUP_SYNC_SETTINGS, { updates });
  }

  /**
   * 立即触发同步
   * @returns {Promise<Object>}
   */
  async backupSyncNow() {
    return await this._sendMessage(WalletMessageType.BACKUP_SYNC_NOW);
  }

  /**
   * 清除远端备份
   * @returns {Promise<Object>}
   */
  async backupSyncClearRemote() {
    return await this._sendMessage(WalletMessageType.BACKUP_SYNC_CLEAR_REMOTE);
  }

  /**
   * 清空同步日志
   * @returns {Promise<Object>}
   */
  async backupSyncClearLogs() {
    return await this._sendMessage(WalletMessageType.BACKUP_SYNC_CLEAR_LOGS);
  }

  // ==================== MPC Settings ====================

  /**
   * 获取 MPC 配置
   * @returns {Promise<Object>}
   */
  async getMpcSettings() {
    const result = await this._sendMessage(WalletMessageType.GET_MPC_SETTINGS);
    return result.settings || {};
  }

  /**
   * 更新 MPC 配置
   * @param {Object} updates
   * @returns {Promise<Object>}
   */
  async updateMpcSettings(updates) {
    return await this._sendMessage(WalletMessageType.UPDATE_MPC_SETTINGS, { updates });
  }

  /**
   * 生成 MPC 协调器 UCAN
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async generateMpcCoordinatorUcan(options = {}) {
    return await this._sendMessage(WalletMessageType.GENERATE_MPC_COORDINATOR_UCAN, options);
  }

  /**
   * 获取 MPC 设备信息
   * @returns {Promise<Object>}
   */
  async getMpcDeviceInfo() {
    return await this._sendMessage(WalletMessageType.MPC_GET_DEVICE_INFO);
  }

  /**
   * 创建 MPC 会话
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async createMpcSession(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_CREATE_SESSION, options);
  }

  /**
   * 取消未完成的 MPC 创建会话
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async cancelMpcSession(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_CANCEL_SESSION, options);
  }

  /**
   * 删除本地 MPC 钱包及其关联数据
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async deleteMpcWallet(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_DELETE_WALLET, options);
  }

  /**
   * 获取待处理 MPC 邀请
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async listMpcInvites(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_LIST_INVITES, options);
  }

  /**
   * 本地忽略未接受的 MPC 邀请
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async dismissMpcInvite(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_DISMISS_INVITE, options);
  }

  /**
   * 接受 MPC 邀请并加入会话
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async acceptMpcInvite(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_ACCEPT_INVITE, options);
  }

  /**
   * 加入 MPC 会话
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async joinMpcSession(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_JOIN_SESSION, options);
  }

  /**
   * 发送 MPC 会话消息
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async sendMpcSessionMessage(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_SEND_SESSION_MESSAGE, options);
  }

  /**
   * 解密 MPC 会话消息
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async decryptMpcMessage(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_DECRYPT_MESSAGE, options);
  }

  /**
   * 拉取 MPC 会话消息
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async fetchMpcSessionMessages(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_FETCH_SESSION_MESSAGES, options);
  }

  /**
   * 获取 MPC 签名请求列表
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async listMpcSignRequests(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_LIST_SIGN_REQUESTS, options);
  }

  /**
   * 推进本地待处理 MPC 签名请求
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async processPendingMpcSignRequests(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_PROCESS_PENDING_SIGN_REQUESTS, options);
  }

  /**
   * 获取 MPC 会话详情
   * @param {string} sessionId
   * @returns {Promise<Object>}
   */
  async getMpcSession(sessionId) {
    return await this._sendMessage(WalletMessageType.MPC_GET_SESSION, { sessionId });
  }

  /**
   * 获取 MPC 会话列表
   * @param {string} walletId - 可选，按 MPC 钱包过滤
   * @returns {Promise<Object>}
   */
  async getMpcSessions(walletId = '', options = {}) {
    const input = walletId && typeof walletId === 'object'
      ? walletId
      : { walletId, ...(options && typeof options === 'object' ? options : {}) };
    return await this._sendMessage(WalletMessageType.MPC_GET_SESSIONS, input);
  }

  /**
   * 诊断 MPC 钱包本地签名材料状态
   * @param {string|Object} input - 钱包 ID，或 { walletId, address }
   * @returns {Promise<Object>}
   */
  async diagnoseMpcWallet(input) {
    const payload = input && typeof input === 'object' ? input : { walletId: input };
    return await this._sendMessage(WalletMessageType.MPC_DIAGNOSE_WALLET, payload);
  }

  /**
   * 准备或修复 MPC 钱包本地签名能力
   * @param {Object} options - { walletId, address, password }
   * @returns {Promise<Object>}
   */
  async prepareMpcWalletSigning(options = {}) {
    return await this._sendMessage(WalletMessageType.MPC_PREPARE_WALLET_SIGNING, options);
  }

  /**
   * 启动 MPC 会话事件流
   * @param {string} sessionId
   * @param {string} cursor
   * @returns {Promise<Object>}
   */
  async startMpcStream(sessionId, cursor) {
    return await this._sendMessage(WalletMessageType.MPC_START_STREAM, { sessionId, cursor });
  }

  /**
   * 停止 MPC 会话事件流
   * @param {string} sessionId
   * @returns {Promise<Object>}
   */
  async stopMpcStream(sessionId) {
    return await this._sendMessage(WalletMessageType.MPC_STOP_STREAM, { sessionId });
  }

  /**
   * 获取 MPC 审计日志
   * @returns {Promise<Object>}
   */
  async getMpcAuditLogs() {
    return await this._sendMessage(WalletMessageType.MPC_GET_AUDIT_LOGS);
  }

  /**
   * 清空 MPC 审计日志
   * @returns {Promise<Object>}
   */
  async clearMpcAuditLogs() {
    return await this._sendMessage(WalletMessageType.MPC_CLEAR_AUDIT_LOGS);
  }

  /**
   * 获取 MPC 审计导出配置
   * @returns {Promise<Object>}
   */
  async getMpcAuditExportConfig() {
    return await this._sendMessage(WalletMessageType.MPC_GET_AUDIT_EXPORT_CONFIG);
  }

  /**
   * 更新 MPC 审计导出配置
   * @param {Object} updates
   * @returns {Promise<Object>}
   */
  async updateMpcAuditExportConfig(updates = {}) {
    return await this._sendMessage(WalletMessageType.MPC_UPDATE_AUDIT_EXPORT_CONFIG, { updates });
  }

  /**
   * 导出 MPC 审计日志到 webhook
   * @param {boolean} includeAll
   * @returns {Promise<Object>}
   */
  async exportMpcAuditLogs(includeAll = false) {
    return await this._sendMessage(WalletMessageType.MPC_EXPORT_AUDIT_LOGS, { includeAll });
  }

  /**
   * 刷新 MPC 审计导出队列
   * @returns {Promise<Object>}
   */
  async flushMpcAuditExportQueue() {
    return await this._sendMessage(WalletMessageType.MPC_FLUSH_AUDIT_EXPORT_QUEUE);
  }

  // ==================== Key Custody ====================

  async getCustodySettings() {
    const result = await this._sendMessage(WalletMessageType.CUSTODY_GET_SETTINGS);
    return result.settings || {};
  }

  async updateCustodySettings(updates = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_UPDATE_SETTINGS, { updates });
  }

  async getCustodyStatus(options = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_GET_STATUS, options);
  }

  async listCustodySecrets(options = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_LIST_SECRETS, options);
  }

  async getCustodySecret(walletId, options = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_GET_SECRET, { ...options, walletId });
  }

  async restoreCustodySecret(walletId, password, options = {}) {
    const result = await this._sendMessage(WalletMessageType.CUSTODY_RESTORE_SECRET, { ...options, walletId, password });
    if (!result?.success) throw new Error(result?.error || '恢复钱包失败');
    this._cacheAccount(result.account);
    return result;
  }

  async getWalletRecoveryCallback() {
    const result = await this._sendMessage(WalletMessageType.WALLET_RECOVERY_GET_CALLBACK);
    return result?.callback || null;
  }

  async clearWalletRecoveryCallback() {
    return await this._sendMessage(WalletMessageType.WALLET_RECOVERY_CLEAR_CALLBACK);
  }

  async enableCustody(options = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_ENABLE, options);
  }

  async deleteCustody(options) {
    return await this._sendMessage(WalletMessageType.CUSTODY_DELETE, options);
  }

  async disableCustody(options = {}) {
    return await this._sendMessage(WalletMessageType.CUSTODY_DISABLE, options);
  }

  /**
   * 写入同步日志事件
   * @param {Object} payload
   * @returns {Promise<Object>}
   */
  async logBackupSyncEvent(payload) {
    return await this._sendMessage(WalletMessageType.BACKUP_SYNC_LOG_EVENT, payload);
  }

  /**
   * 解决同步冲突
   * @param {Object} options - { id, action }
   * @returns {Promise<Object>}
   */
  async resolveBackupSyncConflict(options = {}) {
    return await this._sendMessage(WalletMessageType.RESOLVE_BACKUP_SYNC_CONFLICT, options);
  }

  // ==================== 重置 ====================

  /**
   * 重置钱包
   * @returns {Promise<Object>} 重置结果
   */
  async resetWallet() {
    const result = await this._sendMessage(WalletMessageType.RESET_WALLET);
    this._currentAccount = null;
    this._accounts = [];
    return result;
  }
}

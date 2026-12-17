import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocument } from './_helpers/dom-stub.js';

let elements;
let WalletIdentitySettingsController;

function setup(extraElements = {}) {
  const dom = createDocument({
    walletIdentityEndpointInput: { tagName: 'input' },
    walletIdentityStatusText: { tagName: 'p' },
    walletIdentityStatusIcon: { tagName: 'span' },
    walletIdentityVerifyBtn: { tagName: 'button' },
    viewWalletIdentityBtn: { tagName: 'button' },
    walletIdentityClearVerificationBtn: { tagName: 'button' },
    walletIdentityEmailStatusText: { tagName: 'p' },
    walletIdentityTotpStatusPage: { tagName: 'p' },
    walletIdentityTotpSetupPage: { tagName: 'div' },
    walletIdentityTotpQrPage: { tagName: 'div' },
    walletIdentityTotpSecretPage: { tagName: 'div' },
    walletIdentityTotpUriPage: { tagName: 'div' },
    walletIdentityTotpCodeInput: { tagName: 'input' },
    setupWalletIdentityTotpBtn: { tagName: 'button' },
    revokeWalletIdentityTotpBtn: { tagName: 'button' },
    walletIdentityPasskeyPage: { _classes: 'page hidden' },
    walletIdentityPasskeyAddPage: { _classes: 'page hidden' },
    walletIdentityPasskeyListPage: {},
    walletIdentityPasskeyStatusPage: {},
    walletIdentityPasskeyAddError: {},
    addWalletIdentityPasskeyBtn: { tagName: 'button' },
    registerWalletIdentityPasskeyBtn: { tagName: 'button' },
    walletIdentityPasskeyDeviceNameInput: { tagName: 'input', value: '' },
    walletIdentityPasskeyTypeSelect: { tagName: 'select', value: 'platform' },
    ...extraElements
  });
  elements = dom.elements;
  globalThis.document = dom.document;
}

test.beforeEach(async () => {
  setup();
  WalletIdentitySettingsController ||= (await import('../js/controller/setting/wallet-identity-settings-controller.js')).WalletIdentitySettingsController;
});
test.afterEach(() => {
  delete globalThis.document;
  delete globalThis.fetch;
  delete globalThis.localStorage;
  delete globalThis.confirm;
  delete globalThis.prompt;
  delete globalThis.PublicKeyCredential;
  delete globalThis.navigator;
});

test('clearIdentityVerification clears local identity verification state', async () => {
  elements.walletIdentityEndpointInput.value = 'http://127.0.0.1:8100';
  const values = new Map([
    ['walletIdentityVerification:http://127.0.0.1:8100:0x1111111111111111111111111111111111111111', 'complete'],
    ['walletIdentityEmailVerification:http://127.0.0.1:8100:0x1111111111111111111111111111111111111111', '{"verificationId":"v1"}']
  ]);
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
    }
  });
  controller.renderIdentityVerificationAction = async () => {};
  await controller.clearIdentityVerification();
  assert.equal(values.has('walletIdentityVerification:http://127.0.0.1:8100:0x1111111111111111111111111111111111111111'), false);
  assert.equal(values.has('walletIdentityEmailVerification:http://127.0.0.1:8100:0x1111111111111111111111111111111111111111'), false);
});

test('load restores the default Node endpoint without probing the wallet identity service', async () => {
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => null,
      listIdentities: async () => ({ identities: [], selectedIdentityId: '' }),
      getWalletList: async () => []
    }
  });
  await controller.load();
  assert.equal(elements.walletIdentityEndpointInput.value, 'https://node.yeying.pub');
});

test('load restores a locally configured Node endpoint', async () => {
  const values = new Map([['walletIdentityNodeEndpoint', 'http://127.0.0.1:8100']]);
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value)
  };
  const controller = new WalletIdentitySettingsController({
    wallet: {}
  });
  await controller.load();
  assert.equal(elements.walletIdentityEndpointInput.value, 'http://127.0.0.1:8100');
});

test('imported identity credentials restore verified status without browser-local state', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  const address = '0x1111111111111111111111111111111111111111';
  elements.walletIdentityEndpointInput.value = endpoint;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const credential = (type, subject) => `${encode({ alg: 'EdDSA' })}.${encode({
    iss: 'did:yeying:node',
    exp: Math.floor(Date.now() / 1000) + 3600,
    vc: { type: ['VerifiableCredential', type], credentialSubject: subject }
  })}.signature`;
  const credentials = [
    credential('WalletAccountCredential', { id: 'did:yeying:wid_1', chainKey: 'eip155:1', address }),
    credential('UsernameCredential', { id: 'did:yeying:wid_1', username: 'person' }),
    credential('EmailCredential', { id: 'did:yeying:wid_1', email: 'person@example.com' })
  ];
  let selectedIdentity = '';
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address, chainId: 1 }),
      getWalletList: async () => [],
      listIdentities: async () => ({
        selectedIdentityId: 'wid_1',
        identities: [{ document: { walletIdentityId: 'wid_1' } }]
      }),
      listIdentityCredentials: async () => ({ credentials }),
      selectIdentity: async (identityId) => { selectedIdentity = identityId; }
    }
  });

  await controller.load();

  assert.equal(elements.walletIdentityVerifyBtn.dataset.state, 'complete');
  assert.equal(values.get(`walletIdentityVerification:${endpoint}:${address.toLowerCase()}`), 'complete');
  assert.equal(selectedIdentity, '');
});

test('identity stays verified when its bound wallet exists but is not the selected account', async () => {
  const currentAddress = '0x2222222222222222222222222222222222222222';
  const boundAddress = '0x1111111111111111111111111111111111111111';
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const credential = (type, subject) => `${encode({ alg: 'EdDSA' })}.${encode({
    iss: 'did:yeying:node',
    exp: Math.floor(Date.now() / 1000) + 3600,
    vc: { type: ['VerifiableCredential', type], credentialSubject: subject }
  })}.signature`;
  const credentials = [
    credential('WalletAccountCredential', { id: 'did:yeying:wid_1', chainKey: 'eip155:1', address: boundAddress }),
    credential('UsernameCredential', { id: 'did:yeying:wid_1', username: 'person' }),
    credential('EmailCredential', { id: 'did:yeying:wid_1', email: 'person@example.com' })
  ];
  const selectedIdentityCalls = [];
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: currentAddress, chainId: 1 }),
      getWalletList: async () => [{ accounts: [
        { address: currentAddress, chainId: 1 },
        { address: boundAddress, chainId: 1, name: '绑定账户' }
      ] }],
      listIdentities: async () => ({
        selectedIdentityId: 'wid_1',
        identities: [{ document: { walletIdentityId: 'wid_1' } }]
      }),
      listIdentityCredentials: async () => ({ credentials }),
      selectIdentity: async (identityId) => selectedIdentityCalls.push(identityId)
    }
  });

  await controller.renderIdentityVerificationAction();

  assert.equal(elements.walletIdentityVerifyBtn.dataset.state, 'complete');
  assert.equal(elements.walletIdentityStatusIcon.className, 'wallet-identity-status verified');
  assert.equal(elements.viewWalletIdentityBtn.classList.contains('hidden'), false);
  assert.deepEqual(selectedIdentityCalls, []);
});

test('startIdentityVerification prompts for email and code before completing the verification', async () => {
  elements.walletIdentityEndpointInput.value = 'https://node.example';
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  const fetchCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), options });
    const data = String(url).includes('/challenge')
      ? { code: 0, data: { challenge: 'sign-this' } }
      : { code: 0, data: { token: 'short-jwt' } };
    return { ok: true, json: async () => data };
  };
  const prompts = ['person', 'Person@Example.com', '123456'];
  globalThis.prompt = () => prompts.shift();
  const verificationCalls = [];
  const emailRequests = [];
  const confirms = [];
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
    },
    transaction: { signMessage: async (message, password) => `${message}:${password}` },
    requestPassword: async () => 'wallet-password'
  });
  const identityRequests = [];
  controller.promptUsername = async () => 'person';
  controller.promptEmail = async () => 'person@example.com';
  controller.requestAndConfirmIdentity = async (input) => {
    identityRequests.push(input);
    return true;
  };
  await controller.startIdentityVerification();
  assert.deepEqual(identityRequests, [{
    username: 'person',
    email: 'person@example.com',
    avatarUri: 'https://api.dicebear.com/9.x/identicon/svg?seed=0x1111111111111111111111111111111111111111'
  }]);
  assert.equal(elements.globalWaitingOverlay.classList.contains('hidden'), true);
});

test('cancelled or missing verification code keeps the verification pending', async () => {
  elements.walletIdentityEndpointInput.value = 'https://node.example';
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('/challenge')
      ? { code: 0, data: { challenge: 'sign-this' } }
      : { code: 0, data: { token: 'short-jwt' } }
  });
  const prompts = ['person', 'Person@Example.com', null];
  globalThis.prompt = () => prompts.shift();
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
    },
    transaction: { signMessage: async (message, password) => `${message}:${password}` },
    requestPassword: async () => 'wallet-password'
  });
  const identityRequests = [];
  controller.promptUsername = async () => 'person';
  controller.promptEmail = async () => 'person@example.com';
  controller.requestAndConfirmIdentity = async (input) => {
    identityRequests.push(input);
    return false;
  };
  await controller.startIdentityVerification();
  assert.deepEqual(identityRequests, [{
    username: 'person',
    email: 'person@example.com',
    avatarUri: 'https://api.dicebear.com/9.x/identicon/svg?seed=0x1111111111111111111111111111111111111111'
  }]);
  assert.equal(elements.globalWaitingOverlay.classList.contains('hidden'), true);
});

test('changeWalletIdentity prompts for new profile data and verifies it', async () => {
  elements.walletIdentityEndpointInput.value = 'https://node.example';
  const values = new Map([
    ['walletIdentityVerification:https://node.example:0x1111111111111111111111111111111111111111', 'complete']
  ]);
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('/challenge')
      ? { code: 0, data: { challenge: 'sign-this' } }
      : { code: 0, data: { token: 'short-jwt' } }
  });
  const prompts = ['new-person', 'New@Example.com', '654321'];
  globalThis.prompt = () => prompts.shift();
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
    },
    transaction: { signMessage: async (message, password) => `${message}:${password}` },
    requestPassword: async () => 'wallet-password'
  });
  const identityRequests = [];
  controller.promptUsername = async () => 'new-person';
  controller.promptEmail = async () => 'new@example.com';
  controller.requestAndConfirmIdentity = async (input) => {
    identityRequests.push(input);
    return true;
  };
  await controller.changeWalletIdentity();
  assert.deepEqual(identityRequests, [{
    username: 'new-person',
    email: 'new@example.com',
    avatarUri: 'https://api.dicebear.com/9.x/identicon/svg?seed=0x1111111111111111111111111111111111111111'
  }]);
  assert.equal(elements.globalWaitingOverlay.classList.contains('hidden'), true);
});

test('submitIdentityEdit refreshes the identity detail page after a successful profile change', async () => {
  const dom = createDocument({
    walletIdentityEndpointInput: { tagName: 'input', value: 'https://node.example' },
    walletIdentityEditEndpoint: { tagName: 'input', value: 'https://node.example' },
    walletIdentityEditAddress: { tagName: 'select', value: '0x1111111111111111111111111111111111111111' },
    walletIdentityEditUsername: { tagName: 'input', value: 'new-person' },
    walletIdentityEditEmail: { tagName: 'input', value: 'New@Example.com' },
    walletIdentityEditAvatar: { tagName: 'input', value: 'https://avatar.example/new.png' },
    walletIdentityDetailPage: { tagName: 'div', _classes: 'page hidden' },
    walletIdentityEditPage: { tagName: 'div', _classes: 'page' },
    walletIdentityDetailStatusPage: { tagName: 'span', textContent: '已验证' },
    walletIdentityDetailUsernamePage: { tagName: 'span', textContent: 'old-person' },
    walletIdentityDetailEmailPage: { tagName: 'span', textContent: 'old@example.com' },
    walletIdentityDetailAvatarPage: { tagName: 'span' },
    walletIdentityDetailAvatarImagePage: { tagName: 'img' },
    walletIdentityDetailAddressPage: { tagName: 'span' },
    walletIdentityDetailDidPage: { tagName: 'span' },
    walletIdentityDetailEndpointPage: { tagName: 'span' }
  });
  elements = dom.elements;
  globalThis.document = dom.document;
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const makeCredential = (subject) => `${encode({ alg: 'none' })}.${encode({ vc: { credentialSubject: subject } })}.`;
  let credentials = [makeCredential({ username: 'old-person', email: 'old@example.com' })];
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      getIdentity: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      listIdentityCredentials: async () => ({ credentials })
    }
  });
  controller.requestAndConfirmIdentity = async ({ username, email, avatarUri }) => {
    credentials = [makeCredential({ username, email, avatarUri })];
    return true;
  };
  controller.renderIdentityVerificationAction = async () => {};
  controller.refreshIdentityPasskeySummary = async () => {};
  controller.refreshIdentityTotpSummary = async () => {};

  await controller.submitIdentityEdit();

  assert.equal(elements.walletIdentityDetailUsernamePage.textContent, 'new-person');
  assert.equal(elements.walletIdentityDetailEmailPage.textContent, 'new@example.com');
  assert.equal(elements.walletIdentityDetailAvatarImagePage.src, 'https://avatar.example/new.png');
  assert.equal(elements.walletIdentityDetailPage.classList.contains('hidden'), false);
});

test('identity detail compact values copy their full values', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const did = 'did:yeying:wallet:1234567890abcdefghijklmnopqrstuvwxyz';
  const avatarUri = 'https://avatar.example/person.png';
  const dom = createDocument({
    walletIdentityEndpointInput: { tagName: 'input', value: 'https://node.example' },
    walletIdentityDetailPage: { tagName: 'div', _classes: 'page hidden' },
    walletIdentityDetailStatusPage: { tagName: 'span' },
    walletIdentityDetailUsernamePage: { tagName: 'span' },
    walletIdentityDetailEmailPage: { tagName: 'span' },
    walletIdentityDetailAvatarPage: { tagName: 'span' },
    walletIdentityDetailAvatarImagePage: { tagName: 'img' },
    walletIdentityDetailAddressPage: { tagName: 'span' },
    walletIdentityDetailDidPage: { tagName: 'span' },
    walletIdentityDetailEndpointPage: { tagName: 'span' }
  });
  elements = dom.elements;
  globalThis.document = dom.document;
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (value) => copied.push(value) } }
  });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const makeCredential = (subject) => `${encode({ alg: 'none' })}.${encode({ vc: { credentialSubject: subject } })}.`;
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address }),
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      getIdentity: async () => ({ document: { id: did, walletIdentityId: 'wid_1' } }),
      listIdentityCredentials: async () => ({
        credentials: [makeCredential({ username: 'person', email: 'person@example.com', avatarUri })]
      })
    }
  });
  controller.refreshIdentityPasskeySummary = async () => {};
  controller.refreshIdentityTotpSummary = async () => {};
  controller.bindEvents();

  await controller.openIdentityDetails();

  assert.equal(elements.walletIdentityDetailAddressPage.textContent, '0x1111111111...11111111');
  assert.equal(elements.walletIdentityDetailAddressPage.dataset.copyValue, address);
  assert.equal(elements.walletIdentityDetailDidPage.textContent, 'did:yeying:wallet:...qrstuvwxyz');
  assert.equal(elements.walletIdentityDetailDidPage.dataset.copyValue, did);
  assert.equal(elements.walletIdentityDetailAvatarPage.dataset.copyValue, avatarUri);

  elements.walletIdentityDetailAddressPage.click();
  elements.walletIdentityDetailDidPage.click();
  elements.walletIdentityDetailAvatarPage.click();

  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(copied, [address, did, avatarUri]);
});

test('continueEmailVerification resumes the stored verification without relinking the account', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  const address = '0x1111111111111111111111111111111111111111';
  elements.walletIdentityEndpointInput.value = endpoint;
  const verificationKey = `walletIdentityEmailVerification:${endpoint}:${address.toLowerCase()}`;
  const values = new Map([[verificationKey, JSON.stringify({
    verificationId: 'verification-1',
    username: 'person',
    email: 'person@example.com'
  })]]);
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  const confirms = [];
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address }),
      confirmIdentityVerification: async (...args) => {
        confirms.push(args);
        return { credentials: [{ type: 'EmailCredential' }, { type: 'UsernameCredential' }] };
      }
    }
  });
  controller.promptVerificationCode = async () => '123456';
  controller.requestAndConfirmIdentity = async () => { throw new Error('account link must not be retried'); };
  controller.renderIdentityVerificationAction = async () => {};

  await controller.continueEmailVerification();

  assert.deepEqual(confirms, [[endpoint, 'verification-1', '123456', ['email', 'username']]]);
  assert.equal(values.has(verificationKey), false);
  assert.equal(values.get(`walletIdentityVerification:${endpoint}:${address}`), 'complete');
});

test('startIdentityVerification resumes a persisted email challenge when the popup UI state was lost', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  const address = '0x1111111111111111111111111111111111111111';
  elements.walletIdentityEndpointInput.value = endpoint;
  const values = new Map();
  globalThis.localStorage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  const controller = new WalletIdentitySettingsController({
    wallet: { getCurrentAccount: async () => ({ address }) }
  });
  const pending = {
    verificationId: 'persisted-verification',
    email: 'person@gmail.com',
    username: 'person'
  };
  controller.persistEmailVerificationState(endpoint, address, pending);
  let resumed;
  let profileOpened = false;
  controller.finishEmailVerification = async (...args) => { resumed = args; return false; };
  controller.openIdentityEdit = async () => { profileOpened = true; };
  controller.renderIdentityVerificationAction = async () => {};

  await controller.startIdentityVerification();

  assert.deepEqual(resumed, [endpoint, address, pending]);
  assert.equal(profileOpened, false);
});

for (const errorCode of ['IDENTITY_EMAIL_VERIFICATION_EXPIRED', 'IDENTITY_EMAIL_VERIFICATION_NOT_FOUND', 'IDENTITY_EMAIL_VERIFICATION_INVALID']) {
  test(`continueEmailVerification handles ${errorCode} for a pending code without local expiry`, async () => {
    const endpoint = 'http://localhost:8100';
    const address = '0x1111111111111111111111111111111111111111';
    elements.walletIdentityEndpointInput.value = endpoint;
    const values = new Map();
    globalThis.localStorage = {
      getItem: key => values.get(key) || null,
      setItem: (key, value) => values.set(key, value)
    };
    const pending = { verificationId: 'old', email: 'person@example.test' };
    const controller = new WalletIdentitySettingsController({
      wallet: {
        getCurrentAccount: async () => ({ address }),
        confirmIdentityVerification: async () => { throw new Error(errorCode); }
      }
    });
    controller.persistEmailVerificationState(endpoint, address, pending);
    controller.promptVerificationCode = async () => '123456';
    controller.renderIdentityVerificationAction = async () => {};
    let edit;
    controller.openIdentityEdit = async profile => { edit = profile; };

    await controller.continueEmailVerification();

    const saved = controller.loadEmailVerificationState(endpoint, address);
    if (errorCode === 'IDENTITY_EMAIL_VERIFICATION_INVALID') {
      assert.deepEqual(saved, pending);
      assert.equal(edit, undefined);
      assert.match(elements.walletIdentityEmailStatusText.textContent, /IDENTITY_EMAIL_VERIFICATION_INVALID/);
    } else {
      assert.ok(Date.parse(saved.expiresAt) <= Date.now());
      assert.equal(edit.email, pending.email);
      assert.deepEqual(edit, saved);
    }
  });
}

test('requestAndConfirmIdentity completes wallet identity verification without auto-registering passkey', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  const address = '0x1111111111111111111111111111111111111111';
  elements.walletIdentityEndpointInput.value = endpoint;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('/account-links/challenge')
      ? { code: 0, data: { message: 'link-message', nonce: 'n1', issuedAt: 'now', expiresAt: 'later' } }
      : { code: 0, data: { verifiedAt: 'now', credential: { credential: 'a.b.c' } } }
  });
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address, chainId: 1 }),
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      selectIdentity: async () => {},
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => ({ ...document, id: document.id || 'did:yeying:wid_1' }),
      listIdentityCredentials: async () => ({ credentials: [] }),
      saveIdentityCredentials: async () => ({}),
      requestIdentityVerification: async () => ({ verificationId: 'verification-1', email: 'person@example.com' }),
      confirmIdentityVerification: async () => ({ credentials: [{ type: 'EmailCredential' }, { type: 'UsernameCredential' }] })
    },
    transaction: { signMessage: async () => 'account-signature' },
    requestPassword: async () => 'wallet-password'
  });
  controller.promptVerificationCode = async () => '123456';
  controller.tryEnsureIdentityPasskey = async () => { throw new Error('passkey must be optional'); };

  const completed = await controller.requestAndConfirmIdentity({ username: 'person', email: 'person@example.com' });

  assert.equal(completed, true);
  assert.equal(values.get(`walletIdentityVerification:${endpoint}:${address}`), 'complete');
});

test('an expired pending verification reopens its profile and resumes only the newly requested challenge', async () => {
  setup({
    settingsPage: { _classes: 'page' },
    walletIdentityEditPage: { _classes: 'page hidden' },
    walletIdentityEditHint: {},
    walletIdentityEditEndpoint: { tagName: 'input' },
    walletIdentityEditUsername: { tagName: 'input' },
    walletIdentityEditEmail: { tagName: 'input' },
    walletIdentityEditAvatar: { tagName: 'input' },
    confirmWalletIdentityEditBtn: { tagName: 'button' }
  });
  const endpoint = 'http://127.0.0.1:8100';
  const address = '0x1111111111111111111111111111111111111111';
  elements.walletIdentityEndpointInput.value = endpoint;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('/account-links/challenge')
      ? { code: 0, data: { message: 'link-message', nonce: 'n1', issuedAt: 'now', expiresAt: 'later' } }
      : { code: 0, data: { verifiedAt: 'now', credential: { credential: 'a.b.c' } } }
  });
  const verificationRequests = [];
  const verificationConfirms = [];
  const controller = new WalletIdentitySettingsController({
    wallet: {
      getCurrentAccount: async () => ({ address, chainId: 1 }),
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      selectIdentity: async () => {},
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => ({ ...document, id: document.id || 'did:yeying:wid_1' }),
      listIdentityCredentials: async () => ({ credentials: [] }),
      saveIdentityCredentials: async () => ({}),
      requestIdentityVerification: async (requestEndpoint, body) => {
        verificationRequests.push([requestEndpoint, body]);
        if (verificationRequests.length === 1) throw new Error('SMTP unavailable');
        return { verificationId: 'verification-1', expiresAt: new Date(Date.now() + 600_000).toISOString() };
      },
      confirmIdentityVerification: async (...args) => {
        verificationConfirms.push(args);
        return { credentials: [{ type: 'EmailCredential' }, { type: 'UsernameCredential' }, { type: 'AvatarCredential' }] };
      }
    },
    transaction: { signMessage: async () => 'account-signature' },
    requestPassword: async () => 'wallet-password'
  });
  const pending = {
    verificationId: 'expired-id',
    username: 'person',
    email: 'person@example.com',
    avatarUri: 'https://avatar.example/person.png',
    expiresAt: new Date(Date.now() - 1000).toISOString()
  };
  controller.persistVerificationState(endpoint, address, 'pending-email');
  controller.persistEmailVerificationState(endpoint, address, pending);
  const prompts = [];
  controller.promptVerificationCode = async () => {
    prompts.push(controller.loadEmailVerificationState(endpoint, address).verificationId);
    return prompts.length === 1 ? '' : '123456';
  };

  await controller.renderIdentityVerificationAction();
  assert.equal(elements.walletIdentityVerifyBtn.textContent, '重新发送验证码');
  await controller.handleIdentityAction();
  assert.equal(elements.walletIdentityEditPage.classList.contains('hidden'), false);
  assert.equal(elements.walletIdentityEditEmail.value, pending.email);
  assert.equal(elements.walletIdentityEditUsername.value, pending.username);
  assert.equal(elements.walletIdentityEditAvatar.value, pending.avatarUri);
  assert.equal(elements.confirmWalletIdentityEditBtn.textContent, '重新发送验证码');
  assert.deepEqual(prompts, []);
  assert.equal(verificationRequests.length, 0);
  controller.closeIdentityEdit();
  assert.equal(elements.settingsPage.classList.contains('hidden'), false);
  await controller.handleIdentityAction();

  await assert.rejects(controller.submitIdentityEdit(), /SMTP unavailable/);
  assert.deepEqual(controller.loadEmailVerificationState(endpoint, address), pending);
  await controller.handleIdentityAction();
  await controller.submitIdentityEdit();
  assert.deepEqual(prompts, ['verification-1']);
  assert.equal(elements.walletIdentityVerifyBtn.textContent, '继续验证');
  await controller.handleIdentityAction();
  assert.equal(verificationRequests.length, 2);
  assert.deepEqual(prompts, ['verification-1', 'verification-1']);
  assert.equal(controller.loadEmailVerificationState(endpoint, address), null);
  assert.deepEqual(verificationRequests[1][1].types, ['email', 'username', 'avatar']);
  assert.equal(verificationRequests[1][1].avatarUri, pending.avatarUri);
  assert.deepEqual(verificationConfirms[0], [endpoint, 'verification-1', '123456', ['email', 'username', 'avatar']]);
});

test('registerIdentityPasskey registers a new passkey from the verified identity detail flow', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  elements.walletIdentityEndpointInput.value = endpoint;
  globalThis.PublicKeyCredential = function PublicKeyCredential() {};
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        create: async () => ({
          id: 'credential-1',
          rawId: new Uint8Array([1, 2, 3]).buffer,
          type: 'public-key',
          response: {
            attestationObject: new Uint8Array([4, 5, 6]).buffer,
            clientDataJSON: new Uint8Array([7, 8, 9]).buffer,
            getTransports: () => ['internal']
          },
          getClientExtensionResults: () => ({})
        })
      }
    }
  });
  const fetchCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    if (String(url).includes('/identity/actions/challenge')) {
      return { ok: true, json: async () => ({ code: 0, data: { signingPayload: { challengeId: 'iac_1', identity: 'did:yeying:wid_1' } } }) };
    }
    if (String(url).includes('/passkeys/register/request')) {
      return { ok: true, json: async () => ({ code: 0, data: { passkeyRequest: {
        requestId: 'pkr_1',
        challenge: 'AQID',
        rp: { id: 'localhost', name: 'Node' },
        user: { id: 'BAUG', name: 'did:yeying:wid_1', displayName: 'YeYing Identity' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        timeout: 60000,
        attestation: 'none',
        excludeCredentials: []
      } } }) };
    }
    if (String(url).includes('/passkeys/register/confirm')) {
      return { ok: true, json: async () => ({ code: 0, data: { credentialId: 'credential-1' } }) };
    }
    if (String(url).includes('/passkeys/list')) {
      return { ok: true, json: async () => ({ code: 0, data: { credentials: [] } }) };
    }
    return { ok: false, status: 404, json: async () => ({ code: 404, message: 'not found' }) };
  };
  const controller = new WalletIdentitySettingsController({
    wallet: {
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => ({ ...document, id: document.id || 'did:yeying:wid_1' }),
      signIdentityAction: async () => ({ challengeId: 'iac_1', signature: 'signature' })
    },
    requestPassword: async () => 'wallet-password'
  });

  await controller.registerIdentityPasskey();

  assert.equal(fetchCalls.some(call => call.url.endsWith('/api/v1/public/identity/passkeys/register/request')), true);
  assert.equal(fetchCalls.some(call => call.url.endsWith('/api/v1/public/identity/passkeys/register/confirm')), true);
});

test('registerIdentityPasskey passes the chosen authenticator type and custom device name', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  elements.walletIdentityEndpointInput.value = endpoint;
  elements.walletIdentityPasskeyAddPage.classList.remove('hidden');
  elements.walletIdentityPasskeyDeviceNameInput.value = '我的 iPhone';
  elements.walletIdentityPasskeyTypeSelect.value = 'cross-platform';
  globalThis.PublicKeyCredential = function PublicKeyCredential() {};
  let createOptions = null;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        create: async (opts) => {
          createOptions = opts;
          return {
            id: 'credential-2',
            rawId: new Uint8Array([1, 2, 3]).buffer,
            type: 'public-key',
            authenticatorAttachment: 'cross-platform',
            response: {
              attestationObject: new Uint8Array([4, 5, 6]).buffer,
              clientDataJSON: new Uint8Array([7, 8, 9]).buffer,
              getTransports: () => ['hybrid']
            },
            getClientExtensionResults: () => ({})
          };
        }
      }
    }
  });
  const fetchCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    if (String(url).includes('/identity/actions/challenge')) {
      return { ok: true, json: async () => ({ code: 0, data: { signingPayload: { challengeId: 'iac_1', identity: 'did:yeying:wid_1' } } }) };
    }
    if (String(url).includes('/passkeys/register/request')) {
      return { ok: true, json: async () => ({ code: 0, data: { passkeyRequest: {
        requestId: 'pkr_1', challenge: 'AQID', rp: { id: 'localhost', name: 'Node' },
        user: { id: 'BAUG', name: 'did:yeying:wid_1', displayName: 'YeYing Identity' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000, attestation: 'none',
        excludeCredentials: [], authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }
      } } }) };
    }
    if (String(url).includes('/passkeys/register/confirm')) {
      return { ok: true, json: async () => ({ code: 0, data: { credentialId: 'credential-2' } }) };
    }
    if (String(url).includes('/passkeys/list')) {
      return { ok: true, json: async () => ({ code: 0, data: { credentials: [{ credentialId: 'credential-2', deviceName: '我的 iPhone' }] } }) };
    }
    return { ok: false, status: 404, json: async () => ({ code: 404, message: 'not found' }) };
  };
  const controller = new WalletIdentitySettingsController({
    wallet: {
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => ({ ...document, id: document.id || 'did:yeying:wid_1' }),
      signIdentityAction: async () => ({ challengeId: 'iac_1', signature: 'signature' })
    },
    requestPassword: async () => 'wallet-password'
  });

  await controller.registerIdentityPasskey();

  // The chosen attachment reaches navigator.credentials.create, preserving the server's other options.
  assert.equal(createOptions.publicKey.authenticatorSelection.authenticatorAttachment, 'cross-platform');
  assert.equal(createOptions.publicKey.authenticatorSelection.residentKey, 'preferred');
  // The register request carries the chosen attachment + custom device name for Node to persist.
  const requestCall = fetchCalls.find(call => call.url.endsWith('/passkeys/register/request'));
  assert.equal(requestCall.body.authenticatorAttachment, 'cross-platform');
  assert.equal(requestCall.body.deviceName, '我的 iPhone');
  // The confirm reports the real attachment from the credential + the same device name.
  const confirmCall = fetchCalls.find(call => call.url.endsWith('/passkeys/register/confirm'));
  assert.equal(confirmCall.body.authenticatorAttachment, 'cross-platform');
  assert.equal(confirmCall.body.deviceName, '我的 iPhone');
  assert.equal(elements.walletIdentityPasskeyPage.classList.contains('hidden'), false);
  assert.equal(elements.walletIdentityPasskeyAddPage.classList.contains('hidden'), true);
  assert.equal(elements.walletIdentityPasskeyListPage.querySelector('.identity-passkey-name').textContent, '我的 iPhone');
  assert.equal(elements.walletIdentityPasskeyTypeSelect.value, 'platform');
  assert.equal(elements.registerWalletIdentityPasskeyBtn.disabled, false);
  assert.equal(elements.walletIdentityPasskeyDeviceNameInput.value, '');
});

test('renderIdentityPasskeys labels the authenticator type', () => {
  const dom = createDocument({
    walletIdentityPasskeyListPage: { tagName: 'div' }
  });
  elements = dom.elements;
  globalThis.document = dom.document;
  const controller = new WalletIdentitySettingsController({ wallet: {} });

  controller.renderIdentityPasskeys([
    { deviceName: '我的 MacBook', authenticatorAttachment: 'platform', credentialId: 'AAAA1111bbbb2222cccc3333dddd4444' },
    { deviceName: '我的 iPhone', transports: ['hybrid'], credentialId: 'EEEE5555ffff6666gggg7777hhhh8888' }
  ]);

  const [platformItem, phoneItem] = elements.walletIdentityPasskeyListPage.children;
  // typeRow is inserted right after the top line (before the ID row).
  assert.equal(platformItem.children[1].className, 'identity-passkey-type-row');
  assert.equal(platformItem.children[1].children[0].textContent, '类型');
  assert.equal(platformItem.children[1].children[1].textContent, '本机设备认证器');
  assert.equal(phoneItem.children[1].children[1].textContent, '手机扫码');
});


test('registerIdentityPasskey explains WebAuthn exclusion of a synced credential', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  elements.walletIdentityEndpointInput.value = endpoint;
  globalThis.PublicKeyCredential = function PublicKeyCredential() {};
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        create: async () => {
          const error = new Error('The user attempted to register an authenticator that contains one of the credentials already registered with the relying party.');
          error.name = 'InvalidStateError';
          throw error;
        }
      }
    }
  });
  globalThis.fetch = async (url) => String(url).includes('/identity/actions/challenge')
    ? ({ ok: true, json: async () => ({ code: 0, data: { signingPayload: { challengeId: 'iac_1', identity: 'did:yeying:wid_1' } } }) })
    : ({ ok: true, json: async () => ({ code: 0, data: { passkeyRequest: {
      requestId: 'pkr_1', challenge: 'AQID', rp: { id: 'localhost', name: 'Node' },
      user: { id: 'BAUG', name: 'did:yeying:wid_1', displayName: 'YeYing Identity' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000, attestation: 'none', excludeCredentials: []
    } } }) });
  const controller = new WalletIdentitySettingsController({
    wallet: {
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => document,
      signIdentityAction: async () => ({ challengeId: 'iac_1', signature: 'signature' })
    },
    requestPassword: async () => 'wallet-password'
  });
  controller.bindEvents();
  elements.walletIdentityPasskeyStatusPage.textContent = '已登记 1 个通行密钥';
  elements.addWalletIdentityPasskeyBtn.click();
  elements.walletIdentityPasskeyDeviceNameInput.value = '我的 iPhone';
  elements.walletIdentityPasskeyTypeSelect.value = 'cross-platform';

  await controller.registerIdentityPasskey();

  assert.equal(elements.walletIdentityPasskeyAddPage.classList.contains('hidden'), false);
  assert.match(elements.walletIdentityPasskeyAddError.textContent, /已同步的现有通行密钥/);
  assert.equal(elements.walletIdentityPasskeyStatusPage.textContent, '已登记 1 个通行密钥');
  assert.equal(elements.walletIdentityPasskeyDeviceNameInput.value, '我的 iPhone');
  assert.equal(elements.walletIdentityPasskeyTypeSelect.value, 'cross-platform');
  assert.equal(elements.registerWalletIdentityPasskeyBtn.disabled, false);
});

test('renderIdentityPasskeys shows structured passkey cards', () => {
  const dom = createDocument({
    walletIdentityPasskeyListPage: { tagName: 'div' }
  });
  elements = dom.elements;
  globalThis.document = dom.document;
  const controller = new WalletIdentitySettingsController({ wallet: {} });

  controller.renderIdentityPasskeys([{
    deviceName: '夜莺钱包身份',
    createdAt: '2026-08-23T02:04:20.911Z',
    lastUsedAt: '2026-08-26T15:20:19.476Z',
    credentialId: 'xuXQCaYR1234567890abcdefghiJh9IzOM'
  }]);

  const [item] = elements.walletIdentityPasskeyListPage.children;
  const [topLine, idRow, timeGrid] = item.children;
  const [name, revoke] = topLine.children;
  assert.equal(name.textContent, '夜莺钱包身份');
  assert.equal(revoke.textContent, '撤销通行密钥');
  assert.equal(revoke.dataset.passkeyRevoke, 'xuXQCaYR1234567890abcdefghiJh9IzOM');
  assert.equal(idRow.className, 'identity-passkey-id-row');
  assert.equal(idRow.children[0].textContent, 'ID');
  assert.equal(idRow.children[1].textContent, 'xuXQCaYR123456...ghiJh9IzOM');
  assert.equal(timeGrid.className, 'identity-passkey-time-grid');
  assert.deepEqual(timeGrid.children.map(item => item.children[0].textContent), ['创建时间', '最近使用']);
  assert.equal(timeGrid.children[0].children[1].textContent, controller.formatPasskeyTime('2026-08-23T02:04:20.911Z'));
  assert.equal(timeGrid.children[1].children[1].textContent, controller.formatPasskeyTime('2026-08-26T15:20:19.476Z'));
});

test('setup and confirm identity TOTP from the verified identity detail flow', async () => {
  const endpoint = 'http://127.0.0.1:8100';
  elements.walletIdentityEndpointInput.value = endpoint;
  const fetchCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    if (String(url).includes('/identity/actions/challenge')) {
      return { ok: true, json: async () => ({ code: 0, data: { signingPayload: { challengeId: 'iac_1', identity: 'did:yeying:wid_1' } } }) };
    }
    if (String(url).includes('/identity/totp/setup')) {
      return { ok: true, json: async () => ({ code: 0, data: { totp: { secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/YeYing' } } }) };
    }
    if (String(url).includes('/identity/totp/confirm')) {
      return { ok: true, json: async () => ({ code: 0, data: { totp: { enabled: true, status: 'active', deviceName: 'TOTP 验证器' } } }) };
    }
    if (String(url).includes('/identity/totp/get')) {
      return { ok: true, json: async () => ({ code: 0, data: { totp: { enabled: true, status: 'active', deviceName: 'TOTP 验证器' } } }) };
    }
    return { ok: false, status: 404, json: async () => ({ code: 404, message: 'not found' }) };
  };
  const controller = new WalletIdentitySettingsController({
    wallet: {
      listIdentities: async () => ({ selectedIdentityId: 'wid_1', identities: [{ document: { walletIdentityId: 'wid_1' } }] }),
      exportIdentityDocument: async () => ({ document: { id: 'did:yeying:wid_1', walletIdentityId: 'wid_1' } }),
      signIdentityDocument: async (document) => ({ ...document, id: document.id || 'did:yeying:wid_1' }),
      signIdentityAction: async () => ({ challengeId: 'iac_1', signature: 'signature' })
    },
    requestPassword: async () => 'wallet-password'
  });

  await controller.setupIdentityTotp();
  assert.equal(elements.walletIdentityTotpSecretPage.textContent, 'Secret：JBSWY3DPEHPK3PXP');
  assert.equal(fetchCalls.some(call => call.url.endsWith('/api/v1/public/identity/totp/setup')), true);

  elements.walletIdentityTotpCodeInput.value = '123456';
  await controller.confirmIdentityTotp();

  assert.equal(fetchCalls.some(call => call.url.endsWith('/api/v1/public/identity/totp/confirm')), true);
  assert.equal(elements.walletIdentityTotpStatusPage.textContent, '已启用：TOTP 验证器');
});

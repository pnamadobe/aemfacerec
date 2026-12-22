const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PublicError,
  isAllowedAemHost,
  resolveAemHost,
  assertDamPath,
  isValidMetadataProperty,
  requireEncryptionSecret,
  errorResponse
} = require('../actions/lib/security');
const { buildActionContext } = require('../actions/lib/action-context');
const { createAemClient } = require('../actions/lib/aem');
const { createStorage } = require('../actions/lib/storage');
const { createFaceService } = require('../actions/lib/face-service');

const AEM = 'https://author-p12345-e67890.adobeaemcloud.com';

function mockResponse(status, body = '{}', contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h) => (h.toLowerCase() === 'content-type' ? contentType : null) },
    async text() {
      return body;
    },
    async json() {
      return JSON.parse(body);
    },
    async arrayBuffer() {
      return Buffer.from(body);
    }
  };
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aem-facerec-sec-'));
}

/**
 * Runs `fn` with cwd switched to an isolated temp dir so actions using the local
 * storage backend never touch the repo (and never race other test files).
 */
async function inIsolatedCwd(fn) {
  const prev = process.cwd();
  const dir = makeTmpDir();
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(prev);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

test('S2: AEM host allowlist accepts AEMaaCS author hosts and rejects lookalikes', () => {
  assert.equal(isAllowedAemHost(AEM), true);
  assert.equal(isAllowedAemHost('author-p1-e2.adobeaemcloud.com'), true);
  assert.equal(isAllowedAemHost('https://author-p1-e2-cmstg.adobeaemcloud.com'), true);

  assert.equal(isAllowedAemHost('https://evil.example.com'), false);
  assert.equal(isAllowedAemHost('http://author-p1-e2.adobeaemcloud.com'), false);
  assert.equal(isAllowedAemHost('https://author-p1-e2.adobeaemcloud.com.evil.com'), false);
  assert.equal(isAllowedAemHost('https://author-p1-e2.adobeaemcloud.com@evil.com'), false);
  assert.equal(isAllowedAemHost('https://author-p1-e2.adobeaemcloud.com/some/path'), false);
  assert.equal(isAllowedAemHost(''), false);

  assert.equal(isAllowedAemHost('https://aem.internal.corp', 'https://aem.internal.corp'), true);
});

test('S2: resolveAemHost trusts configured host and rejects non-allowlisted request hosts', () => {
  assert.deepEqual(resolveAemHost({ AEM_HOST: AEM }), { aemHost: AEM, isConfiguredHost: true });
  assert.deepEqual(resolveAemHost({ AEM_HOST: AEM, aemHost: `${AEM}/` }), {
    aemHost: AEM,
    isConfiguredHost: true
  });
  assert.deepEqual(
    resolveAemHost({ AEM_HOST: AEM, aemHost: 'https://author-p9-e9.adobeaemcloud.com' }),
    { aemHost: 'https://author-p9-e9.adobeaemcloud.com', isConfiguredHost: false }
  );
  assert.throws(
    () => resolveAemHost({ AEM_HOST: AEM, aemHost: 'https://evil.example.com' }),
    PublicError
  );
});

test('S6: DAM paths are confined to /content/dam with no traversal', () => {
  assert.equal(assertDamPath('/content/dam/a/b.jpg'), '/content/dam/a/b.jpg');
  assert.equal(assertDamPath('content/dam/a/'), '/content/dam/a');
  assert.equal(assertDamPath('/content/dam'), '/content/dam');

  for (const bad of [
    '/content/dam/../../etc/passwd',
    '/content/dam/./x',
    '/content/dam//x',
    '/content/damx/file.jpg',
    '/etc/packages/x.zip',
    '/libs/granite',
    '/content/dam/a\u0000b',
    '',
    null
  ]) {
    assert.throws(() => assertDamPath(bad), PublicError, `expected rejection for ${bad}`);
  }
});

test('S5: metadata property names are restricted to safe namespaced names', () => {
  assert.equal(isValidMetadataProperty('xdm:faceNames'), true);
  assert.equal(isValidMetadataProperty('acme:people_in_photo'), true);

  for (const bad of [
    '../../jcr:content/foo',
    './xdm:faceNames',
    'xdm:faceNames@Delete',
    'xdm:faceNames@TypeHint',
    'jcr:primaryType',
    'sling:resourceType',
    'rep:policy',
    'faceNames',
    'xdm:face Names',
    ':faceNames',
    42
  ]) {
    assert.equal(isValidMetadataProperty(bad), false, `expected rejection for ${bad}`);
  }
});

test('S4: encryption secret is mandatory and non-default inside Runtime', async () => {
  await withEnv({ __OW_NAMESPACE: 'test-ns', __OW_ACTION_NAME: undefined }, async () => {
    assert.throws(() => requireEncryptionSecret(''));
    assert.throws(() => requireEncryptionSecret('default-aem-facerec-secret-key'));
    assert.throws(() => requireEncryptionSecret('change-me-to-a-32-byte-secret-key!'));
    assert.throws(() => requireEncryptionSecret('short'));
    assert.equal(requireEncryptionSecret('a-sufficiently-long-random-secret'), 'a-sufficiently-long-random-secret');
  });
  await withEnv({ __OW_NAMESPACE: undefined, __OW_ACTION_NAME: undefined }, async () => {
    // Local development still works without a secret
    assert.ok(requireEncryptionSecret(''));
  });
});

test('Errors: unexpected errors are hidden behind a reference id; PublicErrors are returned', () => {
  const origError = console.error;
  console.error = () => {};
  try {
    const hidden = errorResponse(
      new Error(`AEM request failed (HTTP 500) for ${AEM}/content/dam/secret.jpg`),
      {}
    );
    assert.equal(hidden.statusCode, 500);
    assert.ok(!hidden.body.error.includes('adobeaemcloud'));
    assert.match(hidden.body.error, /ref: [0-9a-f]{12}/);
  } finally {
    console.error = origError;
  }

  const shown = errorResponse(new PublicError('Face Group not found.', 404), {});
  assert.equal(shown.statusCode, 404);
  assert.equal(shown.body.error, 'Face Group not found.');
});

// ---------------------------------------------------------------------------
// Action context / credentials handling
// ---------------------------------------------------------------------------

test('S2/S3/S7: web invocations never receive technical-account credentials', () => {
  const webCtx = buildActionContext({
    __ow_method: 'post',
    __ow_headers: { authorization: 'Bearer user-token' },
    AEM_HOST: AEM,
    AEM_SC_JSON: 'c2VjcmV0',
    AEM_DEV_TOKEN: 'dev-token'
  });
  assert.equal(webCtx.token, 'user-token');
  assert.equal(webCtx.serviceCredentials, null);

  const eventCtx = buildActionContext({ AEM_HOST: AEM, AEM_DEV_TOKEN: 'dev-token' });
  assert.equal(eventCtx.token, '');
  assert.deepEqual(eventCtx.serviceCredentials, { scJson: '', devToken: 'dev-token' });

  // Event invocation pointed at a non-configured host gets no service credentials either
  const redirected = buildActionContext({
    AEM_HOST: AEM,
    aemHost: 'https://author-p9-e9.adobeaemcloud.com',
    AEM_DEV_TOKEN: 'dev-token'
  });
  assert.equal(redirected.serviceCredentials, null);
});

test('S9: tokens passed as a body/query parameter are ignored', () => {
  const ctx = buildActionContext({ __ow_method: 'post', __ow_headers: {}, token: 'leaky', AEM_HOST: AEM });
  assert.equal(ctx.token, '');
});

test('S1: anonymous web requests and forged public webhook events are rejected inside Runtime (only non-web ingest-event receives service credentials)', async () => {
  const groupsAction = require('../actions/groups/index');
  const ingestAction = require('../actions/ingest/index');
  await withEnv({ __OW_NAMESPACE: 'test-ns' }, async () => {
    const res = await groupsAction.main({
      __ow_method: 'post',
      __ow_headers: {},
      operation: 'listGroups',
      AEM_HOST: AEM,
      ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret'
    });
    assert.equal(res.statusCode, 401);

    const unauthScan = await ingestAction.main({
      __ow_method: 'post',
      __ow_headers: {},
      operation: 'scanFolder',
      folderPath: '/content/dam',
      AEM_HOST: AEM,
      ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret'
    });
    assert.equal(unauthScan.statusCode, 401);

    // Unauthenticated web webhook challenge is rejected
    const webChallengeRes = await ingestAction.main({
      __ow_method: 'get',
      __ow_headers: {},
      challenge: 'webhook-challenge-abc',
      AEM_HOST: AEM,
      ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret'
    });
    assert.equal(webChallengeRes.statusCode, 401);

    // Forged public I/O Event webhook POST (create or delete) is rejected with 401
    // and NEVER receives service credentials
    for (const forgedPayload of [
      {
        event_id: 'forged-1',
        event: {
          '@id': 'evt-1',
          type: 'aem.assets.asset.processing_completed',
          imsOrgId: 'VICTIM_ORG@AdobeOrg',
          'activitystreams:object': { 'xdmAsset:path': '/content/dam/test/a.jpg' }
        }
      },
      {
        event_id: 'forged-del',
        event: {
          '@id': 'evt-2',
          type: 'aem.assets.asset.deleted',
          'activitystreams:object': { 'xdmAsset:path': '/content/dam/test/a.jpg' }
        }
      }
    ]) {
      assert.throws(
        () =>
          buildActionContext({
            __ow_method: 'post',
            __ow_headers: {},
            AEM_HOST: AEM,
            AEM_DEV_TOKEN: 'svc-token',
            ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret',
            ...forgedPayload
          }),
        (err) => err instanceof PublicError && err.statusCode === 401
      );
      const forgedRes = await ingestAction.main({
        __ow_method: 'post',
        __ow_headers: {},
        AEM_HOST: AEM,
        AEM_DEV_TOKEN: 'svc-token',
        ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret',
        ...forgedPayload
      });
      assert.equal(forgedRes.statusCode, 401);
    }

    // Legacy skillKey header/param no longer bypasses auth
    const skillBypassRes = await groupsAction.main({
      __ow_method: 'post',
      __ow_headers: { 'x-facerec-skill-key': '0123456789abcdef0123456789abcdef' },
      skillKey: '0123456789abcdef0123456789abcdef',
      operation: 'listGroups',
      AEM_HOST: AEM,
      ENCRYPTION_SECRET: 'a-sufficiently-long-random-secret'
    });
    assert.equal(skillBypassRes.statusCode, 401);

    // Non-web Runtime Action (`ingest-event`, web: 'no') DOES accept I/O Events and
    // binds service credentials strictly to the configured AEM_HOST
    const nonWebEventCtx = buildActionContext({
      AEM_HOST: AEM,
      aemHost: 'https://evil.example.com',
      AEM_DEV_TOKEN: 'svc-token',
      event: {
        '@id': 'evt-1',
        imsOrgId: 'REAL_ORG@AdobeOrg',
        'activitystreams:object': { 'xdmAsset:path': '/content/dam/test/a.jpg' }
      }
    });
    assert.equal(nonWebEventCtx.isWeb, false);
    assert.equal(nonWebEventCtx.isIoEvent, true);
    assert.equal(nonWebEventCtx.aemHost, AEM, 'I/O Event cannot override configured AEM_HOST');
    assert.deepEqual(nonWebEventCtx.serviceCredentials, { scJson: '', devToken: 'svc-token' });
    assert.equal(nonWebEventCtx.imsOrgId, 'REAL_ORG@AdobeOrg');
  });
});

test('S1: destructive maintenance operations (including recropAllAvatars) are disabled unless the deployment enables them', async () => {
  const groupsAction = require('../actions/groups/index');
  for (const operation of [
    'seedDemoData',
    'clearAllData',
    'recropAllAvatars',
    'exportSnapshot',
    'importSnapshot'
  ]) {
    const res = await groupsAction.main({ operation, AEM_HOST: AEM });
    assert.equal(res.statusCode, 403, operation);
  }
});

test('S2: actions reject a caller-supplied non-allowlisted aemHost', async () => {
  const groupsAction = require('../actions/groups/index');
  const ingestAction = require('../actions/ingest/index');
  const res1 = await groupsAction.main({ operation: 'listGroups', AEM_HOST: AEM, aemHost: 'https://evil.example.com' });
  assert.equal(res1.statusCode, 400);
  const res2 = await ingestAction.main({
    operation: 'browseFolder',
    folderPath: '/content/dam',
    AEM_HOST: AEM,
    aemHost: 'evil.example.com'
  });
  assert.equal(res2.statusCode, 400);
});

test('S7: actions do not mutate process.env', async () => {
  const groupsAction = require('../actions/groups/index');
  await inIsolatedCwd(async () => {
    await withEnv(
      { AEM_SC_JSON: undefined, AEM_DEV_TOKEN: undefined, AEM_HOST: undefined, AEM_AUTHOR_URL: undefined },
      async () => {
        await groupsAction.main({
          operation: 'listGroups',
          AEM_HOST: AEM,
          AEM_SC_JSON: 'c2VjcmV0',
          AEM_DEV_TOKEN: 'dev-token'
        });
        assert.equal(process.env.AEM_SC_JSON, undefined);
        assert.equal(process.env.AEM_DEV_TOKEN, undefined);
        assert.equal(process.env.AEM_HOST, undefined);
      }
    );
  });
});

test('S6: scan/browse operations reject paths outside the DAM', async () => {
  const ingestAction = require('../actions/ingest/index');
  await inIsolatedCwd(async () => {
    const res = await ingestAction.main({
      operation: 'scanFolder',
      folderPath: '/content/dam/../../etc',
      AEM_HOST: AEM
    });
    assert.equal(res.statusCode, 400);
    const res2 = await ingestAction.main({ operation: 'browseFolder', folderPath: '/apps', AEM_HOST: AEM });
    assert.equal(res2.statusCode, 400);
  });
});

// ---------------------------------------------------------------------------
// AEM client
// ---------------------------------------------------------------------------

test('S3: a rejected user token is never retried with the technical account token', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    return mockResponse(403, 'forbidden', 'text/plain');
  };
  const aem = createAemClient({
    aemHost: AEM,
    token: 'user-token',
    fetchImpl,
    serviceCredentials: { devToken: 'service-token' }
  });

  await assert.rejects(() => aem.browseDamFolder('/content/dam/private'));
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    assert.equal(c.auth, 'Bearer user-token');
  }
});

test('S2/S3: service credentials are only used when explicitly provided and no user token exists', async () => {
  const auths = [];
  const fetchImpl = async (url, opts) => {
    auths.push(opts.headers.Authorization);
    return mockResponse(200, JSON.stringify({ entities: [] }));
  };

  await createAemClient({ aemHost: AEM, fetchImpl }).browseDamFolder('/content/dam');
  assert.equal(auths.pop(), undefined);

  await createAemClient({ aemHost: AEM, fetchImpl, serviceCredentials: { devToken: 'svc' } }).browseDamFolder(
    '/content/dam'
  );
  assert.equal(auths.pop(), 'Bearer svc');
});

test('S6: AEM client refuses non-DAM paths before making any request', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return mockResponse(200, 'x', 'image/jpeg');
  };
  const aem = createAemClient({ aemHost: AEM, token: 't', fetchImpl });

  await assert.rejects(() => aem.fetchAssetRenditionBuffer('/etc/keys/private'), PublicError);
  await assert.rejects(() => aem.browseDamFolder('/content/dam/../../apps'), PublicError);
  await assert.rejects(() => aem.getAssetInfo('/libs/x'), PublicError);
  await assert.rejects(
    () => aem.updateAssetFaceMetadata('/conf/global', { faceNames: ['x'] }),
    PublicError
  );
  assert.equal(await aem.resolvePathByAssetUuid('/etc/passwd'), null);
  assert.equal(await aem.resolvePathByAssetUuid('abc" OR 1=1'), null);
  assert.equal(called, false);
});

test('S5: metadata writes reject unsafe property names before contacting AEM', async () => {
  let called = false;
  const aem = createAemClient({
    aemHost: AEM,
    token: 't',
    fetchImpl: async () => {
      called = true;
      return mockResponse(200);
    }
  });
  await assert.rejects(
    () =>
      aem.updateAssetFaceMetadata('/content/dam/a.jpg', {
        faceNames: ['Alice'],
        metadataProperty: '../../jcr:content/sling:resourceType'
      }),
    PublicError
  );
  assert.equal(called, false);
});

test('R8: metadata write failure is reported instead of silently returning updated:true', async () => {
  const aem = createAemClient({
    aemHost: AEM,
    token: 't',
    fetchImpl: async () => mockResponse(500, 'err', 'text/plain')
  });
  await assert.rejects(() =>
    aem.updateAssetFaceMetadata('/content/dam/a.jpg', { faceNames: ['Alice'], faceGroupIds: ['g'], faceCount: 1 })
  );

  const ok = createAemClient({ aemHost: AEM, token: 't', fetchImpl: async () => mockResponse(200) });
  const res = await ok.updateAssetFaceMetadata('/content/dam/a.jpg', {
    faceNames: ['Alice'],
    secondaryMetadataProperty: 'iptc4xmpExt:PersonInImage'
  });
  assert.equal(res.updated, true);
  assert.deepEqual(res.metadata['xdm:faceNames'], ['Alice']);
  assert.deepEqual(res.metadata['iptc4xmpExt:PersonInImage'], ['Alice']);
});

test('Folder eligibility uses segment-aware prefix matching', async () => {
  const aem = createAemClient({ aemHost: '', token: '' });
  const settings = { requireProcessingProfile: false, enabledFolders: ['/content/dam/events'] };
  assert.equal((await aem.checkFolderEligibility('/content/dam/events/a.jpg', settings)).eligible, true);
  assert.equal((await aem.checkFolderEligibility('/content/dam/events-private/a.jpg', settings)).eligible, false);
});

// ---------------------------------------------------------------------------
// Storage robustness
// ---------------------------------------------------------------------------

test('R2: a corrupt database file raises an error instead of being treated as empty', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    // Missing files still yield empty defaults
    const empty = await storage.getDatabase();
    assert.deepEqual(empty.groups, {});

    await storage.saveDatabase({ groups: { g1: { groupId: 'g1' } }, faces: {}, assets: {}, counters: { nextPersonNumber: 2 } });
    fs.writeFileSync(path.join(dir, 'db/faces.json'), '{"truncated": ');

    await assert.rejects(() => storage.getDatabase(), /corrupt/);
    // The good file must be untouched
    const groupsRaw = JSON.parse(fs.readFileSync(path.join(dir, 'db/groups.json'), 'utf8'));
    assert.deepEqual(groupsRaw, { g1: { groupId: 'g1' } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R4: Runtime never silently falls back to ephemeral /tmp storage', async () => {
  await withEnv({ __OW_NAMESPACE: 'test-ns' }, async () => {
    // Neither aio-lib-files nor aio-lib-state can initialise without Runtime credentials here
    await assert.rejects(() =>
      createStorage({ encryptionSecret: 'a-sufficiently-long-random-secret' })
    );
  });
});

test('S5/S6: saveSettings validates metadata property, region, collection and folders', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    await assert.rejects(() => storage.saveSettings({ metadataProperty: '../../jcr:content/x' }), PublicError);
    await assert.rejects(() => storage.saveSettings({ metadataProperty: 'jcr:title' }), PublicError);
    await assert.rejects(() => storage.saveSettings({ awsRegion: 'evil.com/' }), PublicError);
    await assert.rejects(() => storage.saveSettings({ collectionId: 'a/b' }), PublicError);
    await assert.rejects(() => storage.saveSettings({ enabledFolders: ['/apps'] }), PublicError);

    const saved = await storage.saveSettings({
      metadataProperty: 'acme:people',
      awsRegion: 'eu-west-1',
      collectionId: 'my-faces',
      enabledFolders: ['/content/dam/events/']
    });
    assert.equal(saved.metadataProperty, 'acme:people');
    assert.equal(saved.awsRegion, 'eu-west-1');
    assert.deepEqual(saved.enabledFolders, ['/content/dam/events']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S1/S4: snapshot export omits credentials and import cannot overwrite settings', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    await storage.saveSettings({ awsAccessKeyId: 'AKIAREAL', awsSecretAccessKey: 'real-secret-value' });

    const snapshot = await storage.exportRawSnapshot();
    assert.equal(snapshot.settingsRaw.awsSecretAccessKeyEncrypted, undefined);
    assert.equal(snapshot.settingsRaw.awsAccessKeyId, undefined);

    await storage.importRawSnapshot({
      groups: {},
      settingsRaw: { awsAccessKeyId: 'AKIAATTACKER', awsSecretAccessKeyEncrypted: '' }
    });
    const after = await storage.getSettings();
    assert.equal(after.awsAccessKeyId, 'AKIAREAL');
    assert.equal(after.hasAwsSecretKey, true);

    await assert.rejects(() => storage.importRawSnapshot({ faces: 'not-an-object' }), PublicError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S4: secrets encrypted with one key cannot be read with another, and that does not break the app', async () => {
  const dir = makeTmpDir();
  try {
    const a = await createStorage({ localDir: dir, encryptionSecret: 'first-secret-value-123' });
    await a.saveSettings({ awsAccessKeyId: 'AKIA', awsSecretAccessKey: 'aws-secret' });
    await a.saveDatabase({ groups: {}, faces: {}, assets: {}, counters: { nextPersonNumber: 1 } });

    const b = await createStorage({ localDir: dir, encryptionSecret: 'other-secret-value-456' });
    const s = await b.getSettings({ includeDecryptedSecret: true });
    assert.equal(s.awsSecretAccessKey, '');
    assert.equal(s.hasAwsSecretKey, false);
    assert.equal(s.awsSecretKeyUnreadable, true);

    // Read paths used by the side panel and admin console keep working
    const svc = await createFaceService({ storage: b, aemClient: {} });
    const faces = await svc.getAssetFaces({ assetPath: '/content/dam/a.jpg' });
    assert.equal(faces.scanned, false);
    await svc.listGroups();

    // Operations that need AWS explain how to recover
    await assert.rejects(
      () =>
        svc.ingestAsset({
          assetPath: '/content/dam/a.jpg',
          assetId: 'id-a',
          imageBuffer: Buffer.from('x'),
          force: true
        }),
      (err) => err instanceof PublicError && /re-enter/.test(err.message)
    );

    // Re-entering the secret with the current key recovers
    await b.saveSettings({ awsSecretAccessKey: 'aws-secret-2' });
    const fixed = await b.getSettings({ includeDecryptedSecret: true });
    assert.equal(fixed.awsSecretAccessKey, 'aws-secret-2');
    assert.equal(fixed.awsSecretKeyUnreadable, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Avatar storage rejects path-like face ids', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    await assert.rejects(() => storage.saveAvatar('../../escape', Buffer.from('x')));
    const p = await storage.saveAvatar('a1b2c3d4-0000-1111-2222-333344445555', Buffer.from('x'));
    assert.equal(p, 'avatars/a1b2c3d4-0000-1111-2222-333344445555.jpg');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Face service
// ---------------------------------------------------------------------------

test('R12: new face group ids carry 128 bits of randomness', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    await storage.saveSettings({ awsAccessKeyId: 'AKIA', awsSecretAccessKey: 'secret' });
    const rekognitionClient = {
      async send(cmd) {
        if (cmd.constructor.name === 'IndexFacesCommand') {
          return {
            FaceRecords: [{ Face: { FaceId: 'f-1', Confidence: 99, BoundingBox: { Left: 0.1, Top: 0.1, Width: 0.2, Height: 0.2 } } }]
          };
        }
        return {};
      }
    };
    const aemClient = {
      async checkFolderEligibility() {
        return { eligible: true };
      },
      async fetchAssetRenditionBuffer() {
        return Buffer.from('not-an-image');
      },
      async updateAssetFaceMetadata(p, m) {
        return { updated: true, assetPath: p, metadata: m };
      }
    };
    const svc = await createFaceService({ storage, rekognitionClient, aemClient });
    const res = await svc.ingestAsset({ assetPath: '/content/dam/a.jpg', assetId: 'id-a', force: true });
    assert.match(res.faces[0].groupId, /^grp_[0-9a-f]{32}$/);

    await assert.rejects(
      () => svc.ingestAsset({ assetPath: '/content/dam/../../etc/x.jpg', assetId: 'id-b', force: true }),
      PublicError
    );
    await assert.rejects(() => svc.renameGroup({ groupId: res.faces[0].groupId, name: 'x'.repeat(201) }), PublicError);
    await assert.rejects(() => svc.renameGroup({ groupId: 'missing', name: 'x' }), PublicError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Adobe Exchange Public Submission Compliance: ext.config.yaml, app.config.yaml, package.json, and .env.dist/.env.example', () => {
  const yaml = require('js-yaml');
  const repoRoot = path.resolve(__dirname, '../../..');

  const extConfig = yaml.load(
    fs.readFileSync(path.join(repoRoot, 'src/aem-assets-assetsview-1/ext.config.yaml'), 'utf8')
  );
  const pkgManifest = extConfig.runtimeManifest.packages['aem-assets-assetsview-1'];
  assert.ok(pkgManifest.inputs, 'ext.config.yaml must define package-level inputs');

  const actions = pkgManifest.actions;
  for (const [actionName, actionDef] of Object.entries(actions)) {
    assert.equal(actionDef.runtime, 'nodejs:22', `Action ${actionName} must use nodejs:22`);
    if (String(actionDef.web).toLowerCase() === 'yes' || actionDef.web === true) {
      assert.equal(
        actionDef.annotations?.['require-adobe-auth'],
        true,
        `Web action ${actionName} must enforce require-adobe-auth: true`
      );
    }
  }
  assert.equal(
    String(actions['ingest-event']?.web).toLowerCase(),
    'no',
    'ingest-event must be a non-web Runtime action for Adobe I/O Events delivery'
  );

  // Every $VAR referenced in ext.config.yaml package inputs must be present in both .env.example and .env.dist
  const yamlEnvRefs = Object.values(pkgManifest.inputs)
    .filter((v) => typeof v === 'string' && v.startsWith('$'))
    .map((v) => v.slice(1));

  for (const envFileName of ['.env.example', '.env.dist', 'env.dist']) {
    const rawEnv = fs.readFileSync(path.join(repoRoot, envFileName), 'utf8');
    const definedKeys = new Set(
      rawEnv
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && l.includes('='))
        .map((l) => l.slice(0, l.indexOf('=')).trim())
    );
    for (const refKey of yamlEnvRefs) {
      assert.ok(definedKeys.has(refKey), `${envFileName} must define ${refKey}`);
    }
    for (const key of definedKeys) {
      if (key.startsWith('AIO_runtime_')) continue;
      assert.ok(
        yamlEnvRefs.includes(key),
        `${envFileName} must not contain unused variable ${key}`
      );
    }
  }

  // app.config.yaml must declare productDependencies (AEM) and configSchema for public distribution
  const appConfig = yaml.load(fs.readFileSync(path.join(repoRoot, 'app.config.yaml'), 'utf8'));
  assert.ok(
    Array.isArray(appConfig.productDependencies) &&
      appConfig.productDependencies.some((p) => p.code === 'AEM'),
    'app.config.yaml must declare AEM in productDependencies'
  );
  assert.ok(
    appConfig.configSchema && Array.isArray(appConfig.configSchema.properties),
    'app.config.yaml must define configSchema.properties'
  );
  const encProp = appConfig.configSchema.properties.find((p) => p.envKey === 'ENCRYPTION_SECRET');
  assert.ok(encProp && encProp.secret === true, 'ENCRYPTION_SECRET in configSchema must have secret: true');
  for (const prop of appConfig.configSchema.properties) {
    if (prop.default !== undefined) {
      assert.equal(
        typeof prop.default,
        'string',
        `configSchema property ${prop.envKey} default must be a string for Exchange validator compatibility`
      );
    }
  }

  // package.json metadata and brand compliance
  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(!/^(adobe|aem|magento)/i.test(pkgJson.name), 'package.json name must not lead with Adobe trademark');
  assert.ok(pkgJson.author, 'package.json must include author');
  assert.ok(pkgJson.license, 'package.json must include license');
  assert.match(pkgJson.version, /^\d+\.\d+\.\d+$/);
});

// ---------------------------------------------------------------------------
// Remediation regression tests: Fail-closed Admin, Asset ACLs & Governance
// ---------------------------------------------------------------------------

test('S18: getAdminStatusAndProfiles fails closed on errors, HTML redirects, missing host, and lookalike groups', async () => {
  // 1. Missing AEM host fails closed
  const noHost = await createAemClient({ aemHost: '', token: 't' }).getAdminStatusAndProfiles();
  assert.equal(noHost.isAdmin, false);
  assert.equal(noHost.isCurator, false);

  // 2. currentuser.json 500 + processing.2.json 200 STILL fails closed (no canReadProcessingConf escalation)
  const errClient = createAemClient({
    aemHost: AEM,
    token: 'user-tok',
    retryOptions: { maxAttempts: 1 },
    fetchImpl: async (url) => {
      if (url.includes('currentuser.json')) return mockResponse(500, 'Internal Error', 'text/plain');
      if (url.includes('processing.2.json')) {
        return mockResponse(200, JSON.stringify({ 'face-rec': { 'jcr:content': { 'jcr:title': 'Face Recognition' } } }));
      }
      return mockResponse(404);
    }
  });
  const errRes = await errClient.getAdminStatusAndProfiles();
  assert.equal(errRes.isAdmin, false);
  assert.equal(errRes.isCurator, false);

  // 3. HTML login redirect on currentuser.json fails closed
  const htmlClient = createAemClient({
    aemHost: AEM,
    token: 'user-tok',
    fetchImpl: async () => mockResponse(200, '<!DOCTYPE html><html>Login</html>', 'text/html')
  });
  const htmlRes = await htmlClient.getAdminStatusAndProfiles();
  assert.equal(htmlRes.isAdmin, false);
  assert.equal(htmlRes.isCurator, false);

  // 4. Network error on currentuser.json fails closed
  const netClient = createAemClient({
    aemHost: AEM,
    token: 'user-tok',
    retryOptions: { maxAttempts: 1 },
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    }
  });
  const netRes = await netClient.getAdminStatusAndProfiles();
  assert.equal(netRes.isAdmin, false);
  assert.equal(netRes.isCurator, false);

  // 5. Substring lookalike group (`non-administrators`) does NOT grant admin
  const lookalikeClient = createAemClient({
    aemHost: AEM,
    token: 'user-tok',
    fetchImpl: async () =>
      mockResponse(200, JSON.stringify({ authorizableId: 'alice', memberOf: ['non-administrators', 'dam-users'] }))
  });
  const lookalikeRes = await lookalikeClient.getAdminStatusAndProfiles({ includeProfiles: false });
  assert.equal(lookalikeRes.isAdmin, false);
  assert.equal(lookalikeRes.isCurator, false);

  // 6. Exact `dam-administrators` and AEMaaCS Product Profile `AEM Administrators-<hash>` grant admin
  const adminClient = createAemClient({
    aemHost: AEM,
    token: 'admin-tok',
    fetchImpl: async () =>
      mockResponse(200, JSON.stringify({ authorizableId: 'bob', memberOf: ['dam-administrators'] }))
  });
  const adminRes = await adminClient.getAdminStatusAndProfiles({ includeProfiles: false });
  assert.equal(adminRes.isAdmin, true);
  assert.equal(adminRes.isCurator, true);

  const aemaacsAdminClient = createAemClient({
    aemHost: AEM,
    token: 'admin-tok',
    fetchImpl: async () =>
      mockResponse(
        200,
        JSON.stringify({
          authorizableId: 'pnam@adobe.com',
          memberOf: ['everyone', 'AEM Administrators-ee350b4b826b3d9db1afa88cae52b067']
        })
      )
  });
  const aemaacsAdminRes = await aemaacsAdminClient.getAdminStatusAndProfiles({ includeProfiles: false });
  assert.equal(aemaacsAdminRes.isAdmin, true);
  assert.equal(aemaacsAdminRes.isCurator, true);
});

test('S19: face-index endpoints enforce caller AEM asset read permissions and never leak restricted faces or avatars', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    await storage.saveAvatar('face-pub-1', Buffer.from('public-avatar-bytes'));
    await storage.saveAvatar('face-sec-1', Buffer.from('secret-avatar-bytes'));
    await storage.saveAvatar('face-sec-2', Buffer.from('secret-only-avatar-bytes'));

    await storage.saveDatabase({
      groups: {
        grp_shared: {
          groupId: 'grp_shared',
          name: 'Alice',
          autoLabel: 'Person #1',
          // Cover face points to the RESTRICTED asset to verify cover swap!
          coverFaceId: 'face-sec-1',
          faceIds: ['face-sec-1', 'face-pub-1']
        },
        grp_secret_only: {
          groupId: 'grp_secret_only',
          name: 'Confidential Exec',
          autoLabel: 'Person #2',
          coverFaceId: 'face-sec-2',
          faceIds: ['face-sec-2']
        }
      },
      faces: {
        'face-pub-1': {
          faceId: 'face-pub-1',
          groupId: 'grp_shared',
          assetId: 'asset-pub',
          assetPath: '/content/dam/public/alice.jpg',
          assetTitle: 'alice.jpg',
          avatarStoredExternally: true,
          confidence: 99
        },
        'face-sec-1': {
          faceId: 'face-sec-1',
          groupId: 'grp_shared',
          assetId: 'asset-sec',
          assetPath: '/content/dam/confidential/board.jpg',
          assetTitle: 'board.jpg',
          avatarStoredExternally: true,
          confidence: 99
        },
        'face-sec-2': {
          faceId: 'face-sec-2',
          groupId: 'grp_secret_only',
          assetId: 'asset-sec',
          assetPath: '/content/dam/confidential/board.jpg',
          assetTitle: 'board.jpg',
          avatarStoredExternally: true,
          confidence: 99
        }
      },
      assets: {
        'asset-pub': {
          assetId: 'asset-pub',
          assetPath: '/content/dam/public/alice.jpg',
          assetTitle: 'alice.jpg',
          faceIds: ['face-pub-1']
        },
        'asset-sec': {
          assetId: 'asset-sec',
          assetPath: '/content/dam/confidential/board.jpg',
          assetTitle: 'board.jpg',
          faceIds: ['face-sec-1', 'face-sec-2']
        }
      },
      counters: { nextPersonNumber: 3 }
    });

    const aemClient = createAemClient({
      aemHost: AEM,
      token: 'limited-user-token',
      fetchImpl: async (url) => {
        if (url.includes('/api/assets/public/alice.jpg.json')) {
          return mockResponse(200, JSON.stringify({ properties: { name: 'alice.jpg' } }));
        }
        // Restricted folder & asset return 403 Forbidden
        return mockResponse(403, 'Forbidden', 'text/plain');
      }
    });

    const svc = await createFaceService({ aemHost: AEM, storage, aemClient });

    // 1. getAssetFaces on restricted asset throws 403 (no faces or avatars leaked)
    await assert.rejects(
      () => svc.getAssetFaces({ assetPath: '/content/dam/confidential/board.jpg' }),
      (err) => err instanceof PublicError && err.statusCode === 403
    );

    // 2. getAssetFaces on readable asset succeeds
    const pubFaces = await svc.getAssetFaces({ assetPath: '/content/dam/public/alice.jpg' });
    assert.equal(pubFaces.faceCount, 1);
    assert.equal(pubFaces.faces[0].faceId, 'face-pub-1');

    // 3. listGroups hides secret-only group and swaps cover face away from restricted asset
    const listed = await svc.listGroups();
    assert.equal(listed.totalGroups, 1);
    assert.equal(listed.totalFaces, 1);
    assert.equal(listed.totalAssets, 1);
    assert.equal(listed.groups[0].groupId, 'grp_shared');
    assert.equal(listed.groups[0].coverFaceId, 'face-pub-1');
    assert.equal(listed.groups[0].faceCount, 1);

    // 4. listGroupOptions hides secret-only group
    const opts = await svc.listGroupOptions();
    assert.deepEqual(
      opts.options.map((o) => o.groupId),
      ['grp_shared']
    );

    // 5. getGroup on secret-only group returns 404; on shared group returns only readable face
    await assert.rejects(
      () => svc.getGroup({ groupId: 'grp_secret_only' }),
      (err) => err instanceof PublicError && err.statusCode === 404
    );
    const sharedGrp = await svc.getGroup({ groupId: 'grp_shared' });
    assert.deepEqual(
      sharedGrp.group.faces.map((f) => f.faceId),
      ['face-pub-1']
    );

    // 6. findRelatedAssets does NOT leak restricted asset
    const related = await svc.findRelatedAssets({ assetPath: '/content/dam/public/alice.jpg' });
    assert.equal(related.totalRelatedAssets, 0);
    assert.deepEqual(related.relatedAssets, []);

    // 7. getFolderFaces on restricted folder fails with 403 (never falls back to db.assets)
    await assert.rejects(
      () => svc.getFolderFaces({ folderPath: '/content/dam/confidential' }),
      (err) => err instanceof PublicError && err.statusCode === 403
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S20: AWS Rekognition governance acknowledgment persists and blocks scanning/AWS config until confirmed', async () => {
  const dir = makeTmpDir();
  try {
    const storage = await createStorage({ localDir: dir, encryptionSecret: 'unit-test-secret-key' });
    const initial = await storage.getSettings();
    assert.equal(initial.awsGovernanceAcknowledged, false);
    assert.equal(initial.awsGovernanceAcknowledgedAt, null);

    const saved = await storage.saveSettings({ awsGovernanceAcknowledged: true });
    assert.equal(saved.awsGovernanceAcknowledged, true);
    assert.ok(typeof saved.awsGovernanceAcknowledgedAt === 'string' && saved.awsGovernanceAcknowledgedAt.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Runtime actions enforce awsGovernanceAcknowledged before allowing AWS scanning or credential saves
  const ingestAction = require('../actions/ingest/index');
  const settingsAction = require('../actions/settings/index');
  await inIsolatedCwd(async () => {
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      if (String(url).includes('/libs/granite/security/currentuser.json')) {
        return mockResponse(200, JSON.stringify({ authorizableId: 'admin', memberOf: ['administrators'] }));
      }
      return mockResponse(200, '{}');
    };
    try {
      const scanBlocked = await ingestAction.main({
        operation: 'scanFolder',
        folderPath: '/content/dam/events',
        AEM_HOST: AEM
      });
      assert.equal(scanBlocked.statusCode, 403);
      assert.match(scanBlocked.body.error, /Third-Party Processing/i);

      const ingestBlocked = await ingestAction.main({
        operation: 'ingestAsset',
        assetPath: '/content/dam/events/a.jpg',
        AEM_HOST: AEM
      });
      assert.equal(ingestBlocked.statusCode, 403);

      const saveBlocked = await settingsAction.main({
        operation: 'saveSettings',
        AEM_HOST: AEM,
        settings: { awsAccessKeyId: 'AKIATEST', awsSecretAccessKey: 'secret123', awsGovernanceAcknowledged: false }
      });
      assert.equal(saveBlocked.statusCode, 400);

      const testConnBlocked = await settingsAction.main({
        operation: 'testConnection',
        AEM_HOST: AEM,
        settings: { awsAccessKeyId: 'AKIATEST', awsSecretAccessKey: 'secret123', awsGovernanceAcknowledged: false }
      });
      assert.equal(testConnBlocked.statusCode, 400);
    } finally {
      global.fetch = origFetch;
    }
  });
});


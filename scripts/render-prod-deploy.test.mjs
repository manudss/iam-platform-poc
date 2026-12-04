// Unit tests for scripts/render-prod-deploy.mjs (Render demo "lyam-demo" on the 2nd account)
// with a mocked global fetch (no network, no secrets). Run: node --test scripts/render-prod-deploy.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let importCounter = 0;
const BASE_ENV = { RENDER_API_KEY: 'test-key', RENDER_OWNER_ID: 'tea-test', DEMO_POLL_MS: '1', DEMO_IMAGE_TAG: 'build-1234' };

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    const r = await handler(u, opts);
    return r ?? { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  return calls;
}
const json200 = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
const svc = (extra = {}) => ({ id: 'srv-1', name: 'lyam-demo', serviceDetails: { runtime: 'image', url: 'https://lyam-demo.onrender.com' }, image: { imagePath: 'ghcr.io/manudss/iam-platform-poc:build-1000' }, ...extra });
const gitBackedSvc = json200([{ service: svc({ serviceDetails: { runtime: 'docker' }, image: undefined }) }]);
const imageBackedSvc = json200([{ service: svc() }]);
const liveDeploy = () => json200([{ deploy: { id: 'dep-1', status: 'live', createdAt: new Date().toISOString() } }]);

async function load(env = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith('RENDER_') || k.startsWith('DEMO_') || k === 'DRY_RUN') delete process.env[k];
  Object.assign(process.env, BASE_ENV, env);
  return import(`./render-prod-deploy.mjs?case=${importCounter++}`);
}
const posts = (calls, re) => calls.filter((c) => c.method === 'POST' && re.test(c.url));

test('missing service: creates lyam-demo (free, image-backed, no autodeploy) on the given owner', async () => {
  const calls = mockFetch(async (u, opts) => {
    if (opts.method === 'POST' && u.endsWith('/services')) return json200({ service: svc() });
    if (u.includes('/deploys')) return liveDeploy();
    return json200([]);
  });
  const m = await load();
  const r = await m.run();
  assert.equal(r.deployed, true);
  assert.equal(r.url, 'https://lyam-demo.onrender.com');
  const create = posts(calls, /\/services$/)[0];
  assert.equal(create.body.name, 'lyam-demo');
  assert.equal(create.body.ownerId, 'tea-test');
  assert.equal(create.body.autoDeploy, 'no');
  assert.equal(create.body.serviceDetails.plan, 'free');
  assert.equal(create.body.image.imagePath, 'ghcr.io/manudss/iam-platform-poc:build-1234');
  assert.equal(posts(calls, /\/deploys$/).length, 0, 'a new service deploys by itself, no extra deploy POST');
});

test('git-backed service: skip, never triggers a deploy (no Render build)', async () => {
  const calls = mockFetch(async () => gitBackedSvc);
  const m = await load();
  const r = await m.run();
  assert.equal(r.reason, 'git-backed');
  assert.equal(posts(calls, /\/deploys$/).length, 0);
});

test('image-backed service: PATCHes the new tag, deploys once and watches to live', async () => {
  const calls = mockFetch(async (u, opts) => {
    if (u.includes('/env-vars')) return json200([{ envVar: { key: 'IAM_PUBLIC_ORIGIN', value: 'https://lyam-demo.onrender.com' } }]);
    if (u.includes('/deploys') && opts.method === 'POST') return json200({ deploy: { id: 'dep-1' } });
    if (u.includes('/deploys')) return liveDeploy();
    return imageBackedSvc;
  });
  const m = await load();
  const r = await m.run();
  assert.equal(r.reason, 'live');
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.body.image.imagePath, 'ghcr.io/manudss/iam-platform-poc:build-1234');
  assert.equal(posts(calls, /\/deploys$/).length, 1);
});

test('only ever targets the exact service lyam-demo (never iam-poc)', async () => {
  const calls = mockFetch(async (u) => (u.includes('/services?name=') ? json200([{ service: svc({ name: 'iam-poc', id: 'srv-x' }) }]) : liveDeploy()));
  const m = await load();
  assert.equal(m.DEFAULT_SERVICE_NAME, 'lyam-demo');
  await m.run().catch(() => {});
  assert.ok(calls.every((c) => !c.url.includes('srv-x')), 'a service with another name is ignored');
});

test('failed deploy: rejects (Actions run must go red)', async () => {
  mockFetch(async (u, opts) => {
    if (u.includes('/env-vars')) return json200([{ envVar: { key: 'IAM_PUBLIC_ORIGIN', value: 'https://lyam-demo.onrender.com' } }]);
    if (u.includes('/deploys') && opts.method === 'POST') return json200({ deploy: { id: 'dep-1' } });
    if (u.includes('/deploys')) return json200([{ deploy: { id: 'dep-1', status: 'update_failed', createdAt: new Date().toISOString() } }]);
    return imageBackedSvc;
  });
  const m = await load();
  await assert.rejects(m.run(), /a echoue/);
});

test('DRY_RUN: prints the plan, no network', async () => {
  let called = 0;
  globalThis.fetch = async () => { called++; return json200({}); };
  const m = await load({ DRY_RUN: '1' });
  const r = await m.run();
  assert.equal(called, 0);
  assert.equal(r.deployed, true);
});

test('missing key, owner or image tag: throws', async () => {
  mockFetch(async () => json200([]));
  await assert.rejects((await load({ RENDER_API_KEY: '' })).run(), /RENDER_API_KEY missing/);
  await assert.rejects((await load({ RENDER_OWNER_ID: '' })).run(), /RENDER_OWNER_ID missing/);
  await assert.rejects((await load({ DEMO_IMAGE_TAG: '' })).run(), /DEMO_IMAGE_TAG missing/);
});

test('workflow: Render demo uses the 2nd-account secret, leaves Oracle and lyam.dss.name alone', () => {
  const yaml = readFileSync(new URL('../.github/workflows/demo-deploy.yml', import.meta.url), 'utf8');
  assert.match(yaml, /secrets\.RENDER_PREVIEW_API_KEY/);
  assert.match(yaml, /vars\.RENDER_PREVIEW_OWNER_ID/);
  assert.doesNotMatch(yaml, /secrets\.RENDER_API_KEY/);
  assert.doesNotMatch(yaml, /lyam\.dss\.name\/healthz/);
  assert.doesNotMatch(yaml, /ssh|OCI_/i);
});

test('image workflow: never publishes latest, adds the build-<N> version tag on main pushes', () => {
  const image = readFileSync(new URL('../.github/workflows/demo-image.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(image, /TAGS=.*:latest/);
  assert.match(image, /TAGS="ghcr\.io\/\$\{REPO\}:\$\{SHA\}"/);
  assert.match(image, /ghcr\.io\/\$\{REPO\}:build-\$\{COUNT\}/);
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(ci, /^  render_state:/m);
  assert.doesNotMatch(ci, /RENDER_API_KEY/);
});

#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
// Deploys the SECONDARY Render demo "lyam-demo" on the SECOND Render account
// (apps@dss.name) after the "Demo image (GHCR)" workflow built a push to main.
// lyam.dss.name is NOT served from here: it stays on Oracle (OCI demo deploy
// workflow). This service lives on its own https://<name>.onrender.com address.
//
// Render only PULLS the prebuilt image (zero Render build minutes):
//   1. find the service (name DEMO_SERVICE_NAME, default lyam-demo); create it
//      (free plan, image-backed, autoDeploy off) when it does not exist yet;
//   2. point it at ghcr.io/<repo>:<DEMO_IMAGE_TAG> (build-<N> version tag, or the
//      commit SHA) and trigger one deploy; watch it to a final status;
//   3. keep IAM_PUBLIC_ORIGIN equal to the real onrender.com URL;
//   4. print the URL (and write it to $GITHUB_OUTPUT as `url`).
// The script refuses to touch a git-backed service (a deploy would build from
// source and spend build minutes) and never touches any other service name.
// No secret is printed or written: RENDER_API_KEY comes from the repository secret
// RENDER_PREVIEW_API_KEY, RENDER_OWNER_ID from the variable RENDER_PREVIEW_OWNER_ID.
// Env: RENDER_API_KEY, RENDER_OWNER_ID, RENDER_ENVIRONMENT_ID (optional),
//      DEMO_SERVICE_NAME, DEMO_IMAGE_REPO, DEMO_IMAGE_TAG (required),
//      DEMO_POLL_MS / DEMO_WAIT_MAX_MS, DRY_RUN=1 to print the plan.
const e = process.env;
const DRY = e.DRY_RUN === '1';

const RENDER = 'https://api.render.com/v1';
export const DEFAULT_SERVICE_NAME = 'lyam-demo';
const SVC_NAME = e.DEMO_SERVICE_NAME ?? DEFAULT_SERVICE_NAME;
const IMAGE_REPO = e.DEMO_IMAGE_REPO ?? 'ghcr.io/manudss/iam-platform-poc';
const POLL_MS = Number(e.DEMO_POLL_MS ?? 20000);
const WAIT_MAX_MS = Number(e.DEMO_WAIT_MAX_MS ?? 15 * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINAL_DEPLOY = new Set(['live', 'build_failed', 'update_failed', 'canceled', 'deactivated']);

async function render(method, path, body) {
  if (DRY) { console.log('[dry]', method, path, body ? JSON.stringify(body) : ''); return {}; }
  const res = await fetch(RENDER + path, {
    method,
    headers: { Authorization: `Bearer ${e.RENDER_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function findService(svcName) {
  if (DRY) return null;
  const list = await render('GET', `/services?name=${encodeURIComponent(svcName)}&limit=5`);
  return (Array.isArray(list) ? list : []).map((x) => x.service ?? x).find((s) => s.name === svcName) ?? null;
}
async function latestDeploy(svcId) {
  const list = await render('GET', `/services/${svcId}/deploys?limit=1`);
  return (Array.isArray(list) ? list : []).map((x) => x.deploy ?? x)[0] ?? null;
}
function isImageBacked(s) {
  const details = s?.serviceDetails ?? {};
  return details.runtime === 'image' || Boolean(s?.image?.imagePath);
}
const urlOf = (s, fallback) => s?.serviceDetails?.url ?? fallback;

// Returns { deployed, reason, url }; throws on a FAILED deploy or a watch timeout
// (the Actions run must go red), never on the git-backed skip.
async function run() {
  if (!DRY && !e.RENDER_API_KEY) throw new Error('RENDER_API_KEY missing');
  if (!DRY && !e.RENDER_OWNER_ID) throw new Error('RENDER_OWNER_ID missing');
  if (!e.DEMO_IMAGE_TAG) throw new Error('DEMO_IMAGE_TAG missing');
  const imagePath = `${IMAGE_REPO}:${e.DEMO_IMAGE_TAG}`;
  const guess = `https://${SVC_NAME}.onrender.com`;
  const since = Date.now();

  let svc = await findService(SVC_NAME);
  let created = false;
  if (svc && !isImageBacked(svc)) {
    console.log(`skipped: ${SVC_NAME} est git-backed - aucun deploy lance, aucun build Render consomme.`);
    return { deployed: false, reason: 'git-backed' };
  }
  if (!svc) {
    const r = await render('POST', '/services', {
      ownerId: e.RENDER_OWNER_ID,
      ...(e.RENDER_ENVIRONMENT_ID ? { environmentId: e.RENDER_ENVIRONMENT_ID } : {}),
      // autoDeploy 'no': this script is the single deploy trigger.
      autoDeploy: 'no',
      type: 'web_service', name: SVC_NAME,
      image: { ownerId: e.RENDER_OWNER_ID, imagePath },
      envVars: [{ key: 'IAM_PUBLIC_ORIGIN', value: guess }],
      serviceDetails: { runtime: 'image', plan: 'free', region: 'frankfurt', healthCheckPath: '/healthz' },
    });
    svc = r.service ?? r;
    created = true;
    console.log(`service ${SVC_NAME} cree sur le 2e compte Render (plan free, image ${imagePath}).`);
  }
  const url = urlOf(svc, guess);
  let envRedeploy = false;
  if (!created && !DRY) {
    const vars = await render('GET', `/services/${svc.id}/env-vars`);
    const cur = (Array.isArray(vars) ? vars : []).map((x) => x.envVar ?? x).find((v) => v.key === 'IAM_PUBLIC_ORIGIN');
    if (!cur || cur.value !== url) {
      await render('PUT', `/services/${svc.id}/env-vars/IAM_PUBLIC_ORIGIN`, { value: url });
      envRedeploy = true; // Render redeploys by itself on an env change
    }
    const current = svc.image?.imagePath ?? svc.serviceDetails?.image?.imagePath ?? null;
    if (current !== imagePath) await render('PATCH', `/services/${svc.id}`, { image: { ownerId: e.RENDER_OWNER_ID, imagePath } });
  }
  if (!created && !envRedeploy) await render('POST', `/services/${svc.id}/deploys`, { clearCache: 'do_not_clear' });
  console.log(`deploy lance sur ${SVC_NAME} : Render telecharge ${imagePath}, aucun build.`);

  const deadline = Date.now() + WAIT_MAX_MS;
  while (Date.now() < deadline) {
    if (DRY) return { deployed: true, reason: 'dry', url };
    const d = await latestDeploy(svc.id);
    if (d && FINAL_DEPLOY.has(d.status) && new Date(d.createdAt ?? 0).getTime() >= since - 60000) {
      if (d.status === 'live') {
        console.log(`deploy ${d.id} live: ${url}`);
        if (e.GITHUB_OUTPUT) (await import('node:fs')).appendFileSync(e.GITHUB_OUTPUT, `url=${url}\n`);
        return { deployed: true, reason: 'live', url };
      }
      throw new Error(`deploy ${d.id} a echoue (statut ${d.status}) - voir le dashboard Render, rollback possible via le deploy precedent.`);
    }
    await sleep(POLL_MS);
  }
  throw new Error(`deploy toujours en cours apres ~${Math.round(WAIT_MAX_MS / 60000)} min : Render continue, verifier le dashboard.`);
}

export { run, isImageBacked, findService };

const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) await run();

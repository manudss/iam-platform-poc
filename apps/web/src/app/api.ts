import { newPkce } from './pkce';

/** Origin of THIS console (http://localhost:4200 in `ng serve`, the public URL of the hosted demo). */
const ORIGIN = (globalThis as { location?: { origin?: string } }).location?.origin ?? 'http://localhost:4200';
export const REDIRECT = `${ORIGIN}/callback`; // registered redirect_uri: the console itself, on its own origin
/** Where the BROWSER reaches the core for the sign-in form: the same origin under /core (proxied by ng serve
 *  locally and by demo/server.mjs in the hosted demo), so no loopback URL is ever exposed to the browser. */
export const CORE_PUBLIC = `${ORIGIN}/core`;

/** Server-side rendering has no same origin: it reaches the API through the local edge (IAM_WEB_API_ORIGIN).
 *  In the browser every call stays relative, exactly as before. */
const SSR_API = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.['IAM_WEB_API_ORIGIN'] ?? '';
export function apiUrl(path: string): string { return SSR_API && typeof location === 'undefined' ? `${SSR_API}${path}` : path; }

/** Reads the session cookie of an incoming document request, for the server-side render (docs/session.md).
 *  '' when the cookie is absent, unreadable or already expired (the server still verifies every API call). */
export function sessionCookieToken(cookieHeader: string): string {
  for (const part of cookieHeader.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0 || part.slice(0, i).trim() !== 'iam_session') continue;
    const t = part.slice(i + 1).trim();
    try {
      const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
      return typeof p.exp === 'number' && p.exp * 1000 > Date.now() ? t : '';
    } catch { return ''; }
  }
  return '';
}

export interface ActivationRecord { seq: number; commit: string; state?: 'pending' | 'applied' | 'failed' | 'recorded'; recordedAt?: string; appliedAt?: string; actor?: { kind: 'user' | 'system' | 'workflow'; id: string }; requestId?: string; error?: string }
export interface ActivationStatus { status: 'confirmed' | 'none' | 'disabled' | 'unavailable'; checkedAt: string; core: { seq: number; commit: string } | null; main: string | null; matchesMain?: boolean | null }

export interface SigninChain { id: string; name: string; declaredLevel: number; effectiveLevel: number; mfa: boolean; simulated: boolean; recommended: boolean; steps: { name: string; type: string; simulated: boolean }[]; note?: string }
export interface SigninOptions { mode: 'choice' | 'legacy'; chains: SigninChain[]; note?: string }
/** Present only when the application has a level rule that the current sign-in does not meet. */
export interface Assurance { requiredLevel: number; currentLevel: number; reason?: string }
export interface SsoRequest { app: { id: string; name: string; description: string }; scopes: string[]; user: { sub: string; name: string }; allowed: boolean; assurance?: Assurance }
export interface SamlRequest { app: { id: string; name: string; description: string }; attributes: string[]; user: { sub: string; name: string }; allowed: boolean; assurance?: Assurance }
export interface SamlAnswer { acsUrl: string; samlResponse: string; relayState?: string }
export interface Violation { identity: string; roleA: string; roleB: string }
export interface Change { branch: string; commit: string; violations: Violation[]; mergeable: boolean }

/**
 * Thin client. /core and /api are proxied by `ng serve` (proxy.conf.json) to the Rust core (8081) and the NestJS API (3000),
 * so no CORS is needed. The durable copy of the session is the HttpOnly cookie the hosted edge sets at the token
 * exchange (docs/session.md); the console then keeps the token in memory only. In local development (no edge) the
 * token is kept in localStorage instead, so coming back within its lifetime skips a new sign-in; it is dropped at
 * logout and an expired one is never restored. POC prototype flow, not standard OIDC.
 */
export class ApiClient {
  private token = '';
  /** True once the hosted edge answered: the session cookie is the durable copy and localStorage stays out of it. */
  private cookieBacked = false;
  /** Counts sign-ins and sign-outs. A renewal (docs/session.md) replaces the token but keeps the same sign-in, so it does not change this. */
  private epoch = 0;
  branch = '';

  constructor(readonly tenant = 'acme-demo', private readonly f: typeof fetch = (...a) => fetch(...a), private readonly onUnauthorized: () => void = () => {}) {}
  /** Packaged plugin screens call the API with the same session (same token, same persistence). */
  get bearerToken() { return this.token; }

  get loggedIn() { return !!this.token; }
  /** Unverified claim used only to end the UI session early. The server still verifies every request. */
  get expiresAt(): number | null {
    try { const b = this.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); const exp = JSON.parse(atob(b)).exp; return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null; } catch { return null; }
  }
  private unauthorized() { this.logout(); this.onUnauthorized(); return new Error('Session expired or invalid. Sign in again. Your action was not retried.'); }
  /** Display name of the signed-in identity: the `sub` claim of the session token (display only, nothing is trusted from it). */
  get identity(): string {
    try { const b = this.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return (JSON.parse(atob(b)) as { sub?: string }).sub ?? ''; } catch { return ''; }
  }
  private static readonly STORE = 'iam.session';
  /** Keeps the stored copy in step with the token in use, in local development only: behind the hosted edge the
   *  HttpOnly cookie is the durable copy and the token never touches localStorage (storage may be blocked: the
   *  session then lives in memory only). */
  private persist() { try { if (this.cookieBacked) { localStorage.removeItem(ApiClient.STORE); return; } if (this.token) localStorage.setItem(ApiClient.STORE, this.token); else localStorage.removeItem(ApiClient.STORE); } catch { /* storage blocked */ } }
  /** The hosted edge owns the session: no localStorage copy, and any legacy one is dropped. */
  private markCookieBacked() { this.cookieBacked = true; try { localStorage.removeItem(ApiClient.STORE); } catch { /* storage blocked */ } }
  /** Server-side render only: adopts the token carried by the session cookie (the edge owns the durable copy,
   *  docs/session.md). Nothing is written to localStorage. True when the token was adopted. */
  adoptServer(token: string): boolean {
    this.token = token;
    if (!this.expiresAt || this.expiresAt <= Date.now()) { this.token = ''; return false; }
    this.epoch++;
    this.markCookieBacked();
    return true;
  }
  /**
   * Browser start behind the hosted edge: re-reads the session from the HttpOnly cookie (docs/session.md).
   * 'restored' = a live session, 'no-session' = the edge is there and there is no (valid) cookie, 'no-edge' =
   * the endpoint does not answer as the edge (local development): the caller falls back to localStorage.
   */
  async restoreFromEdge(): Promise<'restored' | 'no-session' | 'no-edge'> {
    let r: Response;
    try { r = await this.f('/session/bootstrap', { headers: { 'x-requested-with': 'XMLHttpRequest' } }); }
    catch { return 'no-edge'; }
    if (r.status === 401 || r.status === 403) { this.markCookieBacked(); return 'no-session'; }
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return 'no-edge';
    const t = ((await r.json().catch(() => ({}))) as { id_token?: string }).id_token;
    if (!t) return 'no-edge';
    this.token = t;
    this.epoch++;
    this.markCookieBacked();
    return 'restored';
  }
  /** Ends the edge-held session cookie when there is one (best effort: the cookie dies with the token's exp anyway). */
  endEdgeSession() {
    if (!this.cookieBacked) return;
    void this.f('/session/logout', { method: 'POST', headers: { 'x-requested-with': 'XMLHttpRequest' } }).catch(() => { /* best effort */ });
  }
  /** Adopts the token kept from an earlier visit while it is still valid; an expired or unreadable one is dropped. True when a token was restored. */
  restore(): boolean {
    let t: string | null = null;
    try { t = localStorage.getItem(ApiClient.STORE); } catch { return false; }
    if (!t) return false;
    this.token = t;
    if (!this.expiresAt || this.expiresAt <= Date.now()) { this.logout(); return false; }
    this.epoch++; return true;
  }
  logout() { this.token = ''; this.epoch++; this.persist(); }
  private signIn(token: string) { this.token = token; this.epoch++; this.persist(); }

  private claims(): Record<string, unknown> {
    try { const b = this.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); const c = JSON.parse(atob(b)); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
  }
  /**
   * Session timing read from the in-memory token (display only: the server verifies every request). Times are in ms.
   * `end` is when this token stops working, `limit` the absolute end of the whole sign-in (null when renewal is not possible for this token).
   */
  get sessionInfo(): { start: number; end: number; warnMs: number; limit: number | null } | null {
    const c = this.claims(), num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const iat = num(c['iat']), exp = num(c['exp']); if (iat === null || exp === null) return null;
    const auth = num(c['auth_time']), max = num(c['session_max']), warn = num(c['session_warn']);
    return { start: iat * 1000, end: exp * 1000, warnMs: Math.min((warn ?? 120) * 1000, Math.floor((exp - iat) * 1000 / 3)), // never more than a third of the token life: a very short token must not sit in warning from the start
       limit: auth !== null && max !== null ? (auth + max) * 1000 : null };
  }
  /**
   * Asks the core for a fresh token of the same sign-in (POST /core/session/extend, the current token is the credential).
   * 'extended' = the new token is in use; 'limit' = the absolute session limit leaves no extra time; 'expired' = the token is not valid any more.
   */
  async extendSession(): Promise<'extended' | 'limit' | 'expired'> {
    const sent = this.token, epoch = this.epoch; if (!sent) return 'expired';
    const r = await this.f('/core/session/extend', { method: 'POST', headers: { authorization: `Bearer ${sent}` } });
    if (r.status === 401) return 'expired';
    if (r.status === 409) return 'limit';
    if (!r.ok) throw new Error('session renewal failed');
    const t = ((await r.json().catch(() => ({}))) as { id_token?: string }).id_token;
    if (!t) throw new Error('session renewal failed');
    if (this.epoch !== epoch || this.token !== sent) return 'expired'; // signed out or in again while waiting: the new token is not ours to use
    this.token = t;
    this.persist();
    return 'extended';
  }

  /** Recommended sign-in: browser code+PKCE flow. Keeps a fresh state + verifier in sessionStorage and leaves for the core's login form. */
  async startBrowserLogin(storage: Pick<Storage, 'setItem'>, go: (url: string) => void, chain?: string, branchTest?: { branch: string; ticket: string }) {
    const { verifier, challenge } = await newPkce();
    const state = (await newPkce()).verifier;
    storage.setItem('iam.pkce.verifier', verifier); storage.setItem('iam.pkce.state', state);
    const params: Record<string, string> = { response_type: 'code', client_id: 'demo-web', redirect_uri: REDIRECT, state, code_challenge: challenge, code_challenge_method: 'S256' };
    if (chain && /^[a-z0-9-]{1,40}$/.test(chain)) params['chain'] = chain;
    if (branchTest && /^(?:[a-z0-9-]{1,16}\/)?[a-z0-9-]{1,54}$/.test(branchTest.branch) && branchTest.branch !== 'main' && branchTest.ticket) { params['branch'] = branchTest.branch; params['ticket'] = branchTest.ticket; }
    const q = new URLSearchParams(params);
    go(`${CORE_PUBLIC}/authorize?${q}`);
  }

  /** Callback: the returned state must equal the stored one (else the code is ignored); the verifier and state are single use. */
  async completeBrowserLogin(search: string, storage: Pick<Storage, 'getItem' | 'removeItem'>) {
    const p = new URLSearchParams(search);
    const state = storage.getItem('iam.pkce.state'), verifier = storage.getItem('iam.pkce.verifier');
    storage.removeItem('iam.pkce.state'); storage.removeItem('iam.pkce.verifier');
    const code = p.get('code');
    if (!state || !verifier || !code || p.get('state') !== state) throw new Error('sign-in refused: state mismatch (code ignored)');
    const t = await this.f('/core/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'demo-web' }) });
    if (!t.ok) throw new Error('token exchange failed');
    this.signIn(((await t.json()) as { id_token: string }).id_token);
  }

  /** Public list of the sign-in methods (chains) the live configuration offers. Names and declared levels only.
   *  A branch test passes the branch and its admin-issued ticket (docs/branch-test.md). */
  async signinOptions(branchTest?: { branch: string; ticket: string }): Promise<SigninOptions> {
    const q = branchTest ? `?branch=${encodeURIComponent(branchTest.branch)}&ticket=${encodeURIComponent(branchTest.ticket)}` : '';
    const r = await this.f(apiUrl(`/api/tenants/${encodeURIComponent(this.tenant)}/signin/options${q}`));
    if (!r.ok) { const m = ((await r.json().catch(() => ({}))) as { message?: string }).message; throw new Error(m ?? 'cannot load the sign-in methods'); }
    return (await r.json()) as SigninOptions;
  }

  /** Automated tests only: the console no longer offers this JSON login. The browser flow above is the only sign-in path of the UI. */
  async login(username: string, password: string) {
    const { verifier, challenge } = await newPkce();
    const post = (path: string, body: object) => this.f(`/core${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const a = await post('/authorize', { client_id: 'demo-web', redirect_uri: REDIRECT, code_challenge: challenge, username, password });
    if (!a.ok) throw new Error('login failed');
    const { code } = (await a.json()) as { code: string };
    const t = await post('/token', { code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'demo-web' });
    if (!t.ok) throw new Error('token exchange failed');
    this.signIn(((await t.json()) as { id_token: string }).id_token);
  }

  async users() { return (await this.raw<{users: UserProfile[]}>('GET','/users')).data.users; }
  async saveUser(id: string | null, values: object, adminToken = '') {
    const r = await this.raw<UserProfile>(id ? 'PUT' : 'POST', '/users' + (id ? '/' + encodeURIComponent(id) : ''), values, adminToken ? {'x-api-admin-token':adminToken} : {});
    if (r.status === 409) throw new Error((r.data as unknown as {message:string}).message || 'User already exists');
    return r.data;
  }

  /** Same call as the typed helpers below, with extra headers (used by the plugin administration client). */
  raw<T>(method: string, path: string, body?: object, headers: Record<string, string> = {}) { return this.call<T>(method, path, body, headers); }
  /** A raw text response (the server-generated plugin export CSV), with the same auth/branch handling as call(). */
  async rawText(method: string, path: string, headers: Record<string, string> = {}): Promise<string> {
    if (this.token && this.expiresAt !== null && this.expiresAt <= Date.now()) throw this.unauthorized();
    const sentToken = this.token, sentEpoch = this.epoch, sentBranch = this.branch;
    const r = await this.f(apiUrl(`/api/tenants/${this.tenant}${path}`), { method, headers: { authorization: `Bearer ${this.token}`, ...(this.branch ? { 'x-iam-branch': this.branch } : {}), ...headers } });
    if (this.branch !== sentBranch) throw new Error('Working branch changed. Request result ignored.');
    if (this.epoch !== sentEpoch) throw new Error('Session changed. Request result ignored; check the current state.');
    if (r.status === 401) { if (this.token === sentToken) throw this.unauthorized(); throw new Error('Your session was just renewed. Please try the action again.'); }
    if (!r.ok) { const d = (await r.json().catch(() => ({}))) as { message?: string }; throw Object.assign(new Error(d.message ?? `HTTP ${r.status}`), { body: d, status: r.status }); }
    return r.text();
  }
  /** Successful tenant-scoped data writes (a POST/PUT/PATCH/DELETE the API accepted). The shell bar uses it to refresh
   *  the pending-changes counter and flash the pending-merge hint; failures (and 409 refusals) never reach it. */
  onDataMutation?: (m: { method: string; path: string; status: number }) => void;
  /** The API refused an administration call because the sign-in level is too low (403 step-up-required): the console sends the person to the re-sign-in page. */
  onStepUp?: (b: { requiredLevel: number; currentLevel: number }) => void;
  private async call<T>(method: string, path: string, body?: object, extra: Record<string, string> = {}): Promise<{ status: number; data: T }> {
    if (this.token && this.expiresAt !== null && this.expiresAt <= Date.now()) throw this.unauthorized();
    const sentToken = this.token, sentEpoch = this.epoch, sentBranch=this.branch;
    // '@/sso/{t}/...' addresses an API route outside /tenants (SSO sign-in requests); {t} is this tenant.
    // apiUrl makes the same call work server-side (SSR reaches the API through the local edge).
    const r = await this.f(apiUrl(path.startsWith('@') ? `/api${path.slice(1).replace('{t}', encodeURIComponent(this.tenant))}` : `/api/tenants/${this.tenant}${path}`), {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, ...(this.branch ? {'x-iam-branch':this.branch} : {}), ...extra }, body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await r.json().catch(() => ({}))) as T;
    if(this.branch!==sentBranch)throw new Error('Working branch changed. Request result ignored.');
    if (this.epoch !== sentEpoch) throw new Error('Session changed. Request result ignored; check the current state.');
    if (r.status === 401) { if (this.token === sentToken) throw this.unauthorized(); throw new Error('Your session was just renewed. Please try the action again.'); }
    if (r.status === 403 && (data as { code?: string }).code === 'step-up-required') { const d = data as { requiredLevel?: number; currentLevel?: number }; this.onStepUp?.({ requiredLevel: Number(d.requiredLevel) || 0, currentLevel: Number(d.currentLevel) || 0 }); }
    if (!r.ok && r.status !== 409) throw Object.assign(new Error((data as { message?: string }).message ?? `HTTP ${r.status}`), { body: data, status: r.status });
    if (method !== 'GET' && r.ok) this.onDataMutation?.({ method, path, status: r.status });
    return { status: r.status, data };
  }

  /** SSO: what an application asks for after the user signed in, and the user's answer. The API returns where the browser goes next. */
  async ssoRequest(uid: string) { return (await this.call<SsoRequest>('GET', `@/sso/{t}/interaction/${encodeURIComponent(uid)}`)).data; }
  async ssoAnswer(uid: string, decision: 'allow' | 'deny') { return (await this.call<{ redirectTo: string }>('POST', `@/sso/{t}/interaction/${encodeURIComponent(uid)}/complete`, { decision })).data; }
  async samlRequest(rid: string) { return (await this.call<SamlRequest>('GET', `@/sso/{t}/saml-interaction/${encodeURIComponent(rid)}`)).data; }
  async samlAnswer(rid: string, decision: 'allow' | 'deny') { return (await this.call<SamlAnswer>('POST', `@/sso/{t}/saml-interaction/${encodeURIComponent(rid)}/complete`, { decision })).data; }

  async assignments() { return (await this.call<{ identity_id: string; role_id: string }[]>('GET', '/assignments')).data; }
  async simulate(identity: string, role: string) { return (await this.call<Change>('POST', '/changes', { identity, role })).data; }
  /** 409 means refused because of a SoD violation (data.violations lists them). */
  merge(branch: string) { return this.call<{ commit?: string; violations?: Violation[] }>('POST', `/changes/${branch}/merge`); }
  async activate(commit?: string) { return (await this.call<{ seq: number; commit: string; event: string }>('POST', '/activations', commit ? { commit } : {})).data; }
  async activations() { return (await this.call<ActivationRecord[]>('GET', '/activations')).data; }
  async activationJournal(adminToken = '') { return (await this.call<ActivationRecord[]>('GET', '/activations/journal', undefined, { 'x-api-admin-token': adminToken })).data; }
  async activationStatus(adminToken = '') { const r = await this.raw<ActivationStatus>('GET', '/activations/status', undefined, { 'x-api-admin-token': adminToken }); if (r.status >= 400) throw new Error('Activation status unavailable'); return r.data; }
}

// ---- Plugin administration (generic, schema-driven; see docs/plugins.md) ----
export interface PluginInfo {
  id: string; name: string; description: string; version: string; publisher?: string; signed?: boolean; kinds: string[]; base: boolean; provides: string[]; extends?: string; requires?: string[]; enabled: boolean; installed: boolean; faulted?: boolean;
  /** Why the plugin is faulted (message + time), when it is. Drives the console's fault dialog. */
  fault?: { message: string; at: string } | null;
  requests: { install: boolean; sensitiveHooks: string[]; uiComponents: boolean };
  grants: { install?: boolean; hooks?: string[]; uiComponents?: boolean };
  /** Profile field keys the plugin declares (drives the uninstall export offer). */
  profileFields?: string[];
}
export interface FormField { key: string; type: string; label: string; help?: string; required?: boolean; options?: { value: string; label: string }[]; value: unknown; group?: string; visibleIf?: { key: string; equals: unknown }; min?: number; max?: number }
export interface SetupGuide { intro: string; steps: string[]; consoleUrl: string; consoleLabel: string; docsUrl?: string; callbackUrl: string }
export interface FormModel { groups: { name: string; fields: FormField[] }[]; guide?: SetupGuide }
export interface GrantsInput { install?: boolean; hooks?: string[]; uiComponents?: boolean }

/** Admin calls carry the admin capability token typed by the operator. It is kept in memory only, like the user token. */
export class PluginAdminClient {
  adminToken = '';
  constructor(private readonly api: ApiClient) {}
  list() { return this.api.raw<{ plugins: PluginInfo[] }>('GET', '/plugins').then((r) => r.data.plugins); }
  form(id: string) { return this.api.raw<FormModel>('GET', `/plugins/${id}/form`).then((r) => r.data); }
  private admin<T>(method: string, path: string, body?: object) { return this.api.raw<T>(method, path, body ?? {}, { 'x-api-admin-token': this.adminToken }); }
  install(id: string, grants: GrantsInput) { return this.admin('POST', `/plugins/${id}/install`, { grants }); }
  save(id: string, values: Record<string, unknown>) { return this.admin('PUT', `/plugins/${id}/settings`, { values }); }
  enable(id: string, grants: GrantsInput) { return this.admin('POST', `/plugins/${id}/enable`, { grants }); }
  disable(id: string) { return this.admin('POST', `/plugins/${id}/disable`); }
  uninstall(id: string) { return this.admin('POST', `/plugins/${id}/uninstall`); }
  /** How much profile data the plugin holds for the tenant (shown in the uninstall confirmation). */
  profileValues(id: string) { return this.admin<{ values: number }>('GET', `/plugins/${id}/profile-values`).then((r) => r.data); }
  /** Plugin changes staged on the working branch but not yet applied to main (the pending panel and card badges). */
  pending() { return this.api.raw<{ branch: string; pending: { id: string; name: string; changes: { kind: string; detail: string }[] }[] }>('GET', '/plugins/pending').then((r) => r.data); }
  /** Server-generated uninstall export: one CSV row per user and profile field the plugin holds. */
  exportUrl(id: string) { return apiUrl(`/plugins/${id}/export`); }
  /** Re-verify every shipped plugin and rebuild the catalogue + inventories (manual cache refresh). */
  refresh() { return this.admin<{ verified: string[] }>('POST', '/plugins/refresh'); }
}
/** Which fields to show now: a field with visibleIf only shows when the referenced field has that value. */
export function visibleFields(fields: FormField[], values: Record<string, unknown>) {
  return fields.filter((f) => !f.visibleIf || values[f.visibleIf.key] === f.visibleIf.equals);
}
/** Turn what the operator typed back into typed values; secrets left masked are not sent (the server keeps the stored value). */
export function formValues(model: FormModel, edited: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of model.groups.flatMap((g) => g.fields)) {
    const v = edited[f.key];
    if (f.type === 'secret' && (v === '********' || v === '' || v === undefined)) continue;
    if (v === undefined || v === '') continue;
    out[f.key] = f.type === 'number' ? Number(v) : f.type === 'list' && typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v;
  }
  return out;
}

// ---- Database explorer (Dolt branches, history, diffs, data, SQL console, pull requests; see docs/explorer.md) ----
export interface BranchInfo { name: string; commit: string; committer: string; date: string; message: string; protected: boolean; default: boolean; aheadOfDefault: number; behindDefault: number }
export interface CommitInfo { commit: string; author: string; date: string; message: string; parents: string[]; refs: string[]; merge: boolean }
export interface RowCounts { added: number; modified: number; removed: number }
export interface TableSummary { table: string; from: string | null; kind: string; dataChange: boolean; schemaChange: boolean; rows?: RowCounts | null }
export interface DiffSummary { from: string; to: string; three: boolean; rows?: RowCounts & { total: number }; tables: TableSummary[]; schema: { table: string; from: string | null; to: string | null }[] }
export interface RowDiff { type: string; from: Record<string, unknown> | null; to: Record<string, unknown> | null }
export interface ColumnInfo { name: string; type: string; nullable: boolean; key: string }
export interface TableData { ref: string; kind: string; table: string; columns: ColumnInfo[]; primaryKey: string[]; total: number; offset: number; hasMore: boolean; rows: Record<string, unknown>[]; createStatement: string }
export interface SqlResult { mode: string; columns?: string[]; rows?: Record<string, unknown>[]; truncated?: boolean; rowCount?: number; ms?: number; committed?: string | null; dryRun?: boolean; destructive?: boolean; changes?: TableSummary[]; samples?: Record<string, { columns: string[]; rows: RowDiff[] }>; statements?: number; affectedRows?: number; note?: string }
export interface PullRequestInfo { id: number; title: string; body: string; source: string; target: string; status: 'open' | 'merged' | 'closed'; author: string; createdAt: string; mergedAt: string | null; mergeCommit: string | null }
export interface BranchProtection { branch: string; protected: boolean; requirePullRequest: boolean; minReviews: number; requireChecks: boolean; mergeRule: 'policy' | 'anyone'; selfMerge: boolean; sourceKinds: string[]; source: 'default' | 'custom' }
export interface PullRequestDetail {
  /** Who may merge is decided by the policy engine; `mayMerge` is the answer for the signed-in person, shown before they click. */
  mayMerge?: { allowed: boolean; checked: boolean; message?: string; reasons: string[] }; protection?: BranchProtection;
  preventSelfApproval?: boolean; viewer?: string; pullRequest: PullRequestInfo; comments: { id: number; author: string; kind: string; body: string; createdAt: string }[]; approvals: string[]; requiredApprovals: number;
  commits: { commit: string; author: string; date: string; message: string }[]; diff: DiffSummary | null; checks: { mergeable: boolean; reasons: string[]; conflicts: number; violations: { identity: string; roleA: string; roleB: string }[] } | null;
}

/**
 * Explorer calls. Every route needs the sign-in AND the admin capability. In the hosted demo the edge server adds the capability on its own;
 * locally the operator types it (kept in memory only, like the user token). 409 is returned as an error with the server's message.
 */
export class VersioningClient {
  adminToken = '';
  constructor(private readonly api: ApiClient) {}
  private async req<T>(method: string, path: string, body?: object): Promise<T> {
    const r = await this.api.raw<T & { message?: string }>(method, `/versioning${path}`, body, { 'x-api-admin-token': this.adminToken });
    if (r.status >= 400) throw new Error((r.data as { message?: string }).message ?? `HTTP ${r.status}`);
    return r.data;
  }
  private q(o: Record<string, string | number | boolean | undefined>) {
    const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== false).map(([k, v]) => `${k}=${encodeURIComponent(String(v === true ? 1 : v))}`);
    return p.length ? `?${p.join('&')}` : '';
  }
  branches() { return this.req<{ default: string; branches: BranchInfo[] }>('GET', '/branches'); }
  createBranch(name: string, from: string) { return this.req<{ branch: string; commit: string }>('POST', '/branches', { name, from }); }
  deleteBranch(name: string) { return this.req('DELETE', `/branches/${encodeURIComponent(name)}`); }
  restoreBranch(name: string, commit: string) { return this.req('POST', `/branches/${encodeURIComponent(name)}/restore`, { commit, confirm: true }); }
  tags() { return this.req<{ tags: { name: string; commit: string; date: string; message: string }[] }>('GET', '/tags'); }
  createTag(name: string, commit: string) { return this.req('POST', '/tags', { name, commit }); }
  log(ref: string, offset = 0, limit = 30) { return this.req<{ ref: string; commits: CommitInfo[]; hasMore: boolean }>('GET', `/commit-history${this.q({ ref, offset, limit })}`); }
  commit(hash: string) { return this.req<{ commit: string; message: string; author: string; date: string; parents: string[]; changes: TableSummary[] }>('GET', `/commits/${hash}`); }
  revert(hash: string, newBranch: string) { return this.req<{ branch: string; commit: string }>('POST', `/commits/${hash}/revert`, { newBranch }); }
  diff(from: string, to: string, three: boolean) { return this.req<DiffSummary>('GET', `/diff${this.q({ from, to, three })}`); }
  diffTable(table: string, from: string, to: string, three: boolean) { return this.req<{ table: string; columns: string[]; primaryKey?: string[]; rows: RowDiff[]; truncated: boolean }>('GET', `/diff/${table}${this.q({ from, to, three })}`); }
  /** Abandons ONE change of the pull request's source branch (a row, or some columns of a modified row); source, target and sensitive-value rules are decided by the server. */
  discardChange(pr: number, table: string, key: Record<string, unknown>, expectedHead: string, columns?: string[]) { return this.req<{ commit: string | null; action: string }>('POST', `/pulls/${pr}/discard-change`, { table, key, columns, expectedHead }); }
  /** Typed edit of one row of the pull request's source branch (never credential references or plugin runtime state). */
  editRow(pr: number, table: string, key: Record<string, unknown>, values: Record<string, unknown>, expectedHead: string) { return this.req<{ commit: string; action: string }>('POST', `/pulls/${pr}/edit-row`, { table, key, values, expectedHead }); }
  tables(ref: string) { return this.req<{ ref: string; kind: string; tables: { name: string; rows: number }[] }>('GET', `/tables${this.q({ ref })}`); }
  rows(ref: string, table: string, offset = 0, limit = 25) { return this.req<TableData>('GET', `/tables/${table}${this.q({ ref, offset, limit })}`); }
  edit(branch: string, table: string, ops: object[], message: string) { return this.req<{ commit: string }>('POST', `/tables/${table}/edit`, { branch, ops, message }); }
  sql(body: { ref: string; sql: string; mode: 'read' | 'write'; message?: string; dryRun?: boolean; confirmDestructive?: boolean }) { return this.req<SqlResult>('POST', '/sql', body); }
  protections() { return this.req<{ protections: BranchProtection[]; policyAction: string }>('GET', '/protection'); }
  setProtection(branch: string, change: Partial<Pick<BranchProtection, 'protected' | 'minReviews' | 'mergeRule' | 'requireChecks' | 'requirePullRequest' | 'selfMerge' | 'sourceKinds'>>) { return this.req<BranchProtection>('PUT', `/branches/${encodeURIComponent(branch)}/protection`, change); }
  pulls(status?: string) { return this.req<{ pullRequests: PullRequestInfo[] }>('GET', `/pulls${this.q({ status })}`); }
  openPull(title: string, body: string, source: string, target: string) { return this.req<PullRequestInfo>('POST', '/pulls', { title, body, source, target }); }
  pull(id: number) { return this.req<PullRequestDetail>('GET', `/pulls/${id}`); }
  comment(id: number, body: string, kind: 'comment' | 'approve' = 'comment') { return this.req('POST', `/pulls/${id}/comments`, { body, kind }); }
  closePull(id: number) { return this.req('POST', `/pulls/${id}/close`, {}); }
  mergePull(id: number) { return this.req<{ commit: string }>('POST', `/pulls/${id}/merge`, {}); }
}

export const shortHash = (h: string | null | undefined) => (h ?? '').slice(0, 8);
/** Table cell text: NULL is shown as such, objects (JSON columns) as compact JSON. */
export function cellText(v: unknown): string { return v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v); }

export interface UserProfile { id:string; display_name:string; department:string; email?:string|null; manager_id:string|null; login_enabled:boolean; hasCredential:boolean; }

import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { externalBlock, validateGraph } from './model.js';
import { OFFICIAL_TEMPLATES } from './templates-catalog.js';

// Participant-account flow ("Badge request + admin"): typed-or-computed e-mail, format validation before
// any effect, fail-closed gate on the "Participants autorisés" tab, admin role hard-coded in the phase 2
// graph and granted BEFORE the password mail. Validation only: nothing here sends, writes or creates.
const tpl = (id: string) => OFFICIAL_TEMPLATES.find((t) => t.id === id)!;
const node = (t: string, id: string) => (tpl(t).nodes as any[]).find((n) => n.id === id);
const edge = (t: string, from: string, to: string, label?: string) =>
  (tpl(t).edges as any[]).some((e) => e.from === from && e.to === to && (label === undefined || e.label === label));
/** Every node reachable from `from` following edges, in the template graph. */
const reachable = (t: string, from: string) => {
  const seen = new Set<string>(); const queue = [from];
  while (queue.length) { const id = queue.pop()!; if (seen.has(id)) continue; seen.add(id); for (const e of tpl(t).edges as any[]) if (e.from === id) queue.push(e.to); }
  return seen;
};

describe('badge + admin templates: graph validity and pairing', () => {
  it('both templates are valid graphs', () => {
    for (const id of ['badge-request-admin-from-sheet', 'badge-done-admin-temporary-password']) validateGraph({ nodes: tpl(id).nodes, edges: tpl(id).edges } as any);
  });
  it('phase 1 sets the label phase 2 filters on, and it differs from the plain badge pair', () => {
    const labels = node('badge-request-admin-from-sheet', 'ticket').config.labels;
    assert.equal(labels, 'badge-demo-admin');
    assert.equal(tpl('badge-done-admin-temporary-password').trigger!.config!.label, labels, 'phase 2 only sees tickets carrying the label phase 1 sets');
    assert.notEqual(labels, node('badge-request-from-sheet', 'ticket').config.labels, 'the two pairs must not cross-fire on the same tickets');
  });
});

describe('badge + admin phase 1: E selection, validation and fail-closed gates', () => {
  const P1 = 'badge-request-admin-from-sheet';
  it('E is the typed cell when present, else the computed fallback (coalesce after lower/replace)', () => {
    const pick = node(P1, 'pick').config;
    assert.equal(pick.operation, 'coalesce');
    assert.deepEqual(pick.values.split('\n'), ['{{steps.typedlower.value}}', '{{steps.lower.value}}@dss.name'], 'typed first, fallback computed from the login second');
    assert.equal(node(P1, 'typedlower').config.operation, 'lower');
    assert.equal(node(P1, 'typednospace').config.operation, 'replace');
    assert.ok(edge(P1, 'lower', 'typednospace') && edge(P1, 'typedlower', 'pick'), 'login and typed candidate computed before the pick');
  });
  it('format is validated before any effect, and an invalid address stops the run with nothing done', () => {
    const valid = node(P1, 'valid').config;
    assert.equal(valid.op, 'matches');
    assert.match(valid.right, /\^\(\?=\.\{1,254\}\$\)/, 'bounded length in the pattern itself');
    assert.ok(edge(P1, 'pick', 'valid') && edge(P1, 'valid', 'listed', 'true') && edge(P1, 'valid', 'stopinvalid', 'false'));
    assert.equal(node(P1, 'stopinvalid').type, 'fail');
    const effects = ['writeemail', 'create', 'publish', 'block', 'ticket', 'link', 'trace', 'mark'];
    for (const id of effects) assert.ok(!reachable(P1, 'stopinvalid').has(id), `no effect reachable from the invalid stop (${id})`);
    for (const id of effects) assert.ok(reachable(P1, 'listed').has(id), `${id} runs only after the format check and the list read`);
  });
  it('the participants-tab gate is fail-closed before account, role path, mail or sheet write', () => {
    const listed = node(P1, 'listed').config;
    assert.equal(listed.mode, 'find-row');
    assert.equal(listed.columnName, 'email');
    assert.equal(listed.searchValue, '{{steps.pick.value}}', 'the normalized E is looked up, never the raw cell');
    assert.equal(listed.sheetId, 'REPLACE-WITH-PARTICIPANTS-SHEET-ID', 'dedicated tab, never the data tab');
    assert.ok(edge(P1, 'listed', 'gate') && edge(P1, 'gate', 'writeemail', 'true') && edge(P1, 'gate', 'stopnotlisted', 'false'));
    assert.equal(node(P1, 'stopnotlisted').type, 'fail');
    const forbidden = ['writeemail', 'create', 'ticket', 'mark'];
    for (const id of forbidden) assert.ok(!reachable(P1, 'stopnotlisted').has(id), `off-list stop reaches no effect (${id})`);
    assert.ok(!reachable(P1, 'listed').has('create') || reachable(P1, 'gate').has('create'), 'create stays behind the gate');
    assert.ok(!reachable(P1, 'gate').has('create') === false, 'create is reachable through the true branch');
    assert.ok(!reachable(P1, 'stopnotlisted').has('role'), 'phase 1 grants no role at all');
    assert.ok(!(tpl(P1).nodes as any[]).some((n) => n.type === 'assign-role' || n.type === 'revoke-role'), 'phase 1 carries no role step');
  });
  it('the email cell write is checked: row matched by name, cell empty or unchanged, value unique', () => {
    const w = node(P1, 'writeemail').config;
    assert.equal(w.checked, true);
    assert.equal(w.matchColumn1, 'nom'); assert.equal(w.matchValue1, '{{event.nom}}');
    assert.equal(w.matchColumn2, 'prenom'); assert.equal(w.matchValue2, '{{event.prenom}}');
    assert.equal(w.column, 'email');
    assert.equal(w.value, '{{steps.pick.value}}');
    assert.equal(w.requireExpected, true);
    assert.equal(w.expectedValue, '{{event.email}}', 'the cell must still hold what the trigger saw (empty stays empty-expected)');
    assert.equal(w.uniqueValue, true, 'another row owning E refuses the write (the duplicate-owner check lives in this checked write)');
    assert.ok(edge(P1, 'writeemail', 'create'), 'the account is created only after the checked write accepted E');
  });
  it('account, ticket link and sheet marks all use the normalized E and the stable login', () => {
    const create = node(P1, 'create').config;
    assert.equal(create.email, '{{steps.pick.value}}');
    assert.equal(create.identity, '{{steps.lower.value}}', 'login stays derived from the name, never from the typed address');
    for (const id of ['link', 'trace', 'mark']) assert.equal(node(P1, id).config.keyValue, '{{steps.pick.value}}', id);
    const pre = node(P1, 'preflight').config;
    for (const col of ['email', 'ticket', 'badge-fait', 'cree']) assert.ok(pre.requiredColumns.split(',').includes(col), `preflight checks the ${col} header`);
  });
});

describe('badge + admin phase 2: role before mail, list re-check, fail closed', () => {
  const P2 = 'badge-done-admin-temporary-password';
  it('the admin role is hard-coded in the graph, granted only behind the list gate', () => {
    const role = node(P2, 'role');
    assert.equal(role.type, 'assign-role');
    assert.equal(role.config.identity, '{{steps.resolve.account}}');
    assert.ok(!String(role.config.role).includes('{{'), 'the role never comes from the sheet, the ticket or a step output');
    assert.equal(role.config.role, 'replace-with-admin-role-id', 'placeholder the demo owner replaces with the chosen role id');
    assert.ok(edge(P2, 'gate', 'role', 'true') && edge(P2, 'listed', 'gate') && edge(P2, 'one', 'listed', 'true'));
    const listed = node(P2, 'listed').config;
    assert.equal(listed.sheetId, 'REPLACE-WITH-PARTICIPANTS-SHEET-ID');
    assert.equal(listed.searchValue, '{{steps.resolve.keyValue}}', 'the recorded e-mail is re-checked against the tab');
  });
  it('the role step runs before the password mail; a role failure keeps the account blocked and mailless', () => {
    assert.ok(edge(P2, 'role', 'gen'), 'role granted before the password is generated');
    const after = reachable(P2, 'role');
    for (const id of ['gen', 'set', 'enable', 'publish', 'mail', 'unblock', 'mark', 'done']) assert.ok(after.has(id), `${id} stays after the role`);
    assert.ok(reachable(P2, 'mail').has('unblock') && !reachable(P2, 'unblock').has('mail'), 'the block is lifted last, after the mail');
    assert.ok(!reachable(P2, 'role').has('mail') === false, 'mail is reachable through the role');
  });
  it('off-list at phase 2: no role, no mail, account stays blocked', () => {
    assert.equal(node(P2, 'stopnotlisted').type, 'fail');
    assert.ok(edge(P2, 'gate', 'stopnotlisted', 'false'));
    for (const id of ['role', 'gen', 'set', 'enable', 'publish', 'mail', 'unblock', 'mark', 'done']) assert.ok(!reachable(P2, 'stopnotlisted').has(id), `off-list stop reaches nothing (${id})`);
  });
  it('the mail goes to the recorded address after the state is re-read, like the plain phase 2', () => {
    const mail = node(P2, 'mail').config;
    assert.equal(mail.to, '{{steps.resolve.email}}');
    assert.equal(mail.revision, '{{steps.set.revision}}');
    assert.equal(mail.sourceHead, '{{steps.publish.sourceHead}}');
    assert.ok(edge(P2, 'publish', 'mail') && edge(P2, 'mail', 'unblock'));
  });
});

describe('text-transform coalesce and the sheetId template placeholder', () => {
  it('coalesce returns the first non-empty trimmed line, or an empty string', async () => {
    const b = externalBlock('text-transform')!;
    const run = async (values: string): Promise<any> => b.run({ config: b.validate({ operation: 'coalesce', values }), log() {} } as any);
    assert.equal((await run('  \nLea.Fontaine@evidian.com \nfallback@dss.name'))?.value, 'Lea.Fontaine@evidian.com');
    assert.equal((await run('\n \nfallback@dss.name'))?.value, 'fallback@dss.name');
    assert.equal((await run('\n \n'))?.value, '');
    assert.throws(() => b.validate({ operation: 'coalesce' }), /values/);
  });
  it('the participants sheetId placeholder validates but stays unresolved until the graph is edited', () => {
    const read = externalBlock('google-sheets-read')!;
    const cfg = read.validate({ source: 'google', spreadsheetId: 'REPLACE-WITH-SPREADSHEET-ID', sheetId: 'REPLACE-WITH-PARTICIPANTS-SHEET-ID', mode: 'find-row', columnName: 'email', searchValue: 'a@b.co' });
    assert.equal(cfg.sheetId, 'REPLACE-WITH-PARTICIPANTS-SHEET-ID');
    assert.equal(read.validate({ source: 'google', spreadsheetId: 'x', sheetId: 0, mode: 'find-row', columnName: 'email', searchValue: 'a' }).sheetId, 0);
  });
});

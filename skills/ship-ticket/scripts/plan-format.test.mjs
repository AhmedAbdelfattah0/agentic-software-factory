// ASTF-163 (B40): the approval plan is understandable and complete. Sections 1-6 are plain language with current behaviour,
// expected behaviour, scenarios and a typed test plan; the machine content lives in ONE technical appendix inside the narrative the
// START digest binds. Run alone: node --test skills/ship-ticket/scripts/plan-format.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as S from './check-pr-scope.mjs';
import * as B from './brief.mjs';
import * as W from './wave.mjs';

const SCRIPT = fileURLToPath(new URL('./check-pr-scope.mjs', import.meta.url));
const SKILL = fileURLToPath(new URL('..', import.meta.url));
const flat = (p) => readFileSync(join(SKILL, p), 'utf8').replace(/\s+/g, ' ');
const BEGIN = '<!-- RUN-STATE:BEGIN -->', END = '<!-- RUN-STATE:END -->';
const BLOCK = S.contractFor({ mode: 'engine', dag: `sha256:${'a'.repeat(64)}`, planned: ['src/a.ts'], supporting: ['tests'] }).block;
const MANUAL_BLOCK = S.contractOutput(JSON.stringify({ v: 1, mode: 'manual', dag: null, planned: ['src/a.ts'], supporting: ['tests'] })).block;

/** A plan in the approved shape: owner sections 1-6, then the technical Appendix (the scope block and the wave line live there). */
function narrative(key, { wave = null, drop = [], replace = {}, appendixExtra = '' } = {}) {
  const sections = {
    1: ['## 1. What & why (read this first)', 'The owner gets a clear refusal message when the input is empty.'],
    2: ['## 2. How it works today', 'An empty input is accepted and fails later with an unclear error.'],
    3: ['## 3. How it will work', 'An empty input is refused at once with a plain message. Nothing else changes.', '', 'Acceptance criteria:', '- an empty input is refused with a message', '- every other input behaves as before'],
    4: ['## 4. Scenarios', '', '| Scenario | Expected outcome | Covered by |', '|---|---|---|', '| empty input | refused with a message | unit |', '| unauthenticated caller | refused | security |'],
    5: ['## 5. Risks & unknowns', 'None found — checked the callers of the validator.', 'Security considerations: none: the change only rejects input earlier and exposes nothing new.', '**Decisions for the owner:** none.'],
    6: ['## 6. Test plan', '', '| Type | What it shows | Scenarios covered |', '|---|---|---|', '| unit | the refusal message | empty input |', '| security | the caller check | unauthenticated caller |', '', 'Not applicable: database: no schema change.'],
  };
  const body = Object.keys(sections).filter((n) => !drop.includes(n)).flatMap((n) => [...(replace[n] ?? sections[n]), '']);
  return ['---', `run_id: run-${key}`, '---', `# Plan — ${key}: refuse empty input`, '', ...body,
    '## Appendix — technical details (for builders and reviewers; approved with this plan)', '',
    '### Appendix 2. Integration contract and execution DAG', '', BLOCK, '', ...(wave ? [`wave: ${wave.id} ${wave.digest}`, ''] : []), appendixExtra, ''].join('\n');
}
const withState = (narr, key, over = {}) => {
  const start = { run_id: `run-${key}`, event: 'START', approved_plan_digest: B.planDigest(`${narr}${[BEGIN, END, ''].join('\n')}`), approved_at: '2026-11-01T10:00:00Z', approved_by: 'owner', ...over };
  return `${narr}${[BEGIN, JSON.stringify(start), END, ''].join('\n')}`;
};
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'plan-format-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const lint = (t, text) => { const f = join(tmp(t), 'p.md'); writeFileSync(f, text); return spawnSync(process.execPath, [SCRIPT, 'lint', '--plan', f], { encoding: 'utf8' }); };
const ACC = ['', 'Acceptance criteria:', '- a checkable statement'];
const codes = (text) => S.planFormatProblems(text).map((p) => p.code);

test('a plan in the approved shape passes the plan-format lint, and the lint prints only the scope block', (t) => {
  const r = lint(t, narrative('T1'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${BLOCK}\n`);
  assert.deepEqual(codes(narrative('T1')), []);
});

test('ASTF-181: a new plan carrying a manual-mode scope contract is refused by lint; the decoder still reads one', (t) => {
  const r = lint(t, narrative('T1').replace(BLOCK, MANUAL_BLOCK));
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /manual_mode_retired/);
  assert.equal(r.stdout, '');
  assert.equal(S.validatePlanText(`\n${MANUAL_BLOCK}\n`).body.includes('"mode":"manual"'), true, 'an old manual contract still decodes');
});

test('a plan missing a required section, a scenario table or a typed test plan is flagged (fails on the baseline template, which has none of them)', (t) => {
  assert.deepEqual(codes(narrative('T1', { drop: ['4'] })), ['plan_section_missing']);
  assert.deepEqual(codes(narrative('T1', { drop: ['2', '3'] })), ['plan_section_missing', 'plan_section_missing']);
  assert.deepEqual(codes(narrative('T1', { drop: ['6'] })), ['plan_section_missing']);
  assert.deepEqual(codes(narrative('T1', { replace: { 4: ['## 4. Scenarios', 'There are no scenarios worth listing.'] } })), ['plan_scenarios_missing']);
  assert.deepEqual(codes(narrative('T1', { replace: { 4: ['## 4. Scenarios', '| Scenario | Expected outcome | Covered by |', '|---|---|---|', '| empty input | refused | |'] } })), ['plan_scenario_unproven']);
  assert.deepEqual(codes(narrative('T1', { replace: { 6: ['## 6. Test plan', 'We will test it.'] } })), ['plan_test_plan_missing']);
  assert.deepEqual(codes(narrative('T1', { replace: { 6: ['## 6. Test plan', '| Type | What it shows | Scenarios covered |', '|---|---|---|', '| vibes | it feels right | empty input |'] } })), ['plan_test_plan_untyped']);
  assert.deepEqual(codes(narrative('T1', { replace: { 2: ['## 2. How it works today', '<TBD>'] } })), ['plan_section_empty']);
  const r = lint(t, narrative('T1', { drop: ['4'] }));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /plan_section_missing/);
});

test('machine content (a hash, the scope block) belongs in the Appendix, never in sections 1 to 6', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  assert.deepEqual(codes(narrative('T1', { replace: { 3: ['## 3. How it will work', `Refused at once. ${hash}`, ...ACC] } })), ['plan_machine_content_outside_appendix']);
  const early = narrative('T1').replace('## 1. What & why (read this first)', `${BLOCK}\n\n## 1. What & why (read this first)`);
  assert.ok(codes(early).includes('plan_machine_content_outside_appendix'));
  assert.ok(codes(narrative('T1').replace('## Appendix — technical details', '## Notes')).includes('plan_appendix_missing'));
});

test('a changed Appendix line voids the approval: the START digest binds the whole narrative', () => {
  const key = 'T1', good = withState(narrative(key), key);
  assert.deepEqual(B.startCheck(good, { runId: `run-${key}`, now: Date.parse('2026-11-02T00:00:00Z') }).errors, []);
  const tampered = good.replace('"planned":["src/a.ts"]', '"planned":["src"]'.replace('"src"', '"src/b.ts"'));
  assert.notEqual(tampered, good);
  const r = B.startCheck(tampered, { runId: `run-${key}`, now: Date.parse('2026-11-02T00:00:00Z') });
  assert.deepEqual(r.errors.map((e) => e.code), ['start_digest_stale']);
  const extra = good.replace('### Appendix 2.', 'Quietly added line.\n\n### Appendix 2.');
  assert.deepEqual(B.startCheck(extra, { runId: `run-${key}`, now: Date.parse('2026-11-02T00:00:00Z') }).errors.map((e) => e.code), ['start_digest_stale']);
});

test('a batch is approved as one consolidated plan: every ticket plan derived from it passes the same plan-format lint and START check, and an Appendix edit refuses the binding', (t) => {
  const tickets = ['T1', 'T2'].map((key) => ({ key, plan: `.specs/plans/${key}.md`, run_id: `run-${key}`, worktree: `/work/${key}`, branch: `feat/${key}`, deps: key === 'T2' ? ['T1'] : [], dep_mode: 'merged', resources: [] }));
  const text = `${JSON.stringify({ schema: 'ship-ticket-wave-v2', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 1, tickets }, null, 2)}\n`;
  const parsed = W.parseManifest(text);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.problems));
  const wave = { id: 'W-A', digest: parsed.digest };
  const plans = Object.fromEntries(tickets.map(({ key }) => [key, withState(narrative(key, { wave }), key)]));
  for (const { key } of tickets) {
    const r = lint(t, plans[key]);
    assert.equal(r.status, 0, `${key}: ${r.stderr}`);
    assert.equal(B.startCheckInRepo(plans[key], { runId: `run-${key}`, now: Date.parse('2026-11-02T00:00:00Z') }).ok, true, key);
  }
  const bound = W.checkBinding(parsed.manifest, parsed.digest, plans, { now: Date.parse('2026-11-02T00:00:00Z') });
  assert.equal(bound.ok, true, JSON.stringify(bound.tickets));
  const bad = { ...plans, T2: plans.T2.replace('"supporting":["tests"]', '"supporting":["docs"]') };
  const refused = W.checkBinding(parsed.manifest, parsed.digest, bad, { now: Date.parse('2026-11-02T00:00:00Z') });
  assert.equal(refused.ok, false);
  assert.match(refused.tickets.T2.reason, /start_digest_stale/);
  assert.equal(refused.tickets.T1.ok, true);
});

// ---- wording: the planning documents --------------------------------------------------------------------------------------
const AUTONOMY = 'Planning runs without owner steps: the Factory never asks the owner for permission to enter Plan Mode, start a review or a debate, revise the plan or move between planning stages; only the final, internally validated plan is presented, once, through ExitPlanMode.';
const PLANNING_DOCS = ['SKILL.md', 'references/plan.md', 'references/sprint.md', 'references/cross-model.md'];

test('the four planning documents state that planning is autonomous and one final plan is presented, and none asks the owner for a planning step', () => {
  for (const f of PLANNING_DOCS) {
    const text = flat(f);
    assert.ok(text.includes(AUTONOMY), `${f} carries the autonomy rule`);
    const rest = text.split(AUTONOMY).join(' ');
    const ask = /\b(?:ask|asks|asking|request|requests|requesting|wait|waits|waiting)\b[^.]{0,80}\b(?:owner|user|PO|human)\b[^.]{0,80}\b(?:enter(?:ing)? plan mode|start(?:ing)? (?:a|the) (?:review|debate)|revis(?:e|ing) (?:the|a) plan|(?:next|another) planning stage|permission to (?:plan|review|debate))/i;
    assert.doesNotMatch(rest, ask, `${f} must not ask the owner to permit a planning step`);
  }
  assert.ok(flat('references/plan.md').includes('The owner never sees a draft, a pre-debate or post-review version, or competing reviewers\' plans.'));
  assert.ok(flat('references/sprint.md').includes('A batch is presented as one consolidated plan (scope, dependencies, execution slots, delivery mode, risks and acceptance criteria) approved in one action; a single task is a batch of one'));
});

test('the template lists the owner sections in order, then the Appendix, with typed test and scenario tables', () => {
  const raw = readFileSync(join(SKILL, 'references/plan.md'), 'utf8');
  const heads = [...raw.slice(raw.indexOf('# Plan — <TICKET>'), raw.indexOf('<!-- RUN-STATE:BEGIN -->')).matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(heads.map((h) => h.replace(/\s*\(.*$/, '').replace(/ — .*$/, '')), ['1. What & why', '2. How it works today', '3. How it will work', '4. Scenarios', '5. Risks & unknowns', '6. Test plan', 'Appendix']);
  const flatRaw = raw.replace(/\s+/g, ' ');
  assert.ok(flatRaw.includes('| Scenario | Expected outcome | Covered by (test type from section 6) |'));
  assert.ok(flatRaw.includes('| Type | What it shows | Scenarios covered |'));
  for (const type of S.TEST_TYPES.filter((x) => x !== 'e2e')) assert.ok(flatRaw.includes(type), `the template names the ${type} test type`);
});

test('the hash restatement and --verify-quote are gone from the whole skill and from the engine surface', () => {
  const gone = [['--verify', '-quote'], ['contract body', ': sha256'], ['saved quote', ' block']].map((a) => a.join(''));
  const walk = (d) => spawnSync('git', ['ls-files', d], { cwd: SKILL, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const files = walk('.').filter((f) => /\.(md|mjs|json)$/.test(f) && !f.startsWith('vendor/') && f !== 'scripts/plan-format.test.mjs' && f !== 'scripts/check-pr-scope.test.mjs');
  assert.ok(files.length > 50);
  for (const f of files) {
    const text = readFileSync(join(SKILL, f), 'utf8');
    for (const n of gone) assert.ok(!text.includes(n), `${f} still names ${n}`);
  }
});

test('the two labelled owner items cannot be satisfied by a comment, a table cell, a bare none, a bare label, a placeholder or a neighbouring label', () => {
  const sec3 = (...lines) => narrative('T1', { replace: { 3: ['## 3. How it will work', 'Refused at once.', ...lines] } });
  const sec5 = (...lines) => narrative('T1', { replace: { 5: ['## 5. Risks & unknowns', 'None found.', ...lines, '**Decisions for the owner:** none.'] } });
  for (const bad of ['<!-- Acceptance criteria: x -->', '| Acceptance criteria: | x |', 'Acceptance criteria: none', '**Acceptance criteria:**', 'Acceptance criteria: <what must be true>', '**Acceptance criteria:**\n- **Decisions for the owner:** none.', 'Acceptance criteria:\nsecurity considerations: x', 'Acceptance criteria: <!-- a > b -->', 'Acceptance criteria:\n| x | y |']) assert.deepEqual(codes(sec3(bad)), ['plan_acceptance_missing'], bad);
  for (const bad of ['<!-- Security considerations: x -->', '| Security considerations: | x |', 'Security considerations: none', 'Security considerations: none: <why>', 'Security considerations: none: TBD', 'Security considerations: none —', 'Security considerations: none - <why>', '**Security considerations:**', 'Security considerations: <who could abuse this>']) assert.deepEqual(codes(sec5(bad)), ['plan_security_considerations_missing'], bad);
  for (const good of ['Acceptance criteria: - an empty input is refused', '**Acceptance criteria:**\n- an empty input is refused', '- Acceptance criteria: every other input behaves as before']) assert.deepEqual(codes(sec3(good)), [], good);
  for (const good of ['Security considerations: none: the change only rejects input earlier', '**Security considerations:** a caller without a session is refused']) assert.deepEqual(codes(sec5(good)), [], good);
});

test('owner items: one positive rule refuses every empty shape and accepts prose written as "Label: text"', () => {
  const sec3 = (...lines) => narrative('T1', { replace: { 3: ['## 3. How it will work', 'Refused at once.', ...lines] } });
  const sec5 = (...lines) => narrative('T1', { replace: { 5: ['## 5. Risks & unknowns', 'None found.', ...lines, '**Decisions for the owner:** none.'] } });
  for (const bad of ['none.', 'None.', 'n/a.', 'nothing,', 'none: none', '*none*', '`TBD`', '1. <a checkable statement>', '1. TBD', '+ <x>', '1. > draft', '<fill in', '<!-- todo', 'To be decided.', 'none: to be decided']) {
    assert.ok(codes(sec3('Acceptance criteria: ' + bad)).includes('plan_acceptance_missing'), 'acceptance: ' + bad);
    assert.ok(codes(sec5('Security considerations: ' + bad)).includes('plan_security_considerations_missing'), 'security: ' + bad);
  }
  for (const bad of ['<!--\nAcceptance criteria: an empty input is refused\n-->', 'Acceptance criteria: <!-- todo\n-->', 'Acceptance criteria:\n1. Security considerations: none, ever.', 'Acceptance criteria:\n### Notes about this', 'Acceptance criteria:\n- Security-considerations: none', 'Acceptance criteria:\nRejected alternatives: none', 'Acceptance criteria:\nDecisions for owner: none', 'Acceptance criteria:\n- Open questions: none']) assert.ok(codes(sec3(bad)).includes('plan_acceptance_missing'), bad);
  for (const good of ['Acceptance criteria:\n- Empty input: refused with a clear message', 'Acceptance criteria:\n1. Out-of-scope paths are never touched', 'Acceptance criteria:\n- When input is empty: show a clear error.', 'Acceptance criteria:\n- Rejected input: shows a clear error', 'Acceptance criteria:\n- Security headers: set on every response', 'Acceptance criteria:\n- Risks are shown: yes, in a table', 'Acceptance criteria: Reject duplicates.', 'Acceptance criteria: a TODO comment is rejected by lint', 'Acceptance criteria: Returns 400.', 'Acceptance criteria:\n- Risks are shown.']) assert.deepEqual(codes(sec3(good)), [], good);
  for (const good of ['Security considerations:\n- Authentication: a caller without a session is refused', 'Security considerations: none: the change only rejects input earlier.', 'Security considerations: none: docs only']) assert.deepEqual(codes(sec5(good)), [], good);
});

test('lint refuses what the review found: unfilled cells, duplicate or hidden headings, pipe rows without a table rule, unplanned test types, machine content before section 1', () => {
  const tbl = (rows) => ['## 4. Scenarios', '| Scenario | Expected outcome | Covered by |', '|---|---|---|', ...rows];
  assert.ok(codes(narrative('T1', { replace: { 4: tbl(['| <an empty search result> | <shown> | unit |']) } })).includes('plan_placeholder_left'));
  assert.ok(codes(narrative('T1', { replace: { 2: ['## 2. How it works today', 'TBD'] } })).includes('plan_section_empty'));
  assert.ok(codes(narrative('T1').replace('## 3. How it will work', '## 3. How it will work\nx\n\n## 3. How it will work')).includes('plan_section_duplicate'));
  assert.ok(codes(narrative('T1').replace('## Appendix', '<!--\n## Appendix\n-->\n## Notes')).includes('plan_appendix_missing'));
  assert.ok(codes(narrative('T1', { replace: { 4: ['## 4. Scenarios', '| empty input | refused | unit |'] } })).includes('plan_scenarios_missing'));
  assert.ok(codes(narrative('T1', { replace: { 4: tbl(['| empty input | refused | performance |']) } })).includes('plan_scenario_unplanned_test'));
  assert.deepEqual(codes(narrative('T1', { replace: { 6: ['## 6. Test plan', '| Type | What it shows | Scenarios covered |', '|---|---|---|', '| `unit` | message | empty input |', '| security | caller | unauthenticated caller |'] } })), []);
  assert.ok(codes(`security-pairs sha256:${'b'.repeat(64)}\n\n${narrative('T1')}`).includes('plan_machine_content_outside_appendix'));
  const raw = readFileSync(join(SKILL, 'references/plan.md'), 'utf8');
  const template = raw.slice(raw.indexOf('# Plan — <TICKET>'), raw.indexOf('<!-- RUN-STATE:BEGIN -->'));
  assert.deepEqual(codes(narrative('T1', { replace: { 3: ['## 3. How it will work', 'Refused at once.'] } })), ['plan_acceptance_missing']);
  assert.deepEqual(codes(narrative('T1', { replace: { 3: ['## 3. How it will work', 'Refused at once.', 'Acceptance criteria: <what must be true>'] } })), ['plan_acceptance_missing']);
  assert.deepEqual(codes(narrative('T1', { replace: { 5: ['## 5. Risks & unknowns', 'None found.'] } })), ['plan_security_considerations_missing']);
  assert.ok(codes(template).includes('plan_placeholder_left'), 'the unfilled template itself never passes the lint');
});

test('one consolidated batch file: each ticket plan extracted byte for byte from it keeps its digest and binds to the wave', () => {
  const tickets = ['T1', 'T2'].map((key) => ({ key, plan: `.specs/plans/${key}.md`, run_id: `run-${key}`, worktree: `/work/${key}`, branch: `feat/${key}`, deps: [], dep_mode: 'merged', resources: [] }));
  const parsed = W.parseManifest(`${JSON.stringify({ schema: 'ship-ticket-wave-v2', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 1, tickets }, null, 2)}\n`);
  const wave = { id: 'W-A', digest: parsed.digest };
  const staged = Object.fromEntries(tickets.map(({ key }) => [key, narrative(key, { wave })]));
  const table = tickets.map(({ key }) => `| ${key} | ${B.planDigest(`${staged[key]}${[BEGIN, END, ''].join('\n')}`)} |`).join('\n');
  const unified = `# Batch plan\n\nTwo tickets, one approval.\n\n${tickets.map(({ key }) => `<!-- ticket ${key} -->\n${staged[key]}<!-- end ${key} -->\n`).join('\n')}\n## Appendix — technical details\n\n| Ticket | Narrative digest |\n|---|---|\n${table}\n`;
  assert.ok(unified.lastIndexOf('## Appendix') > unified.lastIndexOf('<!-- end '), 'the digest table is the last part of the unified plan');
  const plans = {};
  for (const { key } of tickets) {
    const extracted = unified.slice(unified.indexOf(`<!-- ticket ${key} -->\n`) + `<!-- ticket ${key} -->\n`.length, unified.indexOf(`<!-- end ${key} -->`));
    assert.equal(extracted, staged[key], 'byte for byte');
    assert.ok(unified.includes(`| ${key} | ${B.planDigest(`${extracted}${[BEGIN, END, ''].join('\n')}`)} |`), 'the digest table matches the extract');
    plans[key] = withState(extracted, key);
  }
  assert.equal(W.checkBinding(parsed.manifest, parsed.digest, plans, { now: Date.parse('2026-11-02T00:00:00Z') }).ok, true);
});

test('BRD 6.2 and 5.8-5.9: no per-ticket Plan Mode cycle, and no hash restated to the owner', () => {
  const plan = flat('references/plan.md'), cross = flat('references/cross-model.md'), skill = flat('SKILL.md');
  assert.ok(!plan.includes('one Plan Mode cycle per ticket'), 'the per-ticket fallback is gone');
  assert.ok(plan.includes('stage them in the one native plan file, one section per ticket, and extract each section byte for byte'));
  assert.ok(plan.includes('There is never a Plan Mode cycle or an approval per ticket.'));
  assert.ok(plan.includes('then a technical Appendix, the last part of the unified plan, holding the table of each ticket\'s narrative digest, the attestation hash its final pre-approval `debate-check` printed and its DAG digest (the owner-facing batch summary above it carries no hash)'));
  assert.ok(plan.includes('and extract each section byte for byte, between a `<!-- ticket KEY -->` line and a `<!-- end KEY -->` line'));
  assert.ok(skill.includes('carried forward unchanged; never recomputed after approval'));
  for (const f of ['scripts/brief.mjs']) assert.ok(!readFileSync(join(SKILL, f), 'utf8').includes('stated at ExitPlanMode'), `${f} still names the retired approval-text hash`);
  assert.ok(!cross.includes('state `attestation_sha256` in the text accompanying `ExitPlanMode`') && !skill.includes('in the text accompanying `ExitPlanMode`'));
  assert.ok(cross.includes('the attestation hash is not restated to the owner') && skill.includes('No hash is restated in the approval text'));
  const raw = readFileSync(join(SKILL, 'references/plan.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(raw.includes('Acceptance criteria:\n- <a checkable statement of what must be true when this is done>'), 'the template asks for acceptance criteria in section 3');
  assert.ok(raw.includes('Security considerations: <who or what could abuse or break this'), 'the template asks for security considerations in section 5');
});

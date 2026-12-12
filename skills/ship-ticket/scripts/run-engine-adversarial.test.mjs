// ASTF-166 (BRD 9.4, 10.1-10.7): the post-BUILD adversarial examination. The seeded defect is a duplicate operation applied
// twice: the ordinary test passes, the probe the reviewer writes fails on the built candidate, the repair commits it and fixes
// the cause, and ship-ready runs it again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, symlinkSync, rmSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { commandFor, owedProbes } from './engine-adversarial.mjs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, failReview, confirmReview, examRows, runStateEvents, waitUntil } from './engine-test-fixture.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.out?.code, code, r.stdout + r.stderr); assert.equal(r.status, 2); return r; };

const DEFECT = 'export function apply(ledger, op) { ledger.total += op.amount; return ledger; }\n';
const FIXED = 'export function apply(ledger, op) { if (!(ledger.seen ??= new Set()).has(op.id)) { ledger.seen.add(op.id); ledger.total += op.amount; } return ledger; }\n';
const head = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { apply } from '../src/ledger.mjs';\n";
const ORDINARY = head + "test('applies an operation', () => { assert.equal(apply({ total: 0 }, { id: 'a', amount: 5 }).total, 5); });\n";
const NAME = 'a repeated operation is applied once';
const PROBE = { file: 'test/duplicate.test.mjs', name: NAME,
  source: head + `test('${NAME}', () => { const l = { total: 0 }, op = { id: 'a', amount: 5 }; apply(l, op); apply(l, op); assert.equal(l.total, 5); });\n` };
const WEAKENED = head + `test('${NAME}', () => { assert.ok(true); });\n`;
const row = (probe) => ({ subject: 'repeat-concurrency', outcome: 'FAIL', evidence: 'apply() has no idempotency: a repeated op id is added twice', probe });

function built(t, repair = { 'src/ledger.mjs': FIXED, [PROBE.file]: PROBE.source }, isolated = false) {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: { cmd: isolated ? 'env' : process.execPath, args: [...(isolated ? ['DB_CONTAINER=db_slot_2', 'node'] : []), '--test', '--test-reporter=tap', 'test/ledger.test.mjs'], format: 'tap' } } },
    nodes: [{ id: 'impl', writes: ['src', 'test'] }],
    behaviour: { impl: { write: { 'src/ledger.mjs': DEFECT, 'test/ledger.test.mjs': ORDINARY } }, fix: { write: repair } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const unit = spawnSync(process.execPath, ['--test', 'test/ledger.test.mjs'], { cwd: fx.repo, env: fx.env });
  assert.equal(unit.status, 0, 'the ordinary test passes on the seeded defect');
  return fx;
}
const examine = (fx, rows) => {
  return { ...failReview('rx-1', fx.candidate(), 'src/ledger.mjs', fx.prompt('fix')), adversarial_rows: examRows().map((r) => rows.find((x) => x.subject === r.subject) ?? r) };
};

for (const isolated of [false, true]) test('A1 a defect the ordinary test misses fails the post-BUILD probe, is fixed and shipped; the first failure is kept unchanged' + (isolated ? ' with database selector' : ''), { skip: SKIP }, (t) => {
  const fx = built(t, undefined, isolated);
  const reviewed = fx.candidate();
  ok(fx.gate('review', examine(fx, [row(PROBE)])));
  assert.ok(!existsSync(join(fx.repo, PROBE.file)), 'the probe is removed after the run');
  assert.equal(fx.candidate(), reviewed, 'the examination leaves the candidate as it was');
  const first = fx.readState().review_chain.find((r) => r.kind === 'original').adversarial_rows.find((r) => r.outcome === 'FAIL');
  assert.equal(first.first_failure.candidate_id, reviewed);
  ok(fx.cli('drive'));
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())));
  const ship = fx.gate('ship-ready', {});
  ok(ship);
  assert.deepEqual(ship.out.adversarial.find((r) => r.outcome === 'FAIL').test, { file: PROBE.file, name: NAME });
  const S = fx.readState();
  assert.equal(S.adversarial_verified.candidate_id, fx.candidate());
  assert.deepEqual(S.review_chain.find((r) => r.kind === 'original').adversarial_rows.find((r) => r.outcome === 'FAIL'), first);
  assert.equal(readFileSync(join(fx.repo, PROBE.file), 'utf8'), PROBE.source);
});

for (const [label, repair] of [
  ['leaves the defect', { [PROBE.file]: PROBE.source }],
  ['weakens the test instead', { [PROBE.file]: WEAKENED }],
  ['commits no test', { 'src/ledger.mjs': FIXED }],
]) {
  test(`A2 a repair that ${label} cannot pass its confirmation or ship`, { skip: SKIP }, (t) => {
    const fx = built(t, repair);
    ok(fx.gate('review', examine(fx, [row(PROBE)])));
    ok(fx.cli('drive'));
    // ASTF-215: the overridden FAIL opens the next finding-bound repair, so the confirmation carries that repair's brief
    fx.gate('review', { ...confirmReview('rx-1', fx.candidate()), repair_prompt_file: fx.prompt('repair-rx-1-2') });
    const conf = fx.readState().review_chain.findLast((r) => r.kind === 'confirmation');
    assert.equal(conf?.outcome, 'FAIL', 'the engine overrides the reviewer PASS');
    assert.notEqual(fx.gate('ship-ready', {}).status, 0);
  });
}

test('A3 fail closed: no rows, unsupported findings and unbacked rows are refused and record nothing', { skip: SKIP }, (t) => {
  const fx = built(t);
  fx.noExamRows = true;
  refused(fx.gate('review', passReview('rx-1', fx.candidate())), 'adversarial_rows_missing');
  const all = (outcome) => examRows().map((r) => ({ ...r, outcome }));
  refused(fx.gate('review', { ...passReview('rx-1', fx.candidate()), adversarial_rows: all('NOT_APPLICABLE') }), 'adversarial_rows_missing');
  refused(fx.gate('review', { ...passReview('rx-1', fx.candidate()), adversarial_rows: all('PASS').map((r) => (r.subject === 'test-effectiveness' ? { ...r, outcome: 'FAIL' } : r)) }), 'adversarial_rows_unbacked');
  refused(fx.gate('review', examine(fx, [row(undefined)])), 'adversarial_rows_missing');
  const extra = all('NOT_APPLICABLE').map((r) => (['behaviour', 'test-effectiveness'].includes(r.subject) ? { ...r, outcome: 'PASS' } : r));
  refused(fx.gate('review', { ...passReview('rx-1', fx.candidate()), adversarial_rows: extra }), 'adversarial_rows_missing');
  const right = head + `test('${NAME}', () => { assert.equal(apply({ total: 0 }, { id: 'a', amount: 5 }).total, 5); });\n`;
  const r = refused(fx.gate('review', examine(fx, [row({ ...PROBE, source: right })])), 'adversarial_probe_unsupported');
  assert.deepEqual(r.out.subjects, ['repeat-concurrency']);
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, source: 'import "./nothing-here.mjs";\n' })])), 'adversarial_probe_unsupported');
  assert.deepEqual(fx.readState().review_chain, []);
  assert.ok(!existsSync(join(fx.repo, PROBE.file)));
});

test('A8 a probe cannot leave the repository, keep a changed tree, or see a credential', { skip: SKIP }, (t) => {
  const fx = built(t);
  fx.env.DATABASE_URL = 'secret';
  for (const file of ['.Git/hooks/pre-push', '../out.test.mjs']) refused(fx.gate('review', examine(fx, [row({ ...PROBE, file })])), 'adversarial_rows_missing');
  symlinkSync(fx.root, join(fx.repo, 'link'));
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, file: 'link/out.test.mjs' })])), 'adversarial_rows_missing');
  rmSync(join(fx.repo, 'link'));
  symlinkSync(join(fx.root, 'nowhere.mjs'), join(fx.repo, 'test/dangling.test.mjs'));
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, file: 'test/dangling.test.mjs' })])), 'adversarial_rows_missing');
  rmSync(join(fx.repo, 'test/dangling.test.mjs'));
  assert.ok(!existsSync(join(fx.root, 'nowhere.mjs')));
  symlinkSync('../nowhere/dir', join(fx.repo, 'fixtures'));
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, file: 'fixtures/p.test.mjs' })])), 'adversarial_rows_missing');
  assert.ok(lstatSync(join(fx.repo, 'fixtures')).isSymbolicLink(), 'a dangling link in a parent is left as it was');
  rmSync(join(fx.repo, 'fixtures'));
  const leak = PROBE.source + "test('env', () => assert.notEqual(process.env.DATABASE_URL, 'secret'));\n";
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, name: 'env', source: leak })]) ), 'adversarial_probe_unsupported') ;
  const writes = PROBE.source.replace("test('", "(await import('node:fs')).writeFileSync('src/extra.txt', 'x');\ntest('");
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, source: writes })])), 'adversarial_probe_unsupported');
  rmSync(join(fx.repo, 'src/extra.txt'), { force: true });
  const grows = "import { appendFileSync } from 'node:fs';\nappendFileSync('test/duplicate.test.mjs', '//x\\n');\n" + PROBE.source;
  refused(fx.gate('review', examine(fx, [row({ ...PROBE, source: grows })])), 'adversarial_probe_unsupported');
  assert.ok(!existsSync(join(fx.repo, PROBE.file)), 'a probe that rewrote itself is still removed');
  assert.deepEqual(fx.readState().review_chain, []);
});

test('A9 any command removes a probe an interrupted gate left, and keeps a file someone edited since', { skip: SKIP }, (t) => {
  const fx = built(t);
  const left = join(fx.repo, 'test/left/p.test.mjs');
  const interrupt = (content) => {
    mkdirSync(join(fx.repo, 'test/left'), { recursive: true });
    writeFileSync(left, content);
    fx.editState((S) => { S.adversarial_overlay = { file: 'test/left/p.test.mjs', created: 'test/left', wrote: PROBE.source }; });
    fx.cli('drive');
    assert.equal(fx.readState().adversarial_overlay, undefined);
  };
  interrupt(PROBE.source);
  assert.ok(!existsSync(join(fx.repo, 'test/left')));
  const edited = PROBE.source.slice(0, 20);
  interrupt(edited);
  assert.equal(readFileSync(left, 'utf8'), edited);
});

test('A10 a probed defect stays owed across a later original until it is withdrawn with evidence', () => {
  const failed = { subject: 'repeat-concurrency', outcome: 'FAIL', evidence: 'x', probe: PROBE, first_failure: {} };
  const pass = { subject: 'repeat-concurrency', outcome: 'PASS', evidence: 'x' };
  const chain = (later) => ({ review_chain: [{ kind: 'original', adversarial_rows: [failed] }, { kind: 'original', adversarial_rows: [later] }] });
  assert.deepEqual(owedProbes(chain(pass)), [failed]);
  assert.deepEqual(owedProbes(chain({ ...pass, withdraws: [PROBE.file] })), []);
});

test('A4 a weak test is reported as a test-effectiveness finding and blocks delivery until it is repaired', { skip: SKIP }, (t) => {
  const fx = built(t, { 'src/ledger.mjs': FIXED });
  const weak = { subject: 'test-effectiveness', outcome: 'FAIL', evidence: 'test/ledger.test.mjs applies one operation only: it passes with or without idempotency', finding: 'F1' };
  ok(fx.gate('review', examine(fx, [weak])));
  assert.equal(fx.readState().review_chain[0].adversarial_rows.find((r) => r.subject === 'test-effectiveness').outcome, 'FAIL');
  assert.equal(fx.readState().repairs.length, 1);
  assert.notEqual(fx.gate('ship-ready', {}).status, 0);
});

test('A5 a probe left by an interrupted gate is removed before the candidate is read', { skip: SKIP }, (t) => {
  const fx = built(t);
  const reviewed = fx.candidate();
  writeFileSync(join(fx.repo, 'src/left.test.mjs'), 'x');
  fx.editState((S) => { S.adversarial_overlay = { file: 'src/left.test.mjs', original: null, created: null }; });
  ok(fx.gate('review', passReview('rx-1', reviewed)));
  assert.ok(!existsSync(join(fx.repo, 'src/left.test.mjs')));
});

test('A6 ship-ready refuses an accepted review that carries no examination', { skip: SKIP }, (t) => {
  const fx = built(t);
  ok(fx.gate('review', passReview('rx-1', fx.candidate())));
  fx.editState((S) => { delete S.review_chain[0].adversarial_rows; });
  refused(fx.gate('ship-ready', {}), 'adversarial_unexamined');
});

// The supervised path. The primary reviewer examines the built code itself: it runs the duplicate operation against
// src/ledger.mjs and only then writes the FAIL row and its probe. `weak-first` makes its first answer an unsupported finding.
const REVIEWER = String.raw`
const fs = require('node:fs'), path = require('node:path');
const [, , provider, stateFile, root] = process.argv;
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const m = /# ship-ticket (\w+) review, leg (\S+)/.exec(prompt);
  const kind = m[1], leg = m[2].split(/\s/)[0];
  const rx = /review_execution (\S+), candidate/.exec(prompt)[1], cand = /candidate (\S+?)\.(?:\s|$)/.exec(prompt)[1];
  const S = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const subjects = JSON.parse((/per subject (\[[^\]]*\])/.exec(prompt) || [])[1] || '[]');
  let out;
  if (kind === 'confirmation') {
    out = { reviewer_identity: leg, candidate_id: cand, checked_findings: S.review_chain[0].fix_findings, outcome: 'PASS', evidence: 'fixed', ...(leg === 'second' ? { route: provider } : {}) };
  } else if (leg === 'primary') {
    const script = "import('./src/ledger.mjs').then(({apply}) => { const l = {total:0}, o = {id:'a',amount:5}; apply(l,o); apply(l,o); process.exit(l.total === 5 ? 0 : 1); })";
    let bad = require('node:child_process').spawnSync(process.execPath, ['-e', script]).status !== 0;
    const unsupported = path.join(root, 'unsupported-once');
    const invent = fs.existsSync(unsupported);
    if (invent) { fs.rmSync(unsupported); bad = true; }
    const bare = path.join(root, 'bare-once'), noProbe = fs.existsSync(bare);
    if (noProbe) fs.rmSync(bare);
    const qOnce = path.join(root, 'quality-once'), noQuality = fs.existsSync(qOnce); // ASTF-167: the first primary leaves the quality rows out
    if (noQuality) fs.rmSync(qOnce);
    const probe = invent ? { file: 'test/invented.test.mjs', name: 'x', source: "import test from 'node:test';\ntest('x', () => {});\n" } : ${JSON.stringify(PROBE)};
    out = { reviewer_identity: 'x', candidate_id: cand, reviewed_paths: ['src/ledger.mjs'], reasoned_exclusions: [],
      coverage_partitions: [{ identity: 'x', owned: ['src/'], outcome: bad ? 'FAIL' : 'PASS' }], acceptance_criteria: [{ criterion: 'AC1', outcome: bad ? 'FAIL' : 'PASS', evidence: 'ran it' }],
      // ASTF-167: the quality rows exactly as the supervisor's brief names them (none when the brief does not ask)
      rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/ledger.mjs:1' }, ...(!noQuality && /Quality rows \(BRD 13\)/.test(prompt) ? ['UNIVERSAL', 'AI-FM', 'TEST', 'DOC'].filter((x) => prompt.includes('"' + x + '"')).map((subject_id) => ({ subject_id, outcome: 'PASS', evidence: 'walked ' + subject_id })) : [])], parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'NOT_TRIGGERED', security_outcome: 'PASS',
      findings: bad ? [{ id: 'F1', severity: 'major', path: 'src/ledger.mjs' }] : [], overflow: false, outcome: bad ? 'FAIL' : 'PASS',
      adversarial_rows: subjects.map((s) => (s === 'partial-failure' && noProbe ? { subject: s, outcome: 'FAIL', evidence: 'a claim with no probe' }
        : s === 'repeat-concurrency' && bad ? { subject: s, outcome: 'FAIL', evidence: 'a repeated operation is added twice', probe }
        : { subject: s, outcome: 'PASS', evidence: 'examined ' + s })) };
  } else if (leg === 'second') out = { route: provider, reviewer_identity: 'y', candidate_id: cand, findings: [], overflow: false, outcome: 'PASS' };
  else {
    const disputed = JSON.parse(/Disputed findings: (\[[^\n]*\])/.exec(prompt)[1]);
    out = { kind, review_execution: rx, reconciliation: { dispositions: disputed.map((f) => ({ finding_id: f.id, source: f.source, disposition: 'fix', approach: 'idempotency by operation id', distinct: true, evidence: 'ran it' })) } };
  }
  process.stdout.write(provider === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(out) } }) + '\n'
    : JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(out) }));
});
`;

async function supervise(t, fx) {
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), REVIEWER);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'w-adv', endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '6'.repeat(64);
  const agent = (provider) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), provider, fx.stateFile(), fx.root], shell: false });
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, now: () => Date.now(), verifySubscription: () => true,
    agentSpec: (plan) => agent(plan.provider) };
  const so = { manifestPath: join(fx.root, 'w-adv.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, 'w-adv', 'journal.json'), 'utf8')); } catch { return null; } };
  const gone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  const shipped = () => runStateEvents(fx.planFile).some((e) => e.event === 'SHIP_READY');
  const until = async (stop = () => false) => {
    for (let i = 0; i < 80 && !stop() && !shipped() && !Object.keys(Jd()?.blocked ?? {}).length; i++) {
      outs.push((await sup.tick(so, deps)).out);
      for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => gone(o.pgid), 120000), `op ${o.op_id} ended`);
    }
    return shipped();
  };
  const trail = () => JSON.stringify({ last: outs.slice(-4), blocked: Jd()?.blocked, ops: Object.values(Jd()?.ops ?? {}).map((o) => [o.op, o.gen, o.state, o.result?.outcome, o.result?.code]).slice(-25) });
  return { until, trail, Jd };
}

test('ASTF-208 corrected runner collects the same review after handover and proves the repair', { skip: SKIP }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wrapper = join(dir, 'runner.cjs');
  writeFileSync(wrapper, `#!/usr/bin/env node
    const f = process.argv.at(-1);
    if (f.includes('duplicate') && !require('fs').existsSync('../restored')) { console.log('invalid runner output'); process.exit(1); }
    process.exit(require('child_process').spawnSync(process.execPath, ['--test', '--test-reporter=tap', f], { stdio: 'inherit' }).status);`, { mode: 0o700 });
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: { cmd: wrapper, args: ['--test', '--test-reporter=tap', 'test/ledger.test.mjs'], format: 'tap' } },
    modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } }, nodes: [{ id: 'impl', writes: ['src', 'test'] }],
    behaviour: { impl: { write: { 'src/ledger.mjs': DEFECT, 'test/ledger.test.mjs': ORDINARY } }, 'repair-rx-1': { write: { 'src/ledger.mjs': FIXED, [PROBE.file]: PROBE.source } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, trail, Jd } = await supervise(t, fx);
  const ops = name => Object.values(Jd()?.ops ?? {}).filter(o => o.op === name);
  await until(() => ops('review').some(o => o.result?.code === 'unsupported_output'));
  assert.equal(ops('review')[0]?.result?.code, 'unsupported_output', trail());
  assert.equal(fx.readState().review_chain.length, 0);
  writeFileSync(join(fx.repo, '..', 'restored'), '');
  fx.editState(S => { S.events.push({ type: 'RUNTIME_HANDOVER', seq: ++S.seq, reason: 'restore runner config' }); });
  assert.ok(await until(), trail());
  assert.equal(ops('review.primary').length, 1);
  assert.equal(ops('review.second').length, 1);
  assert.equal(ops('review').length, 2);
  assert.equal(readFileSync(join(fx.repo, PROBE.file), 'utf8'), PROBE.source);
});

for (const variant of ['plain', 'unsupported', 'quality']) {
  const unsupported = variant === 'unsupported';
  test(`A7 supervised end to end${unsupported ? ', after a row with no probe and an unsupported finding are refused' : variant === 'quality' ? ', after a primary without the quality rows is refused and re-asked (ASTF-167)' : ''}: BUILD with a hidden defect -> examination fails it -> autonomous fix -> SHIP_READY`, { skip: SKIP, timeout: 900000 }, async (t) => {
    const fx = fixture(t, { commit: true, config: { testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'test/ledger.test.mjs'], format: 'tap' } },
      modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } }, nodes: [{ id: 'impl', writes: ['src', 'test'] }],
      behaviour: { impl: { write: { 'src/ledger.mjs': DEFECT, 'test/ledger.test.mjs': ORDINARY } }, 'repair-rx-1': { write: { 'src/ledger.mjs': FIXED, [PROBE.file]: PROBE.source } } } });
    if (unsupported) for (const f of ['unsupported-once', 'bare-once']) writeFileSync(join(fx.root, f), '');
    if (variant === 'quality') writeFileSync(join(fx.root, 'quality-once'), '');
    ok(fx.cli('init', { dag: fx.dagFile }));
    const { until, trail, Jd } = await supervise(t, fx);
    assert.ok(await until(), `ships: ${trail()}`);
    assert.deepEqual(Jd().blocked, {});
    assert.equal(readFileSync(join(fx.repo, 'src/ledger.mjs'), 'utf8'), FIXED);
    const first = fx.readState().review_chain.find((r) => r.kind === 'original').adversarial_rows.find((r) => r.outcome === 'FAIL');
    assert.equal(first.probe.file, PROBE.file, trail());
    const briefs = Object.values(Jd().ops).map((o) => o.files?.brief).filter((p) => p && existsSync(p));
    assert.ok(briefs.some((p) => readFileSync(p, 'utf8').includes(PROBE.source)), 'the repair writer is given the failing test');
    assert.ok(first.first_failure.attempt_id);
    assert.ok(!existsSync(join(fx.repo, 'test/invented.test.mjs')));
    if (variant === 'quality') {
      assert.ok(!existsSync(join(fx.root, 'quality-once')), 'the first primary left the quality rows out');
      assert.ok(fx.readState().events.some((e) => e.type === 'GATE' && e.gate === 'review' && e.ok === false && e.code === 'incomplete_contract'), `refused first: ${trail()}`);    }
  });
}

// The test code itself swaps the probed path for a link while the engine runs it, after the engine's first look at the path.
const SWAP = "rmSync('test/duplicate.test.mjs'); symlinkSync('../../outside.mjs', 'test/duplicate.test.mjs');";
const swapping = "import { rmSync, symlinkSync } from 'node:fs';\n" + PROBE.source;
for (const [label, committed, recorded] of [
  ['the committed test', swapping + `test.after(() => { ${SWAP} });\n`, PROBE.source],
  ['the recorded source', PROBE.source, swapping.replace('assert.equal(l.total, 5);', `assert.equal(l.total, 5); ${SWAP}`)],
]) {
  test(`A11 a probe path replaced by a link by ${label} is never written through and does not ship`, { skip: SKIP }, (t) => {
    const fx = built(t, { 'src/ledger.mjs': FIXED, [PROBE.file]: committed });
    const outside = join(fx.repo, '..', 'outside.mjs');
    t.after(() => rmSync(outside, { force: true }));
    ok(fx.gate('review', examine(fx, [row({ ...PROBE, source: recorded })])));
    ok(fx.cli('drive'));
    fx.gate('review', confirmReview('rx-1', fx.candidate()));
    assert.ok(!existsSync(outside), 'nothing is created through the link');
    assert.equal(fx.readState().adversarial_overlay, undefined);
    assert.notEqual(fx.gate('ship-ready', {}).status, 0);
  });
}

test('A13 a probe directory replaced by a link after the review is not followed and does not ship', { skip: SKIP }, (t) => {
  const fx = built(t);
  ok(fx.gate('review', examine(fx, [row(PROBE)])));
  ok(fx.cli('drive'));
  const outside = join(fx.repo, '..', 'outside-dir');
  mkdirSync(outside);
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  rmSync(join(fx.repo, 'test'), { recursive: true });
  symlinkSync(outside, join(fx.repo, 'test'));
  fx.gate('review', confirmReview('rx-1', fx.candidate()));
  assert.deepEqual(readdirSync(outside), []);
  assert.notEqual(fx.gate('ship-ready', {}).status, 0);
});

test('A9 a probe path holds one probe: two in one review are refused, and a FAIL with no runner names its finding whatever its probe field says', async () => {
  const { examRefusal } = await import('./engine-adversarial.mjs');
  const S = (testCommands) => ({ adversarial: 1, review_chain: [], config: { testCommands }, nodes: {} });
  const input = { kind: 'original', primary: { outcome: 'FAIL', findings: [{ id: 'F1' }] }, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix' }] } };
  const rows = (over) => examRows().map((r) => ({ ...r, ...(over[r.subject] ?? {}) }));
  const fail = (extra) => ({ outcome: 'FAIL', evidence: 'e', ...extra });
  const probe = (name) => ({ file: 'src/p.test.mjs', name, source: name });
  const two = examRefusal(S({ unit: { format: 'tap' } }), process.cwd(), input, rows({ 'repeat-concurrency': fail({ probe: probe('a') }), 'partial-failure': fail({ probe: probe('b') }) }));
  assert.equal(two?.code, 'adversarial_rows_unbacked', JSON.stringify(two));
  assert.equal(examRefusal(S({}), process.cwd(), input, rows({ 'test-effectiveness': fail({ probe: null }) }))?.code, 'adversarial_rows_unbacked');
  assert.equal(examRefusal(S({}), process.cwd(), input, rows({ 'test-effectiveness': fail({ finding: 'F1' }) })), null);
});

test('ASTF-208 a focused Vitest probe retains the project config and drops the original test files', t => {
  const fx = fixture(t, { commit: true });
  for (const path of ['vitest.config.mts', 'one.spec.ts', 'two.spec.ts']) writeFileSync(join(fx.repo, path), '');
  for (const option of ['--config', '-c']) {
    const args = ['vitest', 'run', option, 'vitest.config.mts', '--reporter=json'];
    const runner = { cmd: 'npx', format: 'vitest-json', args: [...args, 'one.spec.ts', 'two.spec.ts'] };
    assert.deepEqual(commandFor({ ctx: { repoRoot: fx.repo } }, runner, 'probe.spec.ts'), { cmd: 'npx', args: [...args, 'probe.spec.ts'] });
  }
});

test('ASTF-208 review repair keeps protected citations as findings and fixes only worker-owned paths', { skip: SKIP }, t => {
  const fx = built(t);
  const review = examine(fx, [row(PROBE)]);
  const citations = ['.specs/plans/T-1.md', '.SPEC/design.md'];
  review.primary.findings[0].paths = ['src/ledger.mjs', ...citations];
  const plan = readFileSync(fx.planFile, 'utf8');
  ok(fx.gate('review', review));
  const before = fx.readState();
  assert.deepEqual(before.review_chain.at(-1).findings[0].paths, review.primary.findings[0].paths);
  assert.deepEqual(before.repairs.at(-1).writes.sort(), ['src/ledger.mjs', PROBE.file]);
  ok(fx.cli('drive'));
  assert.equal(fx.readState().repairs.at(-1).state, 'done');
  assert.equal(readFileSync(fx.repo + '/src/ledger.mjs', 'utf8'), FIXED);
  assert.equal(readFileSync(fx.planFile, 'utf8').split('<!-- RUN-STATE')[0], plan.split('<!-- RUN-STATE')[0]);
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())));
});

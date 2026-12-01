/**
 * Host admission ENFORCEMENT MODE (owner decision 2026-12-01). Default 'critical': only memory pressure level 4 and provider
 * failures hold (plus the structural claim checks); load, swap growth, the heavy slot, hysteresis and an unavailable snapshot are
 * recorded as `would_hold` and never block. AI_SKILLS_HOST_ENFORCEMENT=full restores the previous behaviour. The sampler and
 * samples.jsonl stay on (passive monitoring). The pre-existing suites pin 'full'; this file pins the default.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeHost } from './host-claims.test-helper.mjs';
import { claim } from './host-claims.mjs';
import { hostEnforcement, splitHostReasons } from './harness.mjs';
import { run as hostAdmit } from './host-admit.mjs';

const WIN = process.platform === 'win32' ? 'POSIX host claims' : false;
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'host-enf-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
/** A fake host whose every window is stressed: high load, growing swap, optional provider errors. */
function stressed({ pressure = 2, providers = 0 } = {}) {
  const h = fakeHost({ pressure });
  return { now: h.now, snapshot: async (p) => {
    const s = await h.snapshot(p);
    s.samples = s.samples.map((x, i) => ({ ...x, load1: 50, load5: 50, load15: 50, swap_used_kb100: x.swap_used_kb100 + i * 50_000_000 }));
    s.provider_errors = providers;
    return s;
  } };
}
const rows = (dir) => readFileSync(join(dir, 'samples.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('the default mode is critical; only the literal "full" restores the old behaviour', () => {
  assert.equal(hostEnforcement({}), 'critical');
  assert.equal(hostEnforcement({ AI_SKILLS_HOST_ENFORCEMENT: 'full' }), 'full');
  assert.equal(hostEnforcement({ AI_SKILLS_HOST_ENFORCEMENT: 'off' }), 'critical');
  assert.deepEqual(splitHostReasons(['held_load', 'held_pressure', 'held_swap', 'held_heavy', 'held_provider', 'invalid_args'], 'critical'),
    { enforced: ['held_pressure', 'held_provider', 'invalid_args'], advisory: ['held_load', 'held_swap', 'held_heavy'] });
  assert.deepEqual(splitHostReasons(['held_load', 'held_heavy'], 'full'), { enforced: ['held_load', 'held_heavy'], advisory: [] });
});

test('critical: high load, growing swap and a taken heavy slot admit; the would-be holds are recorded', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed();
  const a = await claim({ dir, opId: 'a1', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  const b = await claim({ dir, opId: 'b1', cls: 'heavy', weight: 3, snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  assert.equal(a.admit, true, `first admitted: ${a.reasons}`);
  assert.equal(b.admit, true, `second heavy (weight 3, beyond any slot count) admitted: ${b.reasons}`);
  for (const w of ['held_load', 'held_swap', 'held_heavy']) assert.ok(b.would_hold.includes(w), `${w} recorded as would_hold: ${b.would_hold}`);
  const r = rows(dir).filter(x => x.kind === 'admission');
  assert.equal(r.length, 2); assert.ok(r.every(x => x.admit && x.enforcement === 'critical' && x.samples.length === 2), 'every decision still logs its samples (passive monitoring)');
});

test('critical: memory pressure level 4 still holds', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = fakeHost({ pressure: 4 });
  const r = await claim({ dir, opId: 'p4', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  assert.equal(r.admit, false); assert.ok(r.reasons.includes('held_pressure'), `${r.reasons}`);
});

test('critical: a provider failure (429/quota/timeout) still holds', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed({ providers: 1 });
  const r = await claim({ dir, opId: 'pv', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  assert.equal(r.admit, false); assert.deepEqual(r.reasons, ['held_provider']);
});

test('critical: the structural checks stay (a write/write resource conflict and a duplicate claim)', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = fakeHost({ pressure: 1 });
  const res = [{ resource: join(dir, 'shared'), mode: 'W' }];
  const first = await claim({ dir, opId: 'r1', cls: 'heavy', resources: res, snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  const second = await claim({ dir, opId: 'r2', cls: 'heavy', resources: res, snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  const dup = await claim({ dir, opId: 'r1', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical' });
  assert.equal(first.admit, true); assert.ok(second.reasons.includes('held_resource')); assert.ok(dup.reasons.includes('claim_exists'));
});

test('full (AI_SKILLS_HOST_ENFORCEMENT=full): the previous holds are back, so the change is reversible', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed();
  const r = await claim({ dir, opId: 'f1', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'full' });
  assert.equal(r.admit, false); assert.ok(r.reasons.includes('held_load') && r.reasons.includes('held_swap'), `${r.reasons}`);
  assert.deepEqual(r.would_hold, []);
});

test('host-admit advisory check: critical admits under load (exit 0); pressure 4 still exits 1; full holds again', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed(), env = { ...process.env, AI_SKILLS_HOST_ENFORCEMENT: '' };
  const ok = await hostAdmit(['--class', 'heavy'], { platform: 'darwin', snapshot: h.snapshot, dir, env });
  assert.equal(ok.code, 0); assert.ok(ok.line.would_hold.includes('held_load'));
  const p4 = fakeHost({ pressure: 4 });
  const hold = await hostAdmit(['--class', 'heavy'], { platform: 'darwin', snapshot: p4.snapshot, dir, env });
  assert.equal(hold.code, 1); assert.equal(hold.line.reason, 'held_pressure');
  const full = await hostAdmit(['--class', 'heavy'], { platform: 'darwin', snapshot: h.snapshot, dir, env: { ...env, AI_SKILLS_HOST_ENFORCEMENT: 'full' } });
  assert.equal(full.code, 1);
});

test('host-admit run: a weight above the old host maximum is no longer refused permanently in critical mode', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed();
  const env = { ...process.env, AI_SKILLS_HOST_ENFORCEMENT: '' };
  const lines = [];
  const r = await hostAdmit(['run', '--class', 'heavy', '--weight', '3', '--', process.execPath, '-e', '0'],
    { platform: 'darwin', snapshot: h.snapshot, now: h.now, dir, env, log: l => lines.push(l) });
  assert.equal(r.code, 0, JSON.stringify(lines));
  assert.ok(lines.some(l => l.admit === true && l.weight === 3), 'admitted at weight 3');
  const full = await hostAdmit(['run', '--class', 'heavy', '--weight', '3', '--', process.execPath, '-e', '0'],
    { platform: 'darwin', snapshot: h.snapshot, now: h.now, dir, env: { ...env, AI_SKILLS_HOST_ENFORCEMENT: 'full' }, log: () => {} });
  assert.equal(full.code, 2, 'full mode keeps the old permanent refusal');
});

test('critical: pressure 4 still holds when the snapshot is replayed or its timestamps are unusable (knownStops path)', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = fakeHost({ pressure: 4 });
  const bad = async (p) => { const s = await h.snapshot(p); s.samples = s.samples.map(x => ({ ...x, t_ms: 'x' })); return s; };
  const r = await claim({ dir, opId: 'ts', cls: 'heavy', snapshot: bad, now: h.now, enforcement: 'critical' });
  assert.equal(r.admit, false); assert.ok(r.reasons.includes('held_pressure'), `${r.reasons}`);
  const stale = async (p) => { const s = await h.snapshot(p); s.now_ms += 600000; return s; };
  const r2 = await claim({ dir, opId: 'st', cls: 'heavy', snapshot: stale, now: () => h.now() + 600000, enforcement: 'critical' });
  assert.equal(r2.admit, false); assert.ok(r2.reasons.includes('held_pressure'), `stale snapshot keeps the pressure stop: ${r2.reasons}`);
});

test('critical: invalid_args (admitHost refuses before reading pressure) is NOT advisory', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = fakeHost({ pressure: 1 });
  const r = await claim({ dir, opId: 'ia', cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical', history: { state: 'open', clean_streak: 0, last_admit_t_ms: null, last_sample_t_ms: 9e15 } });
  assert.equal(r.admit, false); assert.ok(r.reasons.includes('invalid_args'), `${r.reasons}`);
});

test('the DEFAULT path (no enforcement argument, env unset) is critical at claim() level', { skip: WIN }, async (t) => {
  const saved = process.env.AI_SKILLS_HOST_ENFORCEMENT; delete process.env.AI_SKILLS_HOST_ENFORCEMENT;
  t.after(() => { if (saved !== undefined) process.env.AI_SKILLS_HOST_ENFORCEMENT = saved; });
  const dir = tmp(t), h = stressed();
  const r = await claim({ dir, opId: 'd1', cls: 'heavy', snapshot: h.snapshot, now: h.now });
  assert.equal(r.admit, true, `${r.reasons}`); assert.ok(r.would_hold.includes('held_load'));
  assert.equal(rows(dir)[0].enforcement, 'critical');
});

test('critical: invalid history combined with pressure 4 and a quota error still holds (never admitted as advisory)', { skip: WIN }, async (t) => {
  const dir = tmp(t), h = stressed({ pressure: 4, providers: 1 });
  for (const [i, history] of [{}, { state: 'open', clean_streak: 0, last_admit_t_ms: null, last_sample_t_ms: 9e15 }].entries()) {
    const r = await claim({ dir, opId: `iv${i}`, cls: 'heavy', snapshot: h.snapshot, now: h.now, enforcement: 'critical', history });
    assert.equal(r.admit, false, `history ${JSON.stringify(history)}: ${r.reasons}`);
    assert.ok(r.reasons.includes('invalid_args'));
  }
});

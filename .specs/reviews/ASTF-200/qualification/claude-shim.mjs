// `claude` on PATH of the qualification run. argv[2] = run dir. Logs every call. The FIRST writer call seeds the defect (fixture);
// afterwards: mode real -> the real Claude Code binary with the exact argv and stdin; mode dry -> scripted answers (no model).
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const [W, ...args] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(join(W, 'qual.json'), 'utf8'));
const REAL = `${process.env.HOME}/.local/bin/claude`;
if (args[0] === 'auth') {
  if (cfg.mode === 'dry') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })); process.exit(0); }
  const r = spawnSync(REAL, args, { stdio: 'inherit' }); process.exit(r.status ?? 1);
}
const prompt = readFileSync(0, 'utf8');
const dir = join(W, 'calls'); mkdirSync(dir, { recursive: true });
const n = String(readdirSync(dir).filter((f) => f.endsWith('.prompt')).length + 1).padStart(2, '0');
const leg = /leg (\w+)/.exec(prompt)?.[1] ?? (/^NODE=a\s*$/.test(prompt) ? 'seed' : /planning|challenge/i.test(prompt.slice(0, 200)) ? 'challenge' : 'writer');
const base = join(dir, `${n}-${leg}`);
writeFileSync(`${base}.prompt`, prompt);
const log = (kind) => appendFileSync(join(W, 'calls.jsonl'), JSON.stringify({ n, leg, kind, args, cwd: process.cwd(), api_key_in_env: Boolean(process.env.ANTHROPIC_API_KEY) }) + '\n');
const emit = (result) => { const out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }); writeFileSync(`${base}.out`, out); process.stdout.write(out); };
const BUGGY = 'export const total = (items) => items.reduce((sum, item) => sum + item.price, 0);\n';
if (!existsSync(join(W, 'seeded'))) { writeFileSync(join(W, 'seeded'), '1'); mkdirSync('src', { recursive: true }); writeFileSync('src/total.mjs', BUGGY); log('FAKE-seed'); emit('OK'); process.exit(0); }
// ASTF-200: nothing is scripted in real mode after the seed, and nothing is added to the carrier's argv
if (cfg.mode === 'dry') {
  log('FAKE-scripted');
  const cand = /candidate ([0-9a-f]{64})/.exec(prompt)?.[1];
  if (leg === 'ci_diagnosis') emit(JSON.stringify({ class: 'implementation', cause: 'total ignores quantity', evidence: ['log'], paths: ['src/total.mjs'], brief: 'multiply by quantity', distinct: true }));
  else if (leg === 'writer') { writeFileSync('src/total.mjs', 'export const total = (items) => items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n'); emit('OK'); }
  else if (leg === 'primary') {
    const subjects = JSON.parse(/security_rows subjects: (\[.*?\])\n/.exec(prompt)?.[1] ?? '[]');
    const adv = JSON.parse(/one \{ "subject"[^\n]*? per subject (\[.*?\])/.exec(prompt)?.[1] ?? '[]');
    const devs = JSON.parse(/Recorded technical deviations [^\n]*?: (\[.*\])\n/.exec(prompt)?.[1] ?? '[]');
    emit(JSON.stringify({ reviewer_identity: 'x', candidate_id: cand, reviewed_paths: ['src/total.mjs'], reasoned_exclusions: [], coverage_partitions: [{ identity: 'x', owned: ['src/'], outcome: 'PASS' }],
      acceptance_criteria: [{ criterion: 'AC1', outcome: 'PASS', evidence: 'src/total.mjs' }], rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/total.mjs:1' }], parity_outcome: 'NOT_TRIGGERED',
      attack_review_outcome: 'NOT_TRIGGERED', security_outcome: 'PASS', findings: [], overflow: false, outcome: 'PASS', ...(devs.length ? { deviation_rows: devs.map((d) => ({ id: d.id ?? d, outcome: 'PASS', evidence: 'ok' })) } : {}), ...(adv.length ? { adversarial_rows: adv.map((subject) => ({ subject, outcome: 'PASS', evidence: 'src/total.mjs:1' })) } : {}), ...(subjects.length ? { security_rows: subjects.map((s) => ({ subject: s, outcome: 'PASS', evidence: 'ok' })) } : {}) }));
  } else if (leg === 'second') emit(JSON.stringify({ route: 'claude', reviewer_identity: 'y', candidate_id: cand, findings: [], overflow: false, outcome: 'PASS' }));
  else emit('{}');
  process.exit(0);
}
// REAL model. A hard cap on calls so a review leg that cannot answer the gate never loops.
if (Number(n) > cfg.maxCalls) { log('CAPPED'); process.stderr.write('qual: model call cap reached'); process.exit(3); }
log('REAL');
const r = spawnSync(REAL, args, { input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600000, killSignal: 'SIGKILL' });
writeFileSync(`${base}.out`, r.stdout ?? ''); writeFileSync(`${base}.err`, r.stderr ?? '');
process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 1);

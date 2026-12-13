import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// STAB-410 PR-1 wording pins (F-1, F-2/F-13, F-3, F-4, F-10, F-11, F-14 and the admission anti-loop sentence).
// One pin per decision; each pinned sentence is exact (whitespace-flattened), so a reword fails here.
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const flat = (s) => s.replace(/\s+/g, ' ');
const doc = (name) => flat(read(`../references/${name}`));
const skill = flat(read('../SKILL.md'));
const RED_RULE = 'The RED record is the `gate red` evidence; no hand-written RUN-STATE RED line exists. A refused `gate red` (unsupported runner output) is resolved through the project\'s native runner and format and re-run; if no safe native verification exists, only that node and its dependents stay blocked with the named blocker.';

test('F-1: direct Vitest applies only with a vitest config; the Angular unit-test builder gets an sh -c wrapper recipe', () => {
  const t = doc('execution-harness.md');
  assert.ok(t.includes('"Direct Vitest" applies only when a vitest config exists for the project.'));
  assert.ok(t.includes('`@angular/build:unit-test`'));
  assert.ok(t.includes('its RED runner is an `sh -c` wrapper with `format: vitest-json`'));
  assert.ok(t.includes('--skip-nx-cache --include=<workspace-relative spec> --reporters=json --outputFile="$f"'));
  assert.ok(t.includes('cat "$f"; rm -f "$f"; exit $rc'));
});

test('F-2/F-13 positive: PLAN uses the selected relay model and native_session is unsupported for PLAN', () => {
  const t = doc('cross-model.md');
  assert.ok(t.includes('Pass the selected model through the relay with `--model`.'));
  assert.ok(t.includes('A different eligible model from the same provider requires no owner acknowledgement.'));
  assert.ok(t.includes('The `native_session` carrier kind is unsupported for PLAN'));
});

test('F-2/F-13: one supported PLAN debate route (the read-only relay); native_session is unsupported for PLAN', () => {
  const t = doc('cross-model.md');
  assert.ok(t.includes('The one supported PLAN debate route is the read-only relay (`codex_relay` or `claude_relay`, selected by route).'));
  assert.ok(t.includes("The relay's own out-dir under the host session scratchpad is the one write besides the plan file and the staged per-ticket drafts (also under the host session scratchpad, never in the repository); the orchestrator writes nothing else (no host-side scratch file)."));
  assert.ok(t.includes("a permission prompt is the owner's approval, a refusal is reported with its class and the degradation policy below applies, and the relay's out-dir writes are disclosed next to the approval request."));
  assert.ok(t.includes('The `native_session` carrier kind is unsupported for PLAN on a host without a defined evidence writer (the verifier code stays; nothing is deleted).'));
  assert.ok(!t.includes('(a subagent runs inside Plan Mode)'), 'the Fable substitute no longer runs as a Plan Mode subagent');
  assert.ok(doc('plan.md').includes("The PLAN debate runs only through the read-only relay ([cross-model.md](cross-model.md)); the relay's own out-dir and the staged per-ticket drafts, both under the host session scratchpad, are the only writes besides the plan file."));
});

test('F-3: the plan template states a Recording paths line outside the contract block', () => {
  const t = doc('plan.md');
  assert.ok(t.includes('**Recording paths:** `.specs/plans/<TICKET>.md` (this plan) and the predeclared ticket-keyed `session-log.md` entry.'));
  assert.ok(t.includes('they are not contract paths and are never added to the block above. State this line next to the scope when presenting it to the owner.'));
  const raw = read('../references/plan.md');
  const open = raw.indexOf('```scope-contract\n{"v":1,"mode":"engine"');
  const close = raw.indexOf('```', open + 10);
  assert.ok(open > 0 && close > open);
  assert.ok(!raw.slice(open, close).includes('session-log.md'), 'session-log.md is not inside the scope-contract template block');
});

test('F-4: the template header value is fixed and no instruction flips it', () => {
  const raw = read('../references/plan.md');
  assert.ok(raw.includes('approval_status: recorded in START'));
  assert.ok(flat(raw).includes('the START event is the approval record; never edit this header after approval'));
  assert.ok(!/flips/.test(raw), 'plan.md has no "flips" instruction');
  assert.ok(!raw.includes('approval_status: pending|approved'));
});

test('F-10: a gate script that diffs merge-base...HEAD misses uncommitted work (prove.md and ship.md)', () => {
  assert.ok(doc('prove.md').includes('A repository gate script that diffs `merge-base...HEAD` (for example a `local-gates.sh`) misses uncommitted work: run the underlying commands on the working tree instead. A rehearsal with `--allow-dirty` is never evidence.'));
  assert.ok(doc('ship.md').includes('(a gate script that diffs `merge-base...HEAD` misses uncommitted work)'));
});

test('F-11: the same RED rule appears in SKILL.md, review.md and ship.md', () => {
  assert.ok(skill.includes(RED_RULE), 'SKILL.md');
  assert.ok(doc('review.md').includes(RED_RULE), 'review.md');
  assert.ok(doc('ship.md').includes(RED_RULE), 'ship.md');
});

test('F-14: the turn may end while waiting on a host-tracked background command, as CONTINUE under that condition', () => {
  assert.ok(skill.includes('The turn may also end while waiting on a background command the host tracks and will resume on exit, provided the next action is recorded; that is the CONTINUE row under that condition, not a new state.'));
});

test('ASTF-129: the host-admission anti-loop rule is gone with host admission; the card states there is none', () => {
  const t = doc('execution-harness.md');
  assert.ok(!t.includes('Anti-loop rule: re-sample only while the set of hold reasons changes'), 'no re-sampling rule: nothing samples the host');
  assert.ok(!t.includes('host_hold_stable'));
  assert.ok(t.includes('## No host admission (ASTF-129)'));
  assert.ok(t.includes('Nothing samples the host before work starts'));
});

test('STAB-410 F-8: debate cost and timing are not narrated in the digest-bound section 7', () => {
  const cm = doc('cross-model.md');
  assert.ok(!cm.includes('is shown in section 7 as information'), 'F-8: cost is not narrated in the digest-bound section 7');
  assert.ok(cm.includes('and timing are recorded only in the plan-resident attestation (`metrics`), outside the digest'));
});

test('STAB-410 F-8 (review round 1): the plan template keeps timing, cost and session ids out of the digest-bound narrative', () => {
  const p = doc('plan.md');
  assert.ok(!p.includes('**Timing and cost:**'), 'no section-7 timing and cost line');
  assert.ok(!p.includes('last version actually checked by counterpart'));
  assert.ok(!p.includes('carrier: {agent, kind, degraded}, rounds, calls, minutes}'), 'no counts in the plan_debate header');
  assert.ok(p.includes('live ONLY in the plan-resident attestation (`rounds`, `metrics`; RUN-STATE body, outside the digest)'));
  assert.ok(p.includes('live only in the plan-resident attestation `metrics` (RUN-STATE body, outside the digest)'));
  assert.ok(p.includes('Preflight also refuses `dag_read_write_dependency`'), 'F-9 refusal documented where preflight is described');
  assert.ok(p.includes('a literal bracket segment such as `app/[id]/page.tsx` reads as a glob'), 'the fail-closed over-refusal and its resolution');
  const sk = flat(read('../SKILL.md'));
  assert.ok(sk.includes('a non-conforming answer is recorded as a `rejected` round with its evidence kept'));
  assert.ok(sk.includes('(`dag_read_write_dependency`,'));
  assert.ok(!sk.includes('a non-conforming answer fails the round'));
});

test('F-4 resume: understand.md routes on the START event, not on the approval_status header', () => {
  const t = doc('understand.md');
  assert.ok(t.includes("read the START event in the plan's RUN-STATE (present and digest-valid = approved; absent = pending approval)"));
  assert.ok(!t.includes('`approval_status` literally'));
});

test('F-4 resume: a START with a digest mismatch cannot authorize execution', () => {
  assert.ok(doc('understand.md').includes('verify with `brief.mjs start-check`, never execute on a digest mismatch'));
});

const EXCLUSION = "The Codex plugin's Companion path (`codex-rescue` forwarder, `codex-companion task`) is not a REVIEW carrier.";

test('REVIEW carrier: approved carriers, exclusion, no shared broker, PID-set check and measured limits', () => {
  const t = doc('codex-cli.md');
  // ASTF-204: `codex review` takes none of a reviewer's limits, so it is not one
  assert.ok(t.replaceAll('\n', ' ').includes('Approved REVIEW carriers are the read-only relay and `codex exec -s read-only`, both through `counterpart.mjs`.'));
  assert.ok(t.includes('Do not use `codex review`'));
  assert.ok(t.includes(EXCLUSION));
  assert.ok(t.includes('Never shut down a broker another job may use; the approved carriers have no shared broker, so there is no start-versus-shutdown race and no timer or periodic cleanup.'));
  assert.ok(t.includes('a PID started during the run and alive after is a leak.'));
  assert.ok(t.includes('its default-path executions were observed to leave'));
  assert.ok(t.includes('relay success: 3 sequential, 3 concurrent and 2 real reviews, no process started during the run remained in the PID-set-checked runs;'));
  assert.ok(t.includes('SIGKILL (no `result.json`): one trial each, no process started during the run alive 12 s later;'));
  assert.ok(t.includes("bare `exec`/`review` and the supervisor's carrier-launched legs not live-tested, relying on the cancellation route this section already requires."));
  assert.ok(!t.includes('Approved REVIEW carriers are the read-only relay, `carrier.mjs`'));
});

test('REVIEW carrier: the cross-model.md Codex bullet carries the pointer sentence', () => {
  assert.ok(doc('cross-model.md').includes("Follow [codex-cli.md](codex-cli.md), which also names the approved REVIEW carriers (the Codex plugin's own forwarder is not one)."));
});

test('REVIEW carrier allowlist: only the one exclusion sentence may name the Codex forwarder or Companion path', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = `${d}${e.name}`;
      if (e.isDirectory()) walk(`${p}/`);
      else if (e.name.endsWith('.md')) files.push(p);
    }
  };
  walk(`${root}skills/`);
  walk(`${root}docs/`);
  for (const f of ['AGENTS.md', 'README.md']) files.push(`${root}${f}`);
  const MENTION = /codex-rescue|codex:rescue|codex-companion|Companion path|Codex Companion/;
  let allowed = 0;
  for (const f of files) {
    const text = flat(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'));
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (!MENTION.test(sentence)) continue;
      if (f.endsWith('/references/codex-cli.md') && sentence === EXCLUSION) allowed += 1;
      else assert.fail(`${f}: ${sentence}`);
    }
  }
  assert.equal(allowed, 1);
});

// ASTF-132 (B09): green CI is never the tracker close condition. One owner of the rule (ship.md "Complete the tracker
// item"); every other site points at it. Wording pin now; the behavioural test follows B32 (ASTF-155), because no code
// writes to a tracker today (publish-ops.mjs: "never merges, deploys or touches a tracker").
test('ASTF-132: the tracker closes only after merge and any required deployment; green manual PR stays awaiting owner', () => {
  const ship = doc('ship.md');
  assert.ok(ship.includes('Green CI on an open PR is not completion.'));
  assert.ok(ship.includes('A tracker item reaches its completed-category state exactly once, and only after every applicable delivery obligation is met: the PR is merged and, where a deployment is required, the deployment is verified.'));
  assert.ok(ship.includes('| Owner Merge | open, CI green | any | move to the workflow\'s review or awaiting-merge state when one exists, otherwise add a comment; never the completed state | `PR open, CI green, awaiting owner merge` (`awaiting_owner_merge`) |'));
  assert.ok(ship.includes('| Automatic Merge | merged | none | the one completion transition | `PR merged, tracker closed` |'));
  assert.ok(ship.includes('| Automatic Merge | merged | required, `pending`, `failed`, `needs_owner` or `unknown` | none; a comment names the open deployment obligation | `PR merged, deployment obligation open, tracker open` |'));
  assert.ok(ship.includes('| Automatic Merge | merged | required, `verified` | the one completion transition | `PR merged, deployment verified, tracker closed` |'));
  assert.ok(ship.includes('| either | not merged (CI red, merge prevented or parked) | any | none | the reason |'));
  assert.ok(ship.includes('Before any transition, read the item\'s current status: an item already in its completed-category state is never transitioned again.'));
  assert.ok(ship.replace(/\s+/g, ' ').includes('Its own PR links the ticket with a non-closing reference only'));
  assert.ok(ship.includes('Each ticket has exactly one closer.'));
  // ASTF-158 ended the temporary owner-managed closure: the supervisor observes the deployment and records it
  assert.ok(!ship.includes('Temporary limitation'), 'the temporary limitation is gone');
  assert.ok(!ship.includes('ASTF-158'), 'no wording waits for ASTF-158 any more');
  assert.ok(ship.includes('an environment without one is never triggered.'));
  assert.ok(ship.includes('**Deployment (BRD 15.7, 16.2, 16.4-16.6).**'));
  assert.ok(ship.includes('A command\'s exit status alone never verifies, and where the project keeps deployment records'));
  assert.ok(ship.includes('a green workflow exit never overrides a failed,'));
  assert.ok(ship.includes('**The run follows the delivery.**') && ship.includes('**Required environments (BRD 16.2, 16.4).**'));
    assert.ok(ship.includes('a durable, idempotent acknowledgement: the item\'s status is read before any transition); in every other case (Owner Merge, an `unknown` coupling)'));
  assert.ok(ship.includes('The not-merged row is never COMPLETE'));
  assert.ok(ship.includes('read the item first and report the state found'));
  assert.ok(skill.includes('close the ticket only after its PR is merged and any required deployment is verified, never on green CI alone.'));
  assert.ok(skill.includes('| **COMPLETE** | PR and CI succeeded and the tracker action the delivery obligations permit was applied ([references/ship.md](references/ship.md) "Complete the tracker item") | yes |'));
  assert.ok(skill.includes('When CI is green, apply the tracker action the delivery obligations permit ([references/ship.md](references/ship.md) "Complete the tracker item") and report the PR. Under Owner Merge that action is awaiting owner merge, never Done before the merge.'));
  assert.ok(doc('understand.md').includes('The completion transition runs only when [ship.md](ship.md) "Complete the tracker item" permits it; green CI alone never does.'));
});

test('ASTF-132: no instruction anywhere closes the tracker on green CI', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'vendor') continue;
      const p = `${d}${e.name}`;
      if (e.isDirectory()) walk(`${p}/`);
      else if (e.name.endsWith('.md')) files.push(p);
    }
  };
  walk(`${root}skills/`);
  walk(`${root}docs/`);
  for (const f of ['AGENTS.md', 'README.md', 'KNOWN-ISSUES.md']) files.push(`${root}${f}`);
  const OLD = [/When CI is green, transition/i, /Transition only after CI is green/i, /close the ticket after CI passes/i,
    /after CI is green, transition/i, /closes the tracker item after the PR's CI passes/i, /before the tracker item is (closed|completed)/i,
    /green CI and completed tracker item/i, /closes every ticket in the stack/i, /closing reference so the PR links and closes/i,
    /PR CI must pass,<br\/>then tracker close/i, /PR CI must pass before<br\/>tracker close/i, /PR, CI and tracker completion succeeded/i, /\| Transition to Done \|/];
  assert.ok(files.length > 20, 'the walk read the docs tree');
  for (const f of files) {
    const text = flat(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'));
    for (const re of OLD) assert.ok(!re.test(text), `${f}: still matches ${re}`);
  }
});

test('ASTF-154: one Automatic/Manual delivery choice, asked once and recorded; native policy governs; coupled deployments are obligations', () => {
  const ship = doc('ship.md'), plan = doc('plan.md');
  assert.ok(skill.includes('Use the explicit base and delivery mode for this ticket or batch when already supplied.'));
  assert.match(skill, /If the owner has not supplied a delivery mode,[^)]*\), ask ONCE for the delivery choice/);
  assert.ok(skill.includes('ask ONCE for the delivery choice: Manual (Owner Merge, the default: prepare and validate the PR, then wait for the owner\'s "merge"; it never merges or deploys) or Automatic (Automatic Merge). There is no per-class scope: the repository\'s native policy (branch protection, required checks, deployment environments) governs. The choice is recorded and holds for the whole run; on resume read the recorded choice and never ask again.'));
  assert.ok(skill.includes('Automatic is never inferred, never extends a credential and never overrides branch protection.'));
  assert.ok(plan.includes('the delivery choice (`owner` for Manual or `automatic` for Automatic, asked once, with no per-class scope)'));
  assert.ok(ship.includes('or when the merge record lists a deployment obligation that native policy attaches to the merge (`deploy_obligations`; `unknown` counts as required).'));
});

test('ASTF-154: no per-class merge scope or "deploy is a separate decision" wording survives anywhere', () => {
  // the same tree the ASTF-132 negative pin walks: skills/ and docs/ markdown (vendor skipped) and the root guidance files
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'vendor') continue;
      const p = `${d}${e.name}`;
      if (e.isDirectory()) walk(`${p}/`);
      else if (e.name.endsWith('.md')) files.push(p);
    }
  };
  walk(`${root}skills/`);
  walk(`${root}docs/`);
  for (const f of ['AGENTS.md', 'README.md', 'KNOWN-ISSUES.md']) files.push(`${root}${f}`);
  assert.ok(files.length > 20, `walked ${files.length} files`);
  const banned = [/yes or no for each sensitive class/i, /`all` alone never covers/i, /outside the (stated )?scope is (parked|`needs-owner-authority`)/i, /Deploy is always a separate decision/i,
    /Deploy is never implied/i, /merge never authorizes deployment/i, /merge_scope\.deploy_environments/, /`STANDARD-only`/];
  const hits = [];
  for (const f of files) { const t = flat(readFileSync(f, 'utf8')); for (const re of banned) if (re.test(t)) hits.push(`${f.slice(root.length)}: ${re}`); }
  assert.deepEqual(hits, []);
});

test('ASTF-155/152: SHIP publishes through the one supervisor path, once, with the evidence body; a single task is a batch of one with no separate publication path', () => {
  const ship = doc('ship.md');
  const flatShip = flat(ship);
  assert.ok(flat(skill).includes('Publication is the supervisor\'s, for one task and for N alike'), 'SKILL.md: the supervisor publishes, never the model');
  assert.ok(flat(skill).includes('node <skill-dir>/scripts/supervisor.mjs run --wave <manifest>'), 'SKILL.md: the one execution entry');
  assert.ok(flatShip.includes('On GitHub the supervisor publishes every task, a batch of one or of N, through the Factory\'s one publication path'));
  assert.ok(flatShip.includes('there is no separate single-ticket publication command'));
  assert.ok(flatShip.includes('The PR body is built from the approved plan and the engine\'s records: objective, changes, verification, review, security and limitations; a missing record is printed as not recorded, and closing keywords are defused, so the PR never closes a ticket.'));
  assert.ok(flatShip.includes('each task has its own PR'));
  assert.ok(!/then create one commit and push once/.test(skill), 'the retired hand-push wording is gone');
  // the retired parallel path: its journal, op directory, owner claim and CLI entry exist nowhere in code or guidance
  const code = (f) => read(f);
  for (const [f, re] of [['supervisor.mjs', /publishTicket|publish\.\$\{|publicationOwner|supervisor\.mjs publish/], ['publish-ops.mjs', /claimPublication|publicationOwner|publication\.owner/]])
    assert.ok(!re.test(code(f)), `${f} still carries the retired single-ticket publication path`);
  for (const f of ['SKILL.md', 'references/ship.md']) assert.ok(!/supervisor\.mjs publish\b/.test(read('../' + f)), `${f} still names the retired publish command`);
});

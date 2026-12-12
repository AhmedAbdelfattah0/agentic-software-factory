// Change A (2026-11-24): plan approval is interface-neutral. Pins: the qualified-surface rule is present in the three
// docs and the printed constants, and the terminal-only wording is gone from the whole skill tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import * as S from './check-pr-scope.mjs';

const SKILL = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(SKILL, p), 'utf8');
const flat = (p) => read(p).replace(/\s+/g, ' ');
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? (n === 'node_modules' ? [] : walk(p)) : [p]; });
const REPO = join(SKILL, '..', '..');
// needles built by concatenation so this file never matches itself
const OLD = [['trusted', ' terminal'], ['trusted', '-terminal'], ['terminal', ' only'], ['terminal', '-only'], ['terminal', ' approval policy']].map((a) => a.join(''));

test('the old terminal-only approval phrases appear nowhere in the skill tree or AGENTS.md', () => {
  const files = [...walk(SKILL), join(REPO, 'AGENTS.md')].filter((p) => /\.(md|mjs|json|yml|yaml|txt)$/.test(p) && !p.endsWith('approval-surface-wording.test.mjs'));
  assert.ok(files.length > 30);
  for (const f of files) {
    const t = readFileSync(f, 'utf8').replace(/\s+/g, ' ').toLowerCase();
    for (const n of OLD) assert.ok(!t.includes(n), `${f} still says "${n}"`);
  }
});

test('the printed constants state the qualified-surface rule and name exactly the three surfaces', () => {
  for (const c of [S.APPROVAL_CAVEAT, S.NOT_VERIFIED_REPORT]) assert.match(c, /qualified approval surface/);
  assert.equal(S.APPROVAL_CAVEAT, 'The scope record classifies paths against the approved plan only: it does not prove what the owner saw and does not authorize execution. Native ExitPlanMode approval remains mandatory, and it is valid only when given on a qualified approval surface: one that shows the complete, untruncated plan and does not let raw HTML hide or run content (Claude Code terminal, Claude Desktop, Plannotator\'s Approve action). Browser, GitHub and editor previews are never valid approval surfaces.');
  assert.equal(S.NOT_VERIFIED_REPORT, 'scope approval NOT verified: the approval was not a native ExitPlanMode approval on a qualified approval surface; do not build');
});

const RULE = 'Scope approval is valid only from a native ExitPlanMode approval given on a qualified approval surface: a surface that shows the complete, untruncated plan and does not let raw HTML or Markdown extensions hide or run content.';
test('plan.md, review.md and ship.md carry the qualified-surface rule, the report and the never-approval list', () => {
  const plan = flat('references/plan.md'), review = flat('references/review.md'), ship = flat('references/ship.md');
  assert.ok(plan.includes(RULE));
  assert.ok(plan.includes('Qualified surfaces: the Claude Code terminal, Claude Desktop, and Plannotator\'s Approve action'));
  assert.ok(plan.includes('Plannotator is a view and approve layer over the same native ExitPlanMode result: its Deny returns feedback and a revised plan needs a fresh approval.'));
  assert.ok(plan.includes('Merely viewing or rendering a plan is never approval'));
  assert.ok(plan.includes('chat text and AskUserQuestion are never approval'));
  assert.ok(plan.includes('Editing the plan after START voids it through the START digest binding (`approval_mismatch`).'));
  for (const [n, t] of [['review', review], ['ship', ship]]) {
    assert.ok(t.includes('qualified approval surface'), n);
    assert.ok(t.includes('native ExitPlanMode approval'), n);
  }
  for (const [n, t] of [['plan', plan], ['review', review], ['ship', ship]]) assert.ok(t.includes(S.NOT_VERIFIED_REPORT), `${n} carries the fail-closed report`);
});

test('placement: the machine content is part of the approved plan text, in its technical Appendix, never restated or quoted a second time', () => {
  const plan = flat('references/plan.md'), skill = flat('SKILL.md');
  assert.ok(plan.includes('The bytes the owner approves are the plan text: the technical Appendix, with the `scope-contract` block and the `debate-dispositions-v1:` line, is part of the plan itself, not only of chat, so a surface that shows only the plan shows them, and the START digest binds all of it.'));
  assert.ok(skill.includes('The `debate-dispositions-v1:` line must also be in the plan text itself, so a surface that shows only the plan shows it.'));
  const raw = read('references/plan.md');
  const template = raw.slice(raw.indexOf('# Plan — <TICKET>'), raw.indexOf('<!-- RUN-STATE:BEGIN -->'));
  const appendixAt = template.indexOf('\n## Appendix');
  assert.ok(appendixAt > 0, 'the template has the Appendix heading');
  for (const needle of ['```scope-contract', 'debate-dispositions-v1:', 'security-pairs sha256:', '<!-- security-plan:']) {
    const at = template.indexOf(needle);
    assert.ok(at > appendixAt, `${needle} is placed after the Appendix heading (index ${at} vs ${appendixAt})`);
  }
  assert.ok(!/sha256:|scope-contract/.test(template.slice(template.indexOf('## 1. What'), appendixAt)), 'sections 1 to 6 hold no hash and no machine block');
});

test('approval_surface is documented as optional, recorded only, never evidence, with its exact values and compatibility rule', () => {
  const plan = flat('references/plan.md');
  assert.ok(plan.includes('`approval_surface` (OPTIONAL audit field, one of `terminal`, `desktop`, `plannotator`: where the owner gave the decision); it is recorded only and is never evidence of approval. Absent is always accepted;'));
  assert.ok(plan.includes('Known accepted residual: an agent-written START, an auto-approving hook, or a local request to an approval UI endpoint'));
  assert.ok(flat('references/ship.md').includes('OPTIONAL audit field') && flat('SKILL.md').includes('is an OPTIONAL audit field'));
});

test('ASTF-216/217: planning proceeds read-only without a client switch, implementation still needs the qualified handoff', () => {
  const skill = flat('SKILL.md'), plan = flat('references/plan.md');
  const codex = plan.slice(plan.indexOf('### Codex'), plan.indexOf('### Claude'));
  assert.match(codex, /Default mode.*continue read-only research.*required debate/);
  assert.match(codex, /qualified native approval/);
  assert.match(plan, /Integration Contract and dispatch two read-only checks concurrently under the active host restrictions/);
  assert.ok(codex.includes('begin BUILD only after the host leaves Plan Mode'));
  assert.doesNotMatch(skill + plan, /stop before PLAN research|must request the client's `\/plan`|unless the owner approved an exception/);
});

test('ASTF-216/217: the Factory owns technical corrections and never offers a mandatory waiver', () => {
  const skill = flat('SKILL.md'), review = flat('references/review.md');
  assert.match(skill.slice(skill.indexOf('## Rules and deviations'), skill.indexOf('## Bounded repair')), /code-quality.*Deviation Protocol.*Factory.*mandatory checks/);
  assert.match(skill, /\*\*\[NN\]\*\* \| none/);
  assert.match(review, /repair the violation.*block only that ticket/);
  assert.doesNotMatch(skill + review, /user waiver|\[NN\].{0,3}waiver|\| `human waiver` \||Changed scope, Design Contract or approved plan: return to human approval/);
});

test('ASTF-216: a risk raise after START keeps authorization and adds the missing challenge and reviews', () => {
  const review = flat('references/review.md');
  const risk = review.slice(review.indexOf('## Risk-proportional review'), review.indexOf('## The mandatory second opinion'));
  const challenge = review.slice(review.indexOf('**A planning challenge owed after START'), review.indexOf('**A rejection is re-assessed'));
  assert.match(risk, /planning_debate_missing.*post-START challenge.*fresh two-reviewer review/);
  assert.match(challenge, /START and the plan stay as approved.*run-engine\.mjs challenge.*planning_challenge_unresolved/);
  assert.doesNotMatch(risk + challenge, /re-planned with the debate|re-approved with a new START|the owner is asked only when|third correction/);
});

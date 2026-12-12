// External native-session answers. The host transcribes the actual messages.
// Only the Factory determines whether the debate qualifies for presentation.
import { RELAY } from '../../skills/ship-ticket/scripts/plan-relay.test-helper.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as brief from '../../skills/ship-ticket/scripts/brief.mjs';

const identity = (r) => r.provider + ':' + r.model;
const debate_id = 'debate-T-1-20261212T1000Z';
const missing = 'Verify unchanged inputs in the original checkout.';
const read = (p) => readFileSync(p, 'utf8');

export const routes = [
  { role: 'planner', provider: 'codex', model: 'planner' },
  { role: 'plan_challenger', provider: 'codex', model: 'planner' },
  { role: 'plan_challenger', provider: 'claude', model: 'unavailable' },
  { role: 'plan_challenger', provider: 'claude', model: 'independent' },
];
export function challenge({ root, repo, planFile }, requirement, manifestPath) {
  const bundleDir = join(root, 'debate');
  mkdirSync(bundleDir);
  const relay = join(root, 'relay.mjs'),
    log = join(root, 'relay.log');

  const stub = join(root, 'probe-cli');
  writeFileSync(stub, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake 1"; else echo '{"authMethod":"claude.ai"}'; fi\n`, {
    mode: 0o755,
  });
  const route = (role, host, down) => {
    const r = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../skills/ship-ticket/scripts/brief.mjs', import.meta.url)),
        'plan-route',
        '--manifest',
        manifestPath,
        '--role',
        role,
        '--host',
        host,
        '--repo',
        repo,
        '--out-dir',
        join(root, 'probe-' + role),
        '--claude-relay',
        relay,
        '--codex-relay',
        relay,
        '--claude-cli',
        stub,
        '--codex-cli',
        stub,
      ],
      { env: { ...process.env, RELAY_LOG: log, RELAY_DOWN: down }, encoding: 'utf8' },
    );
    assert.ok(r.stdout, r.stderr);
    return JSON.parse(r.stdout);
  };
  // Missing external tool, followed by restoration without editing the plan.
  assert.equal(route('planner', 'codex:host', '').ok, false);
  writeFileSync(relay, RELAY);
  const planner = route('planner', 'codex:host', '');
  assert.ok(planner.ok);
  const challenger = route('plan_challenger', identity(planner.route), 'unavailable');
  assert.ok(challenger.ok);
  assert.notEqual(identity(planner.route), identity(challenger.route));
  assert.equal(challenger.route.model, 'independent');
  assert.ok(read(log).split('\n').includes('unavailable'));
  const original = read(planFile);
  assert.equal(brief.debateCheck(original, { bundleDir, repo }).presentable, false);
  const dispositions = brief.serializeDispositions({
    v: 1,
    debate_id,
    outcome: 'CONVERGED',
    carrier_degraded: false,
    degradation_ack: null,
    exception: null,
    dispositions: [],
  });
  let body = 'debate_policy: 2\n' + original;
  // The controlled challenger receives the actual draft and request binding.
  const responder = `
    const {target,body,request}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    if(target!=='claude:independent'||!body.includes(${JSON.stringify(requirement)})) process.exit(1);
    const note=${JSON.stringify(missing)};
    const corrected=body.includes(note);
    process.stdout.write(JSON.stringify({v:1,...request,verdict:corrected?'AGREE':'CHANGES_REQUESTED',
      findings:[corrected?{id:'P1',status:'confirmed'}:{id:'P1',status:'new',severity:'major',note}]}));
  `;
  let finding, confirmation;
  const rounds = [];
  for (const version of ['v1', 'v2']) {
    const n = rounds.length + 1;
    const request = { request_id: 'challenge-' + n, plan_version: version, plan_digest: brief.planDigest(body) };
    const started_at = new Date().toISOString();
    const reply = spawnSync(process.execPath, ['-e', responder], {
      cwd: bundleDir,
      input: JSON.stringify({ target: identity(challenger.route), body, request }),
      encoding: 'utf8',
      env: {},
    });
    assert.equal(reply.status, 0, reply.stderr);
    const answer = reply.stdout;
    const ended_at = new Date().toISOString();
    assert.equal(brief.parseResponse(answer.slice(0, -1), request).ok, false);
    if (n === 2) assert.equal(brief.parseResponse(read(join(bundleDir, '1.json')), request).ok, false);
    const parsed = brief.parseResponse(answer, request);
    assert.ok(parsed.ok, parsed.why);
    if (n === 1) {
      assert.equal(parsed.obj.verdict, 'CHANGES_REQUESTED');
      finding = parsed.obj.findings[0];
      assert.equal(finding.note, missing);
      body = body
        .replace(requirement, requirement + ' ' + finding.note)
        .replace('<!-- RUN-STATE:BEGIN -->', '## 7. Cross-model planning debate\n' + dispositions + '\n<!-- RUN-STATE:BEGIN -->');
    } else {
      confirmation = parsed.obj.findings.find((f) => f.id === finding.id);
      assert.equal(confirmation?.status, 'confirmed');
      assert.equal(parsed.obj.verdict, 'AGREE');
    }
    const message = n + '.json';
    writeFileSync(join(bundleDir, message), answer);
    rounds.push({
      n,
      ...request,
      started_at,
      ended_at,
      session_id: 'offline-challenge',
      read_only: true,
      files: { message },
      sha256: { message: 'sha256:' + createHash('sha256').update(answer).digest('hex') },
      status: 'completed',
      exit_code: reply.status,
      verdict: parsed.obj.verdict,
    });
  }
  const { started_at } = rounds[0];
  const { ended_at, request_id, plan_version, plan_digest, verdict } = rounds[1];
  const line = brief.serializeAttestation({
    v: 1,
    debate_id,
    ticket: 'T-1',
    policy: 2,
    plan_version,
    plan_digest,
    outcome: 'CONVERGED',
    host: { agent: planner.route.provider, identity: identity(planner.route) },
    carrier: { agent: challenger.route.provider, identity: identity(challenger.route), kind: 'native_session', degraded: false },
    rounds,
    metrics: {
      started_at,
      ended_at,
      rounds: rounds.length,
      calls: rounds.length,
      minutes: (Date.parse(ended_at) - Date.parse(started_at)) / 60000,
      tokens: 0,
    },
    contract_recheck: 'not_applicable',
    findings: [
      {
        id: finding.id,
        severity: finding.severity,
        status: 'resolved',
        host_position: finding.note,
        counterpart_position: confirmation.status,
        closed_by: 'counterpart',
        closed_round: 2,
        evidence: '2.json',
      },
    ],
    final: { request_id, plan_version, plan_digest, verdict },
    limit: null,
    incomplete_review: false,
  });
  const frozen = body.replace('<!-- RUN-STATE:END -->', line + '\n<!-- RUN-STATE:END -->');
  const check = (text) => brief.debateCheck(text, { bundleDir, repo });
  const verified = check(frozen);
  assert.ok(verified.presentable && verified.debate_qualified, JSON.stringify(verified.errors));
  assert.equal(check(frozen.replace(missing, '')).presentable, false);
  const response = join(bundleDir, '2.json'),
    saved = read(response);
  writeFileSync(response, '{}');
  assert.equal(check(frozen).presentable, false);
  writeFileSync(response, saved);
  assert.ok(check(frozen).presentable);
  writeFileSync(planFile, frozen);
}

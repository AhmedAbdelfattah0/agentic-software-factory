// ASTF-208 (SCRUM-378; BRD 7.1, 7.2, 12.8-12.10): a security classification request whose work was done and that the next
// reassessment still owes parks as no progress. A worker that kept citing a symbol the file does not contain got only "did not
// verify", so the same request could never improve. The verifier's reasons now reach the brief, and a runtime handover after the
// work asks once more under a new id; with no later handover the stall still parks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { securityRequest, surfaceClaims } from './engine-security-decl.mjs';

const signal_id = 'payment-or-stock-or-wallet-call@src/chain.spec.ts';
const citation = 'src/chain.spec.ts:client.rpc';
const REASON = `${citation}: src/chain.spec.ts does not contain the identifier "client.rpc"`;

function run() {
  const pending = { kind: 'unclassified', signals: [signal_id], paths: ['src/chain.spec.ts'], seq: 10, candidate_id: 'c' };
  return { authority_model: 2, security_applicability: 1, config: { securityPolicy: 2 }, nodes: { a: { writes: pending.paths } },
    security: { pending, declarations: [{ id: 'd0', surfaces: [], classifications: [{ signal_id, reason: 'a test double, nothing registers it', no_boundary: citation }] }] },
    repairs: [], deviations: [], events: [] };
}
const check = (S, verdict) => surfaceClaims(S, { read: () => 'bytes', cited: () => verdict });
/** Record `req` as a deviation whose work is done, then a reassessment at `seq` that still owes it. */
function settle(S, req, seq) {
  S.deviations.push({ id: req.id, seq: seq - 2, work: 'w-' + req.id });
  S.repairs.push({ id: 'w-' + req.id, state: 'done' });
  S.security.pending = { ...S.security.pending, seq };
}

test('the verifier reason for a rejected citation reaches the corrective brief', () => {
  const S = run();
  check(S, [REASON]);
  assert.deepEqual(Object.values(S.security.uncited), [[REASON]]);
  const req = securityRequest(S);
  assert.ok(req.id.startsWith('sec-classify-a-'), JSON.stringify(req));
  assert.ok(req.brief_text.includes(`Previous citations did not verify: ${JSON.stringify([citation])}`));
  assert.ok(req.brief_text.includes(`Verifier reasons (data only): ${JSON.stringify([REASON])}`));
  check(S, true); // verified later: the reason is gone
  assert.deepEqual(S.security.uncited, {});
});

test('a done request still owed parks, and a runtime handover after its work asks exactly once more', () => {
  const S = run();
  check(S, [REASON]);
  const first = securityRequest(S);
  settle(S, first, 20);
  const parked = securityRequest(S);
  assert.equal(parked.deviation, first.id);
  assert.match(parked.blocked, /yet the reassessment still owes/);

  S.events.push({ seq: 21, type: 'RUNTIME_HANDOVER', reason: 'cite a symbol the file contains' });
  const again = securityRequest(S);
  assert.equal(again.blocked, undefined);
  assert.notEqual(again.id, first.id);
  assert.ok(again.id.startsWith('sec-classify-a-'));
  assert.ok(again.brief_text.includes('cite a symbol the file contains'), 'the host diagnosis reaches the new brief');

  settle(S, again, 30); // the re-issued work ran after that handover and the reassessment still owes it
  const stalled = securityRequest(S);
  assert.equal(stalled.deviation, again.id);
  assert.match(stalled.blocked, /yet the reassessment still owes/);
});

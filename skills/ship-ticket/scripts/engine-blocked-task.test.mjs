/**
 * ASTF-182 (B58): the Engine is mandatory, so a RED the Engine cannot establish blocks ONLY the affected task.
 *
 *   E1  an unsupported runner OUTPUT is a named judgment point (`unsupported_output`, not degraded): no RED evidence,
 *       the dependent stays blocked (red_pending), the independent node still runs, ship-ready names `red_missing`.
 *   E2  restoring the capability (a native runner whose output the engine reads) resumes the blocked task through the
 *       same `gate red`; the independent node is not run again.
 *
 * A missing mandatory checker is pinned by engine-accepted.test.mjs (`missing_local_proof`), and the removed prose by
 * review-wording.test.mjs ("no prose or gate text lets an agent continue without the Engine").
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const SPEC = 'src/api.test.mjs';
const FAILING = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('api', () => { assert.ok(false); });\n`;
const NATIVE = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC], format: 'tap' };
const UNREADABLE = { cmd: process.execPath, args: ['-e', "console.log('runner crashed before any report')"], format: 'tap' };

test('E1/E2 an unreadable runner output blocks only its task; a native runner resumes it without redoing the independent one',
  { skip: POSIX ? false : 'POSIX process groups' }, (t) => {
    const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { bad: UNREADABLE, unit: NATIVE } },
      nodes: [{ id: 'api', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'api' }] }, { id: 'impl', deps: ['api'], writes: ['src/impl.txt'] },
        { id: 'docs', writes: ['src/docs.txt'] }],
      behaviour: { api: { write: { [SPEC]: FAILING } }, impl: { write: { 'src/impl.txt': 'done' } }, docs: { write: { 'src/docs.txt': 'd' } } } });
    assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
    assert.equal(fx.cli('drive').status, 0);

    const blocked = fx.gate('red', { node: 'api', command: 'bad' });
    assert.equal(blocked.status, 2);
    assert.equal(blocked.out?.code, 'unsupported_output');
    assert.equal(blocked.out?.judgment_point, true);
    assert.equal(blocked.out?.degraded, false, 'no degraded route exists');
    assert.equal(fx.readState().gates.red.api, undefined, 'no RED evidence from unreadable output');
    assert.ok(fx.readState().events.some(e => e.type === 'RED_REFUSED' && e.node === 'api'), 'the refusal is recorded');
    assert.equal(fx.cli('drive').status, 0);
    const S1 = fx.cli('status').out;
    assert.deepEqual(fx.cli('status').out.red_pending, ['api'], 'the blocker is named');
    assert.equal(S1.nodes.docs.state, 'done', 'the independent task continues');
    assert.notEqual(S1.nodes.impl.state, 'done', 'the dependent stays blocked behind the RED barrier');
    const docsAttempts = fx.readState().attempts.filter(a => a.node === 'docs').length;

    assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
    assert.equal(fx.cli('drive').status, 0);
    const S2 = fx.cli('status').out;
    const attempts = fx.readState().attempts;
    assert.equal(S2.nodes.impl.state, 'done', 'restoring a native runner resumes the blocked task');
    assert.equal(attempts.filter(a => a.node === 'docs').length, docsAttempts, 'unrelated work is not redone');
    assert.deepEqual(fx.cli('status').out.red_pending, []);
  });

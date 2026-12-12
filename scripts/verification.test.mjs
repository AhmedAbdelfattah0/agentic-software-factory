import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { strictGitEnv } from '../skills/ship-ticket/scripts/lib/git-env.mjs';
import { tmpDir } from '../skills/ship-ticket/scripts/lib/test-tmp.test-helper.mjs';

test('PR scope distinguishes portable, native, authorization, release and unknown ranges', { skip: process.platform === 'win32' }, t => {
  const cwd = tmpDir('ci-scope-', t);
  const env = strictGitEnv({ HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  delete env.NODE_TEST_CONTEXT; // exercise the CLI as a top-level test run
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, env });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); };
  const scope = (base = 'HEAD^', event = 'pull_request') => execFileSync('bash', [join(import.meta.dirname, 'verify-scope.sh')], {
    cwd, encoding: 'utf8', env: { ...env, VERIFY_BASE: base, GITHUB_EVENT_NAME: event },
  }).trim();
  git('init', '-q');
  const file = name => join(cwd, 'skills/ship-ticket/scripts', name);
  mkdirSync(dirname(file('a')), { recursive: true });
  writeFileSync(file('portable.mjs'), 'a');
  commit();
  writeFileSync(file('portable.mjs'), 'b');
  commit();
  assert.equal(scope(), 'full=false\nnative=[]');
  assert.equal(scope('HEAD^', 'push'), 'full=true\nnative=[]');
  assert.equal(scope('HEAD^', 'workflow_dispatch'), 'full=true\nnative=["host","recovery"]');
  assert.equal(scope('HEAD~99'), scope('HEAD^', 'workflow_dispatch'));
  writeFileSync(file('تجربة.test.mjs'), 'test');
  commit();
  assert.equal(scope(), 'full=false\nchanged=true\nnative=[]');
  const stub = title => `import test from 'node:test'; test('${title}', () => {});\n`;
  writeFileSync(file('portable.test.mjs'), stub('portable regression'));
  writeFileSync(file('workspace.test.mjs'), stub('a task whose dependency is merged') + "test('native workspace check', () => {});");
  writeFileSync(file('fixture.test.mjs'), stub('a task whose dependency is merged elsewhere'));
  commit();
  writeFileSync(file('portable.mjs'), 'source edit without a test edit');
  commit();
  assert.equal(scope(), 'full=false\nchanged=true\nnative=[]');
  const run = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, 'verify-focused.mjs'), ...args], {
    cwd, encoding: 'utf8', env: { ...env, VERIFY_BASE: 'HEAD^', PARTITION_PR_TESTS: 'true' },
  });
  assert.match(run('--changed'), /portable regression/);
  const extra = run('--native', 'skills/ship-ticket/scripts/{workspace,portable,fixture}.test.mjs');
  assert.match(extra, /native workspace check/);
  assert.match(extra, /merged elsewhere/);
  assert.doesNotMatch(extra, /portable regression|dependency is merged(?! elsewhere)/);
  for (const name of ['engine-test-fixture.mjs', 'mutation.test-helper.mjs', '../../../package.json']) {
    writeFileSync(file(name), '{}');
    commit();
    assert.equal(scope(), 'full=true\nnative=[]', name);
  }
  writeFileSync(file('engine-adopt.mjs'), 'identity');
  commit();
  assert.equal(scope(), 'full=true\nnative=["recovery"]');
  for (const name of ['test-kinds.mjs', 'test-kinds-mutation.test.mjs', 'supervisor-adopt.test.mjs']) {
    writeFileSync(file(name), 'fixture');
    commit();
    assert.equal(scope(), 'full=true\nnative=[]', name);
  }
  writeFileSync(file('wave.mjs'), 'approval');
  commit();
  assert.equal(scope(), 'full=true\nnative=["io"]');
  writeFileSync(file('supervisor.mjs'), 'supervisor');
  commit();
  assert.equal(scope(), 'full=true\nnative=["io","process","recovery"]');
  writeFileSync(file('merge-ops.mjs'), 'c');
  commit();
  assert.equal(scope(), 'full=true\nnative=["recovery"]');
  renameSync(file('merge-ops.mjs'), file('workspace.mjs'));
  commit();
  assert.equal(scope(), 'full=true\nnative=["io","recovery"]');
  writeFileSync(file('launcher.mjs'), 'd');
  commit();
  assert.equal(scope(), 'full=false\nnative=["process","recovery"]');
});

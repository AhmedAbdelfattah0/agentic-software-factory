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
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, env });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); };
  const scope = (base = 'HEAD^', event = 'pull_request') => execFileSync('bash', [join(import.meta.dirname, 'verify-scope.sh')], {
    cwd, encoding: 'utf8', env: { ...env, VERIFY_BASE: base, GITHUB_EVENT_NAME: event },
  }).trim();
  git('init', '-q');
  const file = name => join(cwd, 'skills/ship-ticket/scripts', name);
  mkdirSync(dirname(file('a')), { recursive: true });
  writeFileSync(file('engine-dag.mjs'), 'a');
  commit();
  writeFileSync(file('engine-dag.mjs'), 'b');
  commit();
  assert.equal(scope(), 'full=false\nnative=[]');
  assert.equal(scope('HEAD^', 'push'), 'full=true\nnative=[]');
  assert.equal(scope('HEAD^', 'workflow_dispatch'), 'full=true\nnative=["host","recovery"]');
  assert.equal(scope('HEAD~99'), scope('HEAD^', 'workflow_dispatch'));
  writeFileSync(file('تجربة.test.mjs'), 'test');
  commit();
  assert.equal(scope(), 'full=false\nchanged=true\nnative=[]');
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

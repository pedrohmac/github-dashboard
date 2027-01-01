import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from './server.js';

test('classify', () => {
  const c = o => classify({ isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', ...o });
  assert.equal(c({}), 'ready');
  assert.equal(c({ mergeStateStatus: 'UNSTABLE' }), 'ready');
  assert.equal(c({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }), 'conflict');
  assert.equal(c({ mergeable: 'UNKNOWN' }), 'unknown');
  assert.equal(c({ mergeStateStatus: 'BLOCKED' }), 'blocked');
  assert.equal(c({ isDraft: true, mergeable: 'CONFLICTING' }), 'draft');
});

test('cleanupFor', async () => {
  const { cleanupFor, repoFromUrl } = await import('./server.js');
  assert.equal(repoFromUrl('git@github.com:acme/widgets.git'), 'acme/widgets');
  assert.equal(repoFromUrl('https://github.com/a/b'), 'a/b');
  const ws = {
    claims: [{ repo: 'O/r', issue: 125, pr: 126, lease_id: 'x' }],
    adhoc: [{ repo: 'O/r', path: '/w/9/r', lease: 'd960', branch: 'feat/x', sha: 'abc' }],
  };
  assert.deepEqual(cleanupFor({ repo: 'o/R', num: 126, head: 'z', sha: 'z' }, ws).args, ['--repo', 'o/R', 'finish', '125', '126']);
  assert.deepEqual(cleanupFor({ repo: 'O/r', num: 155, head: 'feat/x', sha: 'q' }, ws).args,
    ['--repo', 'O/r', 'finish-pr', '155', '--worktree', '/w/9/r', '--lease-id', 'd960']);
  assert.equal(cleanupFor({ repo: 'O/r', num: 155, head: 'other', sha: 'abc' }, ws).args[2], 'finish-pr'); // detached HEAD matched by sha
  assert.equal(cleanupFor({ repo: 'O/other', num: 126, head: 'feat/x', sha: 'abc' }, ws), null);
});

test('trustDir pre-accepts the trust dialog without touching other config', async () => {
  const { trustDir } = await import('./server.js');
  const { mkdtemp, readFile, writeFile } = await import('node:fs/promises');
  const f = `${await mkdtemp(`${(await import('node:os')).tmpdir()}/md-`)}/.claude.json`;
  await trustDir('/w/a', f); // missing config: no file created
  await assert.rejects(readFile(f));
  await writeFile(f, JSON.stringify({ keep: 1, projects: { '/w/a': { x: 1 }, '/w/b': { y: 2 } } }));
  await trustDir('/w/a', f);
  assert.deepEqual(JSON.parse(await readFile(f, 'utf8')),
    { keep: 1, projects: { '/w/a': { x: 1, hasTrustDialogAccepted: true }, '/w/b': { y: 2 } } });
});

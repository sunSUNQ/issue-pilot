// GOV-02 (#152/#155): pre-commit hook machinery — unit tests for the pure
// pieces (manifest collection with injected tree IO, status/hidden-index
// parsing, submission evidence gate, hook template/executable bit).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectManifestInputs, dirtyViolations, hiddenIndexPathsZ,
  stagedWorktreeMismatch, statusPathsZ, submissionEvidenceGate, hookTemplate,
  splitNul, untrackedViolations, writePrecommitHook,
} from '../scripts/verification-contract.mjs';
import { sha256Hex } from '../scripts/lib.mjs';

const TREE = {
  'scripts/cli.mjs': 'cli-tree-content',
  'scripts/new.mjs': 'new-tree-content',
  'scripts/renamed.mjs': 'renamed-tree-content',
};

const fakeIo = (overrides = {}) => ({
  runGit: (args) => (args[0] === 'rev-parse'
    ? { ok: true, out: 'base-sha-123\n' }
    : { ok: false, out: '' }),
  diffNameStatus: () => ({
    ok: true,
    out: 'M\tscripts/cli.mjs\nA\tscripts/new.mjs\nD\tscripts/gone.mjs\nR100\tscripts/old.mjs\tscripts/renamed.mjs\n',
  }),
  treeFile: (rel) => TREE[rel] ?? `tree-of-${rel}`,
  baseFile: (ref, rel) => `base-of-${rel}`,
  ...overrides,
});

test('collectManifestInputs: parses M/A/D/R entries with per-status hashing', () => {
  const inputs = collectManifestInputs('main', fakeIo());
  assert.equal(inputs.baseSha, 'base-sha-123');
  const byPath = Object.fromEntries(inputs.files.map((f) => [f.path, f]));
  assert.equal(byPath['scripts/cli.mjs'].status, 'modified');
  assert.equal(byPath['scripts/new.mjs'].status, 'added');
  assert.equal(byPath['scripts/gone.mjs'].status, 'deleted');
  assert.equal(byPath['scripts/old.mjs'].status, 'deleted');
  assert.equal(byPath['scripts/renamed.mjs'].status, 'added');
  // added/modified hash the verified tree; deleted hash the base tree
  assert.equal(byPath['scripts/cli.mjs'].sha256, sha256Hex(TREE['scripts/cli.mjs']));
  assert.equal(byPath['scripts/renamed.mjs'].sha256, sha256Hex(TREE['scripts/renamed.mjs']));
  assert.equal(byPath['scripts/gone.mjs'].sha256, sha256Hex('base-of-scripts/gone.mjs'));
});

test('collectManifestInputs: missing base fails closed', () => {
  assert.throws(
    () => collectManifestInputs('main', {
      runGit: () => ({ ok: false, out: '' }),
      diffNameStatus: () => ({ ok: true, out: '' }),
      treeFile: () => '', baseFile: () => '',
    }),
    /无法解析 origin\/main/,
  );
});

test('collectManifestInputs: unsupported diff status fails closed', () => {
  assert.throws(
    () => collectManifestInputs('main', fakeIo({
      diffNameStatus: () => ({ ok: true, out: 'U\tscripts/conflict.mjs\n' }),
    })),
    /不支持的 diff 状态 U/,
  );
});

test('statusPathsZ: NUL entries, spaces and rename originals', () => {
  assert.deepEqual(
    statusPathsZ(' M a b\0?? .issue-pilot/x\0R  new name\0old name\0'),
    ['a b', '.issue-pilot/x', 'new name', 'old name'],
  );
});

test('dirtyViolations: only the repository-root .issue-pilot/ is exempt', () => {
  assert.deepEqual(
    dirtyViolations([
      '.issue-pilot/precommit-evidence.json',
      'src/.issue-pilot/payload',
      'docs/.issue-pilot',
      'tmp.txt',
    ]),
    ['src/.issue-pilot/payload', 'docs/.issue-pilot', 'tmp.txt'],
  );
});

test('hiddenIndexPathsZ: assume-unchanged and skip-worktree are rejected', () => {
  assert.deepEqual(
    hiddenIndexPathsZ('H src/a.c\0h src/b.c\0S src/c.c\0M src/d.c\0'),
    ['src/b.c', 'src/c.c'],
  );
  assert.deepEqual(splitNul('a\0b\0'), ['a', 'b']);
});

test('writePrecommitHook: POSIX hook file is executable', (t) => {
  if (process.platform === 'win32') {
    t.skip('executable bit is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gov155-'));
  try {
    const file = path.join(directory, 'pre-commit');
    writePrecommitHook(file, '#!/bin/sh\nexit 1\n');
    assert.ok((fs.statSync(file).mode & 0o111) !== 0, 'hook must be executable');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('stagedWorktreeMismatch: identical sets yield no mismatch', () => {
  const m = stagedWorktreeMismatch(['a.py', 'b.py'], ['b.py', 'a.py']);
  assert.deepEqual(m.stagedOnly, []);
  assert.deepEqual(m.worktreeOnly, []);
});

test('stagedWorktreeMismatch: unstaged edit is flagged', () => {
  const m = stagedWorktreeMismatch(['a.py'], ['a.py', 'b.py']);
  assert.deepEqual(m.worktreeOnly, ['b.py']);
  assert.deepEqual(m.stagedOnly, []);
});

test('stagedWorktreeMismatch: staged-but-reverted-in-worktree is flagged', () => {
  const m = stagedWorktreeMismatch(['a.py', 'b.py'], ['a.py']);
  assert.deepEqual(m.stagedOnly, ['b.py']);
});

test('untrackedViolations: exempts .issue-pilot/ prefix only', () => {
  const list = ['.issue-pilot/precommit-evidence.json', '.issue-pilot/hooks/pre-commit', 'tmp.txt', ''];
  assert.deepEqual(untrackedViolations(list, '.issue-pilot/'), ['tmp.txt']);
});

test('submissionEvidenceGate: all-consistent passes', () => {
  const evidence = { schema: 'issue-pilot/precommit-evidence@1', verdict: 'passed', content_manifest: { sha256: 'm1' } };
  const gate = submissionEvidenceGate({
    evidence, stateEvidence: { sha256: 'e1' }, fileSha256: 'e1', recomputedManifestSha256: 'm1',
  });
  assert.equal(gate.ok, true);
});

test('submissionEvidenceGate: missing evidence file fails closed', () => {
  const gate = submissionEvidenceGate({ evidence: null, stateEvidence: { sha256: 'e1' }, fileSha256: null, recomputedManifestSha256: 'm1' });
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /缺少 precommit 证据文件/);
});

test('submissionEvidenceGate: missing state record fails closed', () => {
  const gate = submissionEvidenceGate({ evidence: { verdict: 'passed' }, stateEvidence: null, fileSha256: 'e1', recomputedManifestSha256: 'm1' });
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /state 缺少 precommitEvidence/);
});

test('submissionEvidenceGate: tampered evidence file (sha mismatch) fails closed', () => {
  const evidence = { verdict: 'passed', content_manifest: { sha256: 'm1' } };
  const gate = submissionEvidenceGate({ evidence, stateEvidence: { sha256: 'e1' }, fileSha256: 'tampered', recomputedManifestSha256: 'm1' });
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /sha256 与 state 绑定不一致/);
});

test('submissionEvidenceGate: failed verdict is refused', () => {
  const evidence = { verdict: 'failed', content_manifest: { sha256: 'm1' } };
  const gate = submissionEvidenceGate({ evidence, stateEvidence: { sha256: 'e1' }, fileSha256: 'e1', recomputedManifestSha256: 'm1' });
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /verdict=failed/);
});

test('submissionEvidenceGate: code changed after verification (manifest mismatch) fails closed', () => {
  const evidence = { verdict: 'passed', content_manifest: { sha256: 'm1' } };
  const gate = submissionEvidenceGate({ evidence, stateEvidence: { sha256: 'e1' }, fileSha256: 'e1', recomputedManifestSha256: 'm2' });
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /旧证据失效/);
});

test('hookTemplate: one-liner into CLI with normalized path and issue number', () => {
  const tpl = hookTemplate('D:\\issue-pilot', 152);
  assert.match(tpl, /^#!\/bin\/sh/);
  assert.ok(tpl.includes('exec node "D:/issue-pilot/scripts/cli.mjs" precommit 152'));
});

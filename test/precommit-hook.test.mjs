// GOV-02 (#152): pre-commit hook machinery — unit tests for the pure pieces
// (manifest collection with injected IO, staged/worktree mismatch, untracked
// exemption, submission evidence gate, hook template).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectManifestInputs, stagedWorktreeMismatch, untrackedViolations,
  submissionEvidenceGate, hookTemplate,
} from '../scripts/verification-contract.mjs';

const fakeIo = (overrides = {}) => ({
  runGit: (args) => {
    if (args[0] === 'rev-parse') return { ok: true, out: 'base-sha-123\n' };
    if (args[0] === 'diff') return {
      ok: true,
      out: 'M\tscripts/cli.mjs\nA\tscripts/new.mjs\nD\tscripts/gone.mjs\nR100\tscripts/old.mjs\tscripts/renamed.mjs\n',
    };
    return { ok: false, out: '' };
  },
  readFile: (rel) => ({ 'scripts/cli.mjs': 'cli-content', 'scripts/new.mjs': 'new-content', 'scripts/renamed.mjs': 'renamed-content' }[rel] ?? `content-of-${rel}`),
  gitShow: (ref, rel) => `base-of-${rel}`,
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
  // deleted paths hash the BASE version, added/modified hash worktree content
  assert.notEqual(byPath['scripts/gone.mjs'].sha256, byPath['scripts/new.mjs'].sha256);
});

test('collectManifestInputs: missing base fails closed', () => {
  assert.throws(
    () => collectManifestInputs('main', { runGit: () => ({ ok: false, out: '' }), readFile: () => '', gitShow: () => '' }),
    /无法解析 origin\/main/,
  );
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

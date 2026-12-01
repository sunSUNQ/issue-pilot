// GOV-01 (#148): Pre-Commit Qualification Gate — unit tests.
// Covers the unified「## 验证合同」parser (Schema V1), content manifest
// determinism and the evidence record builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVerificationContract, hasVerificationContract, canonicalContractBlock,
  buildContentManifest, buildEvidenceRecord,
} from '../scripts/verification-contract.mjs';

const FULL_BLOCK = `## 验证合同
baseline: main
checks:
- node --test
- node scripts/lint.mjs
fixtures:
- tests/fixtures/frozen_baseline
metrics:
- byte-stable-output
accept: exit_code==0
`;

const MIN_BLOCK = `## 验证合同
baseline: main
checks:
- node --test
accept: exit_code==0
`;

test('parseVerificationContract: full block parses all fields', () => {
  const c = parseVerificationContract(FULL_BLOCK);
  assert.equal(c.baseline, 'main');
  assert.deepEqual(c.checks, ['node --test', 'node scripts/lint.mjs']);
  assert.deepEqual(c.fixtures, ['tests/fixtures/frozen_baseline']);
  assert.deepEqual(c.metrics, ['byte-stable-output']);
  assert.equal(c.accept, 'exit_code==0');
  assert.equal(typeof c.sha256, 'string');
  assert.equal(c.sha256.length, 64);
});

test('parseVerificationContract: minimal block (no fixtures/metrics)', () => {
  const c = parseVerificationContract(MIN_BLOCK);
  assert.deepEqual(c.checks, ['node --test']);
  assert.deepEqual(c.fixtures, []);
  assert.deepEqual(c.metrics, []);
});

test('parseVerificationContract: block ends at next ## heading', () => {
  const body = `${MIN_BLOCK}## 允许修改范围\n后面的内容不属于合同\n`;
  const c = parseVerificationContract(body);
  assert.deepEqual(c.checks, ['node --test']);
  assert.ok(!c.canonical.includes('允许修改范围'));
});

test('parseVerificationContract: missing block fails closed', () => {
  assert.throws(() => parseVerificationContract('## 观察证据\n无合同块\n'), /缺少「## 验证合同」块/);
});

test('parseVerificationContract: empty checks fails closed', () => {
  const body = '## 验证合同\nbaseline: main\nchecks:\naccept: exit_code==0\n';
  assert.throws(() => parseVerificationContract(body), /checks 不能为空/);
});

test('parseVerificationContract: missing baseline fails closed', () => {
  const body = '## 验证合同\nchecks:\n- node --test\naccept: exit_code==0\n';
  assert.throws(() => parseVerificationContract(body), /缺少 baseline/);
});

test('parseVerificationContract: missing accept fails closed', () => {
  const body = '## 验证合同\nbaseline: main\nchecks:\n- node --test\n';
  assert.throws(() => parseVerificationContract(body), /缺少 accept/);
});

test('parseVerificationContract: unknown key fails closed', () => {
  const body = '## 验证合同\nbaseline: main\nchecks:\n- node --test\naccept: exit_code==0\ntimeout: 30\n';
  assert.throws(() => parseVerificationContract(body), /未知字段：timeout/);
});

test('parseVerificationContract: list item without owning field fails closed', () => {
  const body = '## 验证合同\nbaseline: main\n- orphan item\naccept: exit_code==0\n';
  assert.throws(() => parseVerificationContract(body), /列表项缺少归属字段/);
});

test('parseVerificationContract: duplicate scalar key fails closed', () => {
  const body = '## 验证合同\nbaseline: main\nbaseline: dev\nchecks:\n- node --test\naccept: exit_code==0\n';
  assert.throws(() => parseVerificationContract(body), /字段重复：baseline/);
});

test('parseVerificationContract: scalar checks form yields single item', () => {
  const body = '## 验证合同\nbaseline: main\nchecks: node --test\naccept: exit_code==0\n';
  const c = parseVerificationContract(body);
  assert.deepEqual(c.checks, ['node --test']);
});

test('parseVerificationContract: CRLF and trailing spaces normalize away', () => {
  const body = '## 验证合同\r\nbaseline: main   \r\nchecks:\r\n- node --test  \r\naccept: exit_code==0\r\n';
  const c = parseVerificationContract(body);
  assert.deepEqual(c.checks, ['node --test']);
  assert.ok(!c.canonical.includes('\r'));
  assert.ok(!c.canonical.includes('main   '));
});

test('parseVerificationContract: canonical order is field-order independent', () => {
  const shuffled = '## 验证合同\naccept: exit_code==0\nchecks:\n- node --test\nbaseline: main\n';
  const a = parseVerificationContract(MIN_BLOCK);
  const b = parseVerificationContract(shuffled);
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.canonical, b.canonical);
});

test('hasVerificationContract: detects heading presence', () => {
  assert.equal(hasVerificationContract(FULL_BLOCK), true);
  assert.equal(hasVerificationContract('## 观察证据\n无'), false);
  assert.equal(hasVerificationContract(''), false);
});

test('buildContentManifest: deterministic ordering and self-hash', () => {
  const files = [
    { path: 'z.py', status: 'modified', sha256: 'aa' },
    { path: 'a.py', status: 'added', sha256: 'bb' },
  ];
  const m1 = buildContentManifest({ baseSha: 'base1', files, contractSha256: 'c1', reposLocalSha256: 'r1' });
  const m2 = buildContentManifest({ baseSha: 'base1', files: [...files].reverse(), contractSha256: 'c1', reposLocalSha256: 'r1' });
  assert.deepEqual(m1.files.map((f) => f.path), ['a.py', 'z.py']);
  assert.equal(m1.sha256, m2.sha256);
  assert.equal(m1.algorithm, 'sha256');
  assert.equal(m1.config_manifest.contract_sha256, 'c1');
});

test('buildContentManifest: any input change invalidates the hash (GATE-2 rule)', () => {
  const files = [{ path: 'a.py', status: 'modified', sha256: 'aa' }];
  const m1 = buildContentManifest({ baseSha: 'base1', files, contractSha256: 'c1', reposLocalSha256: 'r1' });
  const mContent = buildContentManifest({ baseSha: 'base1', files: [{ ...files[0], sha256: 'ab' }], contractSha256: 'c1', reposLocalSha256: 'r1' });
  const mBase = buildContentManifest({ baseSha: 'base2', files, contractSha256: 'c1', reposLocalSha256: 'r1' });
  const mContract = buildContentManifest({ baseSha: 'base1', files, contractSha256: 'c2', reposLocalSha256: 'r1' });
  assert.notEqual(m1.sha256, mContent.sha256);
  assert.notEqual(m1.sha256, mBase.sha256);
  assert.notEqual(m1.sha256, mContract.sha256);
});

test('buildEvidenceRecord: schema V1 fields and producer identity', () => {
  const manifest = buildContentManifest({ baseSha: 'base1', files: [{ path: 'a.py', status: 'modified', sha256: 'aa' }], contractSha256: 'c1', reposLocalSha256: 'r1' });
  const evidence = buildEvidenceRecord({
    config: { issueRepository: 'sunSUNQ/issue-pilot' },
    number: 148, alias: 'issue-pilot', base: 'main',
    manifest,
    verification: [{ id: 'check-1', command: 'node --test', exit_code: 0, summary_sha256: 's1', started_at: 't0', finished_at: 't1' }],
    verdict: 'passed',
    identity: { role: 'worker', principal: 'pl-issue-worker[bot]', writeTokenBot: 'pl-worker-control-write[bot]' },
    producedAt: '2026-11-30T00:00:00.000Z',
  });
  assert.equal(evidence.schema, 'issue-pilot/precommit-evidence@1');
  assert.equal(evidence.issue, 148);
  assert.equal(evidence.verdict, 'passed');
  assert.equal(evidence.producer.role, 'worker');
  assert.equal(evidence.producer.writer_login, 'pl-worker-control-write[bot]');
  assert.equal(evidence.producer.repository, 'sunSUNQ/issue-pilot');
  assert.equal(evidence.producer.operation, 'precommit');
  assert.ok(Array.isArray(evidence.invalidation.rules));
  assert.equal(evidence.content_manifest.sha256, manifest.sha256);
});

test('buildEvidenceRecord: failed verdict still records complete evidence (GATE-6)', () => {
  const manifest = buildContentManifest({ baseSha: 'base1', files: [{ path: 'a.py', status: 'modified', sha256: 'aa' }], contractSha256: 'c1', reposLocalSha256: 'r1' });
  const evidence = buildEvidenceRecord({
    config: { issueRepository: 'sunSUNQ/issue-pilot' },
    number: 148, alias: 'issue-pilot', base: 'main', manifest,
    verification: [{ id: 'check-1', command: 'node --test', exit_code: 1, summary_sha256: 's1', started_at: 't0', finished_at: 't1' }],
    verdict: 'failed',
    identity: { role: 'worker', principal: 'pl-issue-worker[bot]', writeTokenBot: 'pl-worker-control-write[bot]' },
    producedAt: '2026-11-30T00:00:00.000Z',
  });
  assert.equal(evidence.verdict, 'failed');
  assert.equal(evidence.verification[0].exit_code, 1);
});

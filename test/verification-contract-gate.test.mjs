// GOV-03 (#149): propose/approve verification-contract machine gates.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requireVerificationContractFor, validateVerificationContractIfPresent,
  DEVELOPMENT_TYPES,
} from '../scripts/verification-contract.mjs';

const VALID = '## 验证合同\nbaseline: main\nchecks:\n- node --test\naccept: exit_code==0\n';
const MALFORMED = '## 验证合同\nbaseline: main\nchecks:\naccept: exit_code==0\n'; // empty checks

test('requireVerificationContractFor: development type without block fails closed', () => {
  for (const type of DEVELOPMENT_TYPES) {
    assert.throws(() => requireVerificationContractFor(type, '## 观察证据\n无合同块\n'), /缺少「## 验证合同」块/);
  }
});

test('requireVerificationContractFor: development type with valid block passes', () => {
  for (const type of DEVELOPMENT_TYPES) {
    const c = requireVerificationContractFor(type, VALID);
    assert.deepEqual(c.checks, ['node --test']);
  }
});

test('requireVerificationContractFor: development type with malformed block fails closed', () => {
  assert.throws(() => requireVerificationContractFor('bug', MALFORMED), /checks 不能为空/);
});

test('requireVerificationContractFor: type:decision is exempt', () => {
  assert.equal(requireVerificationContractFor('decision', '## 观察证据\n决策不需要合同块\n'), null);
  assert.equal(requireVerificationContractFor('decision', VALID), null); // 豁免=不要求，不解析
});

test('validateVerificationContractIfPresent: legacy issue without block is exempt', () => {
  assert.equal(validateVerificationContractIfPresent('## 观察证据\n存量 Issue 无块\n', 'main'), null);
});

test('validateVerificationContractIfPresent: present + valid + base match passes', () => {
  const c = validateVerificationContractIfPresent(VALID, 'main');
  assert.equal(c.baseline, 'main');
});

test('validateVerificationContractIfPresent: present + malformed fails closed', () => {
  assert.throws(() => validateVerificationContractIfPresent(MALFORMED, 'main'), /checks 不能为空/);
});

test('validateVerificationContractIfPresent: baseline mismatch fails closed', () => {
  const dev = '## 验证合同\nbaseline: dev\nchecks:\n- node --test\naccept: exit_code==0\n';
  assert.throws(() => validateVerificationContractIfPresent(dev, 'main'), /与仓库 base "main" 不一致/);
});

test('validateVerificationContractIfPresent: no base supplied skips baseline check', () => {
  const dev = '## 验证合同\nbaseline: dev\nchecks:\n- node --test\naccept: exit_code==0\n';
  const c = validateVerificationContractIfPresent(dev);
  assert.equal(c.baseline, 'dev');
});

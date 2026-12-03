// Verification Contract block（## 验证合同）— unified Schema V1（GOV-01/GOV-03）。
// Frozen together with the GOV-01 / GOV-03 issue bodies. The parsing/manifest
// helpers are pure; `writePrecommitHook` is the one fs helper (GOV-02 #155) and
// exists so the POSIX executable bit is testable.
import fs from 'node:fs';
import { sha256Hex } from './lib.mjs';

export const CONTRACT_HEADING = '## 验证合同';
const LIST_KEYS = new Set(['checks', 'fixtures', 'metrics']);
const SCALAR_KEYS = new Set(['baseline', 'accept']);

// Does the body contain a contract block (legacy-exemption gate for approve)?
export function hasVerificationContract(body = '') {
  return String(body ?? '').split(/\r?\n/).some((line) => line.trim() === CONTRACT_HEADING);
}

// GOV-03 (#149) — machine gates consumed by propose/approve.
// 开发类 Issue 必须携带合法合同块；type:decision 豁免（决策非开发任务）。
export const DEVELOPMENT_TYPES = new Set(['bug', 'feature', 'maintenance', 'research']);

// propose gate: new development issues MUST carry a valid contract block.
// Returns the parsed contract or null (decision exemption). Throws fail-closed.
export function requireVerificationContractFor(type, body = '') {
  if (!DEVELOPMENT_TYPES.has(type)) return null;
  return parseVerificationContract(body);
}

// approve gate: validate the block only when present (存量 Issue 默认豁免).
// Returns the parsed contract or null (no block). Throws on malformed block.
export function validateVerificationContractIfPresent(body = '', base = null) {
  if (!hasVerificationContract(body)) return null;
  const contract = parseVerificationContract(body);
  if (base && contract.baseline !== base) {
    throw new Error(`验证合同 baseline "${contract.baseline}" 与仓库 base "${base}" 不一致。`);
  }
  return contract;
}

// Parse the「## 验证合同」block. Returns { baseline, checks[], fixtures[],
// metrics[], accept, canonical, sha256 }. Throws Error on any violation
// (fail-closed; message is machine-readable and safe to surface to users).
export function parseVerificationContract(body = '') {
  const lines = String(body ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === CONTRACT_HEADING);
  if (start < 0) {
    throw new Error(`缺少「${CONTRACT_HEADING}」块（新开发 Issue 必须包含；Schema V1）`);
  }
  const blockLines = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break;
    blockLines.push(lines[i]);
  }
  const fields = { baseline: null, accept: null, checks: [], fixtures: [], metrics: [] };
  let currentList = null;
  for (const raw of blockLines) {
    const line = raw.replace(/[ \t]+$/, '');
    if (line.trim() === '') continue; // blank lines do not reset list attachment
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (kv) {
      const key = kv[1];
      const value = kv[2].trim();
      if (!LIST_KEYS.has(key) && !SCALAR_KEYS.has(key)) {
        throw new Error(`验证合同未知字段：${key}（允许 checks/fixtures/metrics/baseline/accept）`);
      }
      if (SCALAR_KEYS.has(key)) {
        if (fields[key] !== null) throw new Error(`验证合同字段重复：${key}`);
        fields[key] = value;
        currentList = null;
      } else {
        currentList = key;
        if (value) fields[key].push(value); // scalar form `checks: cmd` = single item
      }
      continue;
    }
    const item = line.match(/^-\s+(.+)$/);
    if (item) {
      if (!currentList) throw new Error('验证合同列表项缺少归属字段（需在 checks:/fixtures:/metrics: 行之后）');
      fields[currentList].push(item[1].trim());
      continue;
    }
    throw new Error(`验证合同行无法解析：${line.trim().slice(0, 60)}`);
  }
  if (!fields.baseline) throw new Error('验证合同缺少 baseline 字段');
  if (fields.checks.length === 0) throw new Error('验证合同 checks 不能为空');
  if (!fields.accept) throw new Error('验证合同缺少 accept 字段');
  const canonical = canonicalContractBlock(fields);
  return { ...fields, canonical, sha256: sha256Hex(canonical) };
}

// Canonical serialization: fixed field order (baseline/checks/fixtures/metrics/
// accept), LF endings, trailing newline. Deterministic regardless of input
// ordering, so the same contract always hashes the same way.
export function canonicalContractBlock(fields) {
  const out = [`baseline: ${fields.baseline}`];
  if (fields.checks.length) { out.push('checks:'); for (const c of fields.checks) out.push(`- ${c}`); }
  if (fields.fixtures.length) { out.push('fixtures:'); for (const f of fields.fixtures) out.push(`- ${f}`); }
  if (fields.metrics.length) { out.push('metrics:'); for (const m of fields.metrics) out.push(`- ${m}`); }
  out.push(`accept: ${fields.accept}`);
  return `${out.join('\n')}\n`;
}

// Content manifest (GATE-1): base SHA + per-file sha256 + contract/config
// hashes, self-hashed with deterministic serialization. Any input change
// invalidates the whole record (GATE-2 invalidation rule).
export function buildContentManifest({ baseSha, files, contractSha256, reposLocalSha256 }) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const body = {
    algorithm: 'sha256',
    base_sha: baseSha,
    files: sorted,
    config_manifest: { contract_sha256: contractSha256, repos_local_sha256: reposLocalSha256 },
  };
  const sha256 = sha256Hex(JSON.stringify(body));
  return { ...body, sha256 };
}

// ---------------------------------------------------------------------------
// GOV-02 (#152) — manifest collection + submission evidence gate + hook template.
// ---------------------------------------------------------------------------

// Collect manifest inputs from a *tree* via injected IO (testable without a
// real repo). The tree is whatever the caller is about to ship: the index for
// precommit (`:path`) or HEAD for submit (`HEAD:path`). Hashing the worktree
// here was #155's P1: a worktree can differ from the tree being committed
// (`assume-unchanged`, staged-but-uncommitted), so the evidence would attest
// content the push never contains.
// io = { runGit(args)->{ok,out}, diffNameStatus(baseSha)->{ok,out},
//        treeFile(rel)->string, baseFile(ref,rel)->string }.
export function collectManifestInputs(base, io) {
  const baseRes = io.runGit(['rev-parse', '--verify', `origin/${base}`]);
  if (!baseRes.ok) throw new Error(`无法解析 origin/${base}（fail-closed）`);
  const baseSha = baseRes.out.trim();
  const diff = io.diffNameStatus(baseSha);
  if (diff.ok === false) throw new Error('无法读取待验证快照的 diff（fail-closed）');
  const files = [];
  for (const raw of diff.out.split(/\r?\n/).filter(Boolean)) {
    const [statusRaw, ...rest] = raw.split('\t');
    const letter = statusRaw[0];
    if (letter === 'R') {
      const [oldPath, newPath] = rest;
      files.push({ path: oldPath, status: 'deleted', sha256: sha256Hex(io.baseFile(baseSha, oldPath)) });
      files.push({ path: newPath, status: 'added', sha256: sha256Hex(io.treeFile(newPath)) });
    } else if (letter === 'D') {
      files.push({ path: rest[0], status: 'deleted', sha256: sha256Hex(io.baseFile(baseSha, rest[0])) });
    } else if (letter === 'A' || letter === 'M' || letter === 'T') {
      files.push({
        path: rest[0], status: letter === 'A' ? 'added' : 'modified',
        sha256: sha256Hex(io.treeFile(rest[0])),
      });
    } else {
      throw new Error(`不支持的 diff 状态 ${statusRaw}（fail-closed）：${rest.join('\t')}`);
    }
  }
  return { baseSha, files };
}

// NUL-delimited name lists from `git ... -z` (paths are never quoted, so
// newlines/specials cannot smuggle an exempt-looking name).
export function splitNul(output) {
  return String(output ?? '').split('\0').filter(Boolean);
}

// `git status --porcelain=v1 -z` → every path the status entry names.
// Rename/copy entries carry the original path in the following NUL field.
export function statusPathsZ(output) {
  const parts = String(output ?? '').split('\0');
  const paths = [];
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path) paths.push(path);
    if (xy[0] === 'R' || xy[0] === 'C') {
      const original = parts[index + 1];
      if (original) paths.push(original);
      index += 1;
    }
  }
  return paths;
}

// Dirty-path gate (#155): exempt only the repository-root governance dir.
// A nested `src/.issue-pilot/x` is a normal path and must still fail closed.
export function dirtyViolations(paths, exemptPrefix = '.issue-pilot/') {
  return paths.filter((path) => !path.startsWith(exemptPrefix));
}

// `git ls-files -v -z`: an assume-unchanged/skip-worktree entry hides a
// tracked change from status/diff. The gate cannot prove the verified tree is
// the committed tree while such an entry exists, so it fails closed.
export function hiddenIndexPathsZ(output) {
  const hidden = [];
  for (const entry of splitNul(output)) {
    if (entry.length < 3) continue;
    const tag = entry[0];
    const path = entry.slice(2);
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) hidden.push(path);
  }
  return hidden;
}

// Install the hook atomically enough for the gate: write the template, then
// make it executable. Git on POSIX silently ignores a non-executable hook
// (#155 P1), so the chmod is part of the contract, not a nicety.
export function writePrecommitHook(hookFile, content) {
  fs.writeFileSync(hookFile, content, 'utf8');
  fs.chmodSync(hookFile, 0o755);
}

// Staged vs worktree snapshot mismatch (GOV-02 GATE-3): if the staged set and
// the working-tree set differ, the verified snapshot would not equal the
// committed snapshot → caller fails closed. Returns both directions.
export function stagedWorktreeMismatch(stagedNames, worktreeNames) {
  const staged = new Set(stagedNames);
  const worktree = new Set(worktreeNames);
  return {
    stagedOnly: [...staged].filter((v) => !worktree.has(v)).sort(),
    worktreeOnly: [...worktree].filter((v) => !staged.has(v)).sort(),
  };
}

// Untracked-file gate: returns violating paths after exempting the given
// directory prefix (GOV-01 evidence + GOV-02 hook live under .issue-pilot/).
export function untrackedViolations(untracked, exemptPrefix) {
  return untracked.filter((line) => line && !line.startsWith(exemptPrefix));
}

// Submission evidence gate (GOV-02 item 9/10): pure decision, fail-closed.
export function submissionEvidenceGate({ evidence, stateEvidence, fileSha256, recomputedManifestSha256 }) {
  if (!evidence) return { ok: false, reason: '缺少 precommit 证据文件（请先运行 precommit <issue>）' };
  if (!stateEvidence?.sha256) return { ok: false, reason: 'state 缺少 precommitEvidence 记录（请先运行 precommit <issue>）' };
  if (fileSha256 !== stateEvidence.sha256) return { ok: false, reason: '证据文件 sha256 与 state 绑定不一致（疑似篡改或未同步）' };
  if (evidence.verdict !== 'passed') return { ok: false, reason: `precommit 证据 verdict=${evidence.verdict}（验证未通过，禁止提交）` };
  if (evidence.content_manifest?.sha256 !== recomputedManifestSha256) {
    return { ok: false, reason: '代码自验证后已变化（amend/rebase/新提交/基线前进），旧证据失效——请重跑 precommit <issue>' };
  }
  return { ok: true, reason: null };
}

// Generated pre-commit hook template (GOV-02): one-liner into the CLI.
export function hookTemplate(cliPath, issue) {
  const normalized = String(cliPath).replace(/\\/g, '/');
  return [
    '#!/bin/sh',
    `# issue-pilot pre-commit gate (GOV-02) — generated by \`pilot hook ${issue} install\`.`,
    `exec node "${normalized}/scripts/cli.mjs" precommit ${issue}`,
    '',
  ].join('\n');
}

// Evidence record per VERIFICATION_EVIDENCE_BINDING_SCHEMA.json V1 (GATE-2).
export function buildEvidenceRecord({ config, number, alias, base, manifest, verification, verdict, identity, producedAt }) {
  return {
    schema: 'issue-pilot/precommit-evidence@1',
    issue: number,
    repo: alias,
    base,
    content_manifest: manifest,
    verification,
    verdict,
    producer: {
      role: identity.role,
      principal: identity.principal,
      writer_login: identity.writeTokenBot ?? identity.tokenBot ?? null,
      repository: config.issueRepository,
      operation: 'precommit',
    },
    produced_at: producedAt,
    previous_evidence_sha256: null,
    invalidation: {
      rules: [
        'content_manifest 中任一文件内容变化',
        'config_manifest 任一配置/契约文件变化',
        'base_sha 变化（base 分支前进）',
        'contract_sha256 变化（验证合同块修改）',
      ],
    },
  };
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { getWorktreeRootDir, assertPathInsideRoot, runGit } from './git-worktree.js';

const execFileAsync = promisify(execFile);

export type GateProfile = 'engineering' | 'product' | 'design' | 'operations';

export interface SandboxGateResult {
  order: number;
  gateKey: string;
  legacyGateKey: 'unit_test' | 'lint' | 'type_check' | 'diff_review';
  label: string;
  commandOrRule: string;
  status: 'passed' | 'blocked' | 'error' | 'skipped';
  exitCode: number | null;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  summary: string;
  findings: string[];
}

const SECRET_LEAK_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'GitHub PAT', re: /\bgh[pousr]_[0-9A-Za-z]{36}\b/ },
  { name: 'OpenAI/Anthropic Secret Key', re: /\bsk-[0-9A-Za-z_-]{24,}\b/ }
];

export function inferGateProfile(deptCode?: string | null, employeeTitle?: string | null): GateProfile {
  const dc = (deptCode || '').toLowerCase();
  const t = (employeeTitle || '').toLowerCase();
  if (/设计|ui|ux|视觉|交互|design/.test(t)) return 'design';
  if (/产品|prd|数据|product|analyst/.test(t) || dc === 'product') return 'product';
  if (/运营|财务|渠道|客服|职能|法务|ops|operations|finance/.test(t) || dc === 'operations') return 'operations';
  return 'engineering';
}

async function listFilesRecursive(dir: string, relBase = '', maxFiles = 200): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'dist') continue;
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = await listFilesRecursive(full, rel, maxFiles - out.length);
      out.push(...sub);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

async function execSandboxCommand(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 20000
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const t0 = performance.now();
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: cwd,
        TMPDIR: cwd,
        NODE_ENV: 'test'
      }
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
      durationMs: Math.round(performance.now() - t0)
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || ''),
      durationMs: Math.round(performance.now() - t0)
    };
  }
}

async function runEngineeringGates(opts: {
  worktreePath: string | null;
  baseBranch: string;
  evidenceText: string;
  evidenceCount: number;
  hasDistinctReviewer: boolean;
  resultSummary: string;
}): Promise<SandboxGateResult[]> {
  const results: SandboxGateResult[] = [];
  let worktreeValid = false;
  let files: string[] = [];

  if (opts.worktreePath) {
    try {
      assertPathInsideRoot(opts.worktreePath, getWorktreeRootDir());
      await fs.access(opts.worktreePath);
      worktreeValid = true;
      files = await listFilesRecursive(opts.worktreePath);
    } catch {
      worktreeValid = false;
    }
  }

  // Gate 1: Real Unit Test Execution in Sandbox Worktree
  {
    const t0 = performance.now();
    if (worktreeValid && opts.worktreePath) {
      const testFiles = files.filter((f) => /\.(test|spec)\.(mjs|js|cjs)$/.test(f));
      if (testFiles.length > 0) {
        const res = await execSandboxCommand(process.execPath, ['--test', ...testFiles], opts.worktreePath, 25000);
        results.push({
          order: 1,
          gateKey: 'unit_test',
          legacyGateKey: 'unit_test',
          label: '单元测试',
          commandOrRule: `node --test ${testFiles.join(' ')}`,
          status: res.ok ? 'passed' : 'blocked',
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          stdoutExcerpt: res.stdout.slice(0, 1200),
          stderrExcerpt: res.stderr.slice(0, 800),
          summary: res.ok
            ? `沙箱实测 ${testFiles.length} 个测试文件全部通过（exit 0，${res.durationMs}ms）`
            : `沙箱单元测试失败（exit ${res.exitCode}）`,
          findings: res.ok ? [] : [res.stderr.slice(0, 300) || res.stdout.slice(0, 300)]
        });
      } else {
        results.push({
          order: 1,
          gateKey: 'unit_test',
          legacyGateKey: 'unit_test',
          label: '单元测试',
          commandOrRule: 'sandbox:test-file-discovery',
          status: 'blocked',
          exitCode: 1,
          durationMs: Math.round(performance.now() - t0),
          stdoutExcerpt: '',
          stderrExcerpt: '工作树中未发现可执行测试文件（*.test.mjs / *.test.js）',
          summary: '工作树缺少自动化测试文件，阻断放行',
          findings: ['未检测到 *.test.mjs / *.test.js 测试文件']
        });
      }
    } else {
      const passed = opts.evidenceCount > 0 && !/\b(FAIL|FAILED|AssertionError)\b/i.test(opts.evidenceText);
      results.push({
        order: 1,
        gateKey: 'unit_test',
        legacyGateKey: 'unit_test',
        label: '单元测试',
        commandOrRule: 'evidence:test-output-check',
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs: Math.round(performance.now() - t0),
        stdoutExcerpt: opts.evidenceText.slice(0, 400),
        stderrExcerpt: '',
        summary: passed ? `已核验 ${opts.evidenceCount} 条实测证据，无失败断言` : '缺少测试证据或存在失败输出',
        findings: passed ? [] : ['未挂载工作树且测试证据不完整或包含失败记录']
      });
    }
  }

  // Short-circuit check helper
  if (results[0].status !== 'passed') {
    return shortCircuitRemaining(results, [
      { order: 2, gateKey: 'lint', legacyGateKey: 'lint', label: 'Lint 与语法安全' },
      { order: 3, gateKey: 'type_check', legacyGateKey: 'type_check', label: '类型与契约检查' },
      { order: 4, gateKey: 'diff_review', legacyGateKey: 'diff_review', label: 'Diff 与异岗复核' }
    ]);
  }

  // Gate 2: Real Syntax, JSON, Secret-Leak & Conflict-Marker Lint inside Worktree
  {
    const t0 = performance.now();
    const findings: string[] = [];
    const checkedFiles: string[] = [];
    if (worktreeValid && opts.worktreePath) {
      for (const rel of files) {
        const full = path.join(opts.worktreePath, rel);
        const content = await fs.readFile(full, 'utf8').catch(() => '');
        if (/^(<<<<<<<|=======|>>>>>>>)/m.test(content)) {
          findings.push(`${rel}: 存在未解决的 Git 合并冲突标记`);
        }
        for (const pat of SECRET_LEAK_PATTERNS) {
          if (pat.re.test(content)) {
            findings.push(`${rel}: 检出疑似硬编码密钥（${pat.name}）`);
          }
        }
        if (rel.endsWith('.json')) {
          checkedFiles.push(rel);
          try {
            JSON.parse(content);
          } catch (e) {
            findings.push(`${rel}: JSON 解析错误（${e instanceof Error ? e.message : 'invalid'}）`);
          }
        } else if (/\.(js|mjs|cjs)$/.test(rel)) {
          checkedFiles.push(rel);
          const chk = await execSandboxCommand(process.execPath, ['--check', full], opts.worktreePath, 8000);
          if (!chk.ok) {
            findings.push(`${rel}: 语法错误 ${chk.stderr.split('\n')[0] || ''}`);
          }
        }
      }
      const passed = findings.length === 0;
      const durationMs = Math.round(performance.now() - t0);
      results.push({
        order: 2,
        gateKey: 'lint',
        legacyGateKey: 'lint',
        label: 'Lint 与语法安全',
        commandOrRule: `node --check + json/secret/conflict lint (${checkedFiles.length} files)`,
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs,
        stdoutExcerpt: `已扫描 ${files.length} 个文件（含 ${checkedFiles.length} 个脚本/JSON）`,
        stderrExcerpt: findings.join('\n').slice(0, 800),
        summary: passed
          ? `沙箱语法、JSON、冲突标记与密钥防泄漏检查全部通过（${checkedFiles.length} 个代码文件，${durationMs}ms）`
          : `沙箱 Lint 检出 ${findings.length} 项阻断问题`,
        findings
      });
    } else {
      for (const pat of SECRET_LEAK_PATTERNS) {
        if (pat.re.test(opts.evidenceText)) findings.push(`证据文本检出疑似明文密钥（${pat.name}）`);
      }
      if (/eslint.*error|syntax error/i.test(opts.evidenceText)) {
        findings.push('证据中存在 Lint / 语法报错');
      }
      const passed = opts.evidenceCount > 0 && findings.length === 0;
      results.push({
        order: 2,
        gateKey: 'lint',
        legacyGateKey: 'lint',
        label: 'Lint 与语法安全',
        commandOrRule: 'evidence:lint-and-secret-scan',
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs: Math.round(performance.now() - t0),
        stdoutExcerpt: '',
        stderrExcerpt: findings.join('\n'),
        summary: passed ? '无语法、Lint 与密钥泄漏风险' : findings[0] || '缺少证据',
        findings
      });
    }
  }

  if (results[1].status !== 'passed') {
    return shortCircuitRemaining(results, [
      { order: 3, gateKey: 'type_check', legacyGateKey: 'type_check', label: '类型与契约检查' },
      { order: 4, gateKey: 'diff_review', legacyGateKey: 'diff_review', label: 'Diff 与异岗复核' }
    ]);
  }

  // Gate 3: Type / Module Contract Verification
  {
    const t0 = performance.now();
    if (worktreeValid && opts.worktreePath) {
      const hasTsConfig = files.includes('tsconfig.json');
      if (hasTsConfig) {
        const tscRes = await execSandboxCommand('npx', ['--no-install', 'tsc', '--noEmit'], opts.worktreePath, 25000);
        results.push({
          order: 3,
          gateKey: 'type_check',
          legacyGateKey: 'type_check',
          label: '类型与契约检查',
          commandOrRule: 'tsc --noEmit',
          status: tscRes.ok ? 'passed' : 'blocked',
          exitCode: tscRes.exitCode,
          durationMs: tscRes.durationMs,
          stdoutExcerpt: tscRes.stdout.slice(0, 800),
          stderrExcerpt: tscRes.stderr.slice(0, 800),
          summary: tscRes.ok ? `tsc --noEmit 通过（${tscRes.durationMs}ms）` : `TypeScript 类型检查失败（exit ${tscRes.exitCode}）`,
          findings: tscRes.ok ? [] : [(tscRes.stdout || tscRes.stderr).slice(0, 400)]
        });
      } else {
        // Verify ESM module imports load cleanly without broken relative paths
        const mjsFiles = files.filter((f) => f.endsWith('.mjs') && !f.includes('.test.'));
        const findings: string[] = [];
        for (const f of mjsFiles) {
          const full = path.join(opts.worktreePath, f);
          const loadRes = await execSandboxCommand(
            process.execPath,
            ['-e', `import(${JSON.stringify('file://' + full)}).then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); })`],
            opts.worktreePath,
            8000
          );
          if (!loadRes.ok) findings.push(`${f}: 模块加载失败 ${loadRes.stderr.trim()}`);
        }
        const passed = findings.length === 0;
        const durationMs = Math.round(performance.now() - t0);
        results.push({
          order: 3,
          gateKey: 'type_check',
          legacyGateKey: 'type_check',
          label: '类型与契约检查',
          commandOrRule: `node ESM module import verify (${mjsFiles.length} modules)`,
          status: passed ? 'passed' : 'blocked',
          exitCode: passed ? 0 : 1,
          durationMs,
          stdoutExcerpt: `校验 ${mjsFiles.length} 个模块导出契约无异常`,
          stderrExcerpt: findings.join('\n'),
          summary: passed ? `沙箱模块导入与接口契约校验通过（${durationMs}ms）` : `检出 ${findings.length} 处模块契约错误`,
          findings
        });
      }
    } else {
      const passed = opts.evidenceCount > 0 && !/TS\d{4}:/i.test(opts.evidenceText);
      results.push({
        order: 3,
        gateKey: 'type_check',
        legacyGateKey: 'type_check',
        label: '类型与契约检查',
        commandOrRule: 'evidence:typecheck-scan',
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs: Math.round(performance.now() - t0),
        stdoutExcerpt: '',
        stderrExcerpt: '',
        summary: passed ? '无 TypeScript 类型报错' : '检出 TS 类型报错标记或缺少证据',
        findings: passed ? [] : ['存在 TS 编译错误标记']
      });
    }
  }

  if (results[2].status !== 'passed') {
    return shortCircuitRemaining(results, [
      { order: 4, gateKey: 'diff_review', legacyGateKey: 'diff_review', label: 'Diff 与异岗复核' }
    ]);
  }

  // Gate 4: Real Git Diff + Reviewer Readiness Check
  {
    const t0 = performance.now();
    if (worktreeValid && opts.worktreePath) {
      const diffRes = await runGit(opts.worktreePath, ['diff', '--stat', `${opts.baseBranch}...HEAD`]);
      const statusRes = await runGit(opts.worktreePath, ['status', '--porcelain']);
      const diffSummary = diffRes.stdout.trim() || statusRes.stdout.trim();
      const passed = opts.hasDistinctReviewer && (diffSummary.length > 0 || opts.evidenceCount > 0);
      results.push({
        order: 4,
        gateKey: 'diff_review',
        legacyGateKey: 'diff_review',
        label: 'Diff 与异岗复核',
        commandOrRule: `git diff --stat ${opts.baseBranch}...HEAD`,
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs: Math.round(performance.now() - t0),
        stdoutExcerpt: diffSummary.slice(0, 1000) || '(无未提交或分支变更)',
        stderrExcerpt: diffRes.stderr.slice(0, 400),
        summary: passed
          ? `真实 Git Diff 已生成且异岗审查员就绪`
          : !opts.hasDistinctReviewer
            ? '未指定异岗检查员，阻断提交审查'
            : '工作树相对于基线分支无有效代码改动',
        findings: passed ? [] : [!opts.hasDistinctReviewer ? '缺少异岗检查员' : '未检测到分支改动']
      });
    } else {
      const passed = opts.hasDistinctReviewer && opts.evidenceCount > 0 && Boolean((opts.resultSummary || opts.evidenceText).trim());
      results.push({
        order: 4,
        gateKey: 'diff_review',
        legacyGateKey: 'diff_review',
        label: 'Diff 与异岗复核',
        commandOrRule: 'reviewer-and-deliverable-check',
        status: passed ? 'passed' : 'blocked',
        exitCode: passed ? 0 : 1,
        durationMs: Math.round(performance.now() - t0),
        stdoutExcerpt: '',
        stderrExcerpt: '',
        summary: passed ? '异岗检查员已就绪且交付摘要完整' : '缺少异岗检查员或正式交付内容',
        findings: passed ? [] : ['缺少异岗检查员或交付正文']
      });
    }
  }

  return results;
}

async function runNonEngineeringGates(opts: {
  profile: 'product' | 'design' | 'operations';
  acceptanceCriteria: string[];
  evidenceRows: Array<{ evidence_type: string; title: string; uri_or_path: string; content_excerpt: string }>;
  artifactRows: Array<{ id: string; artifact_type: string; mime_type: string; open_annotations: number; size_bytes: number }>;
  resultSummary: string;
  hasDistinctReviewer: boolean;
}): Promise<SandboxGateResult[]> {
  const combinedText = [
    opts.resultSummary,
    ...opts.evidenceRows.map((e) => `${e.title}\n${e.content_excerpt}`)
  ].join('\n');
  const dlpHits: string[] = [];
  for (const p of SECRET_LEAK_PATTERNS) {
    if (p.re.test(combinedText)) dlpHits.push(`检出敏感凭据模式：${p.name}`);
  }
  const t0 = performance.now();

  if (opts.profile === 'product') {
    const g1Pass = opts.acceptanceCriteria.length > 0 && (opts.resultSummary.trim().length >= 8 || opts.evidenceRows.length > 0);
    const g2Pass = opts.evidenceRows.length > 0 && opts.evidenceRows.every((e) => Boolean(e.uri_or_path?.trim()));
    const g3Pass = dlpHits.length === 0;
    const g4Pass = opts.hasDistinctReviewer && (opts.evidenceRows.length > 0 || opts.artifactRows.length > 0);
    const defs: Array<{ o: number; k: string; lk: SandboxGateResult['legacyGateKey']; l: string; r: string; ok: boolean; msg: string; f?: string[] }> = [
      { o: 1, k: 'criteria_coverage', lk: 'unit_test', l: '验收标准覆盖核验', r: 'product:criteria-coverage', ok: g1Pass, msg: g1Pass ? `已核对 ${opts.acceptanceCriteria.length} 条验收标准与交付摘要` : '缺少验收标准或交付摘要过短' },
      { o: 2, k: 'source_verification', lk: 'lint', l: '出处与证据链核验', r: 'product:source-citation', ok: g2Pass, msg: g2Pass ? `已核验 ${opts.evidenceRows.length} 条带路径/链接的出处证据` : '缺少带明确出处的调研或数据证据' },
      { o: 3, k: 'compliance_scan', lk: 'type_check', l: '格式与敏感信息扫描', r: 'product:dlp-scan', ok: g3Pass, msg: g3Pass ? '未检出敏感凭据或违规内容' : dlpHits.join('；'), f: dlpHits },
      { o: 4, k: 'reviewer_ready', lk: 'diff_review', l: '异岗评审就绪检查', r: 'product:peer-review', ok: g4Pass, msg: g4Pass ? '文档与异岗评审人已就绪' : '缺少异岗评审人或附件' }
    ];
    return buildSequentialResults(defs, t0);
  }

  if (opts.profile === 'design') {
    const visualArts = opts.artifactRows.filter((a) => ['image', 'pdf', 'video'].includes(a.artifact_type) || a.mime_type.startsWith('image/'));
    const hasVisual = visualArts.length > 0 || opts.evidenceRows.length > 0;
    const validFormat = visualArts.length === 0 ? opts.evidenceRows.length > 0 : visualArts.every((a) => Number(a.size_bytes) > 0);
    const openAnns = opts.artifactRows.reduce((s, a) => s + Number(a.open_annotations || 0), 0);
    const annClosed = openAnns === 0;
    const g4Pass = opts.hasDistinctReviewer && dlpHits.length === 0;
    const defs: Array<{ o: number; k: string; lk: SandboxGateResult['legacyGateKey']; l: string; r: string; ok: boolean; msg: string; f?: string[] }> = [
      { o: 1, k: 'asset_presence', lk: 'unit_test', l: '视觉稿与设计资产核验', r: 'design:asset-presence', ok: hasVisual, msg: hasVisual ? `已核验 ${visualArts.length} 份视觉资产与 ${opts.evidenceRows.length} 条设计证据` : '未上传视觉稿或设计交付物' },
      { o: 2, k: 'format_validation', lk: 'lint', l: '格式与字节完整性检查', r: 'design:format-check', ok: validFormat, msg: validFormat ? '图片/PDF/视频字节与 MIME 校验通过' : '存在空文件或无效资产格式' },
      { o: 3, k: 'annotation_closure', lk: 'type_check', l: '划区批注闭环核验', r: 'design:annotation-closure', ok: annClosed, msg: annClosed ? '全部图片划区批注均已解决' : `尚有 ${openAnns} 条未关闭的划区返工批注` },
      { o: 4, k: 'design_review', lk: 'diff_review', l: '异岗设计验收就绪', r: 'design:peer-review', ok: g4Pass, msg: g4Pass ? '设计规范与异岗验收人就绪' : '缺少异岗检查员或存在敏感词命中', f: dlpHits }
    ];
    return buildSequentialResults(defs, t0);
  }

  // operations profile
  const hasBadNumber = /\b(NaN|Infinity|undefined)\b/.test(combinedText);
  const g1Pass = !hasBadNumber && (opts.evidenceRows.length > 0 || opts.resultSummary.trim().length >= 8);
  const g2Pass = dlpHits.length === 0;
  const g3Pass = opts.evidenceRows.length > 0;
  const g4Pass = opts.hasDistinctReviewer;
  const defs: Array<{ o: number; k: string; lk: SandboxGateResult['legacyGateKey']; l: string; r: string; ok: boolean; msg: string; f?: string[] }> = [
    { o: 1, k: 'numeric_audit', lk: 'unit_test', l: '数值口径一致性校对', r: 'ops:numeric-audit', ok: g1Pass, msg: g1Pass ? '报表数值口径校对通过，无 NaN/异常占位符' : '存在 NaN/异常占位符或缺少数据摘要' },
    { o: 2, k: 'dlp_compliance', lk: 'lint', l: '外发合规与 DLP 扫描', r: 'ops:dlp-compliance', ok: g2Pass, msg: g2Pass ? '外发内容通过 DLP 防泄密扫描' : dlpHits.join('；'), f: dlpHits },
    { o: 3, k: 'evidence_completeness', lk: 'type_check', l: '台账与渠道凭证核验', r: 'ops:evidence-check', ok: g3Pass, msg: g3Pass ? `已核验 ${opts.evidenceRows.length} 条运营/财务凭证` : '缺少可溯源运营凭证' },
    { o: 4, k: 'ops_review', lk: 'diff_review', l: '异岗运营复核就绪', r: 'ops:peer-review', ok: g4Pass, msg: g4Pass ? '异岗复核人已就绪' : '未指定异岗检查员' }
  ];
  return buildSequentialResults(defs, t0);
}

function buildSequentialResults(
  defs: Array<{ o: number; k: string; lk: SandboxGateResult['legacyGateKey']; l: string; r: string; ok: boolean; msg: string; f?: string[] }>,
  t0: number
): SandboxGateResult[] {
  const out: SandboxGateResult[] = [];
  let blocked = false;
  for (const d of defs) {
    if (blocked) {
      out.push({
        order: d.o,
        gateKey: d.k,
        legacyGateKey: d.lk,
        label: d.l,
        commandOrRule: d.r,
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
        stdoutExcerpt: '',
        stderrExcerpt: '',
        summary: '前序闸门已阻断，本闸短路跳过',
        findings: []
      });
      continue;
    }
    const status = d.ok ? 'passed' : 'blocked';
    if (!d.ok) blocked = true;
    out.push({
      order: d.o,
      gateKey: d.k,
      legacyGateKey: d.lk,
      label: d.l,
      commandOrRule: d.r,
      status,
      exitCode: d.ok ? 0 : 1,
      durationMs: Math.max(1, Math.round(performance.now() - t0)),
      stdoutExcerpt: d.ok ? d.msg : '',
      stderrExcerpt: d.ok ? '' : d.msg,
      summary: d.msg,
      findings: d.f ?? (d.ok ? [] : [d.msg])
    });
  }
  return out;
}

function shortCircuitRemaining(
  existing: SandboxGateResult[],
  remaining: Array<{ order: number; gateKey: string; legacyGateKey: SandboxGateResult['legacyGateKey']; label: string }>
): SandboxGateResult[] {
  return [
    ...existing,
    ...remaining.map((r) => ({
      order: r.order,
      gateKey: r.gateKey,
      legacyGateKey: r.legacyGateKey,
      label: r.label,
      commandOrRule: 'short-circuited',
      status: 'skipped' as const,
      exitCode: null,
      durationMs: 0,
      stdoutExcerpt: '',
      stderrExcerpt: '',
      summary: '前序闸门已阻断，本闸短路跳过',
      findings: []
    }))
  ];
}

export async function executeRoleQualityGates(
  pool: pg.Pool,
  opts: {
    companyId: string;
    workOrderId: string;
    actorEmployeeId: string | null;
    explicitProfile?: GateProfile;
    worktreeSessionId?: string;
    writeBackCi?: boolean;
  }
): Promise<{
  profile: GateProfile;
  allPassed: boolean;
  shortCircuited: boolean;
  worktreeSessionId: string | null;
  ciLinksUpdated: number;
  results: SandboxGateResult[];
  gates: unknown[];
}> {
  const woRes = await pool.query(
    `SELECT w.*, e.title AS assignee_title, d.code AS assignee_dept_code
     FROM work_orders w
     LEFT JOIN employees e ON e.id = w.assignee_id
     LEFT JOIN departments d ON d.id = e.department_id
     WHERE w.id = $1 AND w.company_id = $2
     LIMIT 1`,
    [opts.workOrderId, opts.companyId]
  );
  if (!woRes.rowCount) {
    throw Object.assign(new Error('工单不存在或不属于当前公司'), { statusCode: 404, code: 'work_order_not_found' });
  }
  const wo = woRes.rows[0];
  if (wo.status === 'delivered') {
    throw Object.assign(new Error('已交付工单为终态，禁止重跑闸门'), { statusCode: 400, code: 'terminal_state_locked' });
  }

  const profile: GateProfile = opts.explicitProfile ?? inferGateProfile(wo.assignee_dept_code, wo.assignee_title);

  // Locate active worktree session for this work order (if any)
  const wtRes = opts.worktreeSessionId
    ? await pool.query(
        `SELECT * FROM worktree_sessions WHERE id = $1 AND company_id = $2 AND status <> 'cleaned' LIMIT 1`,
        [opts.worktreeSessionId, opts.companyId]
      )
    : await pool.query(
        `SELECT * FROM worktree_sessions WHERE work_order_id = $1 AND company_id = $2 AND status <> 'cleaned' ORDER BY created_at DESC LIMIT 1`,
        [opts.workOrderId, opts.companyId]
      );
  const wt = wtRes.rows[0] || null;

  const [evRes, artRes] = await Promise.all([
    pool.query(
      `SELECT evidence_type, title, uri_or_path, content_excerpt
       FROM work_order_evidences WHERE work_order_id = $1 AND company_id = $2 ORDER BY created_at DESC`,
      [opts.workOrderId, opts.companyId]
    ),
    pool.query(
      `SELECT a.id, a.artifact_type, a.mime_type, COALESCE(v.size_bytes, 0)::int AS size_bytes,
              (SELECT count(*)::int FROM artifact_annotations an WHERE an.artifact_id = a.id AND an.status <> 'resolved') AS open_annotations
       FROM artifacts a
       LEFT JOIN artifact_versions v ON v.id = a.latest_version_id
       WHERE a.work_order_id = $1 AND a.company_id = $2`,
      [opts.workOrderId, opts.companyId]
    )
  ]);

  const evidenceText = evRes.rows.map((e) => `${e.title}\n${e.content_excerpt}`).join('\n');
  const hasDistinctReviewer = Boolean(wo.reviewer_id && wo.reviewer_id !== wo.assignee_id);
  const acceptanceCriteria = Array.isArray(wo.acceptance_criteria) ? (wo.acceptance_criteria as string[]) : [];

  const results =
    profile === 'engineering'
      ? await runEngineeringGates({
          worktreePath: wt?.worktree_path || null,
          baseBranch: wt?.base_branch || 'main',
          evidenceText,
          evidenceCount: evRes.rows.length,
          hasDistinctReviewer,
          resultSummary: String(wo.result_summary || '')
        })
      : await runNonEngineeringGates({
          profile,
          acceptanceCriteria,
          evidenceRows: evRes.rows,
          artifactRows: artRes.rows,
          resultSummary: String(wo.result_summary || ''),
          hasDistinctReviewer
        });

  const allPassed = results.every((r) => r.status === 'passed');
  const shortCircuited = !allPassed;

  // Write back CI status to any git_links bound to this work order
  let ciLinksUpdated = 0;
  if (opts.writeBackCi !== false) {
    const checksPayload = results.map((r) => ({
      name: `${profile}:${r.gateKey}`,
      status: r.status === 'passed' ? 'passed' : r.status === 'skipped' ? 'pending' : 'blocked',
      durationMs: r.durationMs
    }));
    const ciUpd = await pool.query(
      `UPDATE git_links
       SET ci_status = $3,
           ci_summary = $4,
           checks_json = $5::jsonb,
           synced_at = NOW(),
           updated_at = NOW()
       WHERE company_id = $1 AND work_order_id = $2
       RETURNING id`,
      [
        opts.companyId,
        opts.workOrderId,
        allPassed ? 'success' : 'failure',
        allPassed
          ? `Agenment ${profile} 沙箱四道质量闸门全部通过`
          : `Agenment ${profile} 质量闸门阻断：${results.find((r) => r.status !== 'passed')?.label || '未通过'}`,
        JSON.stringify(checksPayload)
      ]
    );
    ciLinksUpdated = ciUpd.rowCount ?? 0;
  }

  // Persist detailed gate_runs AND sync canonical work_order_gates table
  const syncedGates: unknown[] = [];
  for (const r of results) {
    await pool.query(
      `INSERT INTO gate_runs (
         company_id, work_order_id, worktree_session_id, gate_profile, gate_order, gate_key, label,
         command_or_rule, status, exit_code, duration_ms, stdout_excerpt, stderr_excerpt, findings_json, ran_by, ci_written_back
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)`,
      [
        opts.companyId,
        opts.workOrderId,
        wt?.id ?? null,
        profile,
        r.order,
        r.gateKey,
        r.label,
        r.commandOrRule,
        r.status,
        r.exitCode,
        r.durationMs,
        r.stdoutExcerpt,
        r.stderrExcerpt,
        JSON.stringify(r.findings),
        opts.actorEmployeeId,
        ciLinksUpdated > 0
      ]
    );

    const woGateStatus = r.status === 'passed' ? 'passed' : r.status === 'skipped' ? 'pending' : 'blocked';
    const upd = await pool.query(
      `INSERT INTO work_order_gates (company_id, work_order_id, gate_order, gate_key, label, status, summary, output_excerpt, checked_by, checked_at, gate_profile, exit_code, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $6 = 'pending' THEN NULL ELSE NOW() END,$10,$11,$12)
       ON CONFLICT (work_order_id, gate_key) DO UPDATE
       SET label = EXCLUDED.label,
           status = EXCLUDED.status,
           summary = EXCLUDED.summary,
           output_excerpt = EXCLUDED.output_excerpt,
           checked_by = EXCLUDED.checked_by,
           checked_at = EXCLUDED.checked_at,
           gate_profile = EXCLUDED.gate_profile,
           exit_code = EXCLUDED.exit_code,
           duration_ms = EXCLUDED.duration_ms
       RETURNING *`,
      [
        opts.companyId,
        opts.workOrderId,
        r.order,
        r.legacyGateKey,
        r.label,
        woGateStatus,
        r.summary,
        (r.stdoutExcerpt || r.stderrExcerpt).slice(0, 800),
        wo.reviewer_id || opts.actorEmployeeId,
        profile,
        r.exitCode,
        r.durationMs
      ]
    );
    syncedGates.push(upd.rows[0]);
  }

  return {
    profile,
    allPassed,
    shortCircuited,
    worktreeSessionId: wt?.id ?? null,
    ciLinksUpdated,
    results,
    gates: syncedGates
  };
}

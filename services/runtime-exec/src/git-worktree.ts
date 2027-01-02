import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

export function getWorktreeRootDir(): string {
  return path.resolve(process.env.AGENMENT_WORKTREE_ROOT || path.join(os.tmpdir(), 'agenment-git-workspaces'));
}

export function sanitizeSegment(input: string, maxLen = 64): string {
  const cleaned = input.trim().replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw Object.assign(new Error(`非法标识段：${input}`), { statusCode: 400, code: 'invalid_identifier' });
  }
  return cleaned.slice(0, maxLen);
}

export function sanitizeBranchName(branch: string): string {
  const b = branch.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{1,100}$/.test(b) || b.includes('..') || b.endsWith('/') || b.endsWith('.lock')) {
    throw Object.assign(new Error(`非法的 Git 分支名：${branch}`), { statusCode: 400, code: 'invalid_branch_name' });
  }
  return b;
}

export function assertPathInsideRoot(targetPath: string, rootPath: string): string {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw Object.assign(new Error('检测到越界路径访问，已拒绝'), { statusCode: 400, code: 'path_traversal_blocked' });
  }
  return resolvedTarget;
}

export async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 15000
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const t0 = performance.now();
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Agenment Bot',
        GIT_AUTHOR_EMAIL: 'bot@agenment.internal',
        GIT_COMMITTER_NAME: 'Agenment Bot',
        GIT_COMMITTER_EMAIL: 'bot@agenment.internal'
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

/**
 * Ensures a real local Git repository exists under AGENMENT_WORKTREE_ROOT for a company's repo binding.
 * Never allows arbitrary host filesystem traversal outside the managed workspace root.
 */
export async function ensureManagedGitRepo(opts: {
  companyId: string;
  repoFullName: string;
  defaultBranch?: string;
  initialFiles?: Record<string, string>;
}): Promise<{ repoPath: string; defaultBranch: string; headSha: string }> {
  const root = getWorktreeRootDir();
  const safeComp = sanitizeSegment(opts.companyId, 40);
  const safeRepo = sanitizeSegment(opts.repoFullName.replace(/\//g, '__'), 80);
  const defaultBranch = sanitizeBranchName(opts.defaultBranch || 'main');
  const repoPath = assertPathInsideRoot(path.join(root, safeComp, 'repos', safeRepo), root);

  await fs.mkdir(repoPath, { recursive: true });
  const gitDirExists = await fs
    .stat(path.join(repoPath, '.git'))
    .then(() => true)
    .catch(() => false);

  if (!gitDirExists) {
    const initRes = await runGit(repoPath, ['init', '-b', defaultBranch]);
    if (!initRes.ok) {
      // Fallback for older git versions without -b
      await runGit(repoPath, ['init']);
      await runGit(repoPath, ['checkout', '-B', defaultBranch]);
    }
    await runGit(repoPath, ['config', 'user.name', 'Agenment Bot']);
    await runGit(repoPath, ['config', 'user.email', 'bot@agenment.internal']);

    const defaultFiles: Record<string, string> = opts.initialFiles ?? {
      'README.md': `# ${opts.repoFullName}\n\nManaged by Agenment runtime-exec-svc.\n`,
      'src/index.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
      'tests/index.test.mjs':
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index.mjs';\n\ntest('add works', () => {\n  assert.equal(add(2, 3), 5);\n});\n"
    };

    for (const [relPath, content] of Object.entries(defaultFiles)) {
      const target = assertPathInsideRoot(path.join(repoPath, relPath), repoPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    }
    await runGit(repoPath, ['add', '.']);
    await runGit(repoPath, ['commit', '-m', 'chore: initialize managed repository']);
  }

  const headRes = await runGit(repoPath, ['rev-parse', 'HEAD']);
  return {
    repoPath,
    defaultBranch,
    headSha: headRes.stdout.trim()
  };
}

export async function createGitWorktree(opts: {
  companyId: string;
  repoPath: string;
  branchName: string;
  baseBranch: string;
  sessionSlug: string;
}): Promise<{ worktreePath: string; branchName: string; baseSha: string }> {
  const root = getWorktreeRootDir();
  assertPathInsideRoot(opts.repoPath, root);
  const safeComp = sanitizeSegment(opts.companyId, 40);
  const safeSlug = sanitizeSegment(opts.sessionSlug, 64);
  const branchName = sanitizeBranchName(opts.branchName);
  const baseBranch = sanitizeBranchName(opts.baseBranch);

  const worktreePath = assertPathInsideRoot(path.join(root, safeComp, 'worktrees', safeSlug), root);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  await runGit(opts.repoPath, ['worktree', 'prune']);

  // Check if branch already exists; if so, attach it, else create from baseBranch
  const branchExists = (await runGit(opts.repoPath, ['rev-parse', '--verify', `refs/heads/${branchName}`])).ok;
  const addArgs = branchExists
    ? ['worktree', 'add', worktreePath, branchName]
    : ['worktree', 'add', '-b', branchName, worktreePath, baseBranch];

  const addRes = await runGit(opts.repoPath, addArgs);
  if (!addRes.ok) {
    throw Object.assign(new Error(`创建 Git worktree 失败：${addRes.stderr.trim() || addRes.stdout.trim()}`), {
      statusCode: 500,
      code: 'git_worktree_add_failed'
    });
  }

  const shaRes = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  return {
    worktreePath,
    branchName,
    baseSha: shaRes.stdout.trim()
  };
}

export async function writeAndCommitInWorktree(opts: {
  worktreePath: string;
  files: Array<{ relativePath: string; content: string }>;
  commitMessage?: string;
}): Promise<{ commitSha: string; changedFiles: string[] }> {
  const root = getWorktreeRootDir();
  assertPathInsideRoot(opts.worktreePath, root);

  const changedFiles: string[] = [];
  for (const f of opts.files) {
    const cleanRel = f.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('.git/')) {
      throw Object.assign(new Error(`非法相对文件路径：${f.relativePath}`), { statusCode: 400, code: 'invalid_file_path' });
    }
    const target = assertPathInsideRoot(path.join(opts.worktreePath, cleanRel), opts.worktreePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, f.content, 'utf8');
    changedFiles.push(cleanRel);
  }

  if (opts.commitMessage) {
    await runGit(opts.worktreePath, ['add', '--', ...changedFiles]);
    await runGit(opts.worktreePath, ['commit', '-m', opts.commitMessage]);
  }
  const sha = (await runGit(opts.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { commitSha: sha, changedFiles };
}

/**
 * Performs a real 3-way merge conflict pre-check between baseBranch and targetBranch using `git merge-tree`.
 */
export async function checkBranchMergeConflicts(opts: {
  repoPath: string;
  baseBranch: string;
  targetBranch: string;
}): Promise<{ hasConflicts: boolean; conflictingFiles: string[]; summary: string }> {
  const root = getWorktreeRootDir();
  assertPathInsideRoot(opts.repoPath, root);
  const base = sanitizeBranchName(opts.baseBranch);
  const target = sanitizeBranchName(opts.targetBranch);

  // Modern git (2.38+): git merge-tree --write-tree --name-only <base> <target>
  const mt = await runGit(opts.repoPath, ['merge-tree', '--write-tree', '--name-only', base, target]);
  if (mt.ok) {
    return {
      hasConflicts: false,
      conflictingFiles: [],
      summary: `分支 ${target} 与 ${base} 变基/合并预检无冲突`
    };
  }

  // Parse conflicting filenames from merge-tree stdout
  const lines = mt.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const conflictingFiles = new Set<string>();
  for (const line of lines) {
    const conflictMatch = line.match(/CONFLICT \([^)]+\): .* in (.+)$/);
    if (conflictMatch?.[1]) {
      conflictingFiles.add(conflictMatch[1].trim());
    } else if (!line.startsWith('Auto-merging') && !/^[0-9a-f]{40}$/.test(line) && !line.startsWith('CONFLICT')) {
      if (line.includes('/') || line.includes('.')) conflictingFiles.add(line);
    }
  }

  // Fallback for older git versions without --write-tree
  if (mt.stderr.includes('unknown option') || mt.stderr.includes('usage:')) {
    const mb = await runGit(opts.repoPath, ['merge-base', base, target]);
    if (mb.ok && mb.stdout.trim()) {
      const legacy = await runGit(opts.repoPath, ['merge-tree', mb.stdout.trim(), base, target]);
      const hasMarkers = legacy.stdout.includes('<<<<<<<') || legacy.stdout.includes('changed in both');
      const legacyFiles = Array.from(legacy.stdout.matchAll(/^\s+our\s+\d+\s+[0-9a-f]+\s+(.+)$/gm)).map((m) => m[1].trim());
      return {
        hasConflicts: hasMarkers,
        conflictingFiles: legacyFiles,
        summary: hasMarkers
          ? `检测到与 ${base} 存在合并冲突（${legacyFiles.join('、') || '见 merge-tree 输出'}）`
          : `分支 ${target} 与 ${base} 合并预检无冲突`
      };
    }
  }

  const fileList = Array.from(conflictingFiles);
  return {
    hasConflicts: true,
    conflictingFiles: fileList,
    summary: `分支 ${target} 与 ${base} 存在合并冲突：${fileList.length > 0 ? fileList.join('、') : (mt.stdout || mt.stderr).slice(0, 200)}`
  };
}

export async function removeGitWorktree(opts: { repoPath: string; worktreePath: string }): Promise<void> {
  const root = getWorktreeRootDir();
  assertPathInsideRoot(opts.repoPath, root);
  assertPathInsideRoot(opts.worktreePath, root);
  await runGit(opts.repoPath, ['worktree', 'remove', '--force', opts.worktreePath]);
  await fs.rm(opts.worktreePath, { recursive: true, force: true }).catch(() => undefined);
  await runGit(opts.repoPath, ['worktree', 'prune']);
}

export function detectLockedPathOverlaps(
  requestedPaths: string[],
  existingSessions: Array<{ id: string; branch_name: string; employee_name?: string | null; locked_paths_json: unknown }>
): Array<{ sessionId: string; branchName: string; employeeName: string; overlappingPaths: string[] }> {
  const normalize = (p: string) => p.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const reqNorm = requestedPaths.map(normalize).filter(Boolean);
  if (reqNorm.length === 0) return [];

  const overlaps: Array<{ sessionId: string; branchName: string; employeeName: string; overlappingPaths: string[] }> = [];
  for (const sess of existingSessions) {
    const raw = Array.isArray(sess.locked_paths_json) ? (sess.locked_paths_json as string[]) : [];
    const sessNorm = raw.map(normalize).filter(Boolean);
    const matched = new Set<string>();
    for (const a of reqNorm) {
      for (const b of sessNorm) {
        if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
          matched.add(a);
        }
      }
    }
    if (matched.size > 0) {
      overlaps.push({
        sessionId: sess.id,
        branchName: sess.branch_name,
        employeeName: sess.employee_name || '同事',
        overlappingPaths: Array.from(matched)
      });
    }
  }
  return overlaps;
}

import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const GIT_CACHE_LIMIT = 128;
const gitCache = new Map();

const OPERATION_MARKERS = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['BISECT_LOG', 'bisect']
];

function normalizeSlash(value = '') {
  return String(value || '').replace(/\\/g, '/');
}

function isAntigravityWorktreePath(targetPath = '') {
  return /\/worktrees\/[^/]+\/[^/]+\/?$/i.test(normalizeSlash(targetPath));
}

function inferWorktreeName(targetPath = '') {
  const clean = normalizeSlash(targetPath).replace(/\/+$/, '');
  return clean ? basename(clean) : '';
}

function fileStamp(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function readSmallText(filePath, maxBytes = 8192) {
  try {
    const text = readFileSync(filePath, 'utf8');
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  } catch {
    return '';
  }
}

function findNearestGitEntry(startPath) {
  let current = resolve(startPath);
  for (let depth = 0; depth < 12; depth++) {
    const candidate = join(current, '.git');
    try {
      const st = lstatSync(candidate);
      if (st.isDirectory() || st.isFile()) {
        return { dotGit: candidate, gitRootPath: current, isFile: st.isFile() };
      }
    } catch { /* Continue upward. */ }
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return null;
}

function detectOperation(gitDir) {
  for (const [marker, op] of OPERATION_MARKERS) {
    if (existsSync(join(gitDir, marker))) return op;
  }
  return '';
}

function parseHeadContent(rawHead = '') {
  const line = String(rawHead || '').split(/\r?\n/)[0]?.trim() || '';
  if (!line) return { branch: '', detached: false, headSha: '' };
  const refMatch = line.match(/^ref:\s*(.+)$/i);
  if (refMatch) {
    const ref = refMatch[1].trim();
    const branch = ref.startsWith('refs/heads/')
      ? ref.slice('refs/heads/'.length)
      : ref.replace(/^refs\//, '');
    return { branch, detached: false, headSha: '' };
  }
  if (/^[0-9a-f]{7,64}$/i.test(line)) {
    return { branch: '', detached: true, headSha: line.slice(0, 7) };
  }
  return { branch: line, detached: false, headSha: '' };
}

function readGitDirState(gitDir) {
  const headPath = join(gitDir, 'HEAD');
  const headStamp = fileStamp(headPath);
  const op = detectOperation(gitDir);
  const cacheKey = `${gitDir}|${op}`;
  const cached = gitCache.get(cacheKey);
  if (headStamp && cached?.headStamp === headStamp) {
    gitCache.delete(cacheKey);
    gitCache.set(cacheKey, cached);
    return cached.value;
  }
  const head = parseHeadContent(readSmallText(headPath, 1024));
  const value = { ...head, operation: op };
  if (headStamp) {
    gitCache.delete(cacheKey);
    if (gitCache.size >= GIT_CACHE_LIMIT) gitCache.delete(gitCache.keys().next().value);
    gitCache.set(cacheKey, { headStamp, value });
  }
  return value;
}

export function clearGitContextCache() {
  gitCache.clear();
}

export function inspectWorkspaceGit(workspacePath = '', { gitRootPath = '', recordedBranch = '', worktreeId = '' } = {}) {
  const primaryPath = String(workspacePath || gitRootPath || '').trim();
  const startPath = String(gitRootPath || workspacePath || '').trim();
  if (!startPath) return null;

  const recorded = String(recordedBranch || '').trim();
  const wtId = String(worktreeId || '').trim();

  if (!existsSync(startPath)) {
    if (!recorded && !wtId) return null;
    const isWt = Boolean(wtId || isAntigravityWorktreePath(primaryPath || startPath));
    const folderName = inferWorktreeName(primaryPath || startPath);
    return {
      available: false,
      missing: true,
      isWorktree: isWt,
      worktreeName: isWt ? folderName : '',
      repoName: folderName,
      folderName,
      branch: recorded,
      recordedBranch: recorded,
      detached: false,
      headSha: '',
      operation: '',
      path: primaryPath || startPath,
      gitRootPath: ''
    };
  }

  const found = findNearestGitEntry(startPath);
  if (!found) {
    if (!recorded) return null;
    const folderName = inferWorktreeName(primaryPath || startPath);
    return {
      available: false,
      missing: false,
      isWorktree: Boolean(wtId),
      worktreeName: wtId ? folderName : '',
      repoName: folderName,
      folderName,
      branch: recorded,
      recordedBranch: recorded,
      detached: false,
      headSha: '',
      operation: '',
      path: primaryPath || startPath,
      gitRootPath: ''
    };
  }

  let gitDir = found.dotGit;
  let isWorktree = false;
  let repoName = basename(found.gitRootPath);

  if (found.isFile) {
    const rawDotGit = readSmallText(found.dotGit, 2048);
    const match = rawDotGit.match(/^gitdir:\s*(.+)$/im);
    if (!match) {
      if (!recorded) return null;
      const folderName = inferWorktreeName(primaryPath || found.gitRootPath);
      return {
        available: false,
        missing: false,
        isWorktree: Boolean(wtId),
        worktreeName: wtId ? folderName : '',
        repoName,
        folderName,
        branch: recorded,
        recordedBranch: recorded,
        detached: false,
        headSha: '',
        operation: '',
        path: primaryPath || found.gitRootPath,
        gitRootPath: found.gitRootPath
      };
    }
    gitDir = resolve(dirname(found.dotGit), match[1].trim());
    const normalizedGitDir = normalizeSlash(gitDir);
    const isSubmodule = /\/\.git\/modules(?:\/|$)/i.test(normalizedGitDir);
    const isWorktreeDir = /\/\.git\/worktrees\/([^/]+)\/?$/i.test(normalizedGitDir);
    const hasCommondir = existsSync(join(gitDir, 'commondir'));
    isWorktree = !isSubmodule && (isWorktreeDir || hasCommondir || Boolean(wtId));
    if (isWorktree && hasCommondir) {
      const commonRel = readSmallText(join(gitDir, 'commondir'), 1024).split(/\r?\n/)[0]?.trim() || '';
      if (commonRel) {
        const commonDir = resolve(gitDir, commonRel);
        const commonParent = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
        const inferredRepo = basename(commonParent);
        if (inferredRepo) repoName = inferredRepo;
      }
    }
  } else if (wtId) {
    isWorktree = true;
  }

  const headState = readGitDirState(gitDir);
  const folderName = inferWorktreeName(primaryPath || found.gitRootPath);
  const worktreeName = isWorktree ? (inferWorktreeName(found.gitRootPath) || folderName || basename(gitDir)) : '';

  return {
    available: Boolean(headState.branch || headState.headSha),
    missing: false,
    isWorktree,
    worktreeName,
    repoName,
    folderName,
    branch: headState.branch,
    recordedBranch: recorded,
    detached: headState.detached,
    headSha: headState.headSha,
    operation: headState.operation,
    path: primaryPath || found.gitRootPath,
    gitRootPath: found.gitRootPath
  };
}

export function gitContextSignature(git) {
  if (!git || typeof git !== 'object') return '';
  return [
    git.available ? 1 : 0,
    git.missing ? 1 : 0,
    git.isWorktree ? 1 : 0,
    git.worktreeName || '',
    git.repoName || '',
    git.folderName || '',
    git.branch || '',
    git.recordedBranch || '',
    git.detached ? 1 : 0,
    git.headSha || '',
    git.operation || '',
    git.path || ''
  ].join(':');
}

export function enrichWorkspaceGit(workspace) {
  if (!workspace || typeof workspace !== 'object') return workspace;
  const list = Array.isArray(workspace.workspaces) && workspace.workspaces.length
    ? workspace.workspaces
    : (workspace.path || workspace.gitRootPath ? [workspace] : []);
  if (!list.length) return workspace;

  const worktreeId = String(workspace.worktreeId || '').trim();
  const folders = [];
  let primary = null;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const itemPath = String(item.path || '').trim();
    const gitRootPath = String(item.gitRootPath || '').trim();
    const recordedBranch = String(item.recordedBranch || '').trim();
    const git = inspectWorkspaceGit(itemPath, {
      gitRootPath,
      recordedBranch,
      worktreeId: folders.length === 0 ? worktreeId : ''
    });
    if (git) {
      if (!primary) primary = git;
      folders.push({
        name: item.name || git.folderName || git.repoName || '',
        path: itemPath || git.path,
        git
      });
    }
  }

  const gitSig = folders.map(f => `${f.name}:${gitContextSignature(f.git)}`).join('|');
  return {
    ...workspace,
    git: primary,
    folders,
    gitSig
  };
}

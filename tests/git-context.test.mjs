import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearGitContextCache, enrichWorkspaceGit, inspectWorkspaceGit } from '../lib/git-context.mjs';
import { decodeWorkspaceDetails } from '../lib/database.mjs';

const varint = value => {
  const bytes = [];
  let n = BigInt(value);
  do {
    let b = Number(n & 127n);
    n >>= 7n;
    if (n) b |= 128;
    bytes.push(b);
  } while (n);
  return Buffer.from(bytes);
};
const integer = (n, value) => Buffer.concat([varint(n * 8), varint(value)]);
const bytesField = (n, value) => {
  const buf = Buffer.from(value);
  return Buffer.concat([varint(n * 8 + 2), varint(buf.length), buf]);
};
const concat = (...parts) => Buffer.concat(parts);

test('inspectWorkspaceGit handles local repo, subfolder lookup, and HEAD updates', () => {
  clearGitContextCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-git-local-'));
  try {
    const repoDir = join(root, 'my-repo');
    const subDir = join(repoDir, 'packages', 'web');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const localRes = inspectWorkspaceGit(repoDir, { recordedBranch: 'main' });
    assert.equal(localRes.available, true);
    assert.equal(localRes.missing, false);
    assert.equal(localRes.isWorktree, false);
    assert.equal(localRes.worktreeName, '');
    assert.equal(localRes.repoName, 'my-repo');
    assert.equal(localRes.folderName, 'my-repo');
    assert.equal(localRes.branch, 'main');

    const subRes = inspectWorkspaceGit(subDir);
    assert.equal(subRes.isWorktree, false);
    assert.equal(subRes.repoName, 'my-repo');
    assert.equal(subRes.folderName, 'web');
    assert.equal(subRes.branch, 'main');

    // Simulate branch switch on disk (size & mtime change)
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/composer-worktree-branch\n', 'utf8');
    const switched = inspectWorkspaceGit(repoDir, { recordedBranch: 'main' });
    assert.equal(switched.branch, 'feat/composer-worktree-branch');
    assert.equal(switched.recordedBranch, 'main');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspectWorkspaceGit distinguishes absolute/relative worktrees from submodules', () => {
  clearGitContextCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-git-wt-'));
  try {
    const mainRepo = join(root, 'agy-powertools');
    const wtGitDir = join(mainRepo, '.git', 'worktrees', 'composer-worktree-branch');
    const wtDir = join(root, 'worktrees', 'composer-worktree-branch');
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/composer-worktree-branch\n', 'utf8');
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const absRes = inspectWorkspaceGit(wtDir);
    assert.equal(absRes.isWorktree, true);
    assert.equal(absRes.worktreeName, 'composer-worktree-branch');
    assert.equal(absRes.repoName, 'agy-powertools');
    assert.equal(absRes.branch, 'feat/composer-worktree-branch');

    // Relative gitdir (Git 2.48+ worktree.useRelativePaths)
    const relWtGitDir = join(mainRepo, '.git', 'worktrees', 'rel-wt');
    const relWtDir = join(root, 'worktrees', 'rel-wt');
    mkdirSync(relWtGitDir, { recursive: true });
    mkdirSync(relWtDir, { recursive: true });
    writeFileSync(join(relWtGitDir, 'HEAD'), 'ref: refs/heads/rel-branch\n', 'utf8');
    writeFileSync(join(relWtGitDir, 'commondir'), '../..\n', 'utf8');
    writeFileSync(join(relWtDir, '.git'), 'gitdir: ../../agy-powertools/.git/worktrees/rel-wt\n', 'utf8');

    const relRes = inspectWorkspaceGit(relWtDir);
    assert.equal(relRes.isWorktree, true);
    assert.equal(relRes.worktreeName, 'rel-wt');
    assert.equal(relRes.repoName, 'agy-powertools');
    assert.equal(relRes.branch, 'rel-branch');

    // Git submodule (.git file pointing to /.git/modules/<name>) must NOT be flagged as worktree
    const submodGitDir = join(mainRepo, '.git', 'modules', 'vendor-lib');
    const submodDir = join(mainRepo, 'vendor', 'vendor-lib');
    mkdirSync(submodGitDir, { recursive: true });
    mkdirSync(submodDir, { recursive: true });
    writeFileSync(join(submodGitDir, 'HEAD'), 'ref: refs/heads/v1\n', 'utf8');
    writeFileSync(join(submodDir, '.git'), `gitdir: ${submodGitDir}\n`, 'utf8');

    const submodRes = inspectWorkspaceGit(submodDir);
    assert.equal(submodRes.isWorktree, false);
    assert.equal(submodRes.branch, 'v1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspectWorkspaceGit detects detached HEAD, rebase/merge operations, missing worktrees, and non-git folders', () => {
  clearGitContextCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-git-ops-'));
  try {
    const repoDir = join(root, 'ops-repo');
    mkdirSync(join(repoDir, '.git', 'rebase-merge'), { recursive: true });
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'f59b9b1459c500be961a741d5ecc5504f67e9ff8\n', 'utf8');

    const rebaseRes = inspectWorkspaceGit(repoDir);
    assert.equal(rebaseRes.detached, true);
    assert.equal(rebaseRes.headSha, 'f59b9b1');
    assert.equal(rebaseRes.branch, '');
    assert.equal(rebaseRes.operation, 'rebase');

    rmSync(join(repoDir, '.git', 'rebase-merge'), { recursive: true, force: true });
    writeFileSync(join(repoDir, '.git', 'MERGE_HEAD'), 'deadbeef\n', 'utf8');
    const mergeRes = inspectWorkspaceGit(repoDir);
    assert.equal(mergeRes.operation, 'merge');

    // Missing worktree falls back to recordedBranch + missing=true
    const missingPath = join(root, 'worktrees', 'agy-powertools', 'deleted-wt');
    const missingRes = inspectWorkspaceGit(missingPath, { recordedBranch: 'feat/old', worktreeId: 'wt-uuid-1' });
    assert.equal(missingRes.missing, true);
    assert.equal(missingRes.available, false);
    assert.equal(missingRes.isWorktree, true);
    assert.equal(missingRes.worktreeName, 'deleted-wt');
    assert.equal(missingRes.branch, 'feat/old');

    // Non-git local folder without recordedBranch returns null
    const plainDir = join(root, 'plain-notes');
    mkdirSync(plainDir, { recursive: true });
    assert.equal(inspectWorkspaceGit(plainDir), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('decodeWorkspaceDetails extracts multi-folder workspaces, recordedBranch, and worktreeId while enrichWorkspaceGit aggregates gitSig', () => {
  clearGitContextCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-git-multi-'));
  try {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    writeFileSync(join(repoA, '.git', 'HEAD'), 'ref: refs/heads/feat/alpha\n', 'utf8');
    writeFileSync(join(repoB, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const uriA = 'file:///' + repoA.replace(/\\/g, '/').replace(/^\/+/, '');
    const uriB = 'file:///' + repoB.replace(/\\/g, '/').replace(/^\/+/, '');
    const blob = concat(
      bytesField(1, concat(bytesField(1, uriA), bytesField(2, uriA), bytesField(3, bytesField(1, 'org/repo-a')), bytesField(4, 'main'))),
      bytesField(1, concat(bytesField(1, uriB), bytesField(2, uriB), bytesField(4, 'main'))),
      bytesField(18, 'proj-123'),
      bytesField(19, 'wt-456')
    );

    const decoded = decodeWorkspaceDetails(blob);
    assert.equal(decoded.name, 'repo-a');
    assert.equal(decoded.path, repoA.replace(/\\/g, '/'));
    assert.equal(decoded.projectId, 'proj-123');
    assert.equal(decoded.worktreeId, 'wt-456');
    assert.equal(decoded.recordedBranch, 'main');
    assert.equal(decoded.workspaces.length, 2);

    const enriched = enrichWorkspaceGit(decoded);
    assert.equal(enriched.git.branch, 'feat/alpha');
    assert.equal(enriched.git.isWorktree, true);
    assert.equal(enriched.folders.length, 2);
    assert.equal(enriched.folders[1].git.branch, 'main');
    const sig1 = enriched.gitSig;
    assert.ok(sig1.includes('feat/alpha'));

    writeFileSync(join(repoA, '.git', 'HEAD'), 'ref: refs/heads/feat/beta\n', 'utf8');
    const enriched2 = enrichWorkspaceGit(decoded);
    assert.notEqual(enriched2.gitSig, sig1);
    assert.equal(enriched2.git.branch, 'feat/beta');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyCommand } from '../lib/gated-commands.mjs';
import { handle } from '../scripts/hook-gated-cmd.mjs';

const GATED_SCRIPT = fileURLToPath(new URL('../scripts/hook-gated-cmd.mjs', import.meta.url));

const MUST_ASK = [
  ['git merge --ff-only feature/t3-5', 'git-merge'],
  ['git -C "E:\\Coding Workspace\\Tracking" merge main', 'git-merge'],
  ['git pull origin main', 'git-merge'],
  ['git rebase main', 'git-merge'],
  ['git cherry-pick abc1234', 'git-merge'],
  ['git fetch . t3.4-planner:master', 'git-merge'],
  ['git fetch origin +feat:refs/heads/main', 'git-merge'],
  ['git branch -D old-feature', 'git-merge'],
  ['git branch -f master HEAD', 'git-merge'],
  ['git push origin main', 'git-push'],
  ['git push --force-with-lease', 'git-push'],
  ['git reset --hard HEAD~1', 'git-destructive'],
  ['git clean -fd', 'git-destructive'],
  ['git clean -xdf', 'git-destructive'],
  ['git checkout -- .', 'git-destructive'],
  ['git checkout --force main', 'git-destructive'],
  ['git restore .', 'git-destructive'],
  ['git restore --worktree .', 'git-destructive'],
  ['git stash drop', 'git-destructive'],
  ['git stash clear', 'git-destructive'],
  ['rm -rf dist/', 'destructive-delete'],
  ['rm -fr ./tmp', 'destructive-delete'],
  ['Remove-Item -Path .\\dist -Recurse -Force', 'destructive-delete'],
  ['wrangler deploy', 'deploy-release'],
  ['npx wrangler pages deploy ./out', 'deploy-release'],
  ['vercel --prod', 'deploy-release'],
  ['fly deploy', 'deploy-release'],
  ['supabase functions deploy auth', 'deploy-release'],
  ['supabase db push', 'migration-db'],
  ['npx prisma migrate deploy', 'migration-db'],
  ['alembic upgrade head', 'migration-db'],
  ['docker volume rm data_vol', 'destructive-delete'],
  ['docker system prune -f', 'destructive-delete'],
  ['psql -c "DROP TABLE users;"', 'migration-db'],
  ['echo ok && git merge dev', 'git-merge'],
  ['bash -c "git push origin main"', 'git-push'],
  ['pwsh -Command "git reset --hard"', 'git-destructive'],
  ['echo $(git push origin main)', 'git-push'],
  ['"C:\\Program Files\\Git\\cmd\\git.exe" merge dev', 'git-merge'],
];

const MUST_PASS = [
  'git status',
  'git diff --stat',
  'git log -5 --oneline',
  'git add src/app.js',
  'git commit -m "guard against git merge and git push without go"',
  'git fetch',
  'git fetch origin',
  'git fetch https://github.com/org/repo.git',
  'git fetch git@github.com:org/repo.git',
  'git -C C:\\Users\\itssi\\repo fetch origin',
  'git push --dry-run origin main',
  'git push -n origin main',
  'git clean -n',
  'git clean -nd',
  'git branch -a',
  'git branch -d merged-branch',
  'git checkout -b new-feature',
  'git restore --staged .',
  'git reset --soft HEAD~1',
  'git merge --help',
  'npm install lodash',
  'pip install pytest',
  'npm test',
  'go test ./...',
  'node --test "guard/test/*.test.mjs"',
  'grep "git push" CLAUDE.md',
  'Remove-Item .\\dist -Recurse -Force -WhatIf',
  'kubectl apply -f manifest.yaml --dry-run=client',
  "cat <<'EOF'\ngit merge main\ngit push --force\nrm -rf /\nEOF",
];

test('classifyCommand catches all required gated/destructive commands', () => {
  for (const [cmd, expectedCategory] of MUST_ASK) {
    const match = classifyCommand(cmd);
    assert.ok(match, `Expected gated match for: ${cmd}`);
    assert.equal(match.category, expectedCategory, `Wrong category for: ${cmd}`);
  }
});

test('classifyCommand passes safe, dry-run, commit, install, and quoted-text commands', () => {
  for (const cmd of MUST_PASS) {
    const match = classifyCommand(cmd);
    assert.equal(match, null, `Unexpected gated match (${match?.rule}) for: ${cmd}`);
  }
});

test('hook-gated-cmd returns PreToolUse permissionDecision: ask for Bash and PowerShell', () => {
  const bashOut = handle({ tool_name: 'Bash', tool_input: { command: 'git fetch . t3.4-planner:master' } });
  assert.equal(bashOut.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(bashOut.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(bashOut.hookSpecificOutput.permissionDecisionReason, /git fetch refspec/);

  const psOut = handle({ tool_name: 'PowerShell', tool_input: { command: 'git merge --ff-only t3.5' } });
  assert.equal(psOut.hookSpecificOutput.permissionDecision, 'ask');

  const safeOut = handle({ tool_name: 'Bash', tool_input: { command: 'git commit -m "clean commit"' } });
  assert.equal(safeOut, null);
});

test('hook-gated-cmd subprocess emits ask JSON, respects COUNCIL_CHILD=1, and fails open', () => {
  const resAsk = spawnSync(process.execPath, [GATED_SCRIPT], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }),
    encoding: 'utf8',
    env: { ...process.env, COUNCIL_CHILD: '' },
  });
  assert.equal(resAsk.status, 0);
  const parsed = JSON.parse(resAsk.stdout);
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'ask');

  const resChild = spawnSync(process.execPath, [GATED_SCRIPT], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }),
    encoding: 'utf8',
    env: { ...process.env, COUNCIL_CHILD: '1' },
  });
  assert.equal(resChild.status, 0);
  assert.equal(resChild.stdout, '');

  const resBad = spawnSync(process.execPath, [GATED_SCRIPT], {
    input: '{{{bad',
    encoding: 'utf8',
    env: { ...process.env, COUNCIL_CHILD: '' },
  });
  assert.equal(resBad.status, 0);
  assert.equal(resBad.stdout, '');
});

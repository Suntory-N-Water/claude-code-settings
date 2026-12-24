#!/usr/bin/env -S bun run --silent
import { defineHook, runHook } from 'cc-hooks-ts';
import { resolve } from 'pathe';
import { readSegment, stripPrefixes, subcommandsOf } from './git-message-targets.ts';
import { splitSegments, tokenize } from './md-to-html/bash-targets.ts';

// settings.json の中身は lefthook から呼ぶ settings-guard.ts が検査する。
// ここでは、その検査が実行されないままコミットや push されるのを防ぐ。
const GUARDED_GIT_SUBCOMMANDS = new Set(['commit', 'push']);
const GUARDED_STACK_SUBCOMMANDS = new Set(['push', 'submit', 'sync']);

type GuardedCommand = { skipsHooks: boolean };

function readGuardedCommand(rawWords: string[]): GuardedCommand | undefined {
  const start = rawWords.findIndex((word) => !/^\w+=/.test(word));
  const assignments = rawWords.slice(0, Math.max(start, 0));
  const words = stripPrefixes(rawWords.slice(assignments.length));
  const disablesLefthook = assignments.some((word) => word.startsWith('LEFTHOOK'));

  if (words[0] === 'git') {
    const subcommand = subcommandsOf(words, 1)[0] ?? '';
    if (!GUARDED_GIT_SUBCOMMANDS.has(subcommand)) {
      return undefined;
    }
    // push の -n は --dry-run なので、commit の -n だけを --no-verify とみなす
    const skipsHooks = words.some(
      (word) => word === '--no-verify' || (subcommand === 'commit' && /^-[aqsv]*n/.test(word)),
    );
    return { skipsHooks: disablesLefthook || skipsHooks };
  }
  if (words[0] === 'gh') {
    const [group, action = ''] = subcommandsOf(words, 2);
    if (group === 'stack' && GUARDED_STACK_SUBCOMMANDS.has(action)) {
      return { skipsHooks: disablesLefthook };
    }
  }
  return undefined;
}

async function isLefthookInstalled(cwd: string): Promise<boolean> {
  for (const name of ['pre-commit', 'pre-push']) {
    const proc = Bun.spawnSync(['git', 'rev-parse', '--git-path', `hooks/${name}`], { cwd });
    const file = Bun.file(resolve(cwd, proc.stdout.toString().trim()));
    if (!(await file.exists()) || !(await file.text()).includes('lefthook')) {
      return false;
    }
  }
  return true;
}

async function denyReason(command: string, cwd: string): Promise<string | undefined> {
  const guarded = splitSegments(tokenize(command))
    .map((tokens) => readGuardedCommand(readSegment(tokens).words))
    .filter((found) => found !== undefined);
  if (guarded.length === 0) {
    return undefined;
  }
  if (guarded.some((found) => found.skipsHooks)) {
    return 'Git hookを省略すると、settings.json の機密情報を検査せずにコミットや push されます。--no-verify や LEFTHOOK を指定せずに実行してください。';
  }
  if (!(await isLefthookInstalled(cwd))) {
    return 'lefthookのGit hookが登録されていないため、settings.json の機密情報を検査できません。リポジトリ直下で `bun install` を実行してから、やり直してください。';
  }
  return undefined;
}

const hook = defineHook({
  trigger: {
    PreToolUse: {
      Bash: true,
    },
  },

  run: async (context) => {
    const reason = await denyReason(context.input.tool_input.command, context.input.cwd);
    if (reason === undefined) {
      return context.success();
    }

    return context.json({
      event: 'PreToolUse',
      output: {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      },
    });
  },
});

if (import.meta.main) {
  await runHook(hook);
}

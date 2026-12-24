import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';

const HOOK_PATH = join(import.meta.dir, 'protect-root-settings.ts');

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'protect-root-settings-'));
  Bun.spawnSync(['git', 'init'], { cwd: repo });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

async function registerLefthook(): Promise<void> {
  for (const name of ['pre-commit', 'pre-push']) {
    await Bun.write(join(repo, '.git/hooks', name), 'call_lefthook run');
  }
}

function runHookFor(command: string): string {
  const proc = Bun.spawnSync(['bun', HOOK_PATH], {
    cwd: repo,
    stdin: Buffer.from(
      JSON.stringify({
        session_id: 'test',
        transcript_path: '/tmp/transcript.jsonl',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        permission_mode: 'default',
        tool_name: 'Bash',
        tool_input: { command },
        tool_use_id: 'test',
      }),
    ),
  });
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString());
  }
  return proc.stdout.toString();
}

describe('Git hookの検査が実行されないコミットとpushの拒否', () => {
  it.each(['git commit -m "update"', 'rtk git push', 'gh stack submit --auto --open'])(
    'lefthookが未登録のとき、%s を拒否して登録方法を伝えること',
    (command) => {
      const result = runHookFor(command);

      expect(result).toContain('"deny"');
      expect(result).toContain('bun install');
    },
  );

  it.each([
    'git commit --no-verify -m "update"',
    'git commit -nm "update"',
    'git add README.md && git push --no-verify',
    'LEFTHOOK=0 git push',
  ])('lefthookが登録済みでも、%s を拒否すること', async (command) => {
    await registerLefthook();

    const result = runHookFor(command);

    expect(result).toContain('Git hookを省略すると');
  });

  it.each(['git commit -m "--no-verify を禁止する"', 'git push -n', 'git push'])(
    'lefthookが登録済みのとき、%s を許可すること',
    async (command) => {
      await registerLefthook();

      const result = runHookFor(command);

      expect(result).not.toContain('"deny"');
    },
  );
});

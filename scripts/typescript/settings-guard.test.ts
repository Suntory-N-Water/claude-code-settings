import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'pathe';

const SOURCE_ROOT = resolve(import.meta.dir, '../..');
const PUBLIC_SETTINGS = { model: 'opus', env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1' } };
const PRIVATE_SETTINGS = {
  model: 'opus',
  env: {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com',
    OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer dummy-token-value',
  },
};

let root: string;
let repo: string;

function run(command: string[], cwd = repo) {
  const proc = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return { ok: proc.exitCode === 0, output: `${proc.stdout}${proc.stderr}` };
}

function mustRun(command: string[], cwd = repo): string {
  const { ok, output } = run(command, cwd);
  if (!ok) {
    throw new Error(`${command.join(' ')}: ${output}`);
  }
  return output;
}

async function writeSettings(settings: unknown): Promise<void> {
  await Bun.write(join(repo, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
}

// 検査を導入する前に作られたコミットを再現する
function commitWithoutHooks(message: string): void {
  mustRun(['git', 'add', 'settings.json']);
  mustRun(['git', 'commit', '--no-verify', '-m', message]);
}

function remoteSettings(): unknown {
  return JSON.parse(mustRun(['git', 'show', 'main:settings.json'], join(root, 'remote.git')));
}

const stageCommand = ['bun', 'scripts/typescript/settings-guard.ts', 'stage'];
const pushCommand = ['git', 'push', 'origin', 'main'];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'settings-guard-'));
  repo = join(root, 'repo');
  mustRun(['git', 'init', '--bare', '-b', 'main', 'remote.git'], root);
  mustRun(['git', 'init', '-b', 'main', 'repo'], root);
  mustRun(['git', 'config', 'user.name', 'sui']);
  mustRun(['git', 'config', 'user.email', 'sui@example.com']);
  mustRun(['git', 'remote', 'add', 'origin', join(root, 'remote.git')]);
  copyFileSync(join(SOURCE_ROOT, 'lefthook.yml'), join(repo, 'lefthook.yml'));
  symlinkSync(join(SOURCE_ROOT, 'scripts'), join(repo, 'scripts'));
  symlinkSync(join(SOURCE_ROOT, 'node_modules'), join(repo, 'node_modules'));
  mustRun(['node_modules/.bin/lefthook', 'install']);
  await writeSettings(PUBLIC_SETTINGS);
  mustRun(['git', 'add', 'settings.json']);
  mustRun(['git', 'commit', '-m', 'initial']);
  mustRun(pushCommand);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('settings.json の公開を防ぐ検査', () => {
  it.each([
    ['OTELの設定', { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com' } }],
    ['トークンの環境変数', { env: { ANTHROPIC_AUTH_TOKEN: 'dummy-value' } }],
    ['APIキーを返すコマンド', { apiKeyHelper: '~/bin/print-key' }],
    ['許可ルールに書かれたBearerトークン', { allow: ['Bash(curl -H "Bearer dummy-token-value")'] }],
  ])('%sがあるとき、コミットを拒否すること', async (_, settings) => {
    await writeSettings(settings);
    mustRun(['git', 'add', 'settings.json']);

    const result = run(['git', 'commit', '-m', 'update']);

    expect(result.ok).toBe(false);
    expect(result.output).toContain('公開できない項目があります');
  });

  it('トークン数の上限のように機密情報ではない設定だけのとき、pushできること', async () => {
    await writeSettings({ env: { MAX_TOKEN: '1024', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' } });
    mustRun(['git', 'add', 'settings.json']);
    mustRun(['git', 'commit', '-m', 'update']);

    const result = run(pushCommand);

    expect(result).toMatchObject({ ok: true });
    expect(remoteSettings()).toEqual({
      env: { MAX_TOKEN: '1024', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' },
    });
  });

  it('後のコミットで機密情報を消していても、途中のコミットに残っていればpushを拒否すること', async () => {
    await writeSettings(PRIVATE_SETTINGS);
    commitWithoutHooks('add secret');
    await writeSettings(PUBLIC_SETTINGS);
    commitWithoutHooks('remove secret');

    const result = run(pushCommand);

    expect(result.ok).toBe(false);
    expect(result.output).toContain('env.OTEL_EXPORTER_OTLP_HEADERS');
  });

  it('gitのユーザー名が許可した名前ではないとき、pushを拒否すること', () => {
    mustRun(['git', 'commit', '--allow-empty', '-m', 'empty']);
    mustRun(['git', 'config', 'user.name', 'work-user']);

    const result = run(pushCommand);

    expect(result.ok).toBe(false);
    expect(result.output).toContain('git のユーザー名が「work-user」です');
  });
});

describe('公開できる内容だけのステージ', () => {
  it('公開できない項目を除いてpushし、手元のsettings.jsonは変えないこと', async () => {
    await writeSettings({ ...PRIVATE_SETTINGS, model: 'sonnet' });

    mustRun(stageCommand);
    mustRun(['git', 'commit', '-m', 'update']);
    mustRun(pushCommand);

    expect(remoteSettings()).toEqual({
      model: 'sonnet',
      env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1' },
    });
    expect(await Bun.file(join(repo, 'settings.json')).json()).toEqual({
      ...PRIVATE_SETTINGS,
      model: 'sonnet',
    });
  });
});

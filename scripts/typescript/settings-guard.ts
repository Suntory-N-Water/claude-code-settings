#!/usr/bin/env bun
// リポジトリ直下の settings.json から、機密情報とOTEL関連の設定が公開されるのを防ぐ。
//
//   commit         ステージ済みの settings.json を検査する (lefthook の pre-commit)
//   push <remote>  git のユーザー名と、push するコミットの settings.json を検査する (pre-push)
//   stage          機密情報とOTEL関連の設定を除いた settings.json をステージする

const SETTINGS_PATH = 'settings.json';
// 仕事用PCのユーザー名での push を止める。Claude はクラウドセッションの既定のユーザー名
const ALLOWED_USER_NAMES = ['sui', 'Claude'];

// CLAUDE_CODE_ENHANCED_TELEMETRY_BETA は名前に OTEL を含まないが、OTELのトレースを有効にする設定
const OTEL_KEY = /(?:^|_)OTEL|^CLAUDE_CODE_ENHANCED_TELEMETRY_BETA$/;
const SECRET_KEY =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|KEY|APIKEY|AUTHORIZATION|HEADERS)(?:_|$)/;
const SECRET_VALUES = [
  /\b(?:Bearer|Basic)\s+[\w$.~+/{-]{8,}/i,
  /\bsk-[\w-]{16,}/,
  /\bgh[pousr]_\w{20,}/,
  /\bgithub_pat_\w{20,}/,
  /\bA[KS]IA[0-9A-Z]{16}\b/,
  /\bAIza[\w-]{30,}/,
  /\bxox[abeprs]-[\w-]{10,}/,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
];

class GuardError extends Error {}

function isSensitiveKey(key: string, value: unknown): boolean {
  const name = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll('-', '_')
    .toUpperCase();
  if (OTEL_KEY.test(name)) {
    return true;
  }
  // MAX_TOKEN のような上限値や有効化フラグは機密情報ではない
  const isPlainValue = value === null || /^(?:\d+|true|false|)$/.test(String(value));
  return SECRET_KEY.test(name) && !isPlainValue;
}

function isSensitiveString(value: string): boolean {
  return SECRET_VALUES.some((pattern) => pattern.test(value));
}

/** 公開してよい項目だけを残した値を返し、除いた項目の位置を removed に加える */
function sanitize(value: unknown, path: string, removed: string[]): unknown {
  const isSensitive = (key: string, child: unknown): boolean =>
    isSensitiveKey(key, child) ||
    isSensitiveString(key) ||
    (typeof child === 'string' && isSensitiveString(child));

  if (Array.isArray(value)) {
    return value.flatMap((child, index) => {
      const childPath = `${path}[${index}]`;
      if (typeof child === 'string' && isSensitiveString(child)) {
        removed.push(childPath);
        return [];
      }
      return [sanitize(child, childPath, removed)];
    });
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, child]) => {
        const label = isSensitiveString(key) ? '(機密情報を含むキー)' : key;
        const childPath = path === '' ? label : `${path}.${label}`;
        if (isSensitive(key, child)) {
          removed.push(childPath);
          return [];
        }
        return [[key, sanitize(child, childPath, removed)]];
      }),
    );
  }
  return value;
}

function sanitizeSettings(text: string): { text: string; removed: string[] } {
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new GuardError(`${SETTINGS_PATH} をJSONとして読めないため、検査できません`);
  }
  const removed: string[] = [];
  const sanitized = sanitize(settings, '', removed);
  return {
    text: removed.length === 0 ? text : `${JSON.stringify(sanitized, null, 2)}\n`,
    removed,
  };
}

function git(args: string[], stdin?: string): string {
  const proc = Bun.spawnSync(['git', ...args], {
    stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
  });
  if (proc.exitCode !== 0) {
    throw new GuardError(`git ${args[0]} に失敗しました: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

function gitSucceeds(args: string[]): boolean {
  return Bun.spawnSync(['git', ...args]).exitCode === 0;
}

function assertUserName(): void {
  const proc = Bun.spawnSync(['git', 'config', 'user.name']);
  const name = proc.stdout.toString().trim();
  if (!ALLOWED_USER_NAMES.includes(name)) {
    throw new GuardError(
      `git のユーザー名が「${name}」です。push できるのは ${ALLOWED_USER_NAMES.join('、')} だけです`,
    );
  }
}

function assertClean(text: string, where: string): void {
  const { removed } = sanitizeSettings(text);
  if (removed.length > 0) {
    throw new GuardError(
      `${where}の ${SETTINGS_PATH} に、公開できない項目があります: ${removed.join(', ')}\n` +
        '`bun scripts/typescript/settings-guard.ts stage` で、これらを除いた内容をステージできます',
    );
  }
}

function checkCommit(): void {
  if (git(['ls-files', '--', SETTINGS_PATH]) !== '') {
    assertClean(git(['show', `:${SETTINGS_PATH}`]), 'ステージ済み');
  }
}

function checkPush(remote: string, refs: string): void {
  assertUserName();
  for (const line of refs.split('\n')) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    // すべて 0 の localSha は、リモートのブランチの削除を表す
    if (localSha === undefined || remoteSha === undefined || /^0+$/.test(localSha)) {
      continue;
    }
    const known = gitSucceeds(['cat-file', '-e', `${remoteSha}^{commit}`]) ? [remoteSha] : [];
    // 後のコミットで消した機密情報も履歴から読めるため、途中のコミットも1件ずつ検査する
    const commits = git([
      'rev-list',
      '--full-history',
      localSha,
      '--not',
      `--remotes=${remote}`,
      ...known,
      '--',
      SETTINGS_PATH,
    ]);
    for (const commit of commits.split('\n').filter(Boolean)) {
      if (git(['ls-tree', commit, '--', SETTINGS_PATH]) !== '') {
        assertClean(git(['show', `${commit}:${SETTINGS_PATH}`]), `コミット ${commit.slice(0, 7)} `);
      }
    }
  }
}

/**
 * 作業ツリーの settings.json は実行中の Claude Code が読んでいるため書き換えず、
 * 公開できない項目を除いた内容をインデックスにだけ登録する
 */
async function stage(): Promise<void> {
  assertUserName();
  const { text, removed } = sanitizeSettings(await Bun.file(SETTINGS_PATH).text());
  const blob = git(['hash-object', '-w', '--stdin'], text).trim();
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${SETTINGS_PATH}`]);
  console.log(
    removed.length === 0
      ? `${SETTINGS_PATH} をそのままステージしました`
      : `次の項目を除いた ${SETTINGS_PATH} をステージしました: ${removed.join(', ')}`,
  );
}

async function main(): Promise<void> {
  const [mode, remote] = process.argv.slice(2);
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());
  if (mode === 'commit') {
    checkCommit();
  } else if (mode === 'push' && remote !== undefined) {
    checkPush(remote, await Bun.stdin.text());
  } else if (mode === 'stage') {
    await stage();
  } else {
    throw new GuardError('使い方: settings-guard.ts commit | push <remote> | stage');
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (!(error instanceof GuardError)) {
      throw error;
    }
    console.error(`settings-guard: ${error.message}`);
    process.exit(1);
  }
}

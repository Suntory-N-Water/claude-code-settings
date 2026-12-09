#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineHook } from 'cc-hooks-ts';
import * as v from 'valibot';
import { PUSH_REQUEST, requests, userRequests } from './unfinished-work-guard.ts';

// https://dev.to/jeremy_longshore/claude-code-stop-hook-block-until-reads-and-tests-are-real-43ao の考え方を取り入れたもの。
// 「テストを通した」「push した」「調べた」という Claude の本文は確かめず、hook が自分でコマンドを実行し、
// git の状態とこのターンのツール呼び出しを見て、足りなければ Stop を差し戻す。
// 基盤はこのファイル 1 つで、何を確かめるかはリポジトリの .claude/gates.json に書く。ファイルがないリポジトリでは何もしない

const GATES_FILE = join('.claude', 'gates.json');
const STATE_DIR = join(homedir(), '.claude', 'state', 'evidence-gate');
const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BLOCKS = 3;
const OUTPUT_TAIL_LINES = 30;
const MAX_UNTRACKED_BYTES = 1024 * 1024;

const GatesSchema = v.object({
  // ファイルを変えたターンの終わりに hook が自分で実行するコマンド。終了コードが 0 以外なら差し戻す
  checks: v.optional(
    v.array(
      v.object({
        name: v.string(),
        run: v.pipe(v.array(v.string()), v.minLength(1)),
        timeout_ms: v.optional(v.number()),
      }),
    ),
    [],
  ),
  // セッション中に push を頼まれていて、このターンでファイルを変えたとき、コミット漏れと push 漏れを差し戻す
  push: v.optional(
    v.object({
      // ブランチを切らずにこのブランチへ push する運用のリポジトリで指定する。PR を頼まれたセッションでは見ない
      branch: v.optional(v.string()),
      // 利用者が自分でコミットするファイル(トークン入りの settings.json など)。コミット漏れとして数えない
      ignore: v.optional(v.array(v.string()), []),
    }),
  ),
  // 調べるよう頼まれたのにツールを 1 回も使わずに答えたターン、推測で答えたターンを差し戻す
  research: v.optional(v.boolean(), false),
  // 同じ依頼で差し戻す回数の上限。直せない失敗で終わらなくなるのを防ぐ
  max_blocks: v.optional(v.number(), DEFAULT_MAX_BLOCKS),
});
type Gates = v.InferOutput<typeof GatesSchema>;

type State = {
  promptId?: string;
  prompt?: string;
  // 依頼を受けた時点の作業ツリーの指紋。Stop の時点と比べて、このターンでファイルを変えたかを決める
  startFingerprint?: string | null;
  blocks?: number;
  // checks がすべて通った作業ツリーの指紋。同じ状態で何度も実行しない
  passedFingerprint?: string;
};

export function loadGates(projectDir: string): Gates | undefined {
  const path = join(projectDir, GATES_FILE);
  if (!existsSync(path)) {
    return undefined;
  }
  return v.parse(GatesSchema, JSON.parse(readFileSync(path, 'utf8')));
}

function statePath(sessionId: string): string {
  return join(STATE_DIR, `${sessionId.replace(/[^\w-]/g, '_')}.json`);
}

function readState(sessionId: string): State {
  try {
    return JSON.parse(readFileSync(statePath(sessionId), 'utf8')) as State;
  } catch {
    return {};
  }
}

function writeState(sessionId: string, state: State): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(statePath(sessionId), JSON.stringify(state), { mode: 0o600 });
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  return { ok: result.exitCode === 0, out: result.stdout.toString() };
}

// HEAD・コミットしていない差分・追跡外のファイルの中身から作る。Edit/Write だけでなく Bash での書き換えやコミットも拾える
export function fingerprint(cwd: string): string | null {
  const head = git(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok) {
    return null;
  }
  const hash = createHash('sha256');
  hash.update(head.out);
  hash.update(git(cwd, ['diff', 'HEAD', '--binary']).out);
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).out;
  for (const file of untracked.split('\0').filter(Boolean)) {
    hash.update(file);
    try {
      const body = readFileSync(join(cwd, file));
      hash.update(body.length > MAX_UNTRACKED_BYTES ? String(body.length) : body);
    } catch {}
  }
  return hash.digest('hex');
}

function tail(text: string): string {
  return text.trimEnd().split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
}

export function runChecks(cwd: string, checks: Gates['checks']): string[] {
  const failures: string[] = [];
  for (const check of checks) {
    const result = Bun.spawnSync(check.run, {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: check.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS,
      env: { ...process.env, CI: '1' },
    });
    if (result.exitCode === 0) {
      continue;
    }
    const status =
      result.exitCode === null ? '時間切れか強制終了' : `終了コード ${result.exitCode}`;
    const output = tail(`${result.stdout.toString()}\n${result.stderr.toString()}`).trim();
    const summary = `「${check.name}」(\`${check.run.join(' ')}\`)が失敗しました(${status})。`;
    failures.push(output === '' ? summary : `${summary}\n\`\`\`\n${output}\n\`\`\``);
  }
  return failures;
}

export function pushProblems(
  cwd: string,
  push: NonNullable<Gates['push']>,
  prRequested: boolean,
): string[] {
  const problems: string[] = [];
  const branch = git(cwd, ['branch', '--show-current']).out.trim();
  if (push.branch !== undefined && !prRequested && branch !== push.branch) {
    problems.push(
      `いまのブランチは「${branch || '(detached)'}」です。このリポジトリはブランチを切らずに ${push.branch} へ push する運用です。`,
    );
  }
  const ignored = new Set(push.ignore);
  const dirty = git(cwd, ['status', '--porcelain=v1', '-uall'])
    .out.split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^.* -> /, ''))
    .filter((file) => !ignored.has(file));
  if (dirty.length > 0) {
    problems.push(
      `コミットしていない変更があります: ${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? ' ほか' : ''}`,
    );
  }
  const ahead = git(cwd, ['rev-list', '--count', '@{upstream}..HEAD']);
  if (!ahead.ok) {
    problems.push(`ブランチ「${branch}」に push 先(upstream)がありません。`);
  } else if (Number(ahead.out.trim()) > 0) {
    problems.push(`push していないコミットが ${ahead.out.trim()} 件あります。`);
  }
  return problems;
}

// history.jsonl の依頼文 1069 件で確かめた語。「調査結果」「調査資料」は調べ終えたものを指すので外す。
// 否定形(「なんで調べないの？」「確認していないのに」)は外さない。調べなかったことへの苦情で、調べ直すべき依頼だったため
const RESEARCH_REQUEST =
  /調べ|調査(?!結果|資料|の結果)|公式ドキュメント|ドキュメント(?:を)?(?:見|読)|原文|裏(?:を)?取|確認して|検証して|見直し|根拠|見てから|読んでから|見て回答|見て答え/u;
const GUESS_ALLOWED = /推測で(?:いい|よい|OK|おk)|一般論で|調べなくて(?:いい|よい)|調べないで/iu;
const GUESS = /推測|と思われ|おそらく|恐らく|はずです|かもしれません|一般的に|一般論/u;
// 調べたことにならないツール。これだけを使ったターンは「ツールを使わずに答えた」とみなす
const NON_RESEARCH_TOOLS = new Set([
  'ToolSearch',
  'AskUserQuestion',
  'TodoWrite',
  'ScheduleWakeup',
  'PushNotification',
]);

type Entry = {
  type?: string;
  isMeta?: boolean;
  message?: { content?: unknown };
};
type Block = { type?: string; name?: string };

function blocks(entry: Entry): Block[] {
  const content = entry.message?.content;
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
}

function isUserTurn(entry: Entry): boolean {
  if (entry.type !== 'user' || entry.isMeta) {
    return false;
  }
  return (
    typeof entry.message?.content === 'string' ||
    (Array.isArray(entry.message?.content) && !blocks(entry).some((b) => b.type === 'tool_result'))
  );
}

// このターン(最後の依頼より後)に使った、調べたことになるツールの数
export function researchToolCount(transcriptPath: string): number {
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return 0;
  }
  const entries = raw.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as Entry];
    } catch {
      return [];
    }
  });
  const start = entries.length - [...entries].reverse().findIndex(isUserTurn);
  const turn = start > entries.length ? entries : entries.slice(start);
  return turn
    .filter((e) => e.type === 'assistant')
    .flatMap(blocks)
    .filter((b) => b.type === 'tool_use' && !NON_RESEARCH_TOOLS.has(b.name ?? '')).length;
}

export function researchProblems(prompt: string, answer: string, toolCount: number): string[] {
  if (toolCount > 0 || GUESS_ALLOWED.test(prompt)) {
    return [];
  }
  if (RESEARCH_REQUEST.test(prompt)) {
    return ['調べる・確かめるよう頼まれた依頼に、ツールを 1 回も使わずに答えています。'];
  }
  if (GUESS.test(answer)) {
    return ['ツールを 1 回も使わずに、推測や一般論で答えています。'];
  }
  return [];
}

function formatReason(problems: string[]): string {
  return [
    'このターンを終える前に、hook が確かめた結果、次の問題がありました。本文で「できた」と書いても、この判定は変わりません。',
    ...problems.map((p) => `- ${p}`),
    'ツールで実際に直し、確かめてから終えてください。調べる必要があるなら、ファイル・公式ドキュメント・コマンドの出力など一次情報を見てから答え直してください。',
    '権限や環境の制約でどうしても実行できないときだけ、その理由と、ユーザーが実行するコマンドを書いて終えてください。',
  ].join('\n');
}

const hook = defineHook({
  trigger: {
    UserPromptSubmit: true,
    Stop: true,
  },

  run: (context) => {
    const { input } = context;
    const projectDir = process.env.CLAUDE_PROJECT_DIR ?? input.cwd;
    try {
      const gates = loadGates(projectDir);
      if (gates === undefined) {
        return context.success();
      }

      if (input.hook_event_name === 'UserPromptSubmit') {
        const previous = readState(input.session_id);
        writeState(input.session_id, {
          promptId: input.prompt_id,
          prompt: input.prompt,
          startFingerprint: fingerprint(projectDir),
          blocks: 0,
          passedFingerprint: previous.passedFingerprint,
        });
        return context.success();
      }

      // バックグラウンドのタスクが動いている間は、完了通知で Claude が再開するので、その時点で確かめる
      const running = (input.background_tasks ?? []).some(
        (task) => !['completed', 'failed', 'killed', 'stopped', 'cancelled'].includes(task.status),
      );
      if (running) {
        return context.success();
      }

      const state = readState(input.session_id);
      if ((state.blocks ?? 0) >= gates.max_blocks) {
        return context.success();
      }

      const problems: string[] = [];
      const current = fingerprint(projectDir);
      const changed = current !== null && current !== state.startFingerprint;
      if (changed && gates.checks.length > 0 && current !== state.passedFingerprint) {
        const failures = runChecks(projectDir, gates.checks);
        problems.push(...failures);
        if (failures.length === 0) {
          state.passedFingerprint = current;
        }
      }
      if (changed && gates.push !== undefined) {
        const request = userRequests(input.transcript_path);
        if (requests(PUSH_REQUEST, request)) {
          const prRequested = requests(/\bPR\b|プルリク/giu, request);
          problems.push(...pushProblems(projectDir, gates.push, prRequested));
        }
      }
      if (gates.research) {
        problems.push(
          ...researchProblems(
            state.prompt ?? '',
            input.last_assistant_message ?? '',
            researchToolCount(input.transcript_path),
          ),
        );
      }

      if (problems.length === 0) {
        writeState(input.session_id, state);
        return context.success();
      }
      writeState(input.session_id, { ...state, blocks: (state.blocks ?? 0) + 1 });
      return context.json({
        event: 'Stop',
        output: {
          decision: 'block',
          reason: formatReason(problems),
        },
      });
    } catch (err) {
      // gates.json の書き間違いなどでこの hook が壊れても、作業は止めない
      process.stderr.write(`[evidence-gate] ${err instanceof Error ? err.message : String(err)}\n`);
      return context.success();
    }
  },
});

if (import.meta.main) {
  const { runHook } = await import('cc-hooks-ts');
  await runHook(hook);
}

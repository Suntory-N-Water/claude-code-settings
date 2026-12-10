#!/usr/bin/env bun
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defineHook } from 'cc-hooks-ts';
import type { Token } from 'kuromoji';
import { loadTokenizer } from './style-rules/tokenizer.ts';

// Claude Code は Stop のたびにこの hook の終了を待つため、LLM 判定は入れない。
// 動詞を検証・実行系に限るのは、「ロジックは変更していません」「X は含めていません」のような
// 作業範囲の説明まで拾うと、やり残しのないターンまで差し戻すことになるため。
// 活用形の文字列ではなく形態素解析の基本形で比べるのは、「確認はしていません」のように
// 名詞と「する」の間に助詞が入った形を、活用形の列挙では拾えないため
const ACTION_VERBS = new Set([
  '調べる',
  '確かめる',
  '試す',
  '動かす',
  '走らせる',
  '測る',
  '作る',
  '直す',
  '手を付ける',
  '手をつける',
]);
// 「動作確認」「テスト実行」のような複合語も拾うため、「する」「できる」の前の名詞は末尾が一致すれば作業とみなす
const ACTION_NOUNS = [
  '確認',
  '検証',
  '実行',
  'テスト',
  '計測',
  '比較',
  'コミット',
  'push',
  'プッシュ',
  'ステージ',
  '記録',
  '保存',
  '反映',
  '適用',
  '修正',
  '対応',
  '実装',
  '更新',
  '作成',
  '着手',
  '調査',
  'ビルド',
  'デプロイ',
  'インストール',
  '導入',
  '再起動',
  '整形',
  '実施',
  '計算',
  '集計',
  '再生成',
];
const LIGHT_VERBS = new Set(['する', 'できる']);
const PARTICLES_BEFORE_LIGHT_VERB = new Set(['は', 'も', 'を']);
const NEGATED_PROGRESSIVE = /て(?:い|お)?(?:ません|ない)/u;
const NEGATED_PROGRESSIVE_HEAD = new RegExp(`^${NEGATED_PROGRESSIVE.source}`, 'u');
const UNDONE = [
  /(?:まだ|これから)(?:\S{0,20})(?:行っ|やっ|進め)て(?:い|お)?ません/u,
  /未(?:実施|実行|確認|検証|着手|対応|調査|コミット|テスト|反映|適用|検討)(?:です|のまま|で)/u,
];
// Fable 5.1 のプロンプトガイドが挙げる早期終了の 2 型(次の作業を宣言して終える、依頼済みの作業の許可を求める)
const ANNOUNCE =
  /(?:続けて|次に|次は|このあと|この後|引き続き|そろったら|揃ったら|届いたら|終わったら|終わり次第|完了したら|出たら|承認をいただいてから).{0,60}(?:します|進めます|行います|進みます|まとめます|報告します|待ちます)。?$/u;
// 「〜ますか」「〜ましょうか」「〜ければ〜します」は、本番の返答(2026-12-08〜10 の 326 件)で取りこぼしていた形。
// 「貼ってもらえれば」のように Claude が読めない情報を頼む文は正当な依頼なので、条件つきの申し出に「もらえれば」は入れない
const HANDBACK = [
  /(?:必要|希望|ご希望)(?:で|が)?あれば/u,
  /(?:してよいですか|て(?:も)?よいですか|進めてよいですか|よろしいですか|しますか|進めますか|やりますか|どうしますか|(?:続け|調べ|直し|足し|消し|閉じ|作り|入れ|変え|分け|戻し)ますか|ましょうか)[？?。]?$/u,
  /(?:続けるか|進めるか|止めるか).{0,30}(?:指示|教えて|決めて)/u,
  /(?:よければ|ほしければ|欲しければ|必要なら|不要なら|不要であれば|気になるなら|見づらければ)、?.{0,60}(?:ます|ください)。?$/u,
];
// 宣言のあとに「以上です」のような締めの 1 文が付く場合があるため、末尾の 2 文を見る
const ANNOUNCE_WINDOW = 2;
const FINISHED_TASK_STATUS = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled']);
// Claude Code のシステムプロンプトは、頼まれていない commit/push をしないよう指示している。
// 依頼文に出てこないのに差し戻すと、正しく報告した Claude に毎回やり直しをさせることになる
// PR は単語の境界で区切る。区切らないと previous・progress・Enterprise に一致し、依頼のないコミットの報告まで差し戻していた
const VCS_ACTION = /コミット|commit|push|プッシュ|ステージ|stage/iu;
const PUSH_ACTION = /push|プッシュ/iu;
const COMMIT_REQUEST = /コミット|commit|push|プッシュ|\bPR\b|プルリク/giu;
export const PUSH_REQUEST = /push|プッシュ|\bPR\b|プルリク/giu;
// 「push は不要」「コミットしない」「push は私が自分で行う」は、操作を頼まない指示
const REFUSAL_AFTER =
  /^\s*(?:(?:は|も)?\s*(?:不要|しない|しなくて|禁止|やめ)|(?:は|も)\s*(?:私が|自分で))/u;
// 「コミットしていない変更は残っていません」は、すべて終えたという報告
const DOUBLE_NEGATIVE =
  /て(?:い|お)?ない\S{0,15}(?:は|も)(?:残って(?:い|お)?ません|ありません|ない)/u;
const MAX_QUOTES = 5;
const MAX_QUOTE_LENGTH = 120;

function sentences(text: string): string[] {
  const body = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, 'X')
    // かぎかっこの中は例文や他人の発言の引用で、Claude 自身の作業の報告ではない
    .replace(/「[^」\n]*」/gu, 'X')
    .split('\n')
    .filter((line) => !/^\s*[>|]/.test(line))
    .join('\n');
  return body
    .split(/(?<=[。？?])|\n/u)
    .map((s) => s.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim())
    .filter((s) => s.length > 0);
}

function nounBefore(preceding: Token[]): string {
  const reversed = [...preceding].reverse();
  const nounStart = reversed.findIndex(
    (t) => !PARTICLES_BEFORE_LIGHT_VERB.has(t.surface_form) && t.pos_detail_1 !== '空白',
  );
  if (nounStart === -1) {
    return '';
  }
  const rest = reversed.slice(nounStart);
  const nounEnd = rest.findIndex((t) => t.pos !== '名詞' && t.pos !== '接頭詞');
  return (nounEnd === -1 ? rest : rest.slice(0, nounEnd))
    .reverse()
    .map((t) => t.surface_form)
    .join('')
    .toLowerCase();
}

function isAction(verb: Token, preceding: Token[]): boolean {
  if (LIGHT_VERBS.has(verb.basic_form)) {
    const noun = nounBefore(preceding);
    return ACTION_NOUNS.some((action) => noun.endsWith(action));
  }
  const object = preceding
    .slice(-2)
    .map((t) => t.surface_form)
    .join('');
  return ACTION_VERBS.has(verb.basic_form) || ACTION_VERBS.has(`${object}${verb.basic_form}`);
}

function negatesAction(tokens: Token[]): boolean {
  return tokens.some((token, i) => {
    if (token.pos !== '動詞' || token.pos_detail_1 !== '自立') {
      return false;
    }
    const rest = tokens
      .slice(i + 1)
      .map((t) => t.surface_form)
      .join('');
    return NEGATED_PROGRESSIVE_HEAD.test(rest) && isAction(token, tokens.slice(0, i));
  });
}

export function requests(pattern: RegExp, request: string): boolean {
  return [...request.matchAll(pattern)].some(
    (m) => !REFUSAL_AFTER.test(request.slice(m.index + m[0].length)),
  );
}

export async function findUndone(text: string, request: string): Promise<string[]> {
  const commitRequested = requests(COMMIT_REQUEST, request);
  const pushRequested = requests(PUSH_REQUEST, request);
  // コミットだけを頼まれたときの push は依頼の範囲外なので、操作ごとに依頼の有無を見る
  const vcsInScope = (s: string) =>
    !VCS_ACTION.test(s) || (PUSH_ACTION.test(s) ? pushRequested : commitRequested);
  const all = sentences(text);
  const tail = new Set(all.slice(-ANNOUNCE_WINDOW));
  // 辞書の読み込みに約 110ms かかるため、「〜ていない」を含む文がないターンでは読み込まない
  const tokenizer = all.some((s) => NEGATED_PROGRESSIVE.test(s))
    ? await loadTokenizer()
    : undefined;
  const hits = all.filter((s) => {
    if (tail.has(s) && ANNOUNCE.test(s)) {
      return true;
    }
    if (HANDBACK.some((p) => p.test(s))) {
      return true;
    }
    if (DOUBLE_NEGATIVE.test(s)) {
      return false;
    }
    const undone =
      UNDONE.some((p) => p.test(s)) ||
      (tokenizer !== undefined && negatesAction(tokenizer.tokenize(s)));
    return undone && vcsInScope(s);
  });
  return [...new Set(hits)].slice(0, MAX_QUOTES);
}

function promptText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content) && content.every((c) => c?.type === 'text')) {
    return content.map((c) => c.text ?? '').join('\n');
  }
  return undefined;
}

// 割り込みで挟んだ質問だけを見ると元の依頼の範囲を取りこぼすので、セッション中の依頼文をすべて連結する
export function userRequests(transcriptPath: string): string {
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return '';
  }
  const prompts: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.includes('"type":"user"')) {
      continue;
    }
    try {
      const entry = JSON.parse(line);
      // 圧縮後の要約は Claude Code が書いた定型文で、依頼文ではない。圧縮前の依頼文は同じ transcript に残っている
      if (entry.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) {
        continue;
      }
      const text = promptText(entry.message?.content);
      if (text !== undefined) {
        prompts.push(text);
      }
    } catch {}
  }
  return prompts.join('\n');
}

function formatReason(quotes: string[]): string {
  return [
    'このターンの最後の本文に、Claude が作業を実行していない箇所、または Claude が作業をユーザーに戻している箇所があります。',
    ...quotes.map((q) => `- ${q}`),
    'Claude は、上の箇所それぞれについて、次の 1 か 2 を行ってください。',
    '1. その作業が依頼の範囲内で、このセッションのツールで実行できるなら、Claude がいま実行し、結果だけを報告する。',
    // 範囲外の作業に理由を書かせると、「依頼がないのでコミットしていません」のような文が 1 段落増えるだけだった
    '2. それ以外(依頼の範囲外、権限や環境の制約で実行できない、ユーザーの判断が必要)なら、Claude は何も書き足さずにターンを終える。',
    'Claude は、すでにユーザーに届いた本文を再掲しないこと。',
    // 差し戻しはそのターンにしか効かないため、以降の返答と次のセッションでも書かないよう伝える
    'この hook は上の文をファイルに保存します。次のセッションが始まると、この hook が保存した文の一覧を会話の先頭に入れます。',
    // 質問まで書かせないと、ユーザーの判断が必要な場面で聞けなくなる。この hook が調べるのは本文だけなので、質問はツールに移す
    'Claude は、このセッションの残りの返答でも次のセッションでも、同じ種類の文を本文に書かないこと。ユーザーの判断が本当に必要な質問は、Claude が本文に書かずに AskUserQuestion ツールで聞くこと。',
  ].join('\n');
}

// 毎セッションの文脈に入るので、古い文から捨てて一定の長さに保つ
const MAX_FLAGGED = 20;

function flaggedPath(): string {
  const dir =
    process.env.UNFINISHED_WORK_GUARD_STATE_DIR ??
    join(homedir(), '.claude', 'state', 'unfinished-work-guard');
  return join(dir, 'flagged.json');
}

function readFlagged(): string[] {
  try {
    const data: unknown = JSON.parse(readFileSync(flaggedPath(), 'utf8'));
    return Array.isArray(data) ? data.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function recordFlagged(quotes: string[]): void {
  const path = flaggedPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // 新しい文を先頭に置く。同じ文をまた差し戻したときは、先頭へ移して 1 つにまとめる
  const merged = [...new Set([...quotes, ...readFlagged()])].slice(0, MAX_FLAGGED);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
  // 複数のセッションが同時に書いても、読む側が書きかけのファイルを読まないよう、書き終えてから置き換える
  renameSync(tmp, path);
}

// 命令の形で書くと、Claude がプロンプトインジェクションとみなしてユーザーに見せることがあるため、事実の形で書く
// https://code.claude.com/docs/en/hooks#add-context-for-claude
function formatContext(flagged: string[]): string {
  return [
    '過去のセッションで、Stop hook が次の文を「作業を実行していない報告」として差し戻しました。',
    ...flagged.map((q) => `- ${q}`),
    'この環境では、Claude は依頼の範囲内でツールで実行できる作業を実行してから結果だけを報告し、範囲外の作業や実行しなかった作業には触れないこと。ユーザーの判断が本当に必要な質問は、Claude が本文に書かずに AskUserQuestion ツールで聞くこと。',
  ].join('\n');
}

const hook = defineHook({
  trigger: {
    Stop: true,
    SessionStart: true,
  },

  run: async (context) => {
    if (context.input.hook_event_name === 'SessionStart') {
      const flagged = readFlagged();
      if (flagged.length === 0) {
        return context.success();
      }
      return context.json({
        event: 'SessionStart',
        output: {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: formatContext(flagged),
          },
        },
      });
    }
    // 2 回目も差し戻すと、正当な理由を書いた報告まで無限に差し戻すことになるため、1 ターンに一度だけにする
    if (context.input.stop_hook_active) {
      return context.success();
    }
    // バックグラウンドのタスクが動いている間は、完了通知で Claude Code が Claude を再開するので、待って終えるのが正しい
    const running = (context.input.background_tasks ?? []).some(
      (task) => !FINISHED_TASK_STATUS.has(task.status),
    );
    if (running) {
      return context.success();
    }
    try {
      // Claude Code は最終回答を Stop hook の終了後に transcript へ書き込むため、本文は last_assistant_message から読む
      const text = context.input.last_assistant_message ?? '';
      const quotes = (await findUndone(text, userRequests(context.input.transcript_path))).map(
        (q) => q.slice(0, MAX_QUOTE_LENGTH),
      );
      if (quotes.length === 0) {
        return context.success();
      }
      // 保存に失敗しても差し戻しは行う。下の catch に入ると差し戻さずに終わるため、ここで握りつぶす
      try {
        recordFlagged(quotes);
      } catch (err) {
        process.stderr.write(
          `[unfinished-work-guard] ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      return context.json({
        event: 'Stop',
        output: {
          decision: 'block',
          reason: formatReason(quotes),
        },
      });
    } catch (err) {
      process.stderr.write(
        `[unfinished-work-guard] ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return context.success();
    }
  },
});

if (import.meta.main) {
  const { runHook } = await import('cc-hooks-ts');
  await runHook(hook);
}

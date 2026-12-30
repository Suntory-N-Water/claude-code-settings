#!/usr/bin/env -S bun run --silent
import { defineHook, runHook } from 'cc-hooks-ts';

const INTERRUPT_MARKER = '[Request interrupted by user';

// エスケープや、実行中のメッセージ送信で中断すると、Claude には「ユーザーが操作を拒否した。止めて指示を待て」としか伝わらない。
// 利用者が中断するのは、ほとんどが途中で指示を足したいときで、作業の取り消しではない。
// 中断の直後の指示に、作業を再開するよう添える。
const RESUME_CONTEXT = [
  '直前の応答は、利用者がエスケープか新しいメッセージの送信で中断しました。',
  '中断は、途中で指示を足すためのものです。中断で拒否と表示された操作も、利用者は続けてほしいと考えています。',
  'このメッセージの指示を反映したら、中断した作業を、拒否と表示された操作も含めて、すぐに再開してください。',
  '作業をやめてよいのは、利用者がこのメッセージで中止や取りやめをはっきり求めたときに限ります。',
].join('\n');

type TranscriptRecord = {
  type?: string;
  isMeta?: boolean;
  interruptedBySendNow?: boolean;
  message?: { content?: unknown };
};

// 利用者が書いた文、または中断の印だけを取り出す。ツールの結果は除く
function userText(record: TranscriptRecord): string | undefined {
  if (record.type !== 'user' || record.isMeta) {
    return undefined;
  }
  const content = record.message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts = content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string);
  return texts.length > 0 ? texts.join('\n') : undefined;
}

export async function followsInterrupt(transcriptPath: string, prompt: string): Promise<boolean> {
  const file = Bun.file(transcriptPath);
  if (!(await file.exists())) {
    return false;
  }
  const lines = (await file.text()).trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let record: TranscriptRecord;
    try {
      record = JSON.parse(lines[i] ?? '');
    } catch {
      continue;
    }
    // 実行中に送ったメッセージで操作がキャンセルされたときは、中断の印の文の代わりにこの項目が記録される
    if (record.interruptedBySendNow === true) {
      return true;
    }
    const text = userText(record);
    // 今回の指示がすでに記録に書かれていることがあるので、それは飛ばして 1 つ前を見る
    if (text === undefined || text === prompt) {
      continue;
    }
    return text.startsWith(INTERRUPT_MARKER);
  }
  return false;
}

const hook = defineHook({
  trigger: { UserPromptSubmit: true },

  run: async (context) => {
    try {
      const { transcript_path, prompt } = context.input;
      if (!(await followsInterrupt(transcript_path, prompt))) {
        return context.success();
      }
      return context.json({
        event: 'UserPromptSubmit',
        output: {
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: RESUME_CONTEXT,
          },
        },
      });
    } catch {
      // このフックが壊れても、利用者の指示は止めない
      return context.success();
    }
  },
});

if (import.meta.main) {
  await runHook(hook);
}

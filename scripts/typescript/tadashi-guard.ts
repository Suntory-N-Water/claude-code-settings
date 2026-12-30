#!/usr/bin/env bun
import { defineHook } from 'cc-hooks-ts';

const MAX_QUOTES = 5;

// コード、引用、かぎ括弧の中の「ただし」は、Claudeが付けた補足ではないため検査しない
const IGNORE = [/```[\s\S]*?```/g, /`[^`\n]*`/g, /^\s*>.*$/gm, /「[^「」\n]*」/g];
// 「ただしい」「ただしく」は「正しい」のひらがな表記なので除く
const TADASHI = /(?:ただし|但し)(?![いくかさ])/u;

export function findTadashi(answer: string): string[] {
  return IGNORE.reduce((text, pattern) => text.replace(pattern, ''), answer)
    .split(/(?<=[。？?])|\n/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => TADASHI.test(sentence));
}

const hook = defineHook({
  trigger: { Stop: true },

  run: (context) => {
    const { input } = context;
    // 書き直しに再び「ただし」が入っても差し戻しを続けないよう、1ターンに1回だけにする
    if (input.stop_hook_active) {
      return context.success();
    }
    const found = findTadashi(input.last_assistant_message ?? '');
    if (found.length === 0) {
      return context.success();
    }
    return context.json({
      event: 'Stop',
      output: {
        decision: 'block',
        reason: [
          'ユーザーが禁止している「ただし」を返答に使っています。',
          ...found.slice(0, MAX_QUOTES).map((s) => `- ${s.slice(0, 120)}`),
          'ユーザーの判断や次の操作が変わらない補足なら、文ごと削除してください。',
          '頼まれた作業の失敗や未完了、次の操作に必要な制約なら、省略せず「〜の場合は〜です」のような普通の文で書いてください。',
          '「なお」「とはいえ」「一方で」などへの置き換えだけで済ませないでください。',
          '書き直した返答だけを出し、謝罪とこの指摘への言及は書かないでください。',
        ].join('\n'),
      },
    });
  },
});

if (import.meta.main) {
  const { runHook } = await import('cc-hooks-ts');
  await runHook(hook);
}

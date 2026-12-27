#!/usr/bin/env -S bun run --silent
import { defineHook, runHook } from 'cc-hooks-ts';

const TARGET_COMMAND = 'imozuru';

const CONSTRAINTS = `## 制約条件

### はじめに
必ずサブエージェントを使用して調査を実施すること

### 作成するファイル
- map.md
- log.md
- sources/ の原文
- queries.jsonl と fetch-log.jsonl（スクリプトが自動で書く記録）

### 作成しないファイル
- extracts.json と report.html（抜き書きのページ）
- digest.json と digest.html（詳細レポート）
- ~/research/index.html（調査記録のダッシュボード）

### 最後の返答
- 調査内容を簡潔に説明する
- 「感覚と合った？」の質問はしない`;

const hook = defineHook({
  trigger: {
    UserPromptExpansion: true,
    // メッセージの途中に書かれた /imozuru はコマンドとして展開されず、Skillツールで呼び出される
    PostToolUse: {
      Skill: true,
    },
  },

  run: (context) => {
    if (context.input.hook_event_name === 'PostToolUse') {
      if (context.input.tool_input.skill !== TARGET_COMMAND) {
        return context.success();
      }

      return context.json({
        event: 'PostToolUse',
        output: {
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: CONSTRAINTS,
          },
        },
      });
    }

    if (context.input.command_name !== TARGET_COMMAND) {
      return context.success();
    }

    return context.json({
      event: 'UserPromptExpansion',
      output: {
        hookSpecificOutput: {
          hookEventName: 'UserPromptExpansion',
          additionalContext: CONSTRAINTS,
        },
      },
    });
  },
});

if (import.meta.main) {
  await runHook(hook);
}

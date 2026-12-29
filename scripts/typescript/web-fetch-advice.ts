import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineHook } from 'cc-hooks-ts';
import { parseGitHubUrlToGhCommand } from '../utils/github';
import { type SaveResult, saveWebPage } from '../utils/web-page';

const OUTPUT_ROOT = join(homedir(), '.claude', 'web-fetch');

async function renderHtml(url: string): Promise<string> {
  // 読み込みが重いため、描画が必要なページのときだけ読み込む
  const { fetchDynamicHtml } = await import('../utils/playwright');
  return fetchDynamicHtml(url);
}

function describeResult(url: string, result: SaveResult): string {
  if (!result.ok) {
    return [
      `Could not fetch ${url}: ${result.reason}`,
      'WebFetch is disabled because it returns an AI summary instead of the original text. Do not retry this URL with WebFetch; use another source.',
    ].join('\n');
  }
  return [
    `You should not use web fetch for ${url}.`,
    'The page has been saved. Read or grep this file:',
    result.path,
    ...(result.lines === undefined ? [] : [`lines: ${result.lines}`]),
  ].join('\n');
}

const hook = defineHook({
  trigger: {
    PreToolUse: {
      WebFetch: true,
    },
  },

  run: async (c) => {
    const url = c.input.tool_input.url;
    const deny = (reason: string) =>
      c.json({
        event: 'PreToolUse',
        output: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
          suppressOutput: true,
        },
      });

    // 例外でフックが終了すると WebFetch がそのまま実行され、要約が返ってしまう
    try {
      const ghResult = parseGitHubUrlToGhCommand(new URL(url));
      if (ghResult) {
        return deny(
          [
            'Use the GitHub CLI instead.',
            'Suggested command:',
            '```bash',
            ghResult.command,
            '```',
            ...(ghResult.additionalInformation
              ? ['Additional information:', ghResult.additionalInformation]
              : []),
          ].join('\n'),
        );
      }

      const outputDir = join(OUTPUT_ROOT, c.input.cwd.replaceAll('/', '-'));
      return deny(describeResult(url, await saveWebPage(url, { outputDir, renderHtml })));
    } catch (error) {
      return deny(describeResult(url, { ok: false, reason: String(error) }));
    }
  },
});

if (import.meta.main) {
  const { runHook } = await import('cc-hooks-ts');
  await runHook(hook);
}

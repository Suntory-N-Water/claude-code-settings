#!/usr/bin/env bun
import { dirname, extname, join, resolve } from 'node:path';
import { tokenize } from 'kuromojin';
import { createLinter, loadTextlintrc } from 'textlint';
import { wordRules } from './style-rules/rules.ts';
import { toSentences } from './style-rules/sanitize.ts';
import { htmlSegments } from './textlint-check/html-segments.ts';
import { lintFile } from './textlint-check/lint.ts';

const ROOT = dirname(dirname(import.meta.dir));

async function runTokenize(texts: string[]): Promise<void> {
  for (const text of texts) {
    process.stdout.write(`# ${text}\n`);
    const tokens = await tokenize(text);
    for (const [index, token] of tokens.entries()) {
      const fields = [
        `surface_form=${token.surface_form}`,
        `pos=${token.pos}`,
        `pos_detail_1=${token.pos_detail_1}`,
        `basic_form=${token.basic_form}`,
        `conjugated_form=${token.conjugated_form}`,
      ];
      process.stdout.write(`${index}\t${fields.join('\t')}\n`);
    }
  }
}

async function runLint(texts: string[]): Promise<void> {
  const descriptor = await loadTextlintrc({
    configFilePath: join(ROOT, '.textlintrc.json'),
    node_modulesDir: join(ROOT, 'node_modules'),
  });
  const linter = createLinter({ descriptor });

  for (const text of texts) {
    process.stdout.write(`# ${text}\n`);
    const result = await linter.lintText(text, join(ROOT, 'ai-words-sample.md'));
    if (result.messages.length === 0) {
      process.stdout.write('指摘なし\n');
      continue;
    }
    for (const { line, column, ruleId, message } of result.messages) {
      process.stdout.write(`${line}:${column}\t${message}\t(${ruleId})\n`);
    }
  }
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

interface FileFinding {
  line: number;
  message: string;
  text: string;
}

function wordRuleFindings(sentences: { line: number; text: string }[]): FileFinding[] {
  return sentences.flatMap(({ line, text }) =>
    wordRules.flatMap((rule) => {
      const match = rule.pattern.exec(text);
      return match === null
        ? []
        : [{ line, message: `"${match[0]}" (${rule.category}): ${rule.good}`, text }];
    }),
  );
}

async function lintHtml(source: string, path: string): Promise<FileFinding[]> {
  const segments = htmlSegments(source);
  // 段落ごとに別の文として読ませるため、空行で区切って渡す
  const joined = segments.map((segment) => segment.text).join('\n\n');
  const findings = (await lintFile(joined, `${path}.txt`)).flatMap(({ line, message }) => {
    const segment = segments[(line - 1) / 2];
    return segment === undefined ? [] : [{ line: segment.line, message, text: segment.text }];
  });
  const sentences = segments.flatMap(({ line, text }) =>
    toSentences(text).map((sentence) => ({ line, text: sentence.text })),
  );
  return [...findings, ...wordRuleFindings(sentences)];
}

async function lintSource(source: string, path: string): Promise<FileFinding[]> {
  const lines = source.split('\n');
  const findings = (await lintFile(source, path)).map(({ line, message }) => ({
    line,
    message,
    text: lines[line - 1]?.trim() ?? '',
  }));
  const sentences = toSentences(source).map(({ lineNumber, text }) => ({ line: lineNumber, text }));
  return [...findings, ...wordRuleFindings(sentences)];
}

async function runLintFiles(paths: string[]): Promise<void> {
  for (const path of paths) {
    const source = await Bun.file(path).text();
    const isHtml = HTML_EXTENSIONS.has(extname(path).toLowerCase());
    const findings = await (isHtml ? lintHtml : lintSource)(source, resolve(path));
    process.stdout.write(`# ${path}: ${findings.length} 件\n`);
    for (const { line, message, text } of findings.sort((a, b) => a.line - b.line)) {
      process.stdout.write(`${line}\t${message}\n\t${text}\n`);
    }
  }
}

const [command, ...args] = process.argv.slice(2);

if (command !== 'tokens' && command !== 'lint' && command !== 'file') {
  process.stderr.write(
    'usage: ai-words.ts <tokens|lint> "例文" ["例文" ...]\n' +
      '       ai-words.ts file <path> [<path> ...]\n' +
      '  tokens: kuromoji の形態素を表示する (辞書の tokens を書くときに使う)\n' +
      '  lint:   .textlintrc.json の設定で例文を textlint にかける\n' +
      '  file:   HTML や Markdown の文章を textlint と style-rules の語の規則にかける\n',
  );
  process.exit(2);
}

if (args.length === 0) {
  process.stderr.write('例文かファイルを 1 つ以上渡してください\n');
  process.exit(2);
}

if (command === 'tokens') {
  await runTokenize(args);
} else if (command === 'lint') {
  await runLint(args);
} else {
  await runLintFiles(args);
}

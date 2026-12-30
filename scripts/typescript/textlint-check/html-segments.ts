export interface Segment {
  line: number;
  text: string;
}

const HIDDEN = /<!--[\s\S]*?-->|<(script|style|pre|code|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const TOKEN = /<\/?[a-zA-Z!][^>]*>|[^<]+|</g;
const INLINE_TAG =
  /^<\/?(?:a|abbr|b|bdi|bdo|cite|data|del|dfn|em|i|ins|kbd|mark|q|s|small|span|strong|sub|sup|time|tspan|u|var|wbr)\b/i;
const READABLE_ATTRIBUTE = /\s(?:alt|title|aria-label|placeholder)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&amp;': '&',
};

function decode(text: string): string {
  return text.replace(
    /&(?:nbsp|lt|gt|quot|#39|#x27|amp);/g,
    (entity) => ENTITIES[entity] ?? entity,
  );
}

function countNewlines(text: string): number {
  return text.split('\n').length - 1;
}

// 指摘に元のHTMLの行番号を付けるため、除外する部分も改行だけは残す
export function htmlSegments(html: string): Segment[] {
  const visible = html.replace(HIDDEN, (hidden) => ` ${hidden.replace(/[^\n]/g, '')}`);
  const segments: Segment[] = [];
  let line = 1;
  let current: Segment | undefined;

  const push = (segmentLine: number, raw: string) => {
    const text = decode(raw).replace(/\s+/g, ' ').trim();
    if (text !== '') {
      segments.push({ line: segmentLine, text });
    }
  };
  const flush = () => {
    if (current !== undefined) {
      push(current.line, current.text);
      current = undefined;
    }
  };

  for (const [token] of visible.matchAll(TOKEN)) {
    const isTag = token.length > 1 && token.startsWith('<');
    if (isTag) {
      if (!INLINE_TAG.test(token)) {
        flush();
      }
      for (const [, doubleQuoted, singleQuoted] of token.matchAll(READABLE_ATTRIBUTE)) {
        push(line, doubleQuoted ?? singleQuoted ?? '');
      }
    } else if (current !== undefined) {
      current.text += token;
    } else if (token.trim() !== '') {
      const leading = token.slice(0, token.length - token.trimStart().length);
      current = { line: line + countNewlines(leading), text: token };
    }
    line += countNewlines(token);
  }
  flush();
  return segments;
}

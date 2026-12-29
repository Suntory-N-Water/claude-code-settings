import { join } from 'node:path';
import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

const FETCH_TIMEOUT_SECONDS = 15;
// 本文がこの文字数に満たなければ、抽出漏れか JavaScript で描画するページとみなす
const MIN_BODY_TEXT_LENGTH = 200;
const META_CHARSET_SEARCH_BYTES = 4096;
// Linux の ext4 の上限。日本語は 1 文字 3 バイトになる
const MAX_FILE_NAME_BYTES = 255;
const TEXT_MIME_TYPE = /^text\/|[/+](?:json|xml|yaml|x-yaml|toml|javascript|x-ndjson)$/;
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

export type SaveResult =
  /** lines は PDF と画像では undefined */
  { ok: true; path: string; lines: number | undefined } | { ok: false; reason: string };

type SaveOptions = {
  outputDir: string;
  /** JavaScript で描画した後の HTML を返す */
  renderHtml: (url: string) => Promise<string>;
};

type Page = { content: string | ArrayBuffer; extension: string; title?: string };

type FetchResult =
  | { ok: true; body: ArrayBuffer; contentType: string }
  | { ok: false; reason: string };

// Bun の fetch では応答が返らないサイトでも curl なら取得できることがあるため、curl を使う
async function fetchWithCurl(url: string): Promise<FetchResult> {
  const proc = Bun.spawn(
    [
      'curl',
      '--silent',
      '--show-error',
      '--location',
      '--compressed',
      '--max-time',
      String(FETCH_TIMEOUT_SECONDS),
      '--proto',
      '=http,https',
      // Markdown を配っているサイトでは、HTML から変換せずに原文を受け取る
      '--header',
      'Accept: text/markdown, text/html;q=0.9, */*;q=0.8',
      '--write-out',
      '%{stderr}%{http_code} %{content_type}',
      '--',
      url,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [body, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    const error = stderr.split('\n').find((line) => line.startsWith('curl:'));
    return { ok: false, reason: error ?? `curl: (${exitCode})` };
  }
  const [, status = '', contentType = ''] = stderr.match(/(\d{3}) (.*)$/) ?? [];
  if (!status.startsWith('2')) {
    return { ok: false, reason: `HTTP ${status}` };
  }
  return { ok: true, body, contentType: contentType.toLowerCase() };
}

function decodeBody(body: ArrayBuffer, contentType: string): string {
  // meta の charset は ASCII の範囲で書かれるため、文字コードが分からなくても latin1 で読める
  const head = new TextDecoder('latin1').decode(body.slice(0, META_CHARSET_SEARCH_BYTES));
  const charset =
    contentType.match(/charset\s*=\s*["']?([\w-]+)/)?.[1] ??
    head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([\w-]+)/i)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    // 存在しない文字コード名が指定されている
    return new TextDecoder().decode(body);
  }
}

// 画像はテキスト読解に不要な上、data URI (base64) だと 1 要素で数万トークンになる
function stripImages(html: string): string {
  return html.replaceAll(/<img\b[^>]*>/gi, '');
}

async function extractMainContent(html: string, url: string): Promise<string> {
  try {
    // Defuddle は HTML 文字列も受け取るが非推奨で次のメジャーで削除されるため Document を渡す
    const { document } = parseHTML(html);
    const result = await Defuddle(document, url, { markdown: true });
    return result.content.trim();
  } catch {
    return '';
  }
}

function convertWholeBody(html: string): string {
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  turndown.remove(['title', 'script', 'style', 'noscript', 'template', 'select']);
  return turndown.turndown(html).trim();
}

// リンクはナビゲーションだけのページでも大量に出るため、本文の量には数えない
function hasEnoughText(markdown: string): boolean {
  const text = markdown.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, '');
  return text.length >= MIN_BODY_TEXT_LENGTH;
}

function extractTitle(html: string): string | undefined {
  const { document } = parseHTML(html);
  return [
    document.querySelector('meta[property="og:title"]')?.getAttribute('content'),
    document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'),
    document.querySelector('title')?.textContent,
  ]
    .map((value) => value?.trim())
    .find((value) => value !== undefined && value.length > 0);
}

function buildFileName(page: Page, url: string): string {
  const { hostname, pathname, href, hash } = new URL(url);
  const name = (page.title ?? `${hostname}${pathname.replace(/\/+$/, '').replaceAll('/', '-')}`)
    // Obsidian のリンク記法と衝突する文字と、Windows で禁止される文字
    .replace(/[#|^[\]<>:"/\\?*]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ファイル名に使えない制御文字を落とすため
    .replace(/[\s\u0000-\u001f]+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  // 同じタイトルの別ページを上書きしないよう、URL のハッシュを付ける。フラグメントが違っても同じページである
  const pageUrl = href.slice(0, href.length - hash.length);
  const urlHash = new Bun.CryptoHasher('sha256').update(pageUrl).digest('hex').slice(0, 8);
  const suffix = ` ${urlHash}${page.extension}`;
  const nameBytes = new TextEncoder().encode(name).slice(0, MAX_FILE_NAME_BYTES - suffix.length);
  // stream を指定すると、末尾で途中まで切れた文字が置換文字にならずに捨てられる
  const truncated = new TextDecoder().decode(nameBytes, { stream: true }).trim();
  return `${truncated}${suffix}`.trim();
}

function longer(a: string, b: string): string {
  return b.length > a.length ? b : a;
}

async function convertHtml(
  rawHtml: string,
  url: string,
  renderHtml: SaveOptions['renderHtml'],
): Promise<Page | undefined> {
  const toPage = (markdown: string, title: string | undefined): Page | undefined =>
    markdown.length === 0 ? undefined : { content: `${markdown}\n`, extension: '.md', title };

  const html = stripImages(rawHtml);
  const title = extractTitle(html);
  const content = await extractMainContent(html, url);
  if (hasEnoughText(content)) {
    return toPage(content, title);
  }

  // 描画前の HTML にもメニューなどの文字はあるため、HTML 全体を使う前に描画を試す。
  // ブラウザーがない環境でも、取得済みの内容は保存する
  const renderedHtml = stripImages(await renderHtml(url).catch(() => ''));
  const renderedTitle = extractTitle(renderedHtml) ?? title;
  const renderedContent = await extractMainContent(renderedHtml, url);
  if (hasEnoughText(renderedContent)) {
    return toPage(renderedContent, renderedTitle);
  }

  // Bugzilla のように、本文が不要な部分と判定されて消えるページがある
  const wholeBody = [renderedHtml, html].map(convertWholeBody).find(hasEnoughText);
  return toPage(wholeBody ?? longer(content, renderedContent), renderedTitle);
}

async function convertPdf(body: ArrayBuffer): Promise<Page> {
  try {
    // WASM の初期化が重いため PDF のときだけ読み込む
    const { extractPdfMarkdown } = await import('./pdf');
    const { markdown, title } = await extractPdfMarkdown(body);
    if (markdown.length > 0) {
      return { content: `${markdown}\n`, extension: '.md', title };
    }
  } catch {
    // 壊れた PDF や暗号化された PDF も、次の行で元のファイルを保存する
  }
  // 画像だけの PDF は文字を抽出できないが、Read ツールなら画像として読める
  return { content: body, extension: '.pdf' };
}

async function convertResponse(
  { body, contentType }: { body: ArrayBuffer; contentType: string },
  url: string,
  renderHtml: SaveOptions['renderHtml'],
): Promise<Page | undefined> {
  const mimeType = contentType.split(';')[0]?.trim() ?? '';
  const pathname = new URL(url).pathname.toLowerCase();
  // application/octet-stream で PDF を返すサーバーがあるため拡張子でも判定する
  if (mimeType === 'application/pdf' || (pathname.endsWith('.pdf') && !mimeType.includes('html'))) {
    return convertPdf(body);
  }
  const imageExtension = IMAGE_EXTENSIONS[mimeType];
  if (imageExtension !== undefined) {
    return { content: body, extension: imageExtension };
  }
  if (mimeType === '' || mimeType.includes('html')) {
    return convertHtml(decodeBody(body, contentType), url, renderHtml);
  }
  if (TEXT_MIME_TYPE.test(mimeType)) {
    const isMarkdown = mimeType.includes('markdown') || /\.(?:md|mdx|markdown)$/.test(pathname);
    // *.test.ts などの名前で保存するとツールに実行されるおそれがあるため、元の拡張子は使わない
    return { content: decodeBody(body, contentType), extension: isMarkdown ? '.md' : '.txt' };
  }
  return undefined;
}

export async function saveWebPage(url: string, options: SaveOptions): Promise<SaveResult> {
  const response = await fetchWithCurl(url);
  if (!response.ok) {
    return response;
  }
  const page = await convertResponse(response, url, options.renderHtml);
  if (page === undefined) {
    return { ok: false, reason: '本文を抽出できませんでした' };
  }
  const path = join(options.outputDir, buildFileName(page, url));
  // Bun.write は親ディレクトリを自動作成する
  await Bun.write(path, page.content);
  const lines =
    typeof page.content === 'string' ? page.content.trimEnd().split('\n').length : undefined;
  return { ok: true, path, lines };
}

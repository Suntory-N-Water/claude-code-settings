import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type SaveResult, saveWebPage } from './web-page';

type Route = { body: string | Uint8Array<ArrayBuffer>; type: string; status?: number };

const routes = new Map<string, Route>();
let server: ReturnType<typeof Bun.serve>;
let outputDir: string;

beforeAll(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'web-page-test-'));
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const route = routes.get(`${pathname}${search}`);
      if (route === undefined) {
        return new Response('not registered', { status: 500 });
      }
      return new Response(route.body, {
        status: route.status ?? 200,
        headers: { 'Content-Type': route.type },
      });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  await rm(outputDir, { recursive: true, force: true });
});

function serve(path: string, route: Route): string {
  routes.set(path, route);
  return `http://localhost:${server.port}${path}`;
}

function save(url: string, renderHtml = async () => '') {
  return saveWebPage(url, { outputDir, renderHtml });
}

async function readSaved(result: SaveResult): Promise<string> {
  if (!result.ok) {
    throw new Error(`保存に失敗: ${result.reason}`);
  }
  return Bun.file(result.path).text();
}

describe('Web ページをファイルに保存する', () => {
  describe('取得に失敗したとき', () => {
    it('サーバーが 403 を返すとき、ステータスコードを含む理由が返ること', async () => {
      const url = serve('/forbidden', { body: 'denied', type: 'text/html', status: 403 });

      const result = await save(url);

      expect(result).toEqual({ ok: false, reason: 'HTTP 403' });
    });

    it('サーバーに接続できないとき、curl のエラーが理由として返ること', async () => {
      const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
      const url = `http://localhost:${closed.port}/`;
      await closed.stop(true);

      const result = await save(url);

      expect(result).toEqual({ ok: false, reason: expect.stringContaining('curl: (7)') });
    });

    it('描画しても本文がないとき、本文がないという理由が返ること', async () => {
      const url = serve('/empty', { body: '<html><body></body></html>', type: 'text/html' });

      const result = await save(url);

      expect(result).toEqual({ ok: false, reason: '本文を抽出できませんでした' });
    });
  });

  describe('テキストや Markdown のとき', () => {
    // HTML として解釈すると、タグの除去・空白の圧縮・エスケープで内容が変わる
    const SOURCE = '# Title\n\n<Tabs>  a &amp; b </Tabs>\n\n\n* item_1\n\ttabbed  \n';

    it.each([
      ['Markdown', '/raw/doc', 'text/markdown; charset=utf-8'],
      ['プレーンテキスト', '/raw/llms.txt', 'text/plain; charset=utf-8'],
      ['JSON', '/raw/data.json', 'application/json'],
      ['XML', '/raw/feed.xml', 'application/rss+xml'],
    ])('%s を受け取ったとき、1 文字も変わらずに保存されること', async (_, path, type) => {
      const url = serve(path, { body: SOURCE, type });

      const result = await save(url);

      expect(await readSaved(result)).toBe(SOURCE);
    });
  });

  describe('本文の抽出に失敗したとき', () => {
    it('HTML に本文があるのに抽出で消えるとき、HTML 全体から本文が保存されること', async () => {
      // Bugzilla のように、コメントが本文と判定されない構造
      const comment = 'WebSocket が CONNECTING のまま止まる。'.repeat(10);
      const url = serve('/bugzilla', {
        body: `<html><body><main><form><div id="comments"><div class="bz_comment"><div class="bz_comment_text">${comment}</div></div></div></form><hr><ul><li><a href="#">Top of Page</a></li></ul></main></body></html>`,
        type: 'text/html; charset=utf-8',
      });

      const result = await save(url);

      expect(await readSaved(result)).toContain(comment);
    });

    it('本文が短いページの描画に失敗したとき、取得済みの本文が保存されること', async () => {
      const url = serve('/short', {
        body: '<html><body><article><p>2枚目のカードを作成できるようになりました。</p></article></body></html>',
        type: 'text/html; charset=utf-8',
      });

      const result = await save(url, async () => {
        throw new Error("Executable doesn't exist");
      });

      expect(await readSaved(result)).toBe('2枚目のカードを作成できるようになりました。\n');
    });
  });

  describe('ファイル名', () => {
    function titledPage(title: string, text: string): Route {
      return {
        body: `<html><head><title>${title}</title></head><body><article><p>${text.repeat(50)}</p></article></body></html>`,
        type: 'text/html; charset=utf-8',
      };
    }

    it('タイトルが同じでも URL が違うとき、両方の内容が別のファイルに残ること', async () => {
      const first = serve('/post?id=1', titledPage('X', '1件目の投稿。'));
      const second = serve('/post?id=2', titledPage('X', '2件目の投稿。'));

      const firstResult = await save(first);
      const secondResult = await save(second);

      expect(await readSaved(firstResult)).toBe(`${'1件目の投稿。'.repeat(50)}\n`);
      expect(await readSaved(secondResult)).toBe(`${'2件目の投稿。'.repeat(50)}\n`);
    });

    it('日本語のタイトルが 100 文字のとき、Linux の上限の 255 バイト以内で保存されること', async () => {
      // 1 文字 3 バイトなので、切り詰めないと 300 バイトになる
      const url = serve('/long-title', titledPage('転'.repeat(100), '長い題名の本文。'));

      const result = await save(url);

      expect(await readSaved(result)).toBe(`${'長い題名の本文。'.repeat(50)}\n`);
      const fileName = result.ok ? basename(result.path) : '';
      expect(Buffer.byteLength(fileName)).toBeLessThanOrEqual(255);
      expect(fileName).toStartWith('転'.repeat(50));
    });
  });

  describe('文字コードが UTF-8 以外のとき', () => {
    // 「洗濯機」を各文字コードで表したバイト列
    const SHIFT_JIS = [0x90, 0xf4, 0x91, 0xf3, 0x8b, 0x40];
    const EUC_JP = [0xc0, 0xf6, 0xc2, 0xf5, 0xb5, 0xa1];

    function page(head: string, word: number[]): Uint8Array<ArrayBuffer> {
      const encoder = new TextEncoder();
      return new Uint8Array([
        ...encoder.encode(`<html><head>${head}</head><body><article><p>`),
        ...Array.from({ length: 100 }, () => word).flat(),
        ...encoder.encode('</p></article></body></html>'),
      ]);
    }

    it.each([
      ['Shift_JIS をヘッダーで指定', 'text/html; charset=Shift_JIS', '', SHIFT_JIS],
      ['EUC-JP をヘッダーで指定', 'text/html;charset=EUC-JP', '', EUC_JP],
      ['Shift_JIS を meta だけで指定', 'text/html', '<meta charset="shift_jis">', SHIFT_JIS],
      [
        'EUC-JP を http-equiv だけで指定',
        'text/html',
        '<meta http-equiv="Content-Type" content="text/html; charset=EUC-JP">',
        EUC_JP,
      ],
    ])('%sしているとき、本文が日本語で保存されること', async (name, type, head, word) => {
      const url = serve(`/charset/${encodeURIComponent(name)}`, { body: page(head, word), type });

      const result = await save(url);

      expect(await readSaved(result)).toBe(`${'洗濯機'.repeat(100)}\n`);
    });
  });
});

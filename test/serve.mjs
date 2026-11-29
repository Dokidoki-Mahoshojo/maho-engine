/**
 * 测试用服务器：
 *  - 静态托管仓库根目录，让 content script 能在真实 http 页面上注入；
 *  - 冒充 OpenAI 兼容的 /v1/chat/completions，按编号返回译文，并统计调用次数，
 *    用来验证「批量请求 → 解析 → 缓存命中」整条路。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.wasm': 'application/wasm',
};

/** 假翻译：认识的句子给出像样的中文，其余加前缀，方便肉眼核对对齐。 */
const DICTIONARY = {
  明日は出発: '明天出发',
  地図を持とう: '带上地图吧',
  別の案内: '另一份指南',
  'THE GLASS GARDEN': '玻璃花园',
  'READ ACROSS THE FOLD': '跨页通读',
  'KEEP THE LEFT PAGE': '保留左页',
  'OPEN BESIDE THE MAP': '在地图旁展开',
  'THE STORY CONTINUES': '故事仍在继续',
  'ON THE OTHER SIDE': '在另一侧',
  'VOL 08': '第 08 卷',
  'SIDE NOTE': '旁注',
  'DRY TOOLS': '擦干的工具',
  'THE KEY IS UNDER THE BLUE CUP': '钥匙在蓝色杯子下面',
  'PLEASE RETURN BEFORE SUNSET': '请在日落前归还',
  'FIELD SKETCH 09': '野外速写 09',
  'GLASSHOUSE OBSERVATION': '温室观察',
  光を向けて育てる: '让光照着它生长',
  ひかり: '光',
  小さな寿を見よう: '来看看小小的芽',
  め: '芽',
  'FIELD NOTE 12': '野外笔记 12',
  'new leaf': '新叶',
  'root tip': '根尖',
};

const readBody = request =>
  new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });

export const startServer = async (port = 0) => {
  const stats = {chatCalls: 0, lines: 0, lastMessages: null};

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');

    if (url.pathname === '/stats') {
      response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'});
      response.end(JSON.stringify(stats));
      return;
    }

    if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
      stats.chatCalls += 1;
      const body = JSON.parse(await readBody(request) || '{}');
      stats.lastMessages = body.messages ?? null;
      const user = String(body.messages?.at(-1)?.content ?? '');

      // 从 "1. 原文" 这种编号行里抽原文，逐行给译文
      const translations = {};
      for (const line of user.split('\n')) {
        const match = /^(\d+)\.\s*(.*)$/u.exec(line.trim());
        if (!match) continue;
        const [, index, text] = match;
        translations[index] = DICTIONARY[text.trim()] ?? `【译】${text.trim()}`;
        stats.lines += 1;
      }

      response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'});
      response.end(
        JSON.stringify({
          choices: [{message: {role: 'assistant', content: JSON.stringify(translations)}}],
        }),
      );
      return;
    }

    if (url.pathname === '/v2/translate' && request.method === 'POST') {
      stats.deeplCalls = (stats.deeplCalls ?? 0) + 1;
      const body = JSON.parse((await readBody(request)) || '{}');
      const texts = Array.isArray(body.text) ? body.text : [body.text];
      response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'});
      response.end(
        JSON.stringify({
          translations: texts.map(text => ({
            detected_source_language: 'JA',
            text: DICTIONARY[String(text).trim()] ?? `【译】${String(text).trim()}`,
          })),
        }),
      );
      return;
    }

    const filePath = path.join(root, decodeURIComponent(url.pathname));
    if (!filePath.startsWith(root)) {
      response.writeHead(403).end('forbidden');
      return;
    }
    try {
      const body = await fs.readFile(filePath);
      response.writeHead(200, {
        'content-type': TYPES[path.extname(filePath)] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(body);
    } catch {
      response.writeHead(404).end('not found');
    }
  });

  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const {port: actual} = server.address();
  return {server, port: actual, origin: `http://127.0.0.1:${actual}`, stats};
};

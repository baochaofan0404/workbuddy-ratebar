#!/usr/bin/env node
/* 极简 ACP 假服务端（自测用，不依赖任何第三方库）
 *
 * 作用：按 WorkBuddy 桌面端真实的 ACP 帧格式往页面推流，用来验证
 *       "WebSocket → 解析 → tok/s → 缓存命中率 → 渲染" 整条链路。
 *
 * 帧格式来自 renderer/assets/acp-*.js 里的 schema：
 *   通知 { jsonrpc, method:"session/update",
 *          params:{ sessionId, update:{ sessionUpdate:"agent_message_chunk",
 *                                     content:{ type:"text", text } } } }
 *   终态 { jsonrpc, id, result:{ stopReason, usage:{ inputTokens, outputTokens,
 *                                                 cachedReadTokens, cachedWriteTokens } } }
 *
 * 用法：node tools/fake-acp.mjs [--port 9455] [--frames 40] [--gap 80]
 */
import http from 'node:http';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const num = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : def;
};
const PORT = num('port', 9455);
const FRAMES = num('frames', 40);
const GAP = num('gap', 80);

const PIECES = [
  '速率条', '现在', '从', '本地', ' ACP ', '通道', '读取', '真实的', ' token ', '用量，',
  '不再', '靠', '猜', ' HTTP ', ' SSE ', '的', '字段名。', '缓存', '命中率', '也',
  '直接', '用', '服务端', '给的', ' cachedReadTokens ', '算，', '误差', '为', '零。'
];

const server = http.createServer((req, res) => { res.writeHead(426); res.end('websocket only'); });

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );

  // 发一帧未掩码的文本帧（服务端 → 客户端不需要掩码）
  const sendText = (s) => {
    const payload = Buffer.from(s, 'utf8');
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.from([0x81, len]); }
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    try { socket.write(Buffer.concat([head, payload])); } catch (e) { /* closed */ }
  };

  // 忽略客户端发来的帧（握手/心跳），只读取，防阻塞
  socket.on('data', () => {});

  let i = 0;
  const timer = setInterval(() => {
    if (i >= FRAMES) {
      clearInterval(timer);
      const usage = {
        totalTokens: 25186, inputTokens: 24800, outputTokens: 386,
        thoughtTokens: 0, cachedReadTokens: 23100, cachedWriteTokens: 64
      };
      sendText(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', usage } }));
      console.log('[fake-acp] 已推完 %d 帧 + usage', FRAMES);
      setTimeout(() => { try { socket.end(); } catch (e) {} }, 500);
      return;
    }
    const text = PIECES[i % PIECES.length];
    i++;
    sendText(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'fake-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
      }
    }));
  }, GAP);

  socket.on('error', () => { try { clearInterval(timer); } catch (e) {} });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[fake-acp] listening ws://127.0.0.1:${PORT}  frames=${FRAMES} gap=${GAP}ms`);
});

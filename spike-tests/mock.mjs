import http from 'node:http';
const sse = (res, events) => { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' }); let i = 0; const t = setInterval(() => { if (i >= events.length) { clearInterval(t); res.end(); return; } res.write(events[i++]); }, 30); };
http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }); return res.end(); }
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const j = JSON.parse(body || '{}'); const d = (o) => `data: ${JSON.stringify(o)}\n\n`;
    if (req.url.includes('streamGenerateContent')) {
      const cur = j.contents[0].parts[0].text.split('DÒNG HIỆN TẠI:\n')[1];
      if (!req.headers['x-goog-api-key'] || !j.systemInstruction) { res.writeHead(400); return res.end('bad'); }
      return sse(res, [d({ candidates: [{ content: { parts: [{ text: 'G:' }] } }] }), d({ candidates: [{ content: { parts: [{ text: cur }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, thoughtsTokenCount: 5 } })]);
    }
    if (req.url.endsWith('/messages')) {
      const cur = j.messages[0].content.split('DÒNG HIỆN TẠI:\n')[1];
      if (!req.headers['x-api-key'] || !j.stream) { res.writeHead(400); return res.end('bad'); }
      return sse(res, [`event: message_start\n` + d({ type: 'message_start', message: { usage: { input_tokens: 480 } } }), `event: content_block_delta\n` + d({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'A:' } }), d({ type: 'content_block_delta', delta: { type: 'text_delta', text: cur } }), d({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 18 } })]);
    }
    if (req.url.endsWith('/chat/completions')) {
      if (j.model === 'flaky') { globalThis.n = (globalThis.n || 0) + 1; if (globalThis.n % 2) { res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); return res.end('{"error":"busy"}'); } }
      if (j.model === 'down') { res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); return res.end('{"error":"busy"}'); }
      if (j.model === 'limit') { res.writeHead(429, { 'Access-Control-Allow-Origin': '*' }); return res.end('{"error":"rate"}'); }
      if (j.messages[1].content.includes('CÁC DÒNG CẦN DỊCH:')) { const ls = j.messages[1].content.split('CÁC DÒNG CẦN DỊCH:\n')[1].split('\n'); const prev = j.messages[1].content.includes('NGAY TRƯỚC ĐOẠN NÀY'); const outText = ls.filter((l) => !l.startsWith('3.')).map((l) => l.replace(/^(\d+)\. .*/, (m, n) => `${n}. V${n}${prev ? '+ctx' : ''}`)).join('\n'); return sse(res, [d({ choices: [{ delta: { content: outText }, finish_reason: 'stop' }] }), d({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 60 } }), 'data: [DONE]\n\n']); }
      const cur0 = j.messages[1].content.split('DÒNG HIỆN TẠI:\n')[1]; const cur = j.model === 'echo' ? `effort=${j.reasoning_effort}` : j.model === 'bad' ? (cur0.includes('还') ? '' : cur0.includes('沈') ? '<tool_call>' : 'Khi nào thì偿还') : cur0; const ctx = (j.messages[1].content.match(/ => /g) || []).length;
      return sse(res, [d({ choices: [{ delta: { content: 'O:' } }] }), d({ choices: [{ delta: { content: `${cur} (ctx ${ctx})` }, finish_reason: j.model === 'cut' ? 'length' : 'stop' }] }), d({ choices: [], usage: { prompt_tokens: 510, completion_tokens: 22 } }), 'data: [DONE]\n\n']);
    }
    res.writeHead(404); res.end();
  });
}).listen(8787, '127.0.0.1');

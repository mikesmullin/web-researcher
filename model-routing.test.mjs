import { test, expect } from 'bun:test';

function sse(events) {
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function stream(deltas, finishReason) {
  const frames = [...deltas, {}].map((delta, i) => ({
    choices: [{ index: 0, delta, finish_reason: i === deltas.length ? finishReason : null }],
  }));
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('MCP sets OpenAI effort by model and returns both streamed tool results in the next request', async () => {
  const seen = [];
  const luna = [];
  const claude = [];
  const brave = [];
  const ids = ['call_first', 'call_second'];
  const claudeIds = ['toolu_01First', 'toolu_02Second'];
  // Tools hit a Brave fixture (BRAVE_BASE_URL), not fetch_page, so no localhost page fetching is needed.
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const url = new URL(req.url);
    const auth = ['authorization', 'x-api-key', 'x-subscription-token'].map(name => req.headers.get(name));
    if (url.pathname === '/res/v1/web/search') {
      const q = url.searchParams.get('q');
      brave.push([q, ...auth]);
      return Response.json({ web: { results: [{ title: q, url: `https://example.com/${q}`, description: `Fixture ${q}` }] } });
    }
    const body = await req.json();
    seen.push([body.model, ...auth, url.pathname, body.reasoning?.effort ?? body.reasoning_effort]);
    if (url.pathname === '/v1/messages') {
      claude.push({ body, version: req.headers.get('anthropic-version') });
      if (claude.length === 2) return sse([
        { type: 'message_start', message: { id: 'msg_2', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'test ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'report' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]);
      return sse([
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Searching.' } },
        { type: 'content_block_stop', index: 0 },
        ...claudeIds.flatMap((id, i) => [
          { type: 'content_block_start', index: i + 1, content_block: { type: 'tool_use', id, name: 'web_search', input: {} } },
          { type: 'content_block_delta', index: i + 1, delta: { type: 'input_json_delta', partial_json: '{"query": ' } },
          { type: 'content_block_delta', index: i + 1, delta: { type: 'input_json_delta', partial_json: `"claude${i}"}` } },
          { type: 'content_block_stop', index: i + 1 },
        ]),
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ]);
    }
    if (url.pathname === '/v1/responses') {
      const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'test report' }] }];
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname !== '/v1/chat/completions') return new Response('Not found', { status: 404 });
    if (body.model === 'gpt-6-luna') {
      luna.push(body);
      if (luna.length === 1) {
        return stream([
          { tool_calls: ids.map((id, index) => ({ index, id, type: 'function', function: { name: 'web_search', arguments: '{"query":' } })) },
          { tool_calls: [1, 0].map(index => ({ index, function: { arguments: JSON.stringify(`luna${index}`) + '}' } })) },
        ], 'tool_calls');
      }
    }
    return stream([{ content: 'test report' }], 'stop');
  } });
  try {
    const call = (id, model) => ({ id, method: 'tools/call', params: { name: 'search', arguments: { query: 'test', model } } });
    const messages = [{ id: 1, method: 'tools/list' }, call(2, 'unknown'), call(3, 'openai:gpt-6-luna'), call(4), call(5, 'openai:gpt-6.2-astra'), call(6, 'openai:gpt-6.2-sol'), call(7, 'anthropic:claude-sonnet-5-5')];
    const p = Bun.spawn(['bun', 'mcp.mjs'], { cwd: import.meta.dir, env: { ...process.env, AGL_CONFIG_PATH: '/dev/null', LLM_MODEL: 'openai:gpt-4.1-mini', RESEARCH_MODELS: 'openai:gpt-6-luna,openai:gpt-6.2-astra,openai:gpt-6.2-sol,anthropic:claude-sonnet-5-5', BRAVE_BASE_URL: api.url.origin, BRAVE_API_KEY: 'test-brave', BRAVE_CACHE_TTL: '0', ANTHROPIC_BASE_URL: api.url.origin, ANTHROPIC_API_KEY: 'test-claude', OPENAI_BASE_URL: api.url.origin, OPENAI_API_KEY: 'test-key' }, stdin: new Blob([messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n']), stdout: 'pipe' });
    const replies = (await new Response(p.stdout).text()).trim().split('\n').map(s => JSON.parse(s));
    expect(await p.exited).toBe(0);
    expect(replies.find(m => m.id === 1).result.tools[0].inputSchema.properties.model.default).toBe('openai:gpt-4.1-mini');
    expect(replies.find(m => m.id === 2).error.code).toBe(-32602);
    for (const id of [3, 4, 5, 6, 7]) expect(replies.find(m => m.id === id).result.content[0].text).toBe('test report');
    // Each provider gets only its own credential.
    expect(seen.sort()).toEqual([
      ['claude-sonnet-5-5', null, 'test-claude', null, '/v1/messages', undefined],
      ['claude-sonnet-5-5', null, 'test-claude', null, '/v1/messages', undefined],
      ['gpt-4.1-mini', 'Bearer test-key', null, null, '/v1/chat/completions', undefined],
      ['gpt-6-luna', 'Bearer test-key', null, null, '/v1/chat/completions', 'none'],
      ['gpt-6-luna', 'Bearer test-key', null, null, '/v1/chat/completions', 'none'],
      ['gpt-6.2-astra', 'Bearer test-key', null, null, '/v1/responses', 'medium'],
      ['gpt-6.2-sol', 'Bearer test-key', null, null, '/v1/responses', 'medium'],
    ]);
    expect(brave.sort()).toEqual(['claude0', 'claude1', 'luna0', 'luna1'].map(q => [q, null, null, 'test-brave']));
    // Claude: native Messages API, no sampling overrides, parallel tool results replayed with exact ids.
    expect(claude.map(c => c.version)).toEqual(['2023-06-01', '2023-06-01']);
    for (const { body } of claude) {
      expect(body).not.toContainKeys(['temperature', 'top_p', 'top_k']);
      expect(body.stream).toBe(true);
      expect(body.system).toContain('research agent');
      expect(body.tools.map(t => t.name)).toEqual(['web_search', 'fetch_page']);
      expect(body.tools[0].input_schema.required).toEqual(['query']);
    }
    const claudeThread = claude[1].body.messages;
    expect(claudeThread.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(claudeThread[1].content).toEqual([
      { type: 'text', text: 'Searching.' },
      ...claudeIds.map((id, i) => ({ type: 'tool_use', id, name: 'web_search', input: { query: `claude${i}` } })),
    ]);
    expect(claudeThread[2].content.map(r => [r.type, r.tool_use_id, JSON.parse(r.content)[0].snippet])).toEqual(
      claudeIds.map((id, i) => ['tool_result', id, `Fixture claude${i}`]));
    expect(luna[0].tools).toContainEqual(expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'web_search' }) }));
    expect(luna.map(body => body.stream)).toEqual([true, true]);
    const thread = luna[1].messages;
    expect(thread.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    const [assistant, first, second] = thread.slice(2);
    expect(assistant.tool_calls.map(call => call.id)).toEqual(ids);
    expect([first.tool_call_id, second.tool_call_id]).toEqual(ids);
    expect([JSON.parse(first.content)[0].snippet, JSON.parse(second.content)[0].snippet]).toEqual(['Fixture luna0', 'Fixture luna1']);
  } finally { api.stop(true); }
});

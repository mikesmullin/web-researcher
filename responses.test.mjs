import { expect, test } from 'bun:test';

function sse(events) {
  const wire = events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
  return new Response(new ReadableStream({ async start(controller) {
    const bytes = new TextEncoder().encode(wire);
    for (let i = 0; i < bytes.length; i += 113) {
      controller.enqueue(bytes.slice(i, i + 113));
      await Bun.sleep(1);
    }
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}

function run(origin, source, env = {}) {
  return Bun.spawn([process.execPath, '--no-env-file', '-e', source], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH, AGL_CONFIG_PATH: '/dev/null', OPENAI_BASE_URL: `${origin}/v1/`, OPENAI_API_KEY: 'fake-key', BRAVE_BASE_URL: origin, BRAVE_API_KEY: 'fake-brave', BRAVE_CACHE_TTL: '0', ...env },
    stdout: 'pipe',
  });
}

for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
  test(`${model}: stateless Responses replays parallel tool calls and encrypted reasoning`, async () => {
    const reasoning = { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'opaque-fixture' };
    const message = { type: 'message', role: 'assistant', id: 'msg_before', status: 'completed', content: [{ type: 'output_text', text: 'Reading', annotations: [] }] };
    const calls = ['first', 'second'].map(name => ({
      type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, status: 'completed', name: 'web_search',
      arguments: JSON.stringify({ query: name }),
    }));
    const overBudget = { type: 'function_call', id: 'fc_extra', call_id: 'call_extra', name: 'web_search', status: 'completed' };
    const done = output => ({ type: 'response.completed', response: { status: 'completed', output } });
    const requests = [];
    const failures = [];
    const pages = [];
    const bothPages = Promise.withResolvers();
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      try {
        const url = new URL(req.url);
        const path = url.pathname;
        // Controlled Brave fixture: tools never fetch pages, so no localhost fetch_page is involved.
        if (path === '/res/v1/web/search') {
          expect(req.headers.get('x-subscription-token')).toBe('fake-brave');
          expect(req.headers.get('authorization')).toBeNull();
          const q = url.searchParams.get('q');
          pages.push(q);
          if (pages.length === 2) bothPages.resolve();
          // Neither tool can finish until the other starts, so serial execution fails this fixture.
          await Promise.race([bothPages.promise, Bun.sleep(750)]);
          expect(pages).toHaveLength(2);
          return Response.json({ web: { results: [{ title: q, url: `https://example.com/${q}`, description: `Fixture ${q}` }] } });
        }
        expect(path).toBe('/v1/responses');
        expect(req.method).toBe('POST');
        expect(req.headers.get('authorization')).toBe('Bearer fake-key');
        const body = await req.json();
        requests.push(body);
        expect(body).toMatchObject({ model, reasoning: { effort: 'medium' }, stream: true, store: false, parallel_tool_calls: true });
        for (const key of ['previous_response_id', 'conversation', 'background', 'reasoning_effort', 'messages']) expect(body).not.toHaveProperty(key);
        expect(body.input[0].role).toBe('developer');
        expect(body.input[0].content).toContain('Use web_search');
        expect(body.tools.map(({ name, type, strict }) => [name, type, strict])).toEqual([['web_search', 'function', false], ['fetch_page', 'function', false]]);
        expect(body.tools[0].parameters.required).toEqual(['query']);
        if (requests.length === 1) {
          expect(body.input.slice(1)).toEqual([{ role: 'user', content: 'fixture question' }]);
          return sse([
            ...calls.map((item, index) => ({ type: 'response.output_item.added', output_index: index + 2, item: { ...item, arguments: '' } })),
            ...calls.map((item, index) => ({ type: 'response.function_call_arguments.delta', output_index: index + 2, item_id: item.id, delta: item.arguments.slice(0, 8) })),
            ...calls.map((item, index) => ({ type: 'response.function_call_arguments.delta', output_index: index + 2, item_id: item.id, delta: item.arguments.slice(8) })),
            done([reasoning, { ...message, created_by: 'fixture' }, ...calls]),
          ]);
        }
        if (requests.length === 2) {
          expect(body.input.slice(0, 6)).toEqual([...requests[0].input, reasoning, message, ...calls]);
          expect(body.input.slice(6).map(({ type, call_id, output }) => [type, call_id, JSON.parse(output)[0].snippet])).toEqual([
            ['function_call_output', 'call_first', 'Fixture first'], ['function_call_output', 'call_second', 'Fixture second'],
          ]);
          overBudget.arguments = calls[0].arguments;
          return sse([done([overBudget])]);
        }
        expect(requests).toHaveLength(3);
        expect(body.input).toEqual([...requests[1].input, overBudget, {
          type: 'function_call_output', call_id: 'call_extra', output: expect.stringContaining('Research budget exhausted'),
        }]);
        return sse([
          { type: 'response.output_text.delta', delta: 'Fixture ' },
          { type: 'response.output_text.delta', delta: 'report ☕' },
          done([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixture report ☕' }] }]),
        ]);
      } catch (error) {
        failures.push(error);
        return new Response('fixture assertion failed', { status: 400 });
      }
    } });
    try {
      const worker = run(api.url.origin, `import { research } from './agent.mjs';
        const events = [];
        const report = await research('fixture question', (kind, data) => events.push([kind, data]), { model: 'openai:${model}' });
        console.log(JSON.stringify({ report, events }));`, { MAX_TOOL_CALLS: '2', MAX_TURNS: '3' });
      const stdout = await new Response(worker.stdout).text();
      if (failures.length) throw failures[0];
      expect(await worker.exited).toBe(0);
      const { report, events } = JSON.parse(stdout);
      expect(requests).toHaveLength(3);
      expect(pages).toHaveLength(2);
      expect(report).toBe('Fixture report ☕');
      expect(events.map(([kind]) => kind)).toEqual(['tool', 'tool', 'result', 'result', 'delta', 'delta']);
      expect(events.slice(-2).map(([, delta]) => delta)).toEqual(['Fixture ', 'report ☕']);
    } finally { api.stop(true); }
  });
}

test('Responses cancellation stops a pending stream without continuing', async () => {
  let requests = 0;
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    requests++;
    return new Response(new ReadableStream({ start(ctl) {
      ctl.enqueue('data: {"type":"response.output_text.delta","delta":"start"}\n\n');
    } }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  try {
    const worker = run(api.url.origin, `import { research } from './agent.mjs';
      const ac = new AbortController();
      const timeout = setTimeout(() => process.exit(2), 2000);
      try {
        await research('cancel fixture', (kind) => { if (kind === 'delta') ac.abort(); }, { model: 'openai:gpt-6.2-sol', signal: ac.signal });
        process.exitCode = 1;
      } catch (e) { if (e.name !== 'AbortError') throw e; }
      finally { clearTimeout(timeout); }`);
    expect(await worker.exited).toBe(0);
    expect(requests).toBe(1);
  } finally { api.stop(true); }
});

// Anthropic Messages API transport for Claude research models (streaming + client tools).
// https://docs.anthropic.com/en/api/messages — sampling params are deliberately omitted.
const MAX_TOKENS = 16_000;

async function readMessage(response, emit) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Anthropic Messages request failed (HTTP ${response.status})`);
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
    throw new Error('Anthropic Messages did not return an event stream');
  }
  const blocks = [];
  let stopReason, buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const frames = (buffer + chunk).split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = JSON.parse(data);
      if (event.type === 'error') throw new Error(`Anthropic Messages stream error: ${event.error?.type || 'unknown'}`);
      if (event.type === 'content_block_start') blocks[event.index] = { ...event.content_block, json: '' };
      if (event.type === 'content_block_delta') {
        const block = blocks[event.index], d = event.delta;
        if (!block) throw new Error('Anthropic Messages delta for unknown content block');
        if (d.type === 'text_delta') { block.text += d.text; emit('delta', d.text); }
        if (d.type === 'input_json_delta') block.json += d.partial_json;
        if (d.type === 'thinking_delta') { block.thinking += d.thinking; emit('thinking', d.thinking); }
        if (d.type === 'signature_delta') block.signature = d.signature;
      }
      if (event.type === 'message_delta') stopReason = event.delta?.stop_reason;
      if (event.type === 'message_stop') return { blocks: blocks.filter(Boolean), stopReason };
    }
  }
  throw new Error('Anthropic Messages stream closed without message_stop');
}

export async function runAnthropic({ model, system, prompt, tools, runTool, maxTurns, signal, emit }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('Set ANTHROPIC_API_KEY to use Claude for research.');
  const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const messages = [{ role: 'user', content: prompt }];
  for (let i = 0; i < maxTurns; i++) {
    const response = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      redirect: 'error', // never forward the key to another host
      signal,
      body: JSON.stringify({ model, system, messages, tools, max_tokens: MAX_TOKENS, stream: true }),
    });
    const { blocks, stopReason } = await readMessage(response, emit);
    signal?.throwIfAborted();
    const content = blocks.map(({ json, ...block }) => {
      if (block.type !== 'tool_use') return block;
      let input = {};
      try { input = json ? JSON.parse(json) : block.input || {}; } catch {}
      return { ...block, input, raw: json || JSON.stringify(block.input || {}) };
    });
    const calls = content.filter(block => block.type === 'tool_use');
    if (stopReason !== 'tool_use' && stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
      throw new Error(`Claude report incomplete (stop reason: ${stopReason || 'missing'}).`);
    }
    if ((stopReason === 'tool_use') !== Boolean(calls.length)) throw new Error('Incomplete Claude tool turn');
    if (!calls.length) {
      return content.filter(block => block.type === 'text').map(block => block.text).join('');
    }
    // All results for one assistant turn go back together in a single user message, ids unchanged.
    const results = await Promise.all(calls.map(async call => ({
      type: 'tool_result', tool_use_id: call.id, content: await runTool(call.name, call.raw),
    })));
    signal?.throwIfAborted();
    messages.push({ role: 'assistant', content: content.map(({ raw, ...block }) => block) }, { role: 'user', content: results });
  }
  throw new Error(`Research exceeded max_turns=${maxTurns} without a final report`);
}

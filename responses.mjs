// Stateless Responses transport for the two research models that require reasoning with tools.
async function readOutput(response, emit) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OpenAI Responses request failed (HTTP ${response.status})`);
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
    throw new Error('OpenAI Responses did not return an event stream');
  }
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const frames = (buffer + chunk).split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.type === 'response.output_text.delta') emit('delta', event.delta);
      if (event.type === 'response.reasoning_summary_text.delta') emit('thinking', event.delta);
      // The terminal event has the full ordered items, including assembled function arguments.
      if (event.type === 'response.completed' && Array.isArray(event.response?.output)) return event.response.output;
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
        throw new Error(`OpenAI Responses stream ended with ${event.type}`);
      }
    }
  }
  throw new Error('OpenAI Responses stream closed without a completed response');
}

export async function runResponses({ model, instructions, prompt, tools, runTool, maxTurns, signal, emit }) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is required for OpenAI Responses');
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const input = [{ role: 'developer', content: instructions }, { role: 'user', content: prompt }];
  for (let i = 0; i < maxTurns; i++) {
    const response = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal,
      body: JSON.stringify({ model, input, tools, parallel_tool_calls: true, stream: true, store: false, reasoning: { effort: 'medium' } }),
    });
    const output = await readOutput(response, emit);
    signal?.throwIfAborted();
    const calls = output.filter(item => item.type === 'function_call');
    if (!calls.length) {
      const parts = output.filter(item => item.type === 'message').flatMap(item => item.content);
      return parts.filter(part => part.type === 'output_text' || part.type === 'refusal').map(part => part.text ?? part.refusal).join('');
    }
    // Replay opaque reasoning, messages, and calls inline instead of relying on stored response IDs.
    const results = await Promise.all(calls.map(async call => ({
      type: 'function_call_output', call_id: call.call_id, output: await runTool(call.name, call.arguments),
    })));
    signal?.throwIfAborted();
    input.push(...output.map(({ created_by, ...item }) => item), ...results);
  }
  throw new Error(`Research exceeded max_turns=${maxTurns} without a final report`);
}

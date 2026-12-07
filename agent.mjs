// Agentic web research: AGL agent + Brave Search API / page-fetch tools -> cited Markdown report.
import Agent from 'agl-ai';
import { braveSearch } from './brave.mjs';
import { runResponses } from './responses.mjs';
import { publicFetch } from './public-fetch.mjs';
import { runAnthropic } from './anthropic.mjs';

export const DEFAULT_MODEL = process.env.LLM_MODEL || 'llama-server:default'; // :1234 llama.cpp
export const models = [...new Set([DEFAULT_MODEL, ...(process.env.RESEARCH_MODELS || '').split(',').map(s => s.trim()).filter(Boolean)])];
const MAX_TOOL_CALLS = Number(process.env.MAX_TOOL_CALLS || 12); // after this, tools tell the model to write the report
const MAX_TURNS = Number(process.env.MAX_TURNS || 24); // hard safety cap (agl aborts past this)

const SYSTEM = `You are a meticulous research agent. Today's date: {{today}}.
Use web_search to find sources and fetch_page to read the most promising ones. Iterate with refined,
distinct queries (call several tools in parallel when independent) and cross-check claims across sources.
When you have enough, STOP calling tools and write the final report in Markdown: a short summary first,
then organised sections (use tables where comparing), noting disagreements between sources.
Cite inline as [1], [2]... and end with a "## Sources" section listing "[n] Title — URL" for each source you used.
If a web_search call reports the search backend (Brave Search API) is rate-limited or out of quota,
obey it: stop searching and return a short message telling the user that instead of a findings report.`;

const UA = { 'User-Agent': 'Mozilla/5.0 (deep-search research agent)' };

export async function webSearch(query, categories = 'general', freshness, signal) {
  const results = await braveSearch({ query, category: categories, freshness, signal });
  // Brave answered but found nothing: say so explicitly, so the model rephrases instead of
  // inventing a report or assuming the topic does not exist.
  if (!results.length) return { note: `Brave Search returned nothing for "${query}". Rephrase the question (plain English, fewer/narrower terms) or try a different angle.` };
  return results.slice(0, 8).map((r) => ({
    title: r.title, url: r.url, snippet: r.snippet.slice(0, 300), age: r.age, engine: r.engine,
  }));
}

export async function fetchPage(url, limit = 6000, signal) {
  const res = await publicFetch(url, { headers: UA, signal, timeoutMs: 20_000, maxBytes: 1_500_000 });
  const type = res.headers['content-type'] || '';
  if (!/html|text/.test(type)) { res.close(); return { title: url, text: `Unsupported content type: ${type}` }; }
  const { body } = await res.read();
  const charset = type.match(/charset="?([\w-]+)/i)?.[1];
  let raw;
  try { raw = new TextDecoder(charset || 'utf-8').decode(body); } catch { raw = new TextDecoder().decode(body); }
  let title = '', buf = '', skip = 0;
  const rw = new HTMLRewriter()
    .on('title', { text: (t) => { title += t.text; } })
    .on('script,style,nav,footer,header,svg,noscript,form,aside', {
      element(el) { skip++; el.onEndTag(() => { skip--; }); },
    })
    .on('p,div,li,br,h1,h2,h3,h4,tr', { element(el) { buf += '\n'; } })
    .on('body *', { text(t) { if (!skip) buf += t.text; } });
  await rw.transform(new Response(raw)).text();
  const decode = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  const text = decode(buf).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, limit);
  return { title: decode(title).trim() || url, text };
}

/** Run the agent. emit(kind, data) streams progress; returns the final Markdown. */
export async function research(question, emit = () => {}, { signal, history = [], model = DEFAULT_MODEL } = {}) {
  const responses = model === 'openai:gpt-6.2-astra' || model === 'openai:gpt-6.2-sol';
  const claude = model.startsWith('anthropic:');
  if (claude && !process.env.ANTHROPIC_API_KEY) throw new Error('Set ANTHROPIC_API_KEY to use Claude for research.');
  const toolSignal = responses || claude ? signal : undefined;
  const today = new Date().toDateString();
  let calls = 0;
  const step = (name, fn) => async (a) => {
    if (++calls > MAX_TOOL_CALLS) return 'Research budget exhausted. Do not call any more tools; write the final cited report now from what you have.';
    const id = crypto.randomUUID().slice(0, 8);
    emit('tool', { id, name, args: a });
    try {
      const out = await fn(a);
      // Uniform stream contract: web_search `out` is always an array (the UI does
      // `for…of d.out`). When Brave found nothing, webSearch returns a {note} object
      // instead; emit [] on the wire and hand the note text to the model so it
      // rephrases rather than inventing a report.
      const note = name === 'web_search' && out && typeof out === 'object' && !Array.isArray(out) ? out.note : undefined;
      emit('result', { id, name, ok: true, out: note ? [] : out });
      return note ? String(note) : JSON.stringify(out);
    } catch (e) {
      emit('result', { id, name, ok: false, error: String(e.message || e) });
      return `Error: ${e.message || e}`;
    }
  };

  const tools = [
    ['web_search', 'Search the web with the Brave Search API (this project\'s only search source). Returns titles, URLs, snippets and page age.', {
      query: { type: 'string' },
      categories: { type: 'string', description: 'general (default) or news; anything else uses the web index' },
      freshness: { type: 'string', description: 'optional: day, week, month or year' },
    }, ['query'], a => webSearch(a.query, a.categories || 'general', a.freshness, toolSignal)],
    ['fetch_page', 'Download a URL and return its readable text (truncated).', {
      url: { type: 'string' },
    }, ['url'], a => fetchPage(a.url, undefined, toolSignal)],
  ];

  // Follow-ups: replay the most recent turns as context (reports capped) ahead of the new question.
  const context = history.slice(-3).map((h, i) =>
    `### Earlier question ${i + 1}: ${h.q}\n${(h.report || '').slice(0, 6000)}`).join('\n\n');
  const prompt = context
    ? `This is a follow-up in an ongoing research session.\n\n${context}\n\n---\nFollow-up question: ${question}\n\nUse the earlier findings where relevant, search again for anything missing, and write a self-contained report (own [n] numbering and Sources list).`
    : question;
  // Direct transports validate model-supplied arguments before running a tool.
  async function runTool(name, rawArgs) {
    toolSignal?.throwIfAborted();
    const tool = tools.find(([toolName]) => toolName === name);
    if (!tool) return `Error: unknown tool ${name}`;
    const [, , , required, fn] = tool;
    let args;
    try { args = JSON.parse(rawArgs); } catch { return 'Error: invalid tool arguments'; }
    if (!args || required.some(key => typeof args[key] !== 'string' || !args[key].trim())) return 'Error: missing or invalid required tool arguments';
    return step(name, fn)(args);
  }
  const maxTurns = Math.max(1, MAX_TURNS || 5);
  if (responses) {
    return runResponses({
      model: model.slice('openai:'.length), instructions: SYSTEM.replace('{{today}}', today), prompt,
      tools: tools.map(([name, description, properties, required]) => ({
        type: 'function', name, description, parameters: { type: 'object', properties, required }, strict: false,
      })),
      runTool, maxTurns, signal, emit,
    });
  }
  if (claude) {
    return runAnthropic({
      model: model.slice('anthropic:'.length), system: SYSTEM.replace('{{today}}', today), prompt,
      tools: tools.map(([name, description, properties, required]) => ({
        name, description, input_schema: { type: 'object', properties, required },
      })),
      runTool, maxTurns, signal, emit,
    });
  }

  const agent = await Agent.factory({
    model,
    // OpenAI requires grouped tool calls, which AGL provides with retained history.
    ...(model.startsWith('openai:') ? { retain_history: true } : {}),
    // Luna accepts 'none' for Chat Completions tools.
    ...(model === 'openai:gpt-6-luna' ? { reasoning_effort: 'none' } : {}),
    ...(model.startsWith('openai:') && process.env.OPENAI_API_KEY ? { api_key: process.env.OPENAI_API_KEY } : {}),
    system_prompt: SYSTEM,
    locals: { today },
    parallel_tools: true,
    max_turns: MAX_TURNS,
    stream: true,
    on_delta: (text, { channel } = {}) => emit(channel === 'reasoning' ? 'thinking' : 'delta', text),
  });
  signal?.addEventListener('abort', () => agent.abort('client disconnected'));
  for (const [name, description, properties, required, fn] of tools) {
    const run = step(name, fn);
    agent.Tool(name, description, properties, required, (_ctx, args) => run(args));
  }
  const res = await agent.run({ prompt });
  return res?.choices?.[0]?.message?.content || '';
}

if (import.meta.main) {
  const q = process.argv.slice(2).join(' ') || 'What is the Brave Search API?';
  const report = await research(q, (k, d) => {
    if (k === 'tool') console.error(`→ ${d.name}`, JSON.stringify(d.args));
  });
  console.log(report);
}

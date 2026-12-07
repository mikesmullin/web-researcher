import { expect, test } from 'bun:test';
import { fromMarkdown, listSessions, toMarkdown } from './public/store.mjs';

test('history preserves model attribution per turn and leaves ambiguous legacy turns unlabeled', () => {
  const turn = { q: 'Question', at: '2026-12-07T00:00:00Z', steps: [], report: 'Answer' };
  const session = { id: 'test', model: 'ollama:old', turns: [
    { ...turn, model: 'openai:gpt-6-luna' },
    { ...turn, model: 'openai:gpt-6.2-astra' },
  ], sources: [] };
  const markdown = toMarkdown(session);
  expect(fromMarkdown(markdown).turns.map(t => t.model)).toEqual(['openai:gpt-6-luna', 'openai:gpt-6.2-astra']);

  const legacy = toMarkdown({ ...session, id: 'legacy' }).replace(/^turn_models:\n(?:  - .*\n)+/m, '');
  expect(fromMarkdown(legacy).turns.map(t => t.model)).toEqual(['', '']);
  expect(fromMarkdown(legacy.replace('turns: 2', 'turns: 1').replace(/<!-- turn 2[\s\S]*?<!-- \/turn -->/, '')).turns[0].model).toBe('ollama:old');

  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    length: 2, key: i => ['ds:s:test', 'ds:s:legacy'][i], getItem: key => key === 'ds:s:test' ? markdown : legacy,
  } });
  try {
    expect(Object.fromEntries(listSessions().map(s => [s.id, s.model]))).toEqual({ test: 'openai:gpt-6.2-astra', legacy: 'ollama:old' });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});

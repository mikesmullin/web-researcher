import { test, expect } from 'bun:test';
import { pdfTitle } from './public/export-name.mjs';

test('shareable print titles prefer a report heading, retain Unicode, and fall back to the question', () => {
  const turn = { report: '# GPU: A/B?\nMore', q: '预算 / GPU?', model: 'openai:gpt-6-luna' };
  expect(pdfTitle(turn, '2026-12-07')).toBe('2026-12-07 - GPU A B - gpt 6 luna');
  expect(pdfTitle({ ...turn, report: '# Summary' }, '2026-12-07')).toBe('2026-12-07 - 预算 GPU - gpt 6 luna');
});

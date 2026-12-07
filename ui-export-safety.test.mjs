import { expect, mock, test } from 'bun:test';
import { renderMarkdown, safeUrl } from './public/md.mjs';

test('renderer only links http(s) URLs and keeps text inside attributes and tags inert', () => {
  expect(safeUrl('https://example.com/a b')).toBe('https://example.com/a%20b');
  expect(safeUrl('mailto:someone@example.com')).toBe('');
  expect(safeUrl('/relative')).toBe('');

  const html = renderMarkdown([
    'See [docs](https://example.com/"quoted") and [mail](mailto:a@example.com) <b>bold?</b>.',
    'Bare https://example.com/**not-bold**/x and *real em* [1] [2] `[1] <i>`.',
    '## Sources',
    '- [1] Good https://example.com/src',
    '- [2] Odd https://example.com/"q',
  ].join('\n'));
  expect(html).toContain('<a href="https://example.com/%22quoted%22" target="_blank" rel="noopener">docs</a>');
  expect(html).toContain('[mail](mailto:a@example.com)'); // non-http left as plain text
  expect(html).not.toContain('href="mailto');
  expect(html).toContain('&lt;b&gt;bold?&lt;/b&gt;');
  expect(html).toContain('href="https://example.com/**not-bold**/x"'); // no <strong> inside a generated tag
  expect(html).toContain('<em>real em</em>');
  expect(html).toContain('<a class="cite" title="example.com" href="https://example.com/src" target="_blank" rel="noopener">1</a>');
  expect(html).toContain('href="https://example.com/%22q"');
  expect(html).toContain('<code>[1] &lt;i&gt;</code>');
  expect(html).not.toMatch(/href="[^"]*"[^ >]/); // every attribute value is closed cleanly
});

// ---- export capture races, with a controlled deferred html-to-image ----
let factory;
mock.module('./public/vendor/m.js', () => ({ default: { mount: (_, f) => { factory = f; } } }));
await import('./public/app.mjs');

function fakeExport() {
  const btn = (x) => ({ dataset: { x }, disabled: false, hidden: false, innerHTML: '', isConnected: true });
  const ui = { card: null, wrap: null, png: btn('png'), share: btn('share'), srcs: btn('srcs') };
  const open = () => {
    ui.card = { html: '', set innerHTML(v) { this.html = v; }, getBoundingClientRect: () => ({ width: 800, height: 600 }) };
    ui.wrap = { dataset: { previousTitle: 't' }, remove() { ui.card = ui.wrap = null; } };
  };
  globalThis.document = {
    title: 't',
    getElementById: (id) => (id === 'export-card' ? ui.card : id === 'export-wrap' ? ui.wrap : null),
    querySelector: (sel) => (ui.wrap ? ui[sel.match(/data-x="(\w+)"/)?.[1]] ?? null : null),
    body: { classList: { remove() {} } },
  };
  globalThis.window = { removeEventListener() {} };
  const pending = [];
  window.htmlToImage = { toBlob: (card) => new Promise((resolve) => pending.push({ html: card.html, resolve: () => resolve(new Blob([card.html])) })) };
  const c = factory();
  Object.assign(c, { turns: [{ q: 'Q', report: 'Report body', model: '' }], sources: [{ url: 'https://example.com/s', title: 'SRC-TITLE' }] });
  return { c, ui, open, pending, flush: () => new Promise((r) => setTimeout(r, 0)) };
}

test('toggling sources during an in-flight capture yields a PNG of the new card', async () => {
  const { c, ui, open, pending, flush } = fakeExport();
  open(); c.refreshExportCard();
  const first = c.captureExport(ui.png);
  c._exportSrcs = false; c.refreshExportCard(); c.captureExport(ui.srcs); // busy: must not start a second capture
  expect(pending.length).toBe(1);
  pending[0].resolve(); await flush();
  expect(c._exportFile).toBeNull(); // stale result discarded
  expect(pending.length).toBe(2);
  expect(pending[1].html).not.toContain('SRC-TITLE');
  pending[1].resolve(); await first;
  expect(await c._exportFile.text()).not.toContain('SRC-TITLE');
  expect(ui.png.disabled).toBe(false);
});

test('close/reopen during a capture never shares or saves the old image', async () => {
  const { c, ui, open, pending, flush } = fakeExport();
  const shared = [];
  globalThis.navigator.share = async ({ files }) => { shared.push(files[0]); };
  try {
    open(); c.refreshExportCard();
    const first = c.captureExport(ui.png);
    c.closeExport();
    c.shareExportFile();
    pending[0].resolve(); await flush();
    expect(c._exportFile).toBeNull();
    expect(pending.length).toBe(1); // closed: no re-capture

    open(); c.refreshExportCard();
    const second = c.captureExport(ui.png);
    c.closeExport(); open(); c._exportSrcs = false; c.refreshExportCard(); // reopen with sources off
    c.captureExport(ui.png);
    c.shareExportFile();
    expect(shared.length).toBe(0);
    pending[1].resolve(); await flush();
    expect(pending.length).toBe(3);
    pending[2].resolve(); await Promise.all([first, second]);
    c.shareExportFile();
    expect(shared.length).toBe(1);
    expect(await shared[0].text()).not.toContain('SRC-TITLE');
  } finally {
    delete globalThis.navigator.share;
  }
});

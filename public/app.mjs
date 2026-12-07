import M from './vendor/m.js';
import { renderMarkdown, hostOf, safeUrl } from './md.mjs';
import { newId, saveSession, loadSession, deleteSession, listSessions } from './store.mjs';

const EXAMPLES = [
  'Compare the Brave Search API and Serper for powering AI agents',
  'What changed in the latest Bun release?',
  'State of local LLM inference on Linux: llama.cpp vs vLLM vs Ollama',
  'Best practices for rate-limiting an agentic search loop',
];
import { pdfTitle } from './export-name.mjs';

const MODEL_NAMES = new Map([
  ['anthropic:claude-haiku-5-5', 'Claude Haiku 5.5'],
  ['anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['anthropic:claude-opus-5-5', 'Claude Opus 5.5'],
  ['ollama:qwen4:35b-a3b', 'Qwen4 · Local'],
  ['openai:gpt-4.1-mini', 'GPT-4.1 Mini'],
  ['openai:gpt-6.2-astra', 'GPT-6.2 Astra'],
  ['openai:gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['openai:gpt-6-luna', 'GPT-6 Luna'],
]);
const modelName = (id) => MODEL_NAMES.get(id) ?? id;
const MODEL_PICKER = `<label class="model-picker">
  <i class="ph ph-cpu" aria-hidden="true"></i>
  <select aria-label="Research model" :disabled="running" @change="model = $event.target.value">
    <option value="" :selected="!model" x-text="modelStatus"></option>
    <option x-for="m in models" :key="m" :value="m" :selected="model === m" x-text="modelName(m)"></option>
  </select>
</label>`;
const HUES = [250, 190, 150, 30, 330, 210, 90, 10];
const hue = (s) => HUES[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % HUES.length];
// POST + stream Server-Sent Events (EventSource can't send a body).
async function postSSE(url, body, signal, onEvent) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new Error(await res.text() || `HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = block.match(/^event: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (ev && data) onEvent(ev, JSON.parse(data));
    }
  }
}
const ago = (iso) => {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

M.mount('#app', () => ({
  models: [], model: '', modelStatus: 'Server default', q: '', sid: null, sessions: [], turns: [], sources: [], running: false, menu: false,
  copied: false, showAll: false, examples: EXAMPLES, narrow: false, sourcesPinned: null,
  _ac: null, _t: null, _meta: null, _mm: null, _onNarrow: null,
  _exportSrcs: true, _exportFile: null, _exportBusy: false, _exportGen: 0, _onKeyExport: null,

  get started() { return this.turns.length > 0; },
  get cur() { return this.turns[this.turns.length - 1]; },
  get title() { return this.turns[0]?.q || ''; },
  get readCount() { return this.sources.filter((s) => s.read).length; },
  get sortedSources() { const l = [...this.sources].sort((a, b) => b.read - a.read); return this.showAll ? l : l.slice(0, 8); },
  get hasReport() { return this.turns.some((t) => t.report); },
  get allReports() { return this.turns.filter((t) => t.report).map((t) => `> User: ${t.q.replace(/\s*\n\s*/g, ' ')}\n\n${t.report.trim()}`).join('\n\n---\n\n'); },

  html(t) { return renderMarkdown(t.report || t.draft); },
  clock(n) { return n >= 60 ? `${Math.floor(n / 60)}m ${n % 60}s` : `${n}s`; },
  ago, modelName, safeUrl,
  avatar(s) { return { background: `hsl(${hue(hostOf(s.url))} 80% 70%)` }; },
  letter(s) { return (hostOf(s.url)[0] || '?').toUpperCase(); },
  host(s) { return hostOf(s.url); },

  init() {
    fetch('api/models').then(r => r.json()).then(({ models, defaultModel }) => {
      this.models = models.filter(m => m !== defaultModel);
      this.modelStatus = `${modelName(defaultModel)} (default)`;
    }).catch(() => { this.modelStatus = 'Server default (model list unavailable)'; });
    const mm = window.matchMedia('(max-width: 1180px)');
    this.narrow = mm.matches;
    this._mm = mm; this._onNarrow = () => { this.narrow = mm.matches; };
    mm.addEventListener('change', this._onNarrow);
    window.addEventListener('resize', this._onNarrow);
    this.refresh();
    const id = location.hash.slice(1);
    if (id) this.loadSession(id);
  },
  destroy() {
    this._mm?.removeEventListener('change', this._onNarrow);
    this._mm = null; this._onNarrow = null;
  },
  // Sources panel: auto default follows the layout (wide = open, narrow = closed).
  // An explicit click pins it so the user's choice survives resizes.
  get sourcesOpen() { return this.sourcesPinned ?? !this.narrow; },
  toggleSources() { this.sourcesPinned = !this.sourcesOpen; },
  refresh() { this.sessions = listSessions(); },
  loadSession(id) {
    if (this.running) this.stop();
    const s = loadSession(id);
    if (!s) { history.replaceState(null, '', location.pathname); return; }
    this.sid = s.id; this.sources = s.sources; this.q = ''; this.menu = false; this.showAll = false; this.sourcesPinned = null;
    this._meta = { created: s.created, model: s.model };
    this.turns = s.turns.map((t, i) => ({ ...t, id: i, draft: '', thinking: '', running: false, open: false }));
    this.clearHeights();
    location.hash = s.id;
    window.scrollTo(0, 0);
  },
  remove(id, e) {
    e.stopPropagation();
    deleteSession(id);
    if (this.sid === id) this.reset();
    this.refresh();
  },
  // Write the current thread to localStorage (stopped/unfinished turns are not persisted).
  persist() {
    const turns = this.turns.filter((t) => t.report || (t.error && t.error !== 'Stopped.')).map((t) => ({
      q: t.q, at: t.at, model: t.model, elapsed: t.elapsed, report: t.report, error: t.error || undefined,
      steps: t.steps.map(({ name, label, meta, url }) => ({ name, label, meta, url })),
    }));
    if (!turns.length) return;
    if (!saveSession({ id: this.sid, title: this.turns[0].q.replace(/\s+/g, ' ').trim().slice(0, 100), created: this._meta.created,
      model: this._meta.model, turns, sources: this.sources })) this.cur.error ||= 'Could not save to browser storage (full or blocked); this session will not be in history.';
    this.refresh();
  },
  reset() {
    if (this.running) this.stop();
    Object.assign(this, { sid: null, turns: [], sources: [], q: '', menu: false, showAll: false, sourcesPinned: null, _meta: null });
    this.clearHeights();
    history.replaceState(null, '', location.pathname);
  },

  // single input handler: an @input attr would replace x-model's own listener, so sync q here too
  onInput(e) { this.q = e.target.value; this.fit(e); },
  fit(e) {
    const t = e.target;
    t.style.height = 'auto';
    const h = t.scrollHeight;
    // scrollHeight is 0 when this composer is hidden (x-show display:none).
    // Writing '0px' would collapse the field to a 1px strip of placeholder
    // that sticks around in the live DOM (and bfcache) until the next input,
    // so clear instead and let rows=1 size it when shown again.
    t.style.height = h > 0 ? Math.min(h, 200) + 'px' : '';
  },
  clearHeights() { document.querySelectorAll('.composer textarea').forEach((t) => { t.style.height = ''; }); },
  onKey(e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.q = e.target.value; this.run(); } },
  submit(e) { this.q = e.target.querySelector('textarea').value; this.run(); },
  pick(x) { this.q = x; this.run(); },

  run() {
    const q = this.q.trim();
    if (!q || this.running) return;
    const prior = this.turns.filter((t) => t.report).slice(-3).map((t) => ({ q: t.q, report: t.report }));
    if (!this.sid) { this.sid = newId(q); this._meta = { created: new Date().toISOString(), model: '' }; location.hash = this.sid; }
    for (const t of this.turns) t.open = false;
    this.turns.push({ id: this.turns.length, q, at: new Date().toISOString(), steps: [], report: '', draft: '', thinking: '', error: '', elapsed: 0, running: true, open: false });
    this.q = ''; this.running = true;
    this.clearHeights();
    const t0 = Date.now();
    this._t = setInterval(() => { this.cur.elapsed = Math.round((Date.now() - t0) / 1000); }, 1000);
    const ac = this._ac = new AbortController();
    const on = {
      ready: (d) => { this.cur.model = d.model; },
      thinking: (t) => { this.cur.thinking = (this.cur.thinking + t).slice(-400); },
      delta: (t) => { this.cur.draft += t; },
      tool: (d) => {
        this.cur.draft = ''; this.cur.thinking = '';
        this.cur.steps.push({ id: d.id, name: d.name, label: d.args.query || d.args.url, url: d.args.url, state: 'run', meta: '' });
      },
      result: (d) => {
        const s = this.cur.steps.find((x) => x.id === d.id);
        if (!s) return;
        s.state = d.ok ? 'ok' : 'err';
        if (!d.ok) { s.meta = `error: ${d.error}`; return; }
        if (d.name === 'web_search') {
          s.meta = `${d.out.length} results`;
          for (const r of d.out) if (!this.sources.some((x) => x.url === r.url)) this.sources.push({ url: r.url, title: r.title, read: false });
        } else {
          s.meta = `${d.out.text.length.toLocaleString()} chars`;
          s.label = d.out.title || s.label;
          const f = this.sources.find((x) => x.url === s.url);
          if (f) f.read = true; else this.sources.push({ url: s.url, title: d.out.title, read: true });
        }
      },
      report: (md) => { this.cur.report = md; this.finish(); this.persist(); },
      error: (m) => { this.cur.error = m; this.finish(); this.persist(); },
    };
    postSSE('api/research', { q, history: prior, model: this.model || undefined }, ac.signal, (ev, d) => on[ev]?.(d)).catch((e) => {
      if (ac.signal.aborted || !this.running) return;
      this.cur.error ||= String(e.message || 'Connection lost.'); this.finish(); this.persist();
    });
  },
  finish() {
    this.running = false; clearInterval(this._t); this._ac?.abort();
    if (this.cur) Object.assign(this.cur, { running: false, draft: '', thinking: '' });
    if (this.cur?.report) this.scrollToReport();
  },
  scrollToReport() {
    const arts = [...document.querySelectorAll('.thread article.prose')];
    const card = (arts[arts.length - 1] ?? {}).closest?.('section');
    if (!card) return;
    const pad = Math.round((document.querySelector('.mbar') ?? document.body).offsetHeight) + 8;
    const top = card.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: Math.max(0, top - pad), behavior: 'smooth' });
  },
  stop() { this.finish(); if (this.cur && !this.cur.report) this.cur.error = 'Stopped.'; },
  async copy() {
    const text = this.allReports;
    try { await navigator.clipboard.writeText(text); }
    catch { // clipboard API blocked (no focus / insecure context): legacy fallback
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    this.copied = true; setTimeout(() => { this.copied = false; }, 1500);
  },

  // ===== Export: share the report as a PNG image or PDF (print) =====
  exportSlug() {
    const q = (this.turns[0]?.q || 'deep-search').toLowerCase();
    return q.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'deep-search';
  },

  cardHTML() {
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const meta = this._meta || {};
    const created = meta.created ? new Date(meta.created) : new Date();
    const date = created.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    const turns = this.turns.filter((t) => t.report);
    const srcs = this._exportSrcs ? this.sources : [];
    return `
      <div class="ec-head">
        <div class="ec-brand"><span class="ec-dot"></span>Deep Search · Research brief</div>
        <div class="ec-meta">${esc(date)}${srcs.length ? ' · ' + srcs.length + ' sources' : ''}</div>
      </div>
      ${turns.map((t, i) => `${i ? '<hr class="ec-sep">' : ''}
      <div class="ec-turn">
        <div class="ec-kicker">${i ? `Follow-up ${i}` : 'Research question'}</div>
        <h1 class="ec-q">${esc(t.q.replace(/\s+/g, ' ').trim())}</h1>
        ${t.model ? `<div class="ec-meta">${esc(modelName(t.model))}</div>` : ''}
        <div class="ec-prose">${renderMarkdown(t.report)}</div>
      </div>`).join('')}
      ${srcs.length ? `
      <div class="ec-srcs">
        <h2>Sources <span class="ec-n">${srcs.length}</span></h2>
        <ol>${srcs.map((s) => `<li><span class="ec-st">${esc(s.title || hostOf(s.url))}</span><br><span class="ec-su">${esc(s.url)}</span></li>`).join('')}</ol>
      </div>` : ''}
      <div class="ec-foot">Exported from Deep Search · ${esc(new Date().toLocaleString())}</div>`;
  },

  openExport() {
    this.closeExport();
    const wrap = document.createElement('div');
    wrap.id = 'export-wrap';
    wrap.dataset.previousTitle = document.title;
    const reports = this.turns.filter(t => t.report);
    const first = reports[0];
    document.title = pdfTitle({ ...first, model: reports.every(t => t.model === first.model) ? first?.model : '' }, this._meta?.created);
    wrap.className = 'export-wrap';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Export report');
    wrap.innerHTML = `
      <div class="export-bar">
        <div class="export-t"><i class="ph ph-share-network"></i> Export report</div>
        <div class="export-btns">
          <button type="button" class="mini" data-x="srcs"></button>
          <button type="button" class="mini primary" data-x="share" hidden><i class="ph ph-upload-simple"></i> Share</button>
          <button type="button" class="mini" data-x="png"><i class="ph ph-image"></i> Save image</button>
          <button type="button" class="mini" data-x="html"><i class="ph ph-code"></i> Save HTML</button>
          <button type="button" class="mini" data-x="pdf"><i class="ph ph-printer"></i> PDF</button>
          <button type="button" class="mini" data-x="close" aria-label="Close"><i class="ph ph-x"></i></button>
        </div>
      </div>
      <div class="export-scroll"><div id="export-card"></div></div>`;
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-x]');
      if (!b) return;
      const a = b.dataset.x;
      if (a === 'close') this.closeExport();
      else if (a === 'png') this.saveExportImage(b);
      else if (a === 'share') this.shareExportFile();
      else if (a === 'html') this.saveExportHTML();
      else if (a === 'pdf') window.print();
      else if (a === 'srcs') { this._exportSrcs = !this._exportSrcs; this.refreshExportCard(); this.captureExport(b); }
    });
    document.body.append(wrap);
    this._onKeyExport = (e) => { if (e.key === 'Escape') this.closeExport(); };
    window.addEventListener('keydown', this._onKeyExport);
    document.body.classList.add('export-lock');
    this.refreshExportCard();
    this.captureExport(wrap.querySelector('[data-x="png"]')); // pre-render so Save/Share is instant
  },

  refreshExportCard() {
    const card = document.getElementById('export-card');
    if (card) card.innerHTML = this.cardHTML();
    this._exportGen++; this._exportFile = null; // any in-flight capture is now stale
    const share = document.querySelector('#export-wrap [data-x="share"]');
    if (share) share.hidden = true;
    const srcs = document.querySelector('#export-wrap [data-x="srcs"]');
    if (srcs) srcs.innerHTML = `<i class="ph ${this._exportSrcs ? 'ph-eye' : 'ph-eye-slash'}"></i> Sources: ${this._exportSrcs ? 'on' : 'off'}`;
  },

  async captureExport(btn) {
    if (this._exportBusy) return; // the in-flight capture re-captures if its card goes stale
    const gen = this._exportGen;
    if (!window.htmlToImage) { this._flash(btn, 'No image engine — use PDF'); return; }
    this._exportBusy = true;
    if (btn) btn.disabled = true;
    try {
      const card = document.getElementById('export-card');
      const { width, height } = card.getBoundingClientRect();
      // pixelRatio 2 for normal docs, 1 for very tall ones (iOS Safari canvas area limits)
      // The standalone clone has no preview container; don't capture its centering margins.
      const blob = await window.htmlToImage.toBlob(card, { width: Math.ceil(width), height: Math.ceil(height), pixelRatio: height > 4000 ? 1 : 2, backgroundColor: '#ffffff', style: { width: `${width}px`, boxSizing: 'border-box', margin: '0', borderRadius: '0', boxShadow: 'none' } });
      if (gen !== this._exportGen) return;
      this._exportFile = new File([blob], `deep-search-${this.exportSlug()}-${new Date().toISOString().slice(0, 10)}.png`, { type: 'image/png' });
      const share = document.querySelector('#export-wrap [data-x="share"]');
      if (share) share.hidden = !(navigator.canShare && navigator.canShare({ files: [this._exportFile] }));
    } catch (e) {
      console.error('image export failed:', e);
      if (gen === this._exportGen) this._flash(btn, 'Image failed — use PDF');
    } finally {
      this._exportBusy = false;
      if (btn) btn.disabled = false;
      if (gen !== this._exportGen && document.getElementById('export-card')) await this.captureExport(document.querySelector('#export-wrap [data-x="png"]'));
    }
  },

  async saveExportImage(btn) {
    if (this._exportBusy) return;
    if (!this._exportFile) await this.captureExport(btn);
    if (!this._exportFile) return; // failure message already shown on the button
    this.downloadExportFile();
    const orig = btn.innerHTML;
    btn.innerHTML = '<i class="ph ph-check"></i> Saved';
    setTimeout(() => { if (btn.isConnected) btn.innerHTML = orig; }, 1600);
  },

  shareExportFile() {
    if (!this._exportFile || !navigator.share) return;
    // called synchronously from the click handler: user activation is guaranteed
    navigator.share({ files: [this._exportFile], title: 'Deep Search report' }).catch((e) => {
      if (e && e.name === 'AbortError') return;
      this.downloadExportFile();
    });
  },

  saveExportHTML() {
    const page = document.implementation.createHTMLDocument(document.title);
    page.documentElement.lang = 'en';
    page.head.insertAdjacentHTML('afterbegin', `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`);
    const style = page.createElement('style');
    style.textContent = `body{margin:0;padding:clamp(1rem,3vw,3rem);font:1rem/1.6 system-ui,sans-serif;color:#202432;overflow-wrap:anywhere}h1,h2,h3{line-height:1.25;break-after:avoid}.ec-head,.ec-foot,.ec-srcs,.ec-sep{padding-block:1rem;border:0;border-block-start:1px solid #ccd1dd}.ec-brand,.ec-kicker{font-weight:700;color:#4549a2}.ec-kicker{margin-top:2rem}.ec-q{font-family:Georgia,serif}.ec-meta,.ec-foot,.ec-su{font-size:.875rem;color:#51596a}a{color:#4248aa}.ec-prose>p,.ec-prose>ul,.ec-prose>ol,.ec-prose>blockquote{max-width:80ch}.tbl{max-width:100%;overflow-x:auto}table{width:100%;border-collapse:collapse;table-layout:auto}th,td{min-width:7ch;overflow-wrap:break-word;vertical-align:top;border:1px solid #dadce3;padding:.4rem .65rem;text-align:left}pre,blockquote{padding:1rem;background:#f4f5fa}pre{white-space:pre-wrap}.cite{font-size:.8em;vertical-align:super}
      @media print {
        body{padding:0;font-size:10.5pt}
        .tbl{overflow:visible}
        table{table-layout:fixed;font-size:9.5pt}
        th,td{min-width:0;overflow-wrap:anywhere;padding:4pt}
        tr{break-inside:avoid} thead{display:table-header-group}
        .ec-prose>p,.ec-prose>ul,.ec-prose>ol,.ec-prose>blockquote{max-width:none}
      }`;
    page.head.append(style);
    const report = document.getElementById('export-card').cloneNode(true);
    for (const el of report.querySelectorAll('*')) {
      if (!el.matches('div,span,h1,h2,h3,h4,p,ul,ol,li,strong,em,br,hr,a,pre,code,blockquote,table,thead,tbody,tr,th,td')) { el.remove(); continue; }
      for (const attr of [...el.attributes]) {
        if (attr.name !== 'class' && !(el.tagName === 'A' && attr.name === 'href' && /^https?:\/\//i.test(attr.value))) el.removeAttribute(attr.name);
      }
    }
    page.body.append(report);
    this.downloadExportFile(new File(['<!doctype html>\n', page.documentElement.outerHTML], `${document.title}.html`, { type: 'text/html;charset=utf-8' }));
  },

  downloadExportFile(file = this._exportFile) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  },

  _flash(btn, msg) {
    if (!btn) return;
    const orig = btn.innerHTML;
    btn.innerHTML = `<i class="ph ph-warning"></i> ${msg}`;
    setTimeout(() => { if (btn.isConnected) btn.innerHTML = orig; }, 2600);
  },

  closeExport() {
    const wrap = document.getElementById('export-wrap');
    if (wrap) { document.title = wrap.dataset.previousTitle; wrap.remove(); }
    this._exportGen++; this._exportFile = null;
    if (this._onKeyExport) { window.removeEventListener('keydown', this._onKeyExport); this._onKeyExport = null; }
    document.body.classList.remove('export-lock');
  },

  template: `
  <div class="shell" x-init="init()">
    <div class="scrim" :class="{ on: menu }" @click="menu = false"></div>
    <aside class="nav" :class="{ on: menu }">
      <div class="brandrow">
        <div class="logo"><i class="ph ph-magnifying-glass"></i></div>
        <span class="brand">Deep Search</span>
      </div>
      <button class="newbtn" @click="reset()"><i class="ph ph-plus"></i> New search</button>
      <div class="navlabel">History <span x-text="sessions.length"></span></div>
      <div class="hist">
        <div class="empty pad" x-show="!sessions.length">Your searches will appear here.</div>
        <div class="hitem" x-for="s in sessions" :key="s.id" :class="{ active: s.id === sid }">
          <button class="hmain" @click="loadSession(s.id)">
            <span class="htitle" x-text="s.title"></span>
            <span class="hmeta"><span x-text="ago(s.updated)"></span> · <span x-text="s.turns"></span> <span x-text="s.turns === 1 ? 'turn' : 'turns'"></span> · <span x-text="s.sources"></span> src</span>
            <span class="hmeta history-model" x-show="s.model" x-text="(s.turns > 1 ? 'Last recorded: ' : '') + modelName(s.model)"></span>
          </button>
          <button class="del" title="Delete" aria-label="Delete search" @click="remove(s.id, $event)"><i class="ph ph-trash"></i></button>
        </div>
      </div>
    </aside>

    <div class="main">
      <div class="mbar">
        <button class="burger" aria-label="Menu" @click="menu = true"><i class="ph ph-list"></i></button>
        <span class="brand">Deep Search</span>
        <button class="mini" style="margin-left:auto" @click="reset()"><i class="ph ph-plus"></i> New</button>
      </div>

      <div class="wrap">
        <div class="hero" x-show="!started">
          <h1>Ask once. <span>Research everything.</span></h1>
          <p>An agent searches the web, reads the sources and writes one cited report. Hosted models receive the question, prior turns and source text; provider fees may apply.</p>
          <form class="composer" @submit.prevent="submit($event)">
            <textarea rows="1" x-model="q" @input="onInput($event)" @keydown="onKey($event)"
              placeholder="What do you want to know?" aria-label="Research question" autofocus></textarea>
            <div class="composer-bar">
              ${MODEL_PICKER}
              <button type="submit" class="go" aria-label="Research" :disabled="!q.trim()"><span class="lbl">Research</span> <i class="ph ph-arrow-right"></i></button>
            </div>
          </form>
          <div class="examples">
            <button class="ex" x-for="e in examples" :key="e" @click="pick(e)" x-text="e"></button>
          </div>
        </div>

        <div class="grid" x-show="started">
          <main class="thread">
            <div class="turn" x-for="t in turns" :key="t.id">
              <div class="qrow fade-in">
                <span class="qtag" x-text="t.id === 0 ? 'Question' : 'Follow-up'"></span>
                <h2 class="qtext" x-text="t.q"></h2>
              </div>

              <section class="card fade-in">
                <h3 class="clickable" @click="t.open = !t.open">
                  <span x-show="t.running" class="pulse"></span>
                  <span x-text="t.running ? 'Researching…' : 'Research trail'"></span>
                  <span class="n"><span x-text="t.steps.length"></span> steps · <span x-text="clock(t.elapsed)"></span>
                    <i class="ph chev" :class="t.open ? 'ph-caret-down' : 'ph-caret-right'"></i></span>
                </h3>
                <div x-show="t.open">
                  <div class="step" x-for="s in t.steps" :key="s.id">
                    <div class="ico" :class="{ read: s.name === 'fetch_page' }"><i class="ph" :class="s.name === 'web_search' ? 'ph-magnifying-glass' : 'ph-file-text'"></i></div>
                    <div class="t">
                      <div class="k" x-text="s.name === 'web_search' ? 'Searching' : 'Reading'"></div>
                      <div class="v" x-text="s.label"></div>
                      <div class="m" x-show="s.meta" x-text="s.meta"></div>
                    </div>
                    <div class="st">
                      <span class="spin" x-show="s.state === 'run'"></span>
                      <i class="ph ph-check-circle ok" x-show="s.state === 'ok'"></i>
                      <i class="ph ph-x-circle err" x-show="s.state === 'err'"></i>
                    </div>
                  </div>
                  <div class="empty" x-show="!t.steps.length && t.running">Planning the first search…</div>
                  <div class="think" x-show="t.running && t.thinking" x-text="t.thinking"></div>
                </div>
              </section>

              <section class="card errbox fade-in" x-show="t.error"><i class="ph ph-warning"></i> <span x-text="t.error"></span></section>

              <aside class="side-flow" x-if="t.id === turns.length - 1">
                <section class="card fade-in">
                  <h3 class="clickable" @click="toggleSources" :aria-expanded="sourcesOpen">Sources <span class="n"><span x-text="readCount"></span> read · <span x-text="sources.length"></span> found</span><i class="ph chev" :class="sourcesOpen ? 'ph-caret-down' : 'ph-caret-right'"></i></h3>
                  <div x-show="sourcesOpen">
                    <div class="empty" x-show="!sources.length">Sources appear as they are found.</div>
                    <a class="src" x-for="s in sortedSources" :key="s.url" :href="safeUrl(s.url)" target="_blank" rel="noopener">
                      <span class="av" :style="avatar(s)" x-text="letter(s)"></span>
                      <span><span class="st-title" x-text="s.title"></span>
                        <span class="host"><span x-text="host(s)"></span><span class="badge" x-show="s.read">read</span></span></span>
                    </a>
                    <button class="mini more" x-show="sources.length > 8" @click="showAll = !showAll"
                      x-text="showAll ? 'Show fewer' : 'Show all ' + sources.length"></button>
                  </div>
                </section>
              </aside>

              <section class="card fade-in" x-show="t.report || t.draft">
                <div class="report-head">
                  <h3>
                    <span x-text="t.report ? 'Report' : 'Drafting…'"></span>
                    <span class="n report-model" x-show="t.model" x-text="modelName(t.model)" :title="t.model"></span>
                  </h3>
                </div>
                <article class="prose" :class="{ cursor: !t.report }" x-html="html(t)"></article>
              </section>
            </div>
          </main>

          <aside class="side">
            <section class="card fade-in">
              <h3 class="clickable" @click="toggleSources" :aria-expanded="sourcesOpen">Sources <span class="n"><span x-text="readCount"></span> read · <span x-text="sources.length"></span> found</span><i class="ph chev" :class="sourcesOpen ? 'ph-caret-down' : 'ph-caret-right'"></i></h3>
              <div x-show="sourcesOpen">
                <div class="empty" x-show="!sources.length">Sources appear as they are found.</div>
                <a class="src" x-for="s in sortedSources" :key="s.url" :href="safeUrl(s.url)" target="_blank" rel="noopener">
                  <span class="av" :style="avatar(s)" x-text="letter(s)"></span>
                  <span><span class="st-title" x-text="s.title"></span>
                    <span class="host"><span x-text="host(s)"></span><span class="badge" x-show="s.read">read</span></span></span>
                </a>
                <button class="mini more" x-show="sources.length > 8" @click="showAll = !showAll"
                  x-text="showAll ? 'Show fewer' : 'Show all ' + sources.length"></button>
              </div>
            </section>
          </aside>

          <div class="actions" x-show="hasReport && !running">
            <button class="mini copy" @click="copy()"><i class="ph" :class="copied ? 'ph-check' : 'ph-copy'"></i> <span x-text="copied ? 'Copied' : 'Copy'"></span></button>
            <button class="mini" @click="openExport()"><i class="ph ph-export"></i> Export</button>
          </div>
        </div>
      </div>

      <div class="dock" x-show="started"><div class="dockin">
        <form class="composer" @submit.prevent="submit($event)">
          <textarea rows="1" x-model="q" @input="onInput($event)" @keydown="onKey($event)" :disabled="running"
            placeholder="Ask a follow-up…" aria-label="Follow-up question"></textarea>
          <div class="composer-bar">
            ${MODEL_PICKER}
            <button type="button" class="go stop" aria-label="Stop" x-show="running" @click="stop()"><i class="ph ph-stop"></i> <span class="lbl">Stop</span></button>
            <button type="submit" class="go" aria-label="Ask" x-show="!running" :disabled="!q.trim()"><span class="lbl">Ask</span> <i class="ph ph-arrow-right"></i></button>
          </div>
        </form>
      </div></div>
    </div>
  </div>`,
}));

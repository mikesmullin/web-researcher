// Browsers use the document title as the suggested Save as PDF filename.
export function pdfTitle(turn, created) {
  const heading = turn?.report?.trimStart().match(/^#\s+([^\n]+)/)?.[1]?.trim();
  const topic = heading && !/^(summary|report|research report|overview)$/i.test(heading) ? heading : turn?.q;
  const clean = value => Array.from((value || '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()).slice(0, 84).join('').trim();
  const date = /^\d{4}-\d{2}-\d{2}/.exec(created || '')?.[0] || new Date().toISOString().slice(0, 10);
  return [date, clean(topic) || clean(turn?.q) || 'Research brief', clean(turn?.model?.split(':').slice(1).join(':'))].filter(Boolean).join(' - ');
}

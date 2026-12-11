import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evidenceFiles, evidenceHtml, type EvidenceProgress, type EvidenceShot, type EvidenceWriter, postEvidenceComment } from '../src/core/evidenceComment.js';
import { SCREENSHOT_MAX_COUNT, type SmokeRecord } from '../src/core/smoke.js';
import { cleanupDirs, dirs, PNG } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

const record = (over: Partial<SmokeRecord> = {}): SmokeRecord => ({
  head: 'a'.repeat(40),
  n: 2,
  verdict: 'passed',
  criteria: [
    { id: 'T1', text: 'Filter <b>by</b> date', status: 'pass', evidence: 'Saw "3" rows & <script>x</script>' },
    { id: 'P1', text: 'Sends a weekly email', status: 'not-verified', evidence: 'Not reachable from the browser' },
  ],
  issues: [
    { summary: 'Label <i>misaligned</i>', blocking: false, criterionId: null },
    { summary: 'Blocking one', blocking: true, criterionId: 'T1' },
  ],
  screenshots: [],
  screenshotsSkipped: 0,
  derived: false,
  artifactsDir: '/nowhere',
  ...over,
});

const shot = (file: string, criterionId: string | null, caption = file): EvidenceShot => ({ file, criterionId, caption, url: `https://dev.azure.com/org/p/_apis/wit/attachments/${file}?fileName=${file}` });

describe('evidenceHtml', () => {
  it('has the PR link, the HEAD, the verdict, the escaped criteria table, the hand checks and the non-blocking issues', () => {
    const html = evidenceHtml({ record: record(), head: 'b'.repeat(40), pr: { number: 12, url: 'https://github.com/o/r/pull/12' }, shots: [] });
    expect(html).toContain('<h3>Acceptance test evidence</h3>');
    expect(html).toContain('<a href="https://github.com/o/r/pull/12">#12</a>');
    expect(html).toContain(`<code>${'b'.repeat(12)}</code>`);
    expect(html).toContain('Verdict: <strong>passed</strong> (run 2)');
    expect(html).toContain('<td>Filter &lt;b&gt;by&lt;/b&gt; date</td>');
    expect(html).toContain('Saw &quot;3&quot; rows &amp; &lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>by</b>');
    expect(html).toContain('<h4>Not verified (check by hand)</h4><ul><li>P1: Sends a weekly email — Not reachable from the browser</li></ul>');
    expect(html).toContain('<li>Label &lt;i&gt;misaligned&lt;/i&gt;</li>');
    expect(html).not.toContain('Blocking one');
    expect(html).toContain('No screenshot was kept');
    expect(html).not.toContain('Sandbox mode');
  });

  it('places each image under its criterion in criteria order, unassigned and unknown ones last, with escaped alt text', () => {
    const html = evidenceHtml({
      record: record(),
      head: 'c'.repeat(40),
      pr: { number: 1, url: 'https://x/1' },
      shots: [shot('shot-01.png', null, 'overview'), shot('shot-02.png', 'P1', 'mail "page"'), shot('shot-03.png', 'T1', 'filtered'), shot('shot-04.png', 'Z9', 'stray')],
    });
    const at = (s: string) => html.indexOf(s);
    expect(at('<strong>T1</strong>')).toBeGreaterThan(-1);
    expect(at('<strong>T1</strong>')).toBeLessThan(at('shot-03.png'));
    expect(at('shot-03.png')).toBeLessThan(at('<strong>P1</strong>'));
    expect(at('<strong>P1</strong>')).toBeLessThan(at('shot-02.png'));
    expect(at('shot-02.png')).toBeLessThan(at('Other screenshots'));
    expect(at('Other screenshots')).toBeLessThan(at('shot-01.png'));
    expect(at('Other screenshots')).toBeLessThan(at('shot-04.png'));
    expect(html).toContain('<img src="https://dev.azure.com/org/p/_apis/wit/attachments/shot-02.png?fileName=shot-02.png" alt="P1: mail &quot;page&quot;">');
    expect(html.match(/<img /g)).toHaveLength(4);
  });

  it('drops a non-http image URL and a non-http PR link; caps the images; notes skipped and unkept screenshots; says sandbox', () => {
    const many = Array.from({ length: SCREENSHOT_MAX_COUNT + 3 }, (_, i) => shot(`shot-${String(i + 1).padStart(2, '0')}.png`, 'T1'));
    const html = evidenceHtml({
      record: record({ screenshotsSkipped: 2 }),
      head: 'd'.repeat(40),
      pr: { number: 3, url: 'javascript:alert(1)' },
      shots: [{ ...shot('evil.png', 'T1'), url: 'javascript:alert(1)' }, ...many],
      skipped: [{ file: 'shot-99.png', reason: 'too-large' }],
      sandbox: true,
    });
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('src="javascript:');
    const plain = evidenceHtml({ record: record(), head: 'e'.repeat(40), pr: { number: 4, url: 'http://example.com/pr/4' }, shots: [{ ...shot('shot-01.png', 'T1'), url: 'http://example.com/a.png' }] });
    expect(plain).not.toContain('href="http://');
    expect(plain).not.toContain('<img ');
    expect(html).toContain('Pull request #3 (<code>javascript:alert(1)</code>)');
    expect(html.match(/<img /g)).toHaveLength(SCREENSHOT_MAX_COUNT - 1);
    expect(html).toContain('shot-99.png: not included (larger than 5 MB)');
    expect(html).toContain(`4 more: not included (over the limit of ${SCREENSHOT_MAX_COUNT})`);
    expect(html).toContain('2 screenshot(s) listed by the run were not kept');
    expect(html).toContain('Sandbox mode');
  });

  it('bounds and redacts model text again', () => {
    const html = evidenceHtml({
      record: record({ criteria: [{ id: 'T1', text: 'x'.repeat(2_000), status: 'pass', evidence: 'seen at https://user:hunter2secret@example.com/x' }] }),
      head: 'e'.repeat(40),
      pr: { number: 1, url: 'https://x/1' },
      shots: [],
    });
    expect(html).not.toContain('x'.repeat(501));
    expect(html).not.toContain('hunter2secret');
  });
});

/** A writer that records the calls; `fail` names calls that throw. */
function fakeWriter(fail: Partial<Record<'upload' | 'relations' | 'comment', number>> = {}) {
  const calls: Array<[string, unknown]> = [];
  let n = 0;
  const maybe = (k: keyof typeof fail) => {
    if ((fail[k] ?? 0) > 0) {
      fail[k]!--;
      throw new Error(`${k} refused`);
    }
  };
  const writer: EvidenceWriter = {
    uploadAttachment: async (id, fileName, bytes) => {
      maybe('upload');
      calls.push(['upload', { id, fileName, size: bytes.length }]);
      n++;
      return { id: `att-${n}`, url: `https://dev.azure.com/o/p/_apis/wit/attachments/att-${n}?fileName=${fileName}` };
    },
    addAttachmentRelations: async (id, attachments) => {
      maybe('relations');
      calls.push(['relations', { id, attachments }]);
    },
    addHtmlComment: async (id, html) => {
      maybe('comment');
      calls.push(['comment', { id, html }]);
    },
  };
  return { writer, calls };
}

function artifacts(files: Record<string, Buffer>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-evidence-'));
  dirs.push(dir);
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, name), bytes);
  return dir;
}

describe('postEvidenceComment', () => {
  const pr = { number: 4, url: 'https://github.com/o/r/pull/4' };

  it('uploads the kept shots, links them in one patch, posts one comment embedding them; skips large, missing and odd files', async () => {
    const dir = artifacts({ 'shot-01.png': PNG, 'shot-02.png': Buffer.alloc(40, 1), 'shot-03.png': Buffer.concat([PNG, Buffer.alloc(100)]) });
    const rec = record({
      artifactsDir: dir,
      screenshots: [
        { file: 'shot-01.png', criterionId: 'T1', caption: 'filtered' },
        { file: 'shot-02.png', criterionId: null, caption: 'not an image' },
        { file: 'shot-03.png', criterionId: null, caption: 'big' },
        { file: 'shot-04.png', criterionId: null, caption: 'gone' },
        { file: '../secret.png', criterionId: null, caption: 'traversal' },
      ],
    });
    const { writer, calls } = fakeWriter();
    const saved: EvidenceProgress[] = [];
    const done = await postEvidenceComment({ writer, workItemId: 9, record: rec, pr, head: rec.head, progress: { uploads: [] }, save: (p) => saved.push(p), maxBytes: 50 });
    expect(done.outcome).toBe('posted');
    expect(done.uploaded).toBe(1);
    expect(done.skipped).toEqual([
      { file: 'shot-03.png', reason: 'too-large' },
      { file: 'shot-04.png', reason: 'missing' },
      { file: '../secret.png', reason: 'bad-name' },
      { file: 'shot-02.png', reason: 'not-an-image' },
    ]);
    expect(calls.map((c) => c[0])).toEqual(['upload', 'relations', 'comment']);
    expect(calls[0]![1]).toEqual({ id: 9, fileName: '9-acceptance-2-shot-01.png', size: PNG.length });
    expect(calls[1]![1]).toEqual({ id: 9, attachments: [{ url: 'https://dev.azure.com/o/p/_apis/wit/attachments/att-1?fileName=9-acceptance-2-shot-01.png', comment: 'Acceptance test T1: filtered' }] });
    const html = (calls[2]![1] as { html: string }).html;
    expect(html).toContain('<img src="https://dev.azure.com/o/p/_apis/wit/attachments/att-1?fileName=9-acceptance-2-shot-01.png" alt="T1: filtered">');
    expect(html).toContain('shot-03.png: not included (larger than');
    expect(saved.at(-1)).toEqual({ uploads: [{ file: 'shot-01.png', id: 'att-1', url: expect.any(String), size: PNG.length }], relations: 'added', comment: 'posted' });
  });

  it('a replay uploads only what is missing and never posts a second comment', async () => {
    const dir = artifacts({ 'shot-01.png': PNG, 'shot-02.png': PNG });
    const rec = record({ artifactsDir: dir, screenshots: [{ file: 'shot-01.png', criterionId: 'T1', caption: 'a' }, { file: 'shot-02.png', criterionId: 'T1', caption: 'b' }] });
    // First attempt: the second upload fails.
    const first = fakeWriter();
    let progress: EvidenceProgress = { uploads: [] };
    let uploads = 0;
    const flaky: EvidenceWriter = {
      ...first.writer,
      uploadAttachment: async (...a) => {
        if (++uploads === 2) throw new Error('network');
        return first.writer.uploadAttachment(...a);
      },
    };
    await expect(postEvidenceComment({ writer: flaky, workItemId: 9, record: rec, pr, head: rec.head, progress, save: (p) => (progress = p) })).rejects.toThrow('network');
    expect(progress.uploads.map((u) => u.file)).toEqual(['shot-01.png']);
    // The replay: one upload (the missing one), then relations and the comment.
    const again = fakeWriter();
    await postEvidenceComment({ writer: again.writer, workItemId: 9, record: rec, pr, head: rec.head, progress, save: (p) => (progress = p) });
    expect(again.calls.map((c) => [c[0], (c[1] as { fileName?: string }).fileName])).toEqual([
      ['upload', '9-acceptance-2-shot-02.png'],
      ['relations', undefined],
      ['comment', undefined],
    ]);
    expect((again.calls[1]![1] as { attachments: unknown[] }).attachments).toHaveLength(2);
    // Posted: a third run writes nothing.
    const third = fakeWriter();
    expect((await postEvidenceComment({ writer: third.writer, workItemId: 9, record: rec, pr, head: rec.head, progress, save: () => {} })).outcome).toBe('posted');
    expect(third.calls).toEqual([]);
  });

  it('a comment that was being sent when the process stopped is never sent again; a relation patch sent before is taken as applied', async () => {
    const dir = artifacts({ 'shot-01.png': PNG });
    const rec = record({ artifactsDir: dir, screenshots: [{ file: 'shot-01.png', criterionId: null, caption: 'a' }] });
    const uploaded = { file: 'shot-01.png', id: 'att-1', url: 'https://dev.azure.com/o/p/_apis/wit/attachments/att-1', size: PNG.length };
    const sending = fakeWriter();
    const r1 = await postEvidenceComment({ writer: sending.writer, workItemId: 9, record: rec, pr, head: rec.head, progress: { uploads: [uploaded], relations: 'added', comment: 'sending' }, save: () => {} });
    expect(r1.outcome).toBe('unconfirmed');
    expect(sending.calls).toEqual([]);
    // Relations sent before a crash: the replay's patch is refused (already there) and the comment still goes.
    const dup = fakeWriter({ relations: 1 });
    let progress: EvidenceProgress = { uploads: [uploaded], relations: 'sent' };
    const r2 = await postEvidenceComment({ writer: dup.writer, workItemId: 9, record: rec, pr, head: rec.head, progress, save: (p) => (progress = p) });
    expect(r2.outcome).toBe('posted');
    expect(dup.calls.map((c) => c[0])).toEqual(['comment']);
    expect(progress).toMatchObject({ relations: 'added', comment: 'posted' });
    // A first relation patch that fails is an error.
    const fresh = fakeWriter({ relations: 1 });
    await expect(postEvidenceComment({ writer: fresh.writer, workItemId: 9, record: rec, pr, head: rec.head, progress: { uploads: [uploaded] }, save: () => {} })).rejects.toThrow('relations refused');
  });

  it('evidenceFiles caps at the kept count', () => {
    const shots = Array.from({ length: SCREENSHOT_MAX_COUNT + 1 }, (_, i) => ({ file: `shot-${String(i + 1).padStart(2, '0')}.png`, criterionId: null, caption: '' }));
    const dir = artifacts(Object.fromEntries(shots.map((s) => [s.file, PNG])));
    const { files, skipped } = evidenceFiles({ artifactsDir: dir, screenshots: shots });
    expect(files).toHaveLength(SCREENSHOT_MAX_COUNT);
    expect(skipped).toEqual([{ file: shots.at(-1)!.file, reason: 'too-many' }]);
  });
});

describe('evidence comment language (language.work)', () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7' };

  it('renders the fixed text in Spanish for es, keeping ids, the HEAD and URLs', () => {
    const html = evidenceHtml({
      record: record({ derived: true, screenshotsSkipped: 1 }),
      head: 'f'.repeat(40),
      pr,
      shots: [shot('shot-01.png', 'T1', 'filtrado'), shot('shot-02.png', null, 'general')],
      skipped: [{ file: 'shot-09.png', reason: 'missing' }],
      sandbox: true,
      language: 'es',
    });
    expect(html).toContain('<h3>Evidencia de la prueba de aceptación</h3>');
    expect(html).toContain('<em>Modo sandbox: registrado localmente, no enviado.</em>');
    expect(html).toContain(`Pull request <a href="https://github.com/o/r/pull/7">#7</a> · Commit probado <code>${'f'.repeat(12)}</code> · Resultado: <strong>aprobada</strong> (ejecución 2)`);
    expect(html).toContain('El ticket y su historia padre no tienen criterios de aceptación: los criterios se derivaron de la descripción y del enfoque aprobado.');
    expect(html).toContain('<tr><th>Id</th><th>Criterio</th><th>Estado</th><th>Evidencia</th></tr>');
    expect(html).toContain('<td>T1</td>');
    expect(html).toContain('<strong>Cumple</strong>');
    expect(html).toContain('<strong>No verificado</strong>');
    expect(html).toContain('<h4>No verificados (revisar a mano)</h4>');
    expect(html).toContain('<h4>Otras observaciones (no bloqueantes)</h4>');
    expect(html).toContain('<h4>Capturas de pantalla</h4>');
    expect(html).toContain('<strong>Otras capturas</strong>');
    expect(html).toContain('alt="Captura: general"');
    expect(html).toContain('shot-09.png: no incluida (archivo no encontrado en la carpeta de artefactos).');
    expect(html).toContain('1 captura(s) listada(s) por la ejecución no se conservaron.');
    for (const english of ['Acceptance test evidence', 'Verdict', 'Criterion', 'Screenshots', 'not included', 'Sandbox mode']) expect(html).not.toContain(english);
    const none = evidenceHtml({ record: record({ criteria: [{ id: 'T1', text: 'x', status: 'fail', evidence: 'y' }] }), head: 'f'.repeat(40), pr, shots: [], language: 'es' });
    expect(none).toContain('<strong>No cumple</strong>');
    expect(none).toContain('<em>No se conservó ninguna captura.</em>');
  });

  it('uses the primary subtag (es-AR is es) and falls back to English for an unknown language', () => {
    const args = { record: record(), head: 'f'.repeat(40), pr, shots: [] };
    expect(evidenceHtml({ ...args, language: 'es-AR' })).toBe(evidenceHtml({ ...args, language: 'es' }));
    const english = evidenceHtml(args);
    expect(english).toContain('<h3>Acceptance test evidence</h3>');
    expect(english).toContain('<strong>pass</strong>');
    expect(evidenceHtml({ ...args, language: 'en-US' })).toBe(english);
    expect(evidenceHtml({ ...args, language: 'pt-BR' })).toBe(english);
    expect(evidenceHtml({ ...args, language: 'constructor' })).toBe(english);
  });

  it('an unverified result the owner accepted (RETRY unverified) says so, in English and in Spanish; status labels as usual', () => {
    const accepted = record({
      verdict: 'unverified',
      acceptedByOwner: true,
      criteria: [{ id: 'T1', text: 'Stores the record', status: 'not-verified', evidence: 'backend only' }],
      issues: [],
    });
    const args = { record: accepted, head: 'f'.repeat(40), pr, shots: [] };
    const en = evidenceHtml(args);
    expect(en).toContain('Verdict: <strong>not verified (accepted by the owner)</strong> (run 2)');
    expect(en).toContain('<strong>not-verified</strong>');
    expect(en).toContain('<h4>Not verified (check by hand)</h4><ul><li>T1: Stores the record — backend only</li></ul>');
    const es = evidenceHtml({ ...args, language: 'es' });
    expect(es).toContain('Resultado: <strong>no verificada (aceptada por el responsable)</strong> (ejecución 2)');
    expect(es).toContain('<strong>No verificado</strong>');
    expect(es).toContain('<h4>No verificados (revisar a mano)</h4>');
  });

  it('an accepted unverified result lists its blocking issues under their own heading (bounded, escaped); a passed one does not', () => {
    const accepted = record({
      verdict: 'unverified',
      acceptedByOwner: true,
      criteria: [{ id: 'T1', text: 'Generates the report', status: 'not-verified', evidence: 'cannot trigger it here' }],
      issues: [
        { summary: 'Cannot trigger the report <b>generation</b> in this environment', blocking: true, criterionId: null },
        { summary: 'Minor typo', blocking: false, criterionId: null },
      ],
    });
    const args = { record: accepted, head: 'f'.repeat(40), pr, shots: [] };
    const en = evidenceHtml(args);
    expect(en).toContain(
      '<h4>Blocking issues reported by the acceptance test (accepted by the owner with RETRY unverified)</h4><ul><li>Cannot trigger the report &lt;b&gt;generation&lt;/b&gt; in this environment</li></ul>',
    );
    expect(en).toContain('<h4>Other issues (not blocking)</h4><ul><li>Minor typo</li></ul>');
    expect(evidenceHtml({ ...args, language: 'es' })).toContain('<h4>Observaciones bloqueantes de la prueba de aceptación (aceptadas por el responsable con RETRY unverified)</h4>');
    const long = evidenceHtml({ ...args, record: { ...accepted, issues: [{ summary: 'x'.repeat(2000), blocking: true, criterionId: null }] } });
    expect(long).toContain(`<li>${'x'.repeat(500)}…</li>`);
    const passedHtml = evidenceHtml({ record: record(), head: 'f'.repeat(40), pr, shots: [] });
    expect(passedHtml).not.toContain('Blocking issues reported');
    expect(passedHtml).not.toContain('Blocking one');
  });

  it('postEvidenceComment writes the attachment relation comment and the comment in the board language', async () => {
    const dir = artifacts({ 'shot-01.png': PNG, 'shot-02.png': PNG });
    const rec = record({ artifactsDir: dir, screenshots: [{ file: 'shot-01.png', criterionId: 'T1', caption: 'filtrado' }, { file: 'shot-02.png', criterionId: null, caption: 'general' }] });
    const { writer, calls } = fakeWriter();
    await postEvidenceComment({ writer, workItemId: 9, record: rec, pr, head: rec.head, progress: { uploads: [] }, save: () => {}, language: 'es-AR' });
    const relations = (calls.find((c) => c[0] === 'relations')![1] as { attachments: Array<{ comment: string }> }).attachments;
    expect(relations.map((a) => a.comment)).toEqual(['Prueba de aceptación T1: filtrado', 'Prueba de aceptación: general']);
    expect((calls.find((c) => c[0] === 'comment')![1] as { html: string }).html).toContain('<h3>Evidencia de la prueba de aceptación</h3>');
  });
});

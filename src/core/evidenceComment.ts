/**
 * The acceptance test evidence posted on the work item when its PR is merged
 * (owner decision 2026-12-09): one HTML comment with the PR, the HEAD tested,
 * the verdict, the criteria table, the criteria to check by hand, the
 * non-blocking issues, and the screenshots kept, uploaded as work item
 * attachments and embedded inline under their criterion.
 *
 * `evidenceHtml` is pure. `postEvidenceComment` does the writes, recording
 * its progress through `save` after each one, so a replay neither uploads a
 * file twice nor posts a second comment. Both can be used by hand for a
 * ticket resolved before this existed: read its stored smoke record, pass an
 * empty progress, and post once.
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { escapeHtml } from './html.js';
import { boundText, imageType, SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_COUNT, type SmokeRecord } from './smoke.js';
import type { WorkItemWriter } from './ports.js';
import { type SkipReason, trackerText } from './trackerText.js';

/** A screenshot uploaded as an attachment, with where it goes in the comment. */
export interface EvidenceShot {
  file: string;
  criterionId: string | null;
  caption: string;
  /** The attachment URL the tracker returned (https only, else the image is left out). */
  url: string;
}

/** A kept screenshot that is not in the comment, and why. */
export interface EvidenceSkip {
  file: string;
  reason: SkipReason;
}

export interface EvidenceInput {
  record: Pick<SmokeRecord, 'n' | 'verdict' | 'criteria' | 'issues' | 'derived' | 'screenshotsSkipped'>;
  /** The HEAD the acceptance test passed on (the one merged). */
  head: string;
  pr: { number: number; url: string };
  shots: readonly EvidenceShot[];
  skipped?: readonly EvidenceSkip[];
  /** Sandbox mode: the comment says nothing was sent. */
  sandbox?: boolean;
  /** The board's language (`language.work`): the comment's fixed text follows it. Default English. */
  language?: string;
}

/** Largest screenshot uploaded with the comment; bigger ones are left out with a note. */
export const EVIDENCE_SHOT_MAX_BYTES = SCREENSHOT_MAX_BYTES;

/** The names copyScreenshots gives (`shot-01.png`): anything else in a stored record is not read from disk. */
const SHOT_FILE = /^shot-\d{2,3}\.(?:png|jpg|gif)$/;

const HTTP_URL = /^https:\/\//i;

/**
 * The comment's HTML. Every model-written value (criteria, evidence, issues,
 * captions) is bounded again (boundText: redacted, no control characters, cut)
 * and HTML-escaped; URLs go only into attributes, escaped, and only when they
 * are https. Screenshots are placed under their criterion in criteria
 * order; those with no criterion, or one not in the table, come last.
 * The fixed text is in `input.language` (trackerText); ids, the HEAD and
 * URLs are left as they are.
 */
export function evidenceHtml(input: EvidenceInput): string {
  const e = (s: string) => escapeHtml(boundText(s));
  const { record } = input;
  const t = trackerText(input.language);
  const skipText = t.skip(EVIDENCE_SHOT_MAX_BYTES / (1024 * 1024), SCREENSHOT_MAX_COUNT);
  const shots = input.shots.slice(0, SCREENSHOT_MAX_COUNT);
  const tooMany = input.shots.length - shots.length;
  const pr = HTTP_URL.test(input.pr.url)
    ? `<a href="${escapeHtml(input.pr.url)}">#${input.pr.number}</a>`
    : `#${input.pr.number} (<code>${escapeHtml(boundText(input.pr.url))}</code>)`;
  const rows = record.criteria
    .map((c) => `<tr><td>${e(c.id)}</td><td>${e(c.text)}</td><td><strong>${e(t.status[c.status] ?? c.status)}</strong></td><td>${e(c.evidence)}</td></tr>`)
    .join('');
  const unverified = record.criteria.filter((c) => c.status === 'not-verified');
  const issues = record.issues.filter((i) => !i.blocking);
  // v0.22: an accepted unverified result may carry blocking issues; the ticket keeps a trace of them.
  const blocking = record.verdict === 'unverified' ? record.issues.filter((i) => i.blocking) : [];
  const img = (s: EvidenceShot) =>
    HTTP_URL.test(s.url)
      ? `<p><img src="${escapeHtml(s.url)}" alt="${e(`${s.criterionId ?? t.screenshot}: ${s.caption}`)}"><br>${e(s.caption)}</p>`
      : '';
  const ids = new Set(record.criteria.map((c) => c.id));
  const placed = record.criteria
    .map((c) => {
      const mine = shots.filter((s) => s.criterionId === c.id);
      return mine.length ? `<p><strong>${e(c.id)}</strong>: ${e(c.text)}</p>${mine.map(img).join('')}` : '';
    })
    .join('');
  const others = shots.filter((s) => s.criterionId === null || !ids.has(s.criterionId));
  const skipped = [...(input.skipped ?? []), ...(tooMany > 0 ? [{ file: t.more(tooMany), reason: 'too-many' as const }] : [])];
  const notes = [
    ...skipped.map((s) => `<li>${e(s.file)}: ${escapeHtml(t.notIncluded(skipText[s.reason]))}</li>`),
    ...(record.screenshotsSkipped ? [`<li>${escapeHtml(t.notKept(record.screenshotsSkipped))}</li>`] : []),
  ];
  return [
    `<h3>${escapeHtml(t.evidenceHeading)}</h3>`,
    input.sandbox ? `<p><em>${escapeHtml(t.sandboxNote)}</em></p>` : '',
    `<p>${escapeHtml(t.pullRequest)} ${pr} · ${escapeHtml(t.headTested)} <code>${escapeHtml(input.head.slice(0, 12))}</code> · ${escapeHtml(t.verdict)}: <strong>${escapeHtml(t.verdicts[record.verdict] ?? record.verdict)}</strong> ${escapeHtml(t.run(record.n))}</p>`,
    record.derived ? `<p>${escapeHtml(t.derived)}</p>` : '',
    `<table border="1" cellpadding="4"><tr><th>${escapeHtml(t.columns.id)}</th><th>${escapeHtml(t.columns.criterion)}</th><th>${escapeHtml(t.columns.status)}</th><th>${escapeHtml(t.columns.evidence)}</th></tr>${rows}</table>`,
    unverified.length ? `<h4>${escapeHtml(t.notVerified)}</h4><ul>${unverified.map((c) => `<li>${e(c.id)}: ${e(c.text)} — ${e(c.evidence)}</li>`).join('')}</ul>` : '',
    blocking.length ? `<h4>${escapeHtml(t.acceptedBlockingIssues)}</h4><ul>${blocking.map((i) => `<li>${e(i.summary)}</li>`).join('')}</ul>` : '',
    issues.length ? `<h4>${escapeHtml(t.otherIssues)}</h4><ul>${issues.map((i) => `<li>${e(i.summary)}</li>`).join('')}</ul>` : '',
    shots.length ? `<h4>${escapeHtml(t.screenshots)}</h4>${placed}${others.length ? `${placed ? `<p><strong>${escapeHtml(t.otherScreenshots)}</strong></p>` : ''}${others.map(img).join('')}` : ''}` : `<p><em>${escapeHtml(t.noScreenshot)}</em></p>`,
    notes.length ? `<ul>${notes.join('')}</ul>` : '',
  ].join('');
}

/** How far posting the evidence got; saved after every write. */
export interface EvidenceProgress {
  /** Screenshots uploaded, by file name. */
  uploads: Array<{ file: string; id: string; url: string; size: number }>;
  /** `sent`: the relation patch was started (a crash may have applied it); `added`: it was confirmed. */
  relations?: 'sent' | 'added';
  /** `sending`: the comment request was started (it may have been posted); `posted`: confirmed. */
  comment?: 'sending' | 'posted';
}

export type EvidenceWriter = Pick<WorkItemWriter, 'uploadAttachment' | 'addAttachmentRelations' | 'addHtmlComment'>;

/** The screenshots to upload: the kept ones (capped), each checked again on disk; the others with a reason. */
export function evidenceFiles(
  record: Pick<SmokeRecord, 'screenshots' | 'artifactsDir'>,
  maxBytes = EVIDENCE_SHOT_MAX_BYTES,
): { files: Array<SmokeRecord['screenshots'][number] & { path: string }>; skipped: EvidenceSkip[] } {
  const files: Array<SmokeRecord['screenshots'][number] & { path: string }> = [];
  const skipped: EvidenceSkip[] = [];
  for (const [i, s] of record.screenshots.entries()) {
    if (i >= SCREENSHOT_MAX_COUNT) {
      skipped.push({ file: s.file, reason: 'too-many' });
      continue;
    }
    if (!SHOT_FILE.test(s.file)) {
      skipped.push({ file: s.file, reason: 'bad-name' });
      continue;
    }
    const p = path.join(record.artifactsDir, s.file);
    try {
      const st = statSync(p);
      if (!st.isFile()) skipped.push({ file: s.file, reason: 'missing' });
      else if (st.size > maxBytes) skipped.push({ file: s.file, reason: 'too-large' });
      else files.push({ ...s, path: p });
    } catch {
      skipped.push({ file: s.file, reason: 'missing' });
    }
  }
  return { files, skipped };
}

/**
 * Uploads the kept screenshots (those already in `progress` are not uploaded
 * again), links them to the work item in one patch, then posts the comment.
 * Idempotent through `progress`: a relation patch that was sent and failed on
 * a replay is taken as applied (adding the same relation twice is refused);
 * a comment that was being sent when the process stopped is never sent again
 * (`unconfirmed`: at most one comment). Throws on a failed write; the caller
 * decides what that means.
 */
export async function postEvidenceComment(args: {
  writer: EvidenceWriter;
  workItemId: number;
  record: SmokeRecord;
  pr: { number: number; url: string };
  head: string;
  progress: EvidenceProgress;
  save: (progress: EvidenceProgress) => void;
  sandbox?: boolean;
  /** The board's language (`language.work`) for the comment and the attachment comments. Default English. */
  language?: string;
  maxBytes?: number;
}): Promise<{ outcome: 'posted' | 'unconfirmed'; uploaded: number; skipped: EvidenceSkip[] }> {
  const { writer, workItemId: id, record } = args;
  const t = trackerText(args.language);
  const progress: EvidenceProgress = { ...args.progress, uploads: [...args.progress.uploads] };
  const save = () => args.save({ ...progress, uploads: [...progress.uploads] });
  const { files, skipped } = evidenceFiles(record, args.maxBytes);
  for (const f of files) {
    if (progress.uploads.some((u) => u.file === f.file)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(f.path);
    } catch {
      skipped.push({ file: f.file, reason: 'missing' });
      continue;
    }
    if (bytes.length > (args.maxBytes ?? EVIDENCE_SHOT_MAX_BYTES)) {
      skipped.push({ file: f.file, reason: 'too-large' });
      continue;
    }
    if (!imageType(bytes.subarray(0, 8))) {
      skipped.push({ file: f.file, reason: 'not-an-image' });
      continue;
    }
    const up = await writer.uploadAttachment(id, `${id}-acceptance-${record.n}-${f.file}`, bytes);
    progress.uploads.push({ file: f.file, id: up.id, url: up.url, size: bytes.length });
    save();
  }
  const shots: EvidenceShot[] = files.flatMap((f) => {
    const u = progress.uploads.find((x) => x.file === f.file);
    return u ? [{ file: f.file, criterionId: f.criterionId, caption: f.caption, url: u.url }] : [];
  });
  if (shots.length && progress.relations !== 'added') {
    const replay = progress.relations === 'sent';
    progress.relations = 'sent';
    save();
    try {
      await writer.addAttachmentRelations(
        id,
        shots.map((s) => ({ url: s.url, comment: boundText(t.attachment(s.criterionId ?? '', s.caption), 200) })),
      );
    } catch (err) {
      // Sent before a crash: the relations are most likely there already, and adding one twice is refused.
      // Accepted trade-off: if that earlier patch never reached the server and this one fails for another
      // reason, the comment still posts and its images point at attachments not linked to the work item.
      if (!replay) throw err;
    }
    progress.relations = 'added';
    save();
  }
  if (progress.comment === 'sending') return { outcome: 'unconfirmed', uploaded: shots.length, skipped };
  if (progress.comment !== 'posted') {
    progress.comment = 'sending';
    save();
    await writer.addHtmlComment(id, evidenceHtml({ record, head: args.head, pr: args.pr, shots, skipped, sandbox: args.sandbox, language: args.language }));
    progress.comment = 'posted';
    save();
  }
  return { outcome: 'posted', uploaded: shots.length, skipped };
}

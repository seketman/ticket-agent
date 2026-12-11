/**
 * The fixed text the agent writes on the work item, in the board's language
 * (`language.work`, owner decision 2026-12-09). Chosen by the language's
 * primary subtag (`es-AR` → `es`); an unknown language falls back to
 * English. Ids, code values and URLs are never translated: only the prose
 * around them. Model-written text is already in `language.work`.
 */
import type { CRITERION_STATUSES, SmokeRecord } from './smoke.js';

type CriterionStatus = (typeof CRITERION_STATUSES)[number];

export type SkipReason = 'too-large' | 'missing' | 'not-an-image' | 'bad-name' | 'too-many';

export interface TrackerText {
  evidenceHeading: string;
  sandboxNote: string;
  pullRequest: string;
  headTested: string;
  verdict: string;
  run: (n: number) => string;
  derived: string;
  columns: { id: string; criterion: string; status: string; evidence: string };
  status: Record<CriterionStatus, string>;
  /** `unverified` reaches a comment only when the owner accepted it (RETRY unverified, v0.16): the text says so. */
  verdicts: Record<SmokeRecord['verdict'], string>;
  notVerified: string;
  otherIssues: string;
  /** v0.22: blocking issues of an unverified result the owner accepted (RETRY unverified). */
  acceptedBlockingIssues: string;
  screenshots: string;
  otherScreenshots: string;
  screenshot: string;
  noScreenshot: string;
  notIncluded: (reason: string) => string;
  skip: (maxMb: number, maxCount: number) => Record<SkipReason, string>;
  notKept: (count: number) => string;
  /** The label of the screenshots over the cap, in the skipped notes. */
  more: (count: number) => string;
  /** The comment on an attachment relation; `id` may be empty. */
  attachment: (id: string, caption: string) => string;
}

const EN: TrackerText = {
  evidenceHeading: 'Acceptance test evidence',
  sandboxNote: 'Sandbox mode: recorded locally, not sent.',
  pullRequest: 'Pull request',
  headTested: 'HEAD tested',
  verdict: 'Verdict',
  run: (n) => `(run ${n})`,
  derived: 'No acceptance criteria were found on the ticket or its parent: the criteria below were derived from the description and the approach.',
  columns: { id: 'Id', criterion: 'Criterion', status: 'Status', evidence: 'Evidence' },
  status: { pass: 'pass', fail: 'fail', 'not-verified': 'not-verified' },
  verdicts: { passed: 'passed', failed: 'failed', unverified: 'not verified (accepted by the owner)' },
  notVerified: 'Not verified (check by hand)',
  otherIssues: 'Other issues (not blocking)',
  acceptedBlockingIssues: 'Blocking issues reported by the acceptance test (accepted by the owner with RETRY unverified)',
  screenshots: 'Screenshots',
  otherScreenshots: 'Other screenshots',
  screenshot: 'Screenshot',
  noScreenshot: 'No screenshot was kept.',
  notIncluded: (reason) => `not included (${reason}).`,
  skip: (maxMb, maxCount) => ({
    'too-large': `larger than ${maxMb} MB`,
    missing: 'file not found in the artifacts folder',
    'not-an-image': 'not a PNG, JPEG or GIF image',
    'bad-name': 'unexpected file name',
    'too-many': `over the limit of ${maxCount}`,
  }),
  notKept: (count) => `${count} screenshot(s) listed by the run were not kept.`,
  more: (count) => `${count} more`,
  attachment: (id, caption) => `Acceptance test ${id}: ${caption}`.replace(/ +:/, ':'),
};

const ES: TrackerText = {
  evidenceHeading: 'Evidencia de la prueba de aceptación',
  sandboxNote: 'Modo sandbox: registrado localmente, no enviado.',
  pullRequest: 'Pull request',
  headTested: 'Commit probado',
  verdict: 'Resultado',
  run: (n) => `(ejecución ${n})`,
  derived: 'El ticket y su historia padre no tienen criterios de aceptación: los criterios se derivaron de la descripción y del enfoque aprobado.',
  columns: { id: 'Id', criterion: 'Criterio', status: 'Estado', evidence: 'Evidencia' },
  status: { pass: 'Cumple', fail: 'No cumple', 'not-verified': 'No verificado' },
  verdicts: { passed: 'aprobada', failed: 'fallida', unverified: 'no verificada (aceptada por el responsable)' },
  notVerified: 'No verificados (revisar a mano)',
  otherIssues: 'Otras observaciones (no bloqueantes)',
  acceptedBlockingIssues: 'Observaciones bloqueantes de la prueba de aceptación (aceptadas por el responsable con RETRY unverified)',
  screenshots: 'Capturas de pantalla',
  otherScreenshots: 'Otras capturas',
  screenshot: 'Captura',
  noScreenshot: 'No se conservó ninguna captura.',
  notIncluded: (reason) => `no incluida (${reason}).`,
  skip: (maxMb, maxCount) => ({
    'too-large': `supera los ${maxMb} MB`,
    missing: 'archivo no encontrado en la carpeta de artefactos',
    'not-an-image': 'no es una imagen PNG, JPEG o GIF',
    'bad-name': 'nombre de archivo inesperado',
    'too-many': `supera el límite de ${maxCount}`,
  }),
  notKept: (count) => `${count} captura(s) listada(s) por la ejecución no se conservaron.`,
  more: (count) => `${count} más`,
  attachment: (id, caption) => `Prueba de aceptación ${id}: ${caption}`.replace(/ +:/, ':'),
};

const CATALOG: Readonly<Record<string, TrackerText>> = { en: EN, es: ES };

/** The catalog for a language tag: its primary subtag, English when unknown or missing. */
export function trackerText(language: string | undefined): TrackerText {
  const primary = (language ?? 'en').trim().toLowerCase().split(/[-_]/)[0]!;
  return Object.hasOwn(CATALOG, primary) ? CATALOG[primary]! : EN;
}

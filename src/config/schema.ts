import { z } from 'zod';

/**
 * Config schema. Sections used by M0 (owner, workItems, codeHost identity,
 * polling, schedule.runWindow, auth, and heartbeat when enabled) are validated
 * strictly. Sections that later milestones consume (mailbox, design, app,
 * stack, workflow) are validated for shape only, so an M0 install can keep
 * their placeholders.
 */

const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected "HH:mm" (24-hour)');

/** A real calendar date "yyyy-MM-dd": the value must survive a round trip through Date (no 2026-02-31). */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected "yyyy-MM-dd"')
  .refine(
    (s) => {
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    },
    { message: 'not a real calendar date' },
  );

/**
 * Azure DevOps organization URL, either current or legacy form. Nothing else
 * may receive the PAT. Single source: the HTTP client re-checks it too.
 */
export const AZURE_DEVOPS_ORG_URL =
  /^https:\/\/(dev\.azure\.com\/[A-Za-z0-9][A-Za-z0-9-]*|[A-Za-z0-9][A-Za-z0-9-]*\.visualstudio\.com)\/?$/;
export const AZURE_DEVOPS_ORG_URL_HINT = 'expected "https://dev.azure.com/<org>" or "https://<org>.visualstudio.com"';

const azureDevOpsOrgUrl = z.string().regex(AZURE_DEVOPS_ORG_URL, AZURE_DEVOPS_ORG_URL_HINT);

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Day = (typeof DAYS)[number];
const day = z.enum(DAYS);

const ianaTimezone = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'not a valid IANA time zone (e.g. "UTC", "Europe/Madrid")' },
);

/** `dpapi:<name>` (Windows) or `env:<VAR>` (development). */
export const secretRef = z
  .string()
  .regex(/^(dpapi:[A-Za-z0-9_-]+|env:[A-Za-z_][A-Za-z0-9_]*)$/, 'expected "dpapi:<name>" or "env:<VAR>"');

/**
 * Named work-item queries. Only presets are accepted, never raw WIQL: the
 * owner filter is added by code and a free-form clause could undo it.
 */
export const WORK_ITEM_QUERIES = ['assigned-and-new'] as const;

const fieldRef = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/, 'expected a field reference name');

/**
 * "<owner>/<name>" of a GitHub repository. Single source: the status
 * publisher re-checks it before building a URL.
 */
export const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;

/** A relative file path inside a repository: "/"-separated, no empty, "." or ".." segments. */
export const REPO_FILE_PATH = /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

const heartbeatEnabled = z
  .object({
    enabled: z.literal(true),
    /** A private repository that holds only status files. */
    repo: z.string().regex(GITHUB_REPO, 'expected "<owner>/<name>" of a GitHub repository'),
    /** Defaults to "status/<owner-hash>.json". */
    path: z
      .string()
      .max(255)
      .regex(REPO_FILE_PATH, 'expected a relative path such as "status/runner.json" (no leading "/", no ".." segments)')
      .optional(),
    intervalSeconds: z.number().int().min(60).max(3600).default(900),
    auth: z
      .object({
        /** A fine-grained GitHub PAT scoped to `repo` only (Contents: read & write). */
        secretRef,
        /** Token expiry as shown when it was created. Set by hand; feeds `auth.expiryWarnDays`. */
        expiresAt: isoDate,
      })
      .strict(),
  })
  .strict();

/** Disabled: nothing runs, so the other values may keep their placeholders. */
const heartbeatDisabled = z
  .object({
    enabled: z.literal(false),
    repo: z.string().optional(),
    path: z.string().optional(),
    intervalSeconds: z.number().optional(),
    auth: z.object({ secretRef: z.string().optional(), expiresAt: z.string().optional() }).strict().optional(),
  })
  .strict();

const heartbeat = z.discriminatedUnion('enabled', [heartbeatEnabled, heartbeatDisabled]);

export type HeartbeatConfig = z.infer<typeof heartbeatEnabled>;

const timeRange = z
  .object({ start: hhmm, end: hhmm })
  .refine((r) => r.start < r.end, { message: 'start must be before end (overnight ranges are not supported)' });

export const configSchema = z
  .object({
    profile: z.string().min(1),
    forbiddenTerms: z.array(z.string().min(2)).min(1, 'list at least one forbidden term'),
    /** Globs of binary files the forbidden-terms hooks may skip (their paths are still checked). */
    forbiddenTermsBinaryAllow: z.array(z.string().min(1)).optional(),
    timezone: ianaTimezone,
    owner: z.object({
      email: z.email(),
      // A personal login, or an Enterprise Managed User login: "<handle>_<shortcode>".
      githubAccount: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:_[A-Za-z0-9]+)?$/, 'not a valid GitHub login'),
    }),
    language: z.object({
      work: z.string().min(1),
      owner: z.string().min(1).optional(),
      dateFormat: z.string().min(1),
    }),
    workItems: z.object({
      adapter: z.literal('azure-devops'),
      organizationUrl: azureDevOpsOrgUrl,
      project: z.string().min(1),
      query: z.enum(WORK_ITEM_QUERIES),
      states: z.object({ new: z.string().min(1), active: z.string().min(1), resolved: z.string().min(1) }),
      fields: z.object({
        originalEstimate: fieldRef,
        remainingWork: fieldRef,
        completedWork: fieldRef,
        startDate: fieldRef,
        finishDate: fieldRef,
      }),
      auth: z.object({
        method: z.literal('pat'),
        secretRef,
        /** PAT expiry as shown when the token was created. Set by hand; feeds `auth.expiryWarnDays`. */
        expiresAt: isoDate,
      }),
    }),
    codeHost: z.object({
      adapter: z.literal('github'),
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'expected "<owner>/<repo>"'),
      git: z.object({
        baseBranch: z.string().min(1),
        protectedBranches: z.array(z.string().min(1)),
        branchPattern: z.string().min(1),
      }),
    }),
    mailbox: z.object({
      adapter: z.literal('graph'),
      tenantId: z.string(),
      appId: z.string(),
      subjectPrefix: z.string().min(1),
      auth: z.object({ secretRef: z.string() }),
    }),
    design: z.object({ adapter: z.literal('figma-mcp') }),
    app: z.object({
      workdir: z.string(),
      start: z.array(z.object({ name: z.string(), cmd: z.string(), healthUrl: z.string() })),
      smoke: z.object({ baseUrl: z.string(), chromeProfile: z.string() }),
    }),
    stack: z.object({ summary: z.string(), testCommands: z.array(z.string()) }),
    polling: z.object({ intervalSeconds: z.number().int().min(30).max(3600) }),
    schedule: z.object({
      runWindow: z.object({ days: z.array(day).min(1) }).and(timeRange),
      noNewPhaseAfter: hhmm,
      startupEmail: z.boolean(),
      startupGraceMinutes: z.number().int().min(0),
      authCheckAt: hhmm,
      digestAt: hhmm,
      workDays: z.array(day).min(1),
      workBlocks: z.array(timeRange).min(1),
      holidays: z.array(isoDate),
      slotGranularityMinutes: z.number().int().min(1).max(240),
    }),
    auth: z.object({ expiryWarnDays: z.number().int().min(0) }),
    /** Outbound liveness status for the owner. Omitted means disabled. */
    heartbeat: heartbeat.optional(),
    workflow: z.object({
      maxReviewRounds: z.number().int().min(1),
      maxFixCycles: z.number().int().min(1),
      maxOwnerChanges: z.number().int().min(0),
      worktreeRetentionDays: z.number().int().min(0),
      maxTurns: z.object({
        analyze: z.number().int().min(1),
        implement: z.number().int().min(1),
        review: z.number().int().min(1),
        smoke: z.number().int().min(1),
        pr: z.number().int().min(1),
      }),
    }),
  })
  .strict();

export type Config = z.infer<typeof configSchema>;

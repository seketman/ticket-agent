import { z } from 'zod';
import { BRANCH_PATTERN } from '../adapters/git/worktrees.js';
import { SEVERITIES } from '../core/workPhases.js';

/**
 * Config schema. Unknown keys fail validation (a typo such as "sandbx" is not
 * ignored) at the top level and in `agent`, `heartbeat`, the local mailbox and
 * `codeHost.clone`. Every other section is checked for the fields and value
 * formats the agent reads, but extra keys in it are ignored. Sections for
 * later milestones (the graph mailbox, design, app, M2+ workflow limits) are
 * validated for shape only, so an install can keep their placeholders.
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

/** Microsoft Graph mailbox (deferred: needs admin consent for the mail scopes). Validated for shape only. */
const mailboxGraph = z.object({
  adapter: z.literal('graph'),
  tenantId: z.string(),
  appId: z.string(),
  subjectPrefix: z.string().min(1),
  auth: z.object({ secretRef: z.string() }),
});

/**
 * Local mailbox: gate emails are written as files under
 * `data/<owner-hash>/mailbox/outbox/`, and the owner replies with the
 * `reply` command, which writes the reply under `mailbox/replies/`.
 */
const mailboxLocal = z
  .object({
    adapter: z.literal('local'),
    subjectPrefix: z.string().min(1),
  })
  .strict();

export type MailboxConfig = z.infer<typeof mailboxGraph> | z.infer<typeof mailboxLocal>;

/** How the orchestrator runs `claude -p`. */
const agent = z
  .object({
    /**
     * Program to spawn, without a shell: "claude" (looked up on PATH) or a full path. The scheduled
     * task's PATH can differ from an interactive shell's, so on the runner use the full path of
     * claude.exe. A .cmd/.bat shim cannot be spawned without a shell and is refused.
     */
    command: z
      .string()
      .min(1)
      .refine((c) => !/\.(cmd|bat)$/i.test(c), { message: 'a .cmd/.bat shim needs a shell; point to claude.exe instead' })
      .default('claude'),
    /** Upper bound for one run, in minutes (analyze and review). */
    runTimeoutMinutes: z.number().int().min(1).max(240).default(30),
    /** Upper bound for one implement or fix run, in minutes: they build and run tests. */
    implementTimeoutMinutes: z.number().int().min(1).max(480).default(90),
    /** Optional model alias or id passed as --model. */
    model: z.string().min(1).optional(),
    /** Warn (log, notice, heartbeat) this many days before the Claude login expires. */
    loginWarnDays: z.number().int().min(0).max(60).default(3),
  })
  .strict();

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
    /**
     * Sandbox: every work-item write (state, estimate, range, hours, comment)
     * is recorded in the local `sandbox_writes` table and logged instead of
     * being sent. Reads still go to the tracker. Required, with no default:
     * live mode is never reached by leaving the key out.
     */
    sandbox: z.boolean({ error: 'set "sandbox": true (record tracker writes locally) or false (live)' }),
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
      /**
       * The agent's own clone, under workspace/<owner-hash>/clone. Required to run the workflow.
       * `url` is cloned with `--origin <git.remote>`; `reference` is an optional existing clone
       * to borrow objects from, only ever read.
       */
      clone: z
        .object({
          // Credentials never go in the URL: they would land in .git/config, logs and errors.
          url: z
            .string()
            .min(1)
            .refine((u) => !/^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i.test(u), {
              message: 'must not carry credentials ("user@" or "user:token@"); use the system credential manager',
            }),
          reference: z.string().min(1).optional(),
        })
        .strict()
        .optional(),
      git: z
        .object({
          /**
           * Remote the base branch is read from (`<remote>/<baseBranch>`), and from M2 the one
           * ticket branches are pushed to. Optional here, but required by the workflow
           * (checked when the worker is built).
           */
          remote: z.string().min(1).optional(),
          baseBranch: z.string().min(1),
          protectedBranches: z.array(z.string().min(1)),
          /** Remotes nothing may ever be pushed to, whatever the branch (e.g. a mirror that feeds a pipeline). */
          protectedRemotes: z.array(z.string().min(1)).default([]),
          /** Ticket branch name: `{id}` (required) and `{slug}` (from the title) filled in. */
          branchPattern: z
            .string()
            .min(1)
            .refine((p) => p.includes('{id}'), { message: 'must contain {id}' })
            .refine((p) => BRANCH_PATTERN.test(p), { message: 'only letters, digits, "/", "_", ".", "-", {id} and {slug}; no "..", "//", leading "/" or "-", trailing "/" or ".lock"' }),
        })
        .refine((g) => !g.remote || !g.protectedRemotes.includes(g.remote), {
          message: 'codeHost.git.remote must not be one of codeHost.git.protectedRemotes',
          path: ['remote'],
        }),
    }),
    mailbox: z.discriminatedUnion('adapter', [mailboxGraph, mailboxLocal]),
    // prefault: a missing section is parsed as {}, so the field defaults above are the only defaults.
    agent: agent.prefault({}),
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
      /** Reserved (still accepted): the Claude login is checked at startup and every 24 h instead. */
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
      /** Gate 1 answer rounds (re-analyses) before the owner must APPROVE or REJECT. */
      maxAnswerRounds: z.number().int().min(1).max(10).default(3),
      /** Review rounds with findings (each followed by a fix) before the ticket is blocked behind RETRY. */
      maxReviewRounds: z.number().int().min(1),
      // Reserved for M3+ (still accepted, not yet read): smoke fix cycles, owner changes, worktree retention.
      maxFixCycles: z.number().int().min(1),
      maxOwnerChanges: z.number().int().min(0),
      worktreeRetentionDays: z.number().int().min(0),
      /** Findings at or above this severity make a review not clean. */
      reviewBlockingSeverity: z.enum(SEVERITIES).default('major'),
      /** Upper bound for each `stack.testCommands` entry run by the review phase, in minutes. */
      testTimeoutMinutes: z.number().int().min(1).max(240).default(20),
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

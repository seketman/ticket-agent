import { z } from 'zod';
import { BRANCH_PATTERN } from '../adapters/git/worktrees.js';
import { SEVERITIES } from '../core/workPhases.js';
import { DEFAULT_LOC_EXCLUDE_PATTERNS, DEFAULT_TEST_PATH_PATTERNS } from '../core/metrics.js';
import { dirPatternProblem } from '../core/pathUtil.js';
import { RESULTS_FORMATS } from '../core/testResults.js';
import { RESULTS_PLACEHOLDER, type TestCommand } from '../core/testRunner.js';
import {
  DEFAULT_MERGE_BODY_TEMPLATE,
  DEFAULT_MERGE_SUBJECT_TEMPLATE,
  DEFAULT_PR_BODY_TEMPLATE,
  DEFAULT_PR_TITLE_TEMPLATE,
  DEFAULT_TRACKING_TEMPLATE,
  MERGE_PLACEHOLDERS,
  PR_PLACEHOLDERS,
  SUBJECT_PR_SUFFIX,
  TRACKING_PLACEHOLDERS,
  protectedRemoteRefusal,
  unknownPlaceholders,
  URL_WITH_CREDENTIALS,
} from '../core/codeHostText.js';

/**
 * Config schema. Unknown keys fail validation (a typo such as "sandbx" is not
 * ignored) at the top level and in `agent`, `heartbeat`, the local mailbox and
 * `codeHost.clone` and `app` (M3). Every other section is checked for the
 * fields and value formats the agent reads, but extra keys in it are ignored.
 * Sections for later milestones (the graph mailbox, design, M4+ workflow
 * limits) are validated for shape only, so an install can keep their placeholders.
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

/** At most this many type names, `new` states, or `types` entries. */
const MAX_WORK_ITEM_NAMES = 50;

/**
 * A tracker name (a work item type or a state), as the tracker shows it: at
 * most 128 characters, no control characters, no leading or trailing space.
 */
const trackerName = (what: string) =>
  z
    .string()
    .max(128, `a ${what} name may be at most 128 characters`)
    .regex(/^\S(?:.*\S)?$/s, `a ${what} name may not be empty or start or end with a space`)
    .refine((n) => !/[\x00-\x1f\x7f]/.test(n), { message: `a ${what} name may not contain control characters` });

/** A work item type name. Matched case-insensitively. */
const workItemTypeName = trackerName('work item type');
const stateName = trackerName('state');

/** Refuses names that differ only by case: the trackers match type names case-insensitively. */
function noCaseDuplicates(names: string[], ctx: z.RefinementCtx, pathOf: (name: string, i: number) => PropertyKey[]): void {
  const seen = new Map<string, string>();
  names.forEach((name, i) => {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) {
      ctx.addIssue({ code: 'custom', path: pathOf(name, i), message: `duplicates "${other}": work item type names are case-insensitive` });
    }
    seen.set(name.toLowerCase(), name);
  });
}

/**
 * The tracker state names for the three roles the agent knows: `new` (read:
 * not started; one name or several), `active` (written at Gate 1 APPROVE) and
 * `resolved` (written at completion).
 */
const workItemStates = z.object({
  new: z.union([stateName, z.array(stateName).min(1).max(MAX_WORK_ITEM_NAMES)]),
  active: stateName,
  resolved: stateName,
});
export type WorkItemStates = z.infer<typeof workItemStates>;

const fieldRef = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/, 'expected a field reference name');

/** The state roles the agent writes; `new` is only read. */
export const WRITTEN_STATE_ROLES = ['active', 'resolved'] as const;
export type WrittenStateRole = (typeof WRITTEN_STATE_ROLES)[number];

/**
 * The value tokens a state field may hold, each known only at its role's
 * write: `{approvalDate}` (the Gate 1 approval time, the Start Date) with
 * `active`, `{mergeDate}` (when the pull request was merged) with `resolved`.
 * Both are ISO 8601 UTC, written like the Start and Finish Dates. Tokens only,
 * no literal values.
 */
export const STATE_FIELD_TOKENS = { active: ['{approvalDate}'], resolved: ['{mergeDate}'] } as const satisfies Record<WrittenStateRole, readonly string[]>;
export type StateFieldToken = (typeof STATE_FIELD_TOKENS)[WrittenStateRole][number];

/** At most this many fields per role. */
const MAX_STATE_FIELDS = 20;

/** The fields of one role: field reference name → value token. */
const roleFields = (role: WrittenStateRole) =>
  z
    .record(z.string(), z.string())
    .superRefine((fields, ctx) => {
      const names = Object.keys(fields);
      if (names.length > MAX_STATE_FIELDS) ctx.addIssue({ code: 'custom', path: [], message: `at most ${MAX_STATE_FIELDS} fields` });
      const allowed: readonly string[] = STATE_FIELD_TOKENS[role];
      const seen = new Map<string, string>();
      for (const name of names) {
        if (name.length > 128 || !fieldRef.safeParse(name).success) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'expected a field reference name of at most 128 characters' });
        }
        if (name.toLowerCase() === 'system.state') ctx.addIssue({ code: 'custom', path: [name], message: 'the state is set by the role itself' });
        const other = seen.get(name.toLowerCase());
        if (other !== undefined) ctx.addIssue({ code: 'custom', path: [name], message: `duplicates "${other}": field names are case-insensitive` });
        seen.set(name.toLowerCase(), name);
        if (!allowed.includes(fields[name]!)) {
          ctx.addIssue({ code: 'custom', path: [name], message: `expected ${allowed.join(' or ')} (the value tokens of the ${role} role; literal values are not accepted)` });
        }
      }
    })
    .optional();

/**
 * Fields written in the same tracker update as a role's state change, for
 * workflow rules that require them on that transition. Per role; the value is
 * a token resolved at the write.
 */
const stateFields = z.object({ active: roleFields('active'), resolved: roleFields('resolved') }).strict().optional();
export type StateFields = z.infer<typeof stateFields>;

/**
 * Per work-item type settings, for types with their own workflow. Keys are
 * type names; a type without an entry (or without `states`) uses
 * `workItems.states`. Its `stateFields` are merged over `workItems.stateFields`,
 * field by field.
 */
const workItemTypes = z
  .record(z.string(), z.object({ states: workItemStates.optional(), stateFields }).strict())
  .default({})
  .superRefine((types, ctx) => {
    const names = Object.keys(types);
    if (names.length > MAX_WORK_ITEM_NAMES) ctx.addIssue({ code: 'custom', path: [], message: `at most ${MAX_WORK_ITEM_NAMES} types` });
    // Keys checked here rather than as the record's key schema, which reports only "Invalid key in record".
    for (const name of names) {
      for (const issue of workItemTypeName.safeParse(name).error?.issues ?? []) ctx.addIssue({ code: 'custom', path: [name], message: issue.message });
    }
    noCaseDuplicates(names, ctx, (name) => [name]);
  });

/** Optional allowlist: when set, only work items of these types are ingested. */
const includeTypes = z
  .array(workItemTypeName)
  .min(1, 'leave includeTypes out to ingest every type')
  .max(MAX_WORK_ITEM_NAMES)
  .optional()
  .superRefine((names, ctx) => names && noCaseDuplicates(names, ctx, (_, i) => [i]));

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
    /** Upper bound for one smoke run (`claude -p --chrome`), in minutes. */
    smokeTimeoutMinutes: z.number().int().min(1).max(240).default(45),
    /** Optional model alias or id passed as --model. */
    model: z.string().min(1).optional(),
    /** Warn (log, notice, heartbeat) this many days before the Claude login expires. */
    loginWarnDays: z.number().int().min(0).max(60).default(3),
    /**
     * The owner's time-boxed exception to design open item 28: with `"sandbox": false`,
     * implement and fix runs (and the smoke app) run as the owner's own OS user until the
     * end of `until` (local day in `timezone`). `acceptedRisk` must be literally true; `until`
     * at most 14 days after the day the config is loaded (checked in parseConfig). Absent:
     * live mode refuses those runs. Item 28 stays required; see core/unisolatedShell.ts.
     */
    unisolatedShell: z
      .object({
        acceptedRisk: z.literal(true, { error: 'must be literally true: the owner accepts the risk of open item 28 for this window' }),
        until: isoDate,
      })
      .strict()
      .optional(),
  })
  .strict();

/** Names of app processes: they become log file names. */
const appName = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'only letters, digits, "-" and "_" (at most 40)');

/**
 * A directory relative to the ticket's worktree: not absolute, no ".." segment.
 * The runner also checks that it resolves (symlinks followed) inside the worktree.
 */
export const worktreeRelativeDir = z
  .string()
  .min(1)
  .refine((d) => !/^([\\/]|[A-Za-z]:)/.test(d), { message: 'must be relative to the worktree, not absolute' })
  .refine((d) => !d.split(/[\\/]/).includes('..'), { message: 'must not contain ".."' });

/**
 * Environment variables an app entry may not set: credential names (what
 * `modelEnvironment` scrubs; secrets never go in config), what undoes the git
 * block, and what injects code into processes or shells (NODE_OPTIONS, the
 * dynamic loader's preload variables, .NET startup hooks, Java agent options,
 * shell startup files).
 */
export const APP_ENV_REFUSED =
  /PASSWORD|SECRET|TOKEN|APIKEY|API_KEY|PRIVATE_KEY|CREDENTIAL|(_PAT|_ACCESS_KEY)$|^(GIT_|GCM_|SSH_|DYLD_)|^(NODE_OPTIONS|LD_PRELOAD|DOTNET_STARTUP_HOOKS|JAVA_TOOL_OPTIONS|BASH_ENV|ENV)$/i;

/**
 * Credentials in an env value, refused: a URL with any userinfo
 * (`scheme://user:pass@host`, or a token as the user), or a connection
 * string's `password=` / `pwd=`.
 */
export const VALUE_CREDENTIALS = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@|\b(password|pwd)\s*=/i;

const appEnv = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'not a valid variable name'), z.string())
  .default({})
  .superRefine((env, ctx) => {
    for (const [key, value] of Object.entries(env)) {
      if (APP_ENV_REFUSED.test(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'credential, git-block and code-injection variables may not be set here; secrets stay in the app\'s own local store' });
      }
      if (VALUE_CREDENTIALS.test(value)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'a credential (a URL with a user, or a password= setting) may not be set here; secrets stay in the app\'s own local store' });
      }
    }
  });

/** http(s) on a loopback host with an explicit port. */
export const LOOPBACK_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/[^\s]*)?$/i;

const loopbackUrl = z
  .string()
  .regex(LOOPBACK_URL, 'expected http(s)://localhost:<port>/... (or 127.0.0.1 / [::1]) with an explicit port')
  .refine((u) => {
    const port = Number(LOOPBACK_URL.exec(u)?.[2]);
    return port >= 1 && port <= 65535;
  }, { message: 'port out of range' });

const appSetup = z
  .object({
    name: appName,
    cmd: z.string().min(1),
    cwd: worktreeRelativeDir.default('.'),
    env: appEnv,
    timeoutMinutes: z.number().int().min(1).max(120).default(15),
  })
  .strict();

const appStart = z
  .object({
    name: appName,
    cmd: z.string().min(1),
    cwd: worktreeRelativeDir.default('.'),
    env: appEnv,
    healthUrl: loopbackUrl,
    startupTimeoutMinutes: z.number().int().min(1).max(60).default(10),
    /** Extra ports the process listens on, checked like the health URL's. */
    ports: z.array(z.number().int().min(1).max(65535)).default([]),
  })
  .strict();

/** The origin of a loopback URL (lowercase host, explicit port). */
export function urlOrigin(u: string): string {
  return new URL(u).origin;
}

const isAbsoluteAnywhere = (p: string) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);

/** M3: how the AppRunner starts the project app from a ticket's worktree (design: App runner (M3)). */
const app = z
  .object({
    setup: z.array(appSetup).default([]),
    start: z.array(appStart).min(1, 'list at least one start entry'),
    smoke: z
      .object({
        baseUrl: loopbackUrl,
        /**
         * Absolute directories screenshots may be copied from (open item 31). The
         * last segment may hold `*` (the extension saves to a directory whose name
         * ends in a per-session random part). Empty: none copied.
         */
        screenshotDirs: z
          .array(
            z
              .string()
              .min(1)
              .refine(isAbsoluteAnywhere, { message: 'must be an absolute path' })
              .superRefine((d, ctx) => {
                const problem = dirPatternProblem(d);
                if (problem) ctx.addIssue({ code: 'custom', message: problem });
              }),
          )
          .default([]),
      })
      .strict(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const names = [...a.setup.map((s) => s.name), ...a.start.map((s) => s.name)];
    const seen = new Set<string>();
    for (const n of names) {
      if (seen.has(n.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['start'], message: `the name "${n}" is used twice` });
      seen.add(n.toLowerCase());
    }
    if (!a.start.length) return; // reported by the start rule
    let base: string | null = null;
    try {
      base = urlOrigin(a.smoke.baseUrl);
    } catch {
      return; // reported by the URL rule
    }
    const origins = a.start.flatMap((s) => {
      try {
        return [urlOrigin(s.healthUrl)];
      } catch {
        return [];
      }
    });
    if (!origins.includes(base)) ctx.addIssue({ code: 'custom', path: ['smoke', 'baseUrl'], message: 'its origin must equal the origin of one app.start healthUrl' });
  });

export type AppConfig = z.infer<typeof app>;

export type HeartbeatConfig = z.infer<typeof heartbeatEnabled>;

/** A ticket-metrics glob: no negation ("!..."), which the minimal dialect does not support. */
const locGlob = z
  .string()
  .min(1)
  .refine((g) => !g.startsWith('!'), { message: 'negated globs ("!...") are not supported; list the paths to match instead' });

/** A code-host text template (M4): only the listed `{placeholders}`, so a typo never ships as literal text. */
const textTemplate = (allowed: readonly string[]) =>
  z
    .string()
    .min(1)
    .max(4000)
    .superRefine((t, ctx) => {
      const unknown = unknownPlaceholders(t, allowed);
      if (unknown.length) ctx.addIssue({ code: 'custom', message: `unknown placeholder(s) ${unknown.map((u) => `{${u}}`).join(', ')}; allowed: ${allowed.map((a) => `{${a}}`).join(' ')}` });
    });

/** A git URL with no credentials in it (they would land in logs and errors). */
const credentialFreeUrl = z
  .string()
  .min(1)
  .refine((u) => !URL_WITH_CREDENTIALS.test(u), {
    message: 'must not carry credentials ("user@" or "user:token@"); use the system credential manager',
  });

/** M4: the pull request the orchestrator opens for a ticket (open item 4). */
const pullRequest = z
  .object({
    /** Title template; a repository workflow that rewrites the title is overridden (see reassert*). */
    titleTemplate: textTemplate(PR_PLACEHOLDERS).default(DEFAULT_PR_TITLE_TEMPLATE),
    bodyTemplate: textTemplate(PR_PLACEHOLDERS).default(DEFAULT_PR_BODY_TEMPLATE),
    /** After a push or a PR open: how long the orchestrator keeps re-asserting the title and body (0: once). */
    reassertMinutes: z.number().int().min(0).max(30).default(5),
    /** The title and body count as stable once seen unchanged this long after the last write. */
    settleSeconds: z.number().int().min(0).max(600).default(90),
  })
  .strict();

/** M4: the squash merge at Gate 2's APPROVE (owner decision: squash only). */
const merge = z
  .object({
    method: z.literal('squash').default('squash'),
    subjectTemplate: textTemplate(MERGE_PLACEHOLDERS)
      .refine((t) => t.endsWith(SUBJECT_PR_SUFFIX), { message: `must end with "${SUBJECT_PR_SUFFIX}"` })
      .default(DEFAULT_MERGE_SUBJECT_TEMPLATE),
    bodyTemplate: textTemplate(MERGE_PLACEHOLDERS).default(DEFAULT_MERGE_BODY_TEMPLATE),
  })
  .strict();

/** M4 (optional): an issue on the code host whose body gets one block appended per merged ticket. */
const trackingIssue = z
  .object({
    /** "<owner>/<name>"; defaults to codeHost.repo. */
    repo: z.string().regex(GITHUB_REPO, 'expected "<owner>/<name>" of a GitHub repository').optional(),
    number: z.number().int().positive(),
    template: textTemplate(TRACKING_PLACEHOLDERS).default(DEFAULT_TRACKING_TEMPLATE),
  })
  .strict();

/**
 * Issue #2: a test command with machine-readable results. `{results}` in
 * `run` is replaced by an empty directory the agent creates for each run and
 * reads afterwards (e.g. `dotnet test --logger trx --results-directory {results}`).
 */
const resultsTestCommand = z
  .object({
    run: z
      .string()
      .min(1)
      .refine((s) => s.includes(RESULTS_PLACEHOLDER), { message: `must contain ${RESULTS_PLACEHOLDER}, where the command writes its result files (e.g. --results-directory ${RESULTS_PLACEHOLDER})` }),
    results: z.object({ format: z.enum(RESULTS_FORMATS) }).strict(),
  })
  .strict();

/** A `stack.testCommands` entry: a command line (judged by its exit code) or `{ run, results }`, each variant with its own errors. */
const testCommand = z
  .unknown()
  .superRefine((value, ctx) => {
    const isObject = typeof value === 'object' && value !== null && !Array.isArray(value);
    const res = (isObject ? resultsTestCommand : z.string().min(1, 'expected a command line or { run, results }')).safeParse(value);
    if (!res.success) for (const issue of res.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
  })
  .transform((value) => value as TestCommand);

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
      states: workItemStates,
      stateFields,
      types: workItemTypes,
      includeTypes,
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
          url: credentialFreeUrl,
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
          /**
           * M4: the URL ticket branches are pushed to, explicitly, by the orchestrator (never through the
           * clone's remote, whose push URL is blocked). Defaults to codeHost.clone.url.
           */
          pushUrl: credentialFreeUrl.optional(),
          /** Joins the words of `{slug}`: "-" (default) or "_". */
          slugSeparator: z.enum(['-', '_']).default('-'),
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
        })
        .refine((g) => !g.pushUrl || protectedRemoteRefusal(g.pushUrl, g.protectedRemotes) === null, {
          message: 'codeHost.git.pushUrl must not be one of codeHost.git.protectedRemotes',
          path: ['pushUrl'],
        }),
      pullRequest: pullRequest.prefault({}),
      merge: merge.prefault({}),
      trackingIssue: trackingIssue.optional(),
    }),
    mailbox: z.discriminatedUnion('adapter', [mailboxGraph, mailboxLocal]),
    // prefault: a missing section is parsed as {}, so the field defaults above are the only defaults.
    agent: agent.prefault({}),
    design: z.object({ adapter: z.literal('figma-mcp') }),
    app,
    stack: z.object({
      summary: z.string(),
      /** Plain strings are judged by their exit code; `{ run, results }` by new failures against the base commit (issue #2). */
      testCommands: z.array(testCommand),
      /**
       * Globs that mark a changed file as a test file in the ticket metrics (lines of code split
       * into prod and test). `**` any path, `*` any run within one segment, `?` one character; a
       * glob without "/" matches the file name in any directory; case-sensitive.
       */
      testPathPatterns: z.array(locGlob).default(() => [...DEFAULT_TEST_PATH_PATTERNS]),
      /** Globs of changed files left out of the ticket metrics' lines and file count (lock files by default). Same dialect. */
      locExcludePatterns: z.array(locGlob).default(() => [...DEFAULT_LOC_EXCLUDE_PATTERNS]),
    }),
    polling: z.object({ intervalSeconds: z.number().int().min(30).max(3600) }),
    schedule: z.object({
      runWindow: z.object({ days: z.array(day).min(1) }).and(timeRange),
      noNewPhaseAfter: hhmm,
      startupEmail: z.boolean(),
      startupGraceMinutes: z.number().int().min(0),
      /** Reserved (still accepted): the Claude login is checked at startup and every 24 h instead. */
      authCheckAt: hhmm,
      digestAt: hhmm,
      // Used only by the time-slot planner, retired for this profile: optional, still validated when present.
      workDays: z.array(day).min(1).optional(),
      workBlocks: z.array(timeRange).min(1).optional(),
      holidays: z.array(isoDate),
      slotGranularityMinutes: z.number().int().min(1).max(240).optional(),
    }),
    auth: z.object({ expiryWarnDays: z.number().int().min(0) }),
    /** Outbound liveness status for the owner. Omitted means disabled. */
    heartbeat: heartbeat.optional(),
    workflow: z.object({
      /** Gate 1 answer rounds (re-analyses) before the owner must APPROVE or REJECT. */
      maxAnswerRounds: z.number().int().min(1).max(10).default(3),
      /** Review rounds with findings (each followed by a fix) before the ticket is blocked behind RETRY. */
      maxReviewRounds: z.number().int().min(1),
      /** Failed smoke tests (each followed by fix and review) before the ticket is blocked (step smoke-limit). */
      maxFixCycles: z.number().int().min(1),
      /** M4: CHANGES replies at Gate 2 (each followed by a fix, review and smoke) before the ticket is blocked. */
      maxOwnerChanges: z.number().int().min(0),
      /** Reserved (still accepted, not yet read): retention of REASSIGNED tickets' worktrees. */
      worktreeRetentionDays: z.number().int().min(0),
      /** Findings at or above this severity make a review not clean. */
      reviewBlockingSeverity: z.enum(SEVERITIES).default('major'),
      /** Upper bound for each `stack.testCommands` entry run by the review phase, in minutes. */
      testTimeoutMinutes: z.number().int().min(1).max(240).default(20),
      /** Completed tickets whose metrics the analyze prompt gets to calibrate its estimate; 0 disables. */
      calibrationTickets: z.number().int().min(0).max(50).default(10),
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

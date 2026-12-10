import { describe, expect, it } from 'vitest';
import { buildAssignedWiql } from '../src/adapters/azure-devops/wiql.js';
import { ConfigError, parseConfig } from '../src/config/load.js';
import { AssignmentPoller } from '../src/core/poller.js';
import { fieldsFor, isIncludedType, stateFieldsFor, statesFor } from '../src/core/workItemTypes.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

const OWNER = 'owner@example.com';
const BUG = { new: 'Backlog', active: 'Approved', resolved: 'PRD' };

function withWorkItems(patch: Record<string, unknown>) {
  const raw = validRawConfig();
  Object.assign(raw.workItems, patch);
  return raw;
}

function problemsOf(raw: unknown): string {
  try {
    parseConfig(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems.join('\n');
  }
  throw new Error('expected parseConfig to throw');
}

describe('work item types and state roles: config', () => {
  it('types and includeTypes are optional: an existing config parses unchanged', () => {
    const cfg = parseConfig(validRawConfig()).workItems;
    expect(cfg.types).toEqual({});
    expect(cfg.includeTypes).toBeUndefined();
    expect(cfg.states).toEqual({ new: 'New', active: 'Active', resolved: 'Resolved' });
  });

  it('accepts per-type states, a type without states, several new states and an include list', () => {
    const cfg = parseConfig(
      withWorkItems({
        states: { new: ['New', 'To Do'], active: 'Active', resolved: 'Resolved' },
        types: { Bug: { states: BUG }, Task: {} },
        includeTypes: ['Bug', 'Task'],
      }),
    ).workItems;
    expect(cfg.types.Bug!.states).toEqual(BUG);
    expect(cfg.includeTypes).toEqual(['Bug', 'Task']);
  });

  it('refuses type names that differ only by case, in types and in includeTypes', () => {
    expect(problemsOf(withWorkItems({ types: { Bug: { states: BUG }, bug: { states: BUG } } }))).toMatch(/workItems\.types.*case-insensitive/);
    expect(problemsOf(withWorkItems({ includeTypes: ['Bug', 'BUG'] }))).toMatch(/workItems\.includeTypes.*case-insensitive/);
  });

  it('refuses long names, control characters, padded state names and too many entries', () => {
    const long = 'x'.repeat(129);
    expect(problemsOf(withWorkItems({ types: { [long]: { states: BUG } } }))).toMatch(/at most 128 characters/);
    expect(problemsOf(withWorkItems({ includeTypes: [long] }))).toMatch(/workItems\.includeTypes\.0.*at most 128/);
    expect(problemsOf(withWorkItems({ states: { new: 'New', active: long, resolved: 'Resolved' } }))).toMatch(/workItems\.states\.active.*at most 128/);
    expect(problemsOf(withWorkItems({ types: { 'B\u0007ug': { states: BUG } } }))).toMatch(/control characters/);
    expect(problemsOf(withWorkItems({ states: { new: ['New', 'To\nDo'], active: 'Active', resolved: 'Resolved' } }))).toMatch(/workItems\.states\.new\.1.*control characters/);
    expect(problemsOf(withWorkItems({ includeTypes: ['Bug\u007f'] }))).toMatch(/control characters/);
    expect(problemsOf(withWorkItems({ types: { Bug: { states: { ...BUG, resolved: 'PRD ' } } } }))).toMatch(/workItems\.types\.Bug\.states\.resolved.*start or end with a space/);
    expect(problemsOf(withWorkItems({ states: { new: ' New', active: 'Active', resolved: 'Resolved' } }))).toMatch(/workItems\.states\.new/);
    const many = Array.from({ length: 51 }, (_, i) => `T${i}`);
    expect(problemsOf(withWorkItems({ includeTypes: many }))).toMatch(/workItems\.includeTypes/);
    expect(problemsOf(withWorkItems({ states: { new: many, active: 'Active', resolved: 'Resolved' } }))).toMatch(/workItems\.states\.new/);
    expect(problemsOf(withWorkItems({ types: Object.fromEntries(many.map((t) => [t, {}])) }))).toMatch(/workItems\.types.*at most 50 types/);
    // 50 of each is accepted.
    const fifty = many.slice(0, 50);
    expect(() => parseConfig(withWorkItems({ includeTypes: fifty, types: Object.fromEntries(fifty.map((t) => [t, {}])) }))).not.toThrow();
  });

  it('refuses incomplete states, an empty new list, unknown keys, blank type names and an empty include list', () => {
    expect(problemsOf(withWorkItems({ types: { Bug: { states: { new: 'Backlog', active: 'Approved' } } } }))).toMatch(/workItems\.types\.Bug\.states\.resolved/);
    expect(problemsOf(withWorkItems({ states: { new: [], active: 'Active', resolved: 'Resolved' } }))).toMatch(/workItems\.states\.new/);
    expect(problemsOf(withWorkItems({ types: { Bug: { states: BUG, colour: 'red' } } }))).toMatch(/workItems\.types\.Bug/);
    expect(problemsOf(withWorkItems({ types: { ' Bug': { states: BUG } } }))).toMatch(/workItems\.types/);
    expect(problemsOf(withWorkItems({ includeTypes: [] }))).toMatch(/workItems\.includeTypes/);
  });
});

describe('state fields: config', () => {
  const DUE = 'Microsoft.VSTS.Scheduling.DueDate';

  it('optional: an existing config parses unchanged; a type and the default level both accept them', () => {
    const without = validRawConfig();
    delete (without.workItems as { stateFields?: unknown }).stateFields;
    expect(parseConfig(without).workItems.stateFields).toBeUndefined();
    const cfg = parseConfig(
      withWorkItems({ stateFields: { active: { 'Custom.Approved': '{approvalDate}' } }, types: { Bug: { states: BUG, stateFields: { resolved: { [DUE]: '{mergeDate}' } } } } }),
    ).workItems;
    expect(cfg.types.Bug!.stateFields).toEqual({ resolved: { [DUE]: '{mergeDate}' } });
    expect(cfg.stateFields).toEqual({ active: { 'Custom.Approved': '{approvalDate}' } });
  });

  it('refuses an unknown token, a literal value, and a token of another role', () => {
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { [DUE]: '{now}' } } }))).toMatch(/workItems\.stateFields\.resolved\.Microsoft\.VSTS\.Scheduling\.DueDate.*\{mergeDate\}/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { [DUE]: '2026-01-05' } } }))).toMatch(/literal values are not accepted/);
    expect(problemsOf(withWorkItems({ types: { Bug: { stateFields: { active: { [DUE]: '{mergeDate}' } } } } }))).toMatch(/workItems\.types\.Bug\.stateFields\.active.*\{approvalDate\}/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { [DUE]: '{approvalDate}' } } }))).toMatch(/\{mergeDate\}/);
  });

  it('refuses the new role, unknown keys, bad or case-duplicate field names, the state field itself and too many fields', () => {
    expect(problemsOf(withWorkItems({ stateFields: { new: { [DUE]: '{mergeDate}' } } }))).toMatch(/workItems\.stateFields/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { 'Due Date': '{mergeDate}' } } }))).toMatch(/field reference name/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { '/fields/x.y': '{mergeDate}' } } }))).toMatch(/field reference name/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { [DUE]: '{mergeDate}', [DUE.toLowerCase()]: '{mergeDate}' } } }))).toMatch(/case-insensitive/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { 'system.state': '{mergeDate}' } } }))).toMatch(/set by the role itself/);
    expect(problemsOf(withWorkItems({ stateFields: { resolved: { [`A.${'x'.repeat(127)}`]: '{mergeDate}' } } }))).toMatch(/at most 128/);
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`Custom.F${i}`, '{mergeDate}']));
    expect(problemsOf(withWorkItems({ stateFields: { resolved: many } }))).toMatch(/at most 20 fields/);
  });

  it('case-only duplicate types are still refused with state fields', () => {
    const f = { resolved: { [DUE]: '{mergeDate}' } };
    expect(problemsOf(withWorkItems({ types: { Bug: { stateFields: f }, BUG: { stateFields: f } } }))).toMatch(/workItems\.types.*case-insensitive/);
  });
});

describe('state fields: resolution', () => {
  const cfg = parseConfig(
    withWorkItems({
      stateFields: { resolved: { 'Custom.Closed': '{mergeDate}', 'Custom.Shared': '{mergeDate}' }, active: { 'Custom.Started': '{approvalDate}' } },
      types: { Bug: { states: BUG, stateFields: { resolved: { 'Microsoft.VSTS.Scheduling.DueDate': '{mergeDate}', 'custom.shared': '{mergeDate}' } } }, Task: {} },
    }),
  ).workItems;

  it('the fields of a type merge over the defaults, field by field (names and types case-insensitive); other types get the defaults', () => {
    expect(fieldsFor(cfg, 'bug', 'resolved', { '{mergeDate}': 'M' })).toEqual({ 'Custom.Closed': 'M', 'custom.shared': 'M', 'Microsoft.VSTS.Scheduling.DueDate': 'M' });
    expect(fieldsFor(cfg, 'Task', 'resolved', { '{mergeDate}': 'M' })).toEqual({ 'Custom.Closed': 'M', 'Custom.Shared': 'M' });
    expect(fieldsFor(cfg, 'Bug', 'active', { '{approvalDate}': 'A' })).toEqual({ 'Custom.Started': 'A' });
    expect(stateFieldsFor(cfg, 'Epic', 'resolved').map((f) => f.token)).toEqual(['{mergeDate}', '{mergeDate}']);
  });

  it('nothing configured: no fields; a token without a value throws', () => {
    expect(fieldsFor(parseConfig(validRawConfig()).workItems, 'Bug', 'resolved', {})).toEqual({});
    expect(() => fieldsFor(cfg, 'Bug', 'resolved', {})).toThrow(/No value for \{mergeDate\}/);
  });
});

describe('work item types and state roles: resolution', () => {
  const cfg = parseConfig(withWorkItems({ types: { Bug: { states: BUG }, Task: {} }, includeTypes: ['Bug', 'Task'] })).workItems;

  it('a type with its own states gets them (case-insensitive), any other type the defaults', () => {
    expect(statesFor(cfg, 'Bug')).toEqual({ new: ['Backlog'], active: 'Approved', resolved: 'PRD' });
    expect(statesFor(cfg, 'BUG').active).toBe('Approved');
    expect(statesFor(cfg, 'Task')).toEqual({ new: ['New'], active: 'Active', resolved: 'Resolved' });
    expect(statesFor(cfg, 'User Story').resolved).toBe('Resolved');
  });

  it('includeTypes limits the types (case-insensitive); unset includes every type', () => {
    expect(isIncludedType(cfg, 'bug')).toBe(true);
    expect(isIncludedType(cfg, 'Epic')).toBe(false);
    expect(isIncludedType({}, 'Epic')).toBe(true);
  });
});

describe('work item types and state roles: Azure DevOps WIQL', () => {
  const PREFIX = "SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = 'owner@example.com' AND [System.TeamProject] = 'Example Project' AND ";
  const SUFFIX = ' ORDER BY [System.Id] DESC';

  it('without types or includeTypes the query is unchanged', () => {
    const q = buildAssignedWiql(parseConfig(validRawConfig()).workItems, OWNER, 'Example Project');
    expect(q).toBe(`${PREFIX}[System.State] = 'New'${SUFFIX}`);
  });

  it('a type with its own states matches its own new state, every other type the default one', () => {
    const cfg = parseConfig(withWorkItems({ types: { Bug: { states: BUG }, Task: {} } })).workItems;
    expect(buildAssignedWiql(cfg, OWNER, 'Example Project')).toBe(
      `${PREFIX}(([System.State] = 'New' AND [System.WorkItemType] NOT IN ('Bug')) OR ([System.WorkItemType] = 'Bug' AND [System.State] = 'Backlog'))${SUFFIX}`,
    );
  });

  it('several new states become IN, and includeTypes is a top-level AND term after the owner and project filters', () => {
    const cfg = parseConfig(
      withWorkItems({ states: { new: ['New', 'To Do'], active: 'Active', resolved: 'Resolved' }, includeTypes: ['Bug', 'Task'] }),
    ).workItems;
    expect(buildAssignedWiql(cfg, OWNER, 'Example Project')).toBe(`${PREFIX}[System.WorkItemType] IN ('Bug', 'Task') AND [System.State] IN ('New', 'To Do')${SUFFIX}`);
  });

  it('a new list inside a type override, and two overridden types', () => {
    const cfg = parseConfig(
      withWorkItems({
        types: {
          Bug: { states: { new: ['Backlog', 'Triage'], active: 'Approved', resolved: 'PRD' } },
          Issue: { states: { new: 'Open', active: 'Doing', resolved: 'Done' } },
        },
      }),
    ).workItems;
    expect(buildAssignedWiql(cfg, OWNER, 'Example Project')).toBe(
      `${PREFIX}(([System.State] = 'New' AND [System.WorkItemType] NOT IN ('Bug', 'Issue'))` +
        ` OR ([System.WorkItemType] = 'Bug' AND [System.State] IN ('Backlog', 'Triage'))` +
        ` OR ([System.WorkItemType] = 'Issue' AND [System.State] = 'Open'))${SUFFIX}`,
    );
  });

  it('escapes type and state names', () => {
    const cfg = parseConfig(withWorkItems({ types: { "B' OR '1": { states: { ...BUG, new: "x' OR '" } } }, includeTypes: ["T' OR '"] })).workItems;
    const q = buildAssignedWiql(cfg, OWNER, 'Example Project');
    expect(q.startsWith(PREFIX)).toBe(true);
    expect(q).toContain("[System.WorkItemType] = 'T'' OR '''");
    expect(q).toContain("NOT IN ('B'' OR ''1')");
    expect(q).toContain("[System.WorkItemType] = 'B'' OR ''1' AND [System.State] = 'x'' OR '''");
  });
});

describe('work item types and state roles: ingestion re-check', () => {
  it('the poller ingests only included types, whatever the reader returns', async () => {
    const inbox = new Inbox(openDatabase(':memory:'));
    const poller = new AssignmentPoller({
      reader: { findNewAssignments: async () => [workItem(1, { type: 'Bug' }), workItem(2, { type: 'Epic' }), workItem(3, { type: 'task' })] },
      inbox,
      logger: silentLogger(),
      timezone: 'UTC',
      runWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '00:00', end: '23:59', holidays: [] },
      intervalSeconds: 300,
      includeTypes: ['Bug', 'Task'],
      now: () => new Date('2026-01-05T10:00:00Z'),
    });
    const result = await poller.pollOnce();
    expect(result.added).toEqual([1, 3]);
  });

  it('logs an item of a type not included once per process, not on every poll', async () => {
    const logger = silentLogger();
    const poller = new AssignmentPoller({
      reader: { findNewAssignments: async () => [workItem(2, { type: 'Epic' }), workItem(4, { type: 'Epic' })] },
      inbox: new Inbox(openDatabase(':memory:')),
      logger,
      timezone: 'UTC',
      runWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '00:00', end: '23:59', holidays: [] },
      intervalSeconds: 300,
      includeTypes: ['Bug'],
      now: () => new Date('2026-01-05T10:00:00Z'),
    });
    await poller.pollOnce();
    await poller.pollOnce();
    await poller.pollOnce();
    const warned = logger.lines.filter((l) => l.event === 'inbox.type-not-included').map((l) => (l.data as { workItemId: number }).workItemId);
    expect(warned).toEqual([2, 4]);
  });
});

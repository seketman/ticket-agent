import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Issue #2: the test ids a test command's result files report, so a run can
 * be compared with the same command on the base commit. Two formats: TRX
 * (`dotnet test --logger trx`) and JUnit XML. The parsing is a small,
 * dependency-free XML scan: start and end tags with their attributes, the
 * five predefined entities and numeric character references; comments,
 * CDATA, processing instructions and the DOCTYPE are skipped, and no entity
 * a DOCTYPE declares is ever expanded.
 */

export type ResultsFormat = 'trx' | 'junit';

export const RESULTS_FORMATS = ['trx', 'junit'] as const satisfies readonly ResultsFormat[];

/** The ids of the tests one run reported, by outcome. Skipped and not-executed tests are in neither set. */
export interface TestIds {
  failed: Set<string>;
  passed: Set<string>;
  /**
   * Null when every file's own summary (TRX `Counters`, JUnit `testsuite`
   * counts) agrees with the results listed in it; else the first mismatch.
   * A run that exited non-zero passes only with consistent results.
   */
  inconsistency: string | null;
}

/** Largest result file read; a bigger one makes the results unreadable (fallback to the exit code). */
export const MAX_RESULT_FILE_BYTES = 64 * 1024 * 1024;
/** Largest number of result files read from one run's results directory. */
export const MAX_RESULT_FILES = 200;
/** Longest tag read (its name and attributes); a longer one makes the file unreadable. */
export const MAX_TAG_CHARS = 64 * 1024;
/** Most test results read from one run, all files together. */
export const MAX_TEST_RESULTS = 200_000;
/** Longest test id kept; longer ones are cut. */
export const MAX_ID_CHARS = 300;

/** A summary total may differ from the results listed by this much (a runner that counts a row differently), never more. */
const totalTolerance = (n: number) => Math.max(5, Math.ceil(n * 0.02));

/** A test id as the agent keeps it: no control characters, at most MAX_ID_CHARS. */
export function cleanId(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim().slice(0, MAX_ID_CHARS);
}

export class ResultsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResultsError';
  }
}

interface Tag {
  kind: 'open' | 'close';
  name: string;
  attrs: Record<string, string>;
  /** `<x/>`: an open tag that closes at once. */
  selfClosing: boolean;
}

const NAMED_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Decodes the predefined entities and character references; an unknown entity is left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);/g, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref] ?? whole;
  });
}

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** A tag name with any namespace prefix dropped (`a:UnitTestResult` → `UnitTestResult`). */
const localName = (name: string) => name.slice(name.indexOf(':') + 1);

/** The start and end tags of an XML document, in order. Throws ResultsError when the markup is cut or malformed. */
export function* xmlTags(xml: string): Generator<Tag> {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) return;
    if (xml.startsWith('<!--', lt)) {
      i = skipPast(xml, lt, '-->');
    } else if (xml.startsWith('<![CDATA[', lt)) {
      i = skipPast(xml, lt, ']]>');
    } else if (xml.startsWith('<?', lt)) {
      i = skipPast(xml, lt, '?>');
    } else if (xml.startsWith('<!', lt)) {
      i = skipDeclaration(xml, lt);
    } else {
      const end = tagEnd(xml, lt);
      const body = xml.slice(lt + 1, end);
      i = end + 1;
      if (body.startsWith('/')) {
        yield { kind: 'close', name: localName(body.slice(1).trim()), attrs: {}, selfClosing: false };
        continue;
      }
      const selfClosing = body.endsWith('/');
      const inner = selfClosing ? body.slice(0, -1) : body;
      const nameMatch = /^[^\s/>]+/.exec(inner);
      if (!nameMatch) throw new ResultsError(`malformed tag at offset ${lt}`);
      const attrs: Record<string, string> = {};
      for (const m of inner.slice(nameMatch[0].length).matchAll(ATTR)) attrs[localName(m[1]!)] = decodeEntities(m[2] ?? m[3] ?? '');
      yield { kind: 'open', name: localName(nameMatch[0]), attrs, selfClosing };
    }
  }
}

function skipPast(xml: string, from: number, terminator: string): number {
  const at = xml.indexOf(terminator, from);
  if (at < 0) throw new ResultsError(`unterminated markup at offset ${from}`);
  return at + terminator.length;
}

/** `<!DOCTYPE ...>` and other declarations, with an internal subset in brackets. */
function skipDeclaration(xml: string, from: number): number {
  let depth = 0;
  for (let i = from + 2; i < xml.length; i++) {
    const c = xml[i];
    if (c === '[') depth++;
    else if (c === ']') depth--;
    else if (c === '>' && depth <= 0) return i + 1;
  }
  throw new ResultsError(`unterminated declaration at offset ${from}`);
}

/** The `>` that ends the tag starting at `from`, ignoring `>` inside quoted attribute values; a tag is at most MAX_TAG_CHARS long. */
function tagEnd(xml: string, from: number): number {
  let quote: string | null = null;
  for (let i = from + 1; i < xml.length; i++) {
    if (i - from > MAX_TAG_CHARS) throw new ResultsError(`a tag at offset ${from} is longer than ${MAX_TAG_CHARS} characters`);
    const c = xml[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    } else if (c === '<') {
      break;
    }
  }
  throw new ResultsError(`unterminated tag at offset ${from}`);
}

/** TRX outcomes that count as a failure. Passed counts as passed; NotExecuted, Inconclusive and the rest as neither. */
const TRX_FAILED = new Set(['failed', 'error', 'timeout', 'aborted', 'notrunnable', 'disconnected']);

/** Counts results as they are read; past MAX_TEST_RESULTS the file is refused. */
class ResultBudget {
  private n = 0;
  constructor(private readonly max: number) {}
  take(): void {
    if (++this.n > this.max) throw new ResultsError(`more than ${this.max} test results`);
  }
}

const counter = (v: string | undefined): number | null => (v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : null);

/**
 * A TRX file's results. The id is the result's `testName` (it carries a data
 * row's arguments), qualified with the definition's `className` when it is
 * not qualified already: MSTest writes the bare method name, xUnit and NUnit
 * the full name. The file's `ResultSummary/Counters` must agree with the
 * top-level results (MSTest's `InnerResults` rows are not counted there):
 * failed + error + timeout + aborted equal to the failing results, `total`
 * within a small tolerance of their number.
 */
export function parseTrx(xml: string, budget = new ResultBudget(MAX_TEST_RESULTS)): TestIds {
  const classes = new Map<string, string>();
  const results: Array<{ testId: string; testName: string; outcome: string }> = [];
  let unitTestId: string | null = null;
  let sawRoot = false;
  let depth = 0;
  let topLevel = 0;
  let topLevelFailed = 0;
  let counters: Record<string, string> | null = null;
  for (const tag of xmlTags(xml)) {
    if (tag.kind === 'close') {
      if (tag.name === 'UnitTest') unitTestId = null;
      else if (tag.name === 'UnitTestResult') depth = Math.max(0, depth - 1);
      continue;
    }
    if (tag.name === 'TestRun') sawRoot = true;
    else if (tag.name === 'UnitTest') unitTestId = tag.selfClosing ? null : (tag.attrs.id ?? null);
    else if (tag.name === 'TestMethod' && unitTestId) {
      // className may carry an assembly qualifier: "Ns.Class, Assembly, Version=...".
      const cls = (tag.attrs.className ?? '').split(',')[0]!.trim();
      if (cls) classes.set(unitTestId, cls);
    } else if (tag.name === 'Counters') {
      counters = tag.attrs;
    } else if (tag.name === 'UnitTestResult') {
      budget.take();
      const outcome = (tag.attrs.outcome ?? '').toLowerCase();
      if (depth === 0) {
        topLevel++;
        if (TRX_FAILED.has(outcome)) topLevelFailed++;
      }
      if (!tag.selfClosing) depth++;
      results.push({ testId: tag.attrs.testId ?? '', testName: tag.attrs.testName ?? '', outcome });
    }
  }
  if (!sawRoot) throw new ResultsError('not a TRX file (no TestRun element)');
  const ids: TestIds = { failed: new Set(), passed: new Set(), inconsistency: null };
  for (const r of results) {
    const name = cleanId(r.testName);
    if (!name) continue;
    const cls = classes.get(r.testId);
    const head = name.split('(')[0]!;
    const id = cleanId(cls && !head.includes('.') ? `${cls}.${name}` : name);
    if (TRX_FAILED.has(r.outcome)) ids.failed.add(id);
    else if (r.outcome === 'passed') ids.passed.add(id);
  }
  if (!counters) {
    ids.inconsistency = 'the TRX file has no Counters summary';
  } else {
    const total = counter(counters.total);
    const failing = ['failed', 'error', 'timeout', 'aborted', 'notRunnable', 'disconnected'].map((k) => counter(counters![k]) ?? 0).reduce((a, b) => a + b, 0);
    if (total === null || counter(counters.failed) === null) ids.inconsistency = 'the TRX Counters lack total or failed';
    else if (failing !== topLevelFailed) ids.inconsistency = `the TRX Counters report ${failing} failing test(s), the file lists ${topLevelFailed}`;
    else if (Math.abs(total - topLevel) > totalTolerance(total)) ids.inconsistency = `the TRX Counters report ${total} test(s), the file lists ${topLevel}`;
  }
  return finish(ids);
}

/**
 * A JUnit file's results: a `testcase` with a `failure` or `error` child
 * failed, one with `skipped` is neither. Each `testsuite`'s `failures` +
 * `errors` must equal the failing test cases under it, and its `tests`
 * be within a small tolerance of their number.
 */
export function parseJunit(xml: string, budget = new ResultBudget(MAX_TEST_RESULTS)): TestIds {
  const ids: TestIds = { failed: new Set(), passed: new Set(), inconsistency: null };
  const suites: Array<{ attrs: Record<string, string>; cases: number; failing: number }> = [];
  let current: { id: string; failed: boolean; skipped: boolean } | null = null;
  let sawRoot = false;
  let suiteNo = 0;
  const check = (suite: { attrs: Record<string, string>; cases: number; failing: number }) => {
    if (ids.inconsistency) return;
    const tests = counter(suite.attrs.tests);
    const failures = counter(suite.attrs.failures);
    const errors = counter(suite.attrs.errors) ?? 0;
    // The suite is named by position, never by its name: the detail reaches the prompts unfenced.
    const name = ` #${++suiteNo}`;
    if (tests === null || failures === null) ids.inconsistency = `the testsuite${name} has no tests or failures count`;
    else if (failures + errors !== suite.failing) ids.inconsistency = `the testsuite${name} reports ${failures + errors} failing test(s), it lists ${suite.failing}`;
    else if (Math.abs(tests - suite.cases) > totalTolerance(tests)) ids.inconsistency = `the testsuite${name} reports ${tests} test(s), it lists ${suite.cases}`;
  };
  const settle = () => {
    if (!current) return;
    if (current.failed) ids.failed.add(current.id);
    else if (!current.skipped) ids.passed.add(current.id);
    for (const s of suites) {
      s.cases++;
      if (current.failed) s.failing++;
    }
    current = null;
  };
  for (const tag of xmlTags(xml)) {
    if (tag.kind === 'close') {
      if (tag.name === 'testcase') settle();
      else if (tag.name === 'testsuite') {
        settle();
        const suite = suites.pop();
        if (suite) check(suite);
      }
      continue;
    }
    if (tag.name === 'testsuites') sawRoot = true;
    else if (tag.name === 'testsuite') {
      sawRoot = true;
      settle();
      const suite = { attrs: tag.attrs, cases: 0, failing: 0 };
      if (tag.selfClosing) check(suite);
      else suites.push(suite);
    } else if (tag.name === 'testcase') {
      settle();
      budget.take();
      const cls = cleanId(tag.attrs.classname ?? tag.attrs.class ?? '');
      const name = cleanId(tag.attrs.name ?? '');
      current = { id: cleanId(cls && name ? `${cls}.${name}` : cls || name), failed: false, skipped: false };
      if (tag.selfClosing) settle();
    } else if (current && (tag.name === 'failure' || tag.name === 'error')) current.failed = true;
    else if (current && tag.name === 'skipped') current.skipped = true;
  }
  settle();
  if (!sawRoot) throw new ResultsError('not a JUnit file (no testsuites or testsuite element)');
  if (suites.length) throw new ResultsError('a testsuite element is not closed');
  return finish(ids);
}

/** A test reported both ways (a retried or data-driven test with one failing row) counts as failed. */
function finish(ids: TestIds): TestIds {
  for (const id of ids.failed) ids.passed.delete(id);
  ids.failed.delete('');
  ids.passed.delete('');
  return ids;
}

const EXTENSIONS: Record<ResultsFormat, string> = { trx: '.trx', junit: '.xml' };

/**
 * Reads every result file of `format` (`*.trx` or `*.xml`) under `dir`,
 * recursively, and merges them. Throws ResultsError when there is none, one
 * is too large or does not parse: the caller then falls back to the exit code.
 */
export function readResults(dir: string, format: ResultsFormat): TestIds {
  const files: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 8) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(EXTENSIONS[format])) files.push(full);
    }
  };
  try {
    walk(dir, 0);
  } catch (err) {
    throw new ResultsError(`could not list the results directory: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!files.length) throw new ResultsError(`no ${EXTENSIONS[format]} result file was written`);
  if (files.length > MAX_RESULT_FILES) throw new ResultsError(`${files.length} result files (at most ${MAX_RESULT_FILES} are read)`);
  files.sort();
  // Files are named by position, never by name: test code picks the names, and these messages reach the prompts unfenced.
  const fileLabel = (file: string) => `result file #${files.indexOf(file) + 1}`;
  const merged: TestIds = { failed: new Set(), passed: new Set(), inconsistency: null };
  const budget = new ResultBudget(MAX_TEST_RESULTS);
  for (const file of files) {
    const size = statSync(file).size;
    if (size > MAX_RESULT_FILE_BYTES) throw new ResultsError(`${fileLabel(file)} is ${size} bytes (at most ${MAX_RESULT_FILE_BYTES})`);
    const text = readFileSync(file, 'utf8').replace(/^﻿/, '');
    let ids: TestIds;
    try {
      ids = format === 'trx' ? parseTrx(text, budget) : parseJunit(text, budget);
    } catch (err) {
      throw new ResultsError(`${fileLabel(file)}: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const id of ids.failed) merged.failed.add(id);
    for (const id of ids.passed) merged.passed.add(id);
    if (ids.inconsistency && !merged.inconsistency) merged.inconsistency = `${fileLabel(file)}: ${ids.inconsistency}`;
  }
  return finish(merged);
}

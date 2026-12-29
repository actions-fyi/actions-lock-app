import { LOCKFILE_PATH, type Finding, type LockResult } from '@actions-fyi/actions-lock';
import { createTwoFilesPatch } from 'diff';
import type { FixCommit } from './fix.ts';
import { codeBlock, escapeMarkdown } from './markdown.ts';
import type { OtherChecks } from './other-checks.ts';

export interface Annotation {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: 'notice' | 'warning' | 'failure';
  readonly message: string;
}

/** How a check run ends. */
export interface CheckResult {
  readonly conclusion: 'success' | 'neutral' | 'failure' | 'cancelled';
  readonly title: string;
  readonly summary: string;
  readonly text?: string;
  readonly annotations?: readonly Annotation[];
}

/** Text of the checked commit by path. Undefined for a file that isn't there. */
export type Texts = ReadonlyMap<string, string | undefined>;

/** GitHub takes 65,535 characters in each field, and 50 annotations at a time. */
const MAX_FIELD_LENGTH = 64_000;
const MAX_REASON_LENGTH = 300;
const MAX_ANNOTATIONS = 50;
const MAX_ANNOTATION_LENGTH = 4000;
/** Beyond this many changed lines a diff costs too much time. */
const MAX_EDIT_LENGTH = 5000;

const LEVELS = { error: 'failure', warning: 'warning', info: 'notice', ok: 'notice' } as const;
const SEVERITIES = ['error', 'warning', 'info'] as const;
const LABELS = { error: 'Error', warning: 'Warning', info: 'Note' } as const;

const HOW_TO_FIX = 'Run `gh actions-lock` and commit what it changes';

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The first line whose `uses:` names the action, else the first line. */
function lineOf(text: string | undefined, dependency: string | undefined): number {
  if (!text || !dependency) {
    return 1;
  }
  const name = dependency.toLowerCase();
  const index = text
    .split('\n')
    .findIndex((line) => line.includes('uses') && line.toLowerCase().includes(name));
  return Math.max(index, 0) + 1;
}

function annotate(finding: Finding, texts: Texts): Annotation {
  const { workflow, dependency, severity, detail, remediation } = finding;
  const line = lineOf(workflow && texts.get(workflow), dependency);
  return {
    path: workflow ?? LOCKFILE_PATH,
    start_line: line,
    end_line: line,
    annotation_level: LEVELS[severity],
    message: [detail, remediation].filter(Boolean).join('\n\n').slice(0, MAX_ANNOTATION_LENGTH),
  };
}

function describe({ severity, workflow, detail, remediation }: Finding): string {
  const label = severity === 'ok' ? LABELS.info : LABELS[severity];
  const place = workflow ? ` in ${escapeMarkdown(workflow)}` : '';
  const advice = remediation ? `<br>${escapeMarkdown(remediation)}` : '';
  return `- **${label}**${place}: ${escapeMarkdown(detail)}${advice}`;
}

/** Joins lines up to the length GitHub takes, and says how many are left out. */
function joinLines(lines: readonly string[]): string {
  let length = 0;
  const fitting = lines.findIndex((line) => (length += line.length + 1) > MAX_FIELD_LENGTH);
  return fitting < 0
    ? lines.join('\n')
    : [...lines.slice(0, fitting), `\n${lines.length - fitting} more are not shown.`].join('\n');
}

/** A patch that `git apply` takes. Undefined when it is too long to show. */
function patchOf(changes: LockResult['changes'], texts: Texts): string | undefined {
  const patches = [...changes].map(([path, after]) => {
    const before = texts.get(path);
    return createTwoFilesPatch(
      before === undefined ? '/dev/null' : `a/${path}`,
      after === undefined ? '/dev/null' : `b/${path}`,
      before ?? '',
      after ?? '',
      undefined,
      undefined,
      { maxEditLength: MAX_EDIT_LENGTH },
    )?.replace(/^=+\n/, '');
  });
  const patch = patches.join('');
  return patches.includes(undefined) || patch.length > MAX_FIELD_LENGTH ? undefined : patch;
}

export function success(title: string, summary: string): CheckResult {
  return { conclusion: 'success', title, summary };
}

export function neutral(title: string, summary: string): CheckResult {
  return { conclusion: 'neutral', title, summary };
}

/** What a check shows before it starts. */
export function waiting(): Pick<CheckResult, 'title' | 'summary'> {
  return {
    title: 'Waiting to start',
    summary:
      'Many checks of this organization or user account started at once. This one starts by itself in a few minutes.',
  };
}

/** The end of a check that nobody needs any more. It doesn't pass, because nothing was checked. */
export function cancelled(summary: string): CheckResult {
  return { conclusion: 'cancelled', title: 'No longer needed', summary };
}

/** The end of a check whose commit the app corrected. The fix gets a check of its own. */
export function fixed({ sha, html_url: url }: FixCommit): CheckResult {
  const commit = url ? `[${sha.slice(0, 7)}](${url})` : sha.slice(0, 7);
  return neutral(
    'The lockfile was updated',
    `The app committed the corrected lockfile as ${commit}, which has its own check.`,
  );
}

/** The failure of a repository that must have a lockfile but has none, with the one it needs. */
export function missing(report: CheckResult): CheckResult {
  const reason =
    'This repository has to have a lockfile, but there is none yet. The repository’s or the organization’s config requires it.';
  return {
    ...report,
    conclusion: 'failure',
    title: 'The required lockfile is missing',
    summary: `${reason}\n\n${report.summary}`,
  };
}

/** Adds the custom properties in filters that may be misspelled. */
export function doubting(result: CheckResult, names: readonly string[]): CheckResult {
  const list = names.map(escapeMarkdown).join(', ');
  const note = `**Warning:** this repository has no value for these custom properties, which the filters use: ${list}. Check that the names are right. A property that doesn’t exist matches no repository.`;
  return {
    ...result,
    ...(result.conclusion === 'success' && { title: `${result.title}, but check the filters` }),
    summary: `${note}\n\n${result.summary}`.slice(0, MAX_FIELD_LENGTH),
  };
}

/** Adds why the app left a correction to people. */
export function uncommitted(result: CheckResult, reason: string): CheckResult {
  const sentence = `The app didn’t commit this itself, because ${escapeMarkdown(reason.slice(0, MAX_REASON_LENGTH))}.`;
  return { ...result, summary: `${sentence}\n\n${result.summary}` };
}

function describeSubject({
  pullNumber,
  queuedFor,
}: Extract<OtherChecks, { kind: 'failed' }>['subject']): string {
  if (queuedFor !== undefined) {
    return `the merge queue of ${escapeMarkdown(queuedFor)}`;
  }
  return pullNumber === undefined
    ? 'the push to the default branch'
    : `pull request #${pullNumber}`;
}

const HELD_TEXTS = {
  failed: {
    title: 'Another check of this commit failed',
    reason: '',
    advice:
      'This result follows that check once it passes. If its pull request is closed instead, press Re-run here.',
  },
  unfinished: {
    title: 'Waiting for another check of this commit',
    reason: 'another check of the same commit is still running',
    advice: 'This result follows once the other check has ended. If it stays, press Re-run.',
  },
  unknown: {
    title: 'This commit has too many checks',
    reason: 'the commit has more checks than the app reads',
    advice: 'The app can’t tell whether all of them passed. Push a new commit to start again.',
  },
} as const;

/**
 * The end of a check that passed while another check of the same commit did
 * not. GitHub shows one result per commit, which must not be better than the
 * worst of them.
 */
export function held(
  result: CheckResult,
  others: Exclude<OtherChecks, { kind: 'clear' }>,
): CheckResult {
  const { title, advice, reason } = HELD_TEXTS[others.kind];
  const cause =
    others.kind === 'failed'
      ? `the check for ${describeSubject(others.subject)} failed on the same commit`
      : reason;
  const summary = [
    `This check passed, but ${cause}, and GitHub shows one result per commit. ${advice}`,
    `**Result of this check:** ${result.title}`,
    result.summary,
  ].join('\n\n');
  return { ...result, conclusion: 'failure', title, summary: summary.slice(0, MAX_FIELD_LENGTH) };
}

/** A failure with a reason that may hold text from the repository. */
export function failure(title: string, reason: string): CheckResult {
  return {
    conclusion: 'failure',
    title,
    summary: escapeMarkdown(reason).slice(0, MAX_FIELD_LENGTH),
  };
}

/**
 * Turns what the library found into the result people see.
 *
 * @param older Problems that the checked change didn't cause. Undefined when the
 * whole repository was checked.
 */
export function reportOf(
  { valid, findings, changes }: LockResult,
  texts: Texts,
  older?: readonly Finding[],
): CheckResult {
  const olderLines = older?.length
    ? [
        '',
        'These problems are older than this pull request and don’t fail it:\n',
        ...older.map(describe),
      ]
    : [];
  const shown = SEVERITIES.flatMap((severity) =>
    findings.filter((finding) => finding.severity === severity),
  );
  const details = shown.map(describe);
  const annotations = shown.slice(0, MAX_ANNOTATIONS).map((finding) => annotate(finding, texts));
  if (!valid) {
    const errors = findings.filter(({ severity }) => severity === 'error');
    return {
      conclusion: 'failure',
      title: `${plural(errors.length, 'problem')} to look at`,
      summary: joinLines([
        'The lockfile can’t be updated until these are solved.\n',
        ...details,
        ...olderLines,
      ]),
      annotations,
    };
  }
  if (!changes.size) {
    const warnings = findings.filter(({ severity }) => severity === 'warning');
    return {
      conclusion: 'success',
      title: `${older?.length ? 'No new problems, but older ones' : 'The lockfile is correct'}${
        warnings.length ? `, with ${plural(warnings.length, 'warning')}` : ''
      }`,
      summary: joinLines([
        older
          ? 'Every action that changes here is locked to a commit that GitHub confirms.\n'
          : 'Every action is locked to a commit that GitHub confirms.\n',
        ...details,
        ...olderLines,
      ]),
      annotations,
    };
  }
  const patch = patchOf(changes, texts);
  const files = [...changes.keys()].map((path) => `- ${escapeMarkdown(path)}`);
  const advice = patch === undefined ? '' : ', or apply the diff below';
  return {
    conclusion: 'failure',
    title: 'The lockfile needs an update',
    summary: joinLines([
      `${HOW_TO_FIX}${advice}. These files change:\n`,
      ...files,
      '',
      ...details,
      ...olderLines,
    ]),
    ...(patch !== undefined && { text: codeBlock('diff', patch) }),
    annotations,
  };
}

import type { Finding, LockResult } from '@actions-fyi/actions-lock';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig, toConfig } from '../src/config.ts';
import { codeBlock, escapeMarkdown } from '../src/markdown.ts';
import { reportOf } from '../src/report.ts';

const CONFIG = '.github/actions-lock.yml';
const WORKFLOW = '.github/workflows/ci.yml';

function finding(fields: Partial<Finding> = {}): Finding {
  return { category: 'ref-missing', severity: 'error', detail: 'gone', ...fields };
}

function result(fields: Partial<LockResult>): LockResult {
  return { valid: true, findings: [], changes: new Map(), ...fields };
}

describe('a report', () => {
  it('points at the line that uses the action', () => {
    const text = 'steps:\n  # actions/checkout@v9\n  - uses: Actions/Checkout@v9\n';
    const findings = [finding({ workflow: WORKFLOW, dependency: 'actions/checkout@v9' })];
    const report = reportOf(result({ valid: false, findings }), new Map([[WORKFLOW, text]]));
    expect(report.annotations).toMatchObject([{ path: WORKFLOW, start_line: 3, end_line: 3 }]);
  });

  it('stays within what GitHub accepts', () => {
    const findings = Array.from({ length: 2000 }, () => finding({ detail: '@'.repeat(100) }));
    const report = reportOf(result({ valid: false, findings }), new Map());
    expect(report.annotations).toHaveLength(50);
    expect(report.summary.length).toBeLessThan(65_536);
    expect(report.summary).toMatch(/\d+ more are not shown\.$/);
  });

  it('leaves out a diff that is too long', () => {
    const changes = new Map([[WORKFLOW, 'line\n'.repeat(20_000)]]);
    const report = reportOf(result({ changes }), new Map());
    expect(report.text).toBeUndefined();
    expect(report.summary).not.toContain('diff');
  });

  it('shows text from a repository literally', () => {
    expect(escapeMarkdown('<b>[x](y)\n`v4`')).toBe(
      '&#60;b&#62;&#91;x&#93;&#40;y&#41; &#96;v4&#96;',
    );
    expect(codeBlock('diff', '+ ````\n')).toBe('`````diff\n+ ````\n`````');
  });
});

describe('the config', () => {
  it('has a default for every setting', () => {
    const lock = {
      onboard: true,
      narrow: true,
      migrateLocalActions: false,
      ignoreLocalActions: false,
    };
    expect(toConfig(parseConfig(undefined, CONFIG))).toEqual({
      mode: 'fix',
      required: false,
      lock,
    });
    expect(toConfig(parseConfig('# nothing yet\n', CONFIG))).toEqual({
      mode: 'fix',
      required: false,
      lock,
    });
  });

  it('changes what it names', () => {
    expect(
      toConfig(parseConfig('mode: report\nnarrow: false\nlocal-actions: warn', CONFIG)),
    ).toMatchObject({
      mode: 'report',
      lock: { narrow: false, ignoreLocalActions: true },
    });
  });

  it.each([
    'mode: fixx',
    'narrow: "yes"',
    'relock: true',
    '- mode',
    'mode: [',
    'mode: off\nmode: fix',
  ])('refuses %j', (text) => {
    expect(() => parseConfig(text, CONFIG)).toThrow(ConfigError);
  });
});

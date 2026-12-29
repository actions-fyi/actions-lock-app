import {
  assertKeys,
  ConfigError,
  isMapping,
  parseMapping,
  readSettings,
  type Settings,
} from './config.ts';
import { matches, parseFilter, type Filter, type Subject } from './filter.ts';

/** The repository where an organization keeps what applies to all of its repositories. */
export const ORG_REPOSITORY = '.github';

interface Rule {
  /** Which repositories the rule applies to. All of them when empty. */
  readonly filter: Filter;
  readonly settings: Settings;
}

export type OrgConfig = readonly Rule[];

/** Every check of the organization goes through all of them. */
const MAX_RULES = 100;

/** The organization's counterpart of a config file, such as `.github/actions-lock-org.yml`. */
export function orgPathOf(configPath: string): string {
  return configPath.replace(/\.yml$/, '-org.yml');
}

/**
 * Reads the organization's config file. Without one, there are no rules.
 *
 * @param owner The name of the organization.
 * @throws {ConfigError} for a mistake, also in a rule that applies nowhere.
 */
export function parseOrgConfig(text: string | undefined, path: string, owner: string): OrgConfig {
  const content = parseMapping(text, path);
  assertKeys(content, ['rules'], path);
  const { rules = [] } = content;
  if (!Array.isArray(rules)) {
    throw new ConfigError(`${path}: rules must be a list`);
  }
  if (rules.length > MAX_RULES) {
    throw new ConfigError(`${path} must not have more than ${MAX_RULES} rules`);
  }
  return rules.map((rule: unknown, index) => {
    const place = `${path}: rule ${index + 1}`;
    if (!isMapping(rule)) {
      throw new ConfigError(`${place} must be a mapping with settings`);
    }
    assertKeys(rule, ['match', 'settings'], place);
    const { match = '', settings } = rule;
    if (typeof match !== 'string') {
      throw new ConfigError(`${place}, match must be a filter such as visibility:private`);
    }
    if (!isMapping(settings) || !Object.keys(settings).length) {
      throw new ConfigError(`${place} must have settings`);
    }
    return {
      filter: 'match' in rule ? parseFilter(match, owner, `${place}, match`) : [],
      settings: readSettings(settings, `${place}, settings`),
    };
  });
}

/** What the rules set for a repository. Later rules win, one setting at a time. */
export function settingsFor(rules: OrgConfig, repository: Subject): Settings {
  return Object.assign(
    {},
    ...rules.filter(({ filter }) => matches(filter, repository)).map(({ settings }) => settings),
  ) as Settings;
}

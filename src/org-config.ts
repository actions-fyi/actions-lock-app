import {
  assertKeys,
  ConfigError,
  isMapping,
  parseMapping,
  readSettings,
  type Settings,
} from './config.ts';

/** The repository where an organization keeps what applies to all of its repositories. */
export const ORG_REPOSITORY = '.github';

/** The values of a repository's custom properties by name. */
export type Properties = ReadonlyMap<string, string | readonly string[] | null>;

/** What the filters compare. A part that no filter asks for may be absent. */
export interface Subject {
  readonly name: string;
  readonly visibility?: string;
  readonly properties?: Properties;
}

/** Which repositories a rule applies to. Every condition has to match. */
interface Filter {
  /** Any when empty. */
  readonly visibilities: readonly string[];
  /** The values that each property may have. */
  readonly properties: ReadonlyMap<string, readonly string[]>;
  readonly included: readonly string[];
  readonly excluded: readonly string[];
}

interface Rule {
  readonly filter: Filter;
  readonly settings: Settings;
}

export type OrgConfig = readonly Rule[];

/** Every check of the organization goes through all of them. */
const MAX_RULES = 100;
const VISIBILITIES: readonly string[] = ['public', 'private', 'internal'];
/** Matches "sandbox-*", "*"; rejects "octo/demo", "sandbox-[ab]". */
const REPOSITORY_PATTERN = /^[\w.*-]+$/;
/** The names GitHub allows. Matches "team", "cost-center"; rejects "my team". */
const PROPERTY_NAME = /^[\w$#-]{1,75}$/;

/** The organization's counterpart of a config file, such as `.github/actions-lock-org.yml`. */
export function orgPathOf(configPath: string): string {
  return configPath.replace(/\.yml$/, '-org.yml');
}

/** A list, or a single value in place of one. */
function readList(value: unknown, place: string): readonly string[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [value];
  if (!items.length) {
    throw new ConfigError(`${place} must not be an empty list`);
  }
  return items.map((item) => {
    if (typeof item !== 'string' && typeof item !== 'boolean' && typeof item !== 'number') {
      throw new ConfigError(`${place} must be a value or a list of values`);
    }
    // GitHub gives every value as text, also true and false.
    return String(item);
  });
}

function readFilter(match: unknown, place: string): Filter {
  if (!isMapping(match) || !Object.keys(match).length) {
    throw new ConfigError(`${place} must have visibility, properties or repositories`);
  }
  assertKeys(match, ['visibility', 'properties', 'repositories'], place);
  const { visibility, properties = {}, repositories } = match;
  const visibilities = 'visibility' in match ? readList(visibility, `${place}.visibility`) : [];
  if (!visibilities.every((value) => VISIBILITIES.includes(value))) {
    throw new ConfigError(`${place}.visibility must be ${VISIBILITIES.join(' or ')}`);
  }
  if (!isMapping(properties) || ('properties' in match && !Object.keys(properties).length)) {
    throw new ConfigError(`${place}.properties must be a mapping of names to values`);
  }
  const values = Object.entries(properties).map(([name, value]) => {
    if (!PROPERTY_NAME.test(name)) {
      throw new ConfigError(`${place}.properties: ${name} can’t be the name of a custom property`);
    }
    return [name, readList(value, `${place}.properties.${name}`)] as const;
  });
  const patterns = 'repositories' in match ? readList(repositories, `${place}.repositories`) : [];
  const included = patterns.filter((pattern) => !pattern.startsWith('!'));
  const excluded = patterns.flatMap((pattern) =>
    pattern.startsWith('!') ? [pattern.slice(1)] : [],
  );
  const wrong = [...included, ...excluded].find((pattern) => !REPOSITORY_PATTERN.test(pattern));
  if (wrong !== undefined) {
    throw new ConfigError(
      `${place}.repositories: ${wrong || '!'} must be a name without the owner, where * stands for any text`,
    );
  }
  return { visibilities, properties: new Map(values), included, excluded };
}

/**
 * Reads the organization's config file. Without one, there are no rules.
 *
 * @throws {ConfigError} for a mistake, also in a rule that applies nowhere.
 */
export function parseOrgConfig(text: string | undefined, path: string): OrgConfig {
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
    const { settings } = rule;
    if (!isMapping(settings) || !Object.keys(settings).length) {
      throw new ConfigError(`${place} must have settings`);
    }
    return {
      filter:
        'match' in rule
          ? readFilter(rule['match'], `${place}, match`)
          : { visibilities: [], properties: new Map(), included: [], excluded: [] },
      settings: readSettings(settings, `${place}, settings`),
    };
  });
}

/** Whether the name fits the pattern. Takes no longer for patterns with many stars. */
function fits(name: string, pattern: string): boolean {
  const [start = '', ...others] = pattern.toLowerCase().split('*');
  const text = name.toLowerCase();
  const end = others.pop();
  if (end === undefined) {
    return text === start;
  }
  if (!text.startsWith(start)) {
    return false;
  }
  let position = start.length;
  for (const part of others) {
    const found = text.indexOf(part, position);
    if (found < 0) {
      return false;
    }
    position = found + part.length;
  }
  return text.length - end.length >= position && text.endsWith(end);
}

function matches(
  { visibilities, properties, included, excluded }: Filter,
  { name: repository, visibility = '', properties: actual }: Subject,
): boolean {
  return (
    (!visibilities.length || visibilities.includes(visibility)) &&
    (!included.length || included.some((pattern) => fits(repository, pattern))) &&
    !excluded.some((pattern) => fits(repository, pattern)) &&
    [...properties].every(([name, allowed]) =>
      // A property that allows several values matches with any of them.
      [actual?.get(name) ?? []].flat().some((value) => allowed.includes(value)),
    )
  );
}

/** The custom properties that the filters ask for. */
export function propertyNamesIn(rules: OrgConfig): readonly string[] {
  return [...new Set(rules.flatMap(({ filter }) => [...filter.properties.keys()]))];
}

/** Whether a filter asks for the visibility. */
export function asksForVisibility(rules: OrgConfig): boolean {
  return rules.some(({ filter }) => filter.visibilities.length > 0);
}

/** What the rules set for a repository. Later rules win, one setting at a time. */
export function settingsFor(rules: OrgConfig, repository: Subject): Settings {
  return Object.assign(
    {},
    ...rules.filter(({ filter }) => matches(filter, repository)).map(({ settings }) => settings),
  ) as Settings;
}

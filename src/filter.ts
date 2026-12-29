import { ConfigError } from './config.ts';

/** What GitHub says about a repository, as far as a filter can compare it. */
export interface Details {
  readonly visibility: string;
  readonly fork: boolean;
  /** Null when GitHub recognizes none. */
  readonly language: string | null;
}

/** The values of a repository's custom properties by name. */
export type Properties = ReadonlyMap<string, string | readonly string[] | null>;

/** The repository that a filter is applied to. What no filter asks for may be absent. */
export interface Subject {
  /** With its owner, such as `octo/demo`. */
  readonly name: string;
  readonly details?: Details;
  readonly properties?: Properties;
}

/** One part of a filter, such as `-language:java,go`. */
interface Term {
  readonly qualifier: string;
  /** In lower case. One of them has to match. */
  readonly values: readonly string[];
  readonly isNegated: boolean;
}

/** The terms of a filter, which all have to match. */
export type Filter = readonly Term[];

const PROPERTY_PREFIX = 'props.';
/** What the qualifiers compare, with the values that exist where these are fixed. */
const DETAILS: Readonly<Record<keyof Details, readonly string[] | undefined>> = {
  visibility: ['public', 'private', 'internal'],
  fork: ['true', 'false'],
  language: undefined,
};

/**
 * One term, up to the next space.
 * Matches "visibility:private", "-props.team:core,\"new infra\""; rejects "OR", "(fork:true", "fork:".
 */
const TERM = /(-?)([\w.$#-]+):((?:"[^"]+"|[^\s",()]+)(?:,(?:"[^"]+"|[^\s",()]+))*)(?=\s|$)/y;
const VALUE = /"([^"]+)"|[^",]+/g;
/** The names GitHub allows. Matches "team", "cost-center"; rejects "", "my.team". */
const PROPERTY_NAME = /^[\w$#-]{1,75}$/;
/** Matches "octo/demo", "octo/sandbox-*"; rejects "demo", "octo/[ab]". */
const REPOSITORY = /^[\w-]+\/[\w.*-]+$/;

function isDetail(qualifier: string): qualifier is keyof Details {
  return Object.hasOwn(DETAILS, qualifier);
}

function checkTerm({ qualifier, values }: Term, owner: string): string | undefined {
  if (qualifier === 'repo') {
    const wrong = values.find((value) => !REPOSITORY.test(value));
    if (wrong !== undefined) {
      return `${wrong} must be a repository with its owner, such as ${owner}/example`;
    }
    const other = values.find((value) => !value.startsWith(`${owner.toLowerCase()}/`));
    return other && `${other} doesn’t belong to ${owner}`;
  }
  if (qualifier.startsWith(PROPERTY_PREFIX)) {
    const name = qualifier.slice(PROPERTY_PREFIX.length);
    return PROPERTY_NAME.test(name) ? undefined : `${qualifier} can’t be a custom property`;
  }
  if (!isDetail(qualifier)) {
    return `there is no qualifier ${qualifier}. These can be used: ${Object.keys(DETAILS).join(', ')}, repo and ${PROPERTY_PREFIX}NAME`;
  }
  const allowed = DETAILS[qualifier];
  return !allowed || values.every((value) => allowed.includes(value))
    ? undefined
    : `${qualifier} must be ${allowed.join(' or ')}`;
}

/**
 * Reads a filter in the syntax that GitHub has for the repositories of a
 * ruleset, as far as the app can apply it. Anything else is a mistake, so that
 * no rule silently matches too much or nothing.
 *
 * @param owner Who the repositories belong to.
 * @param place Where the filter is, for the messages.
 * @throws {ConfigError} for anything that can't be applied exactly.
 */
export function parseFilter(text: string, owner: string, place: string): Filter {
  const terms: Term[] = [];
  const filter = text.trim();
  let position = 0;
  while (position < filter.length) {
    TERM.lastIndex = position;
    const [whole, sign, qualifier = '', list = ''] = TERM.exec(filter) ?? [];
    if (whole === undefined) {
      const [rest] = filter.slice(position).split(/\s/, 1);
      throw new ConfigError(`${place}: ${rest} is not a term such as visibility:private`);
    }
    const term: Term = {
      qualifier: qualifier.toLowerCase(),
      values: [...list.matchAll(VALUE)].map(([value, quoted]) => (quoted ?? value).toLowerCase()),
      isNegated: sign === '-',
    };
    const problem = checkTerm(term, owner);
    if (problem !== undefined) {
      throw new ConfigError(`${place}: ${problem}`);
    }
    // Both would have to match, which is hardly what anyone means.
    if (!term.isNegated && terms.some((t) => !t.isNegated && t.qualifier === term.qualifier)) {
      throw new ConfigError(
        `${place}: ${term.qualifier} is there twice. Use a comma between values that are alternatives`,
      );
    }
    terms.push(term);
    position += whole.length;
    while (/\s/.test(filter.charAt(position))) {
      position++;
    }
  }
  if (!terms.length) {
    throw new ConfigError(`${place} must not be empty`);
  }
  return terms;
}

/** Whether the text fits the pattern, in which * stands for any text. Many stars take no longer. */
function fits(text: string, pattern: string): boolean {
  const [start = '', ...others] = pattern.split('*');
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

function propertyNameOf({ qualifier }: Term): string | undefined {
  return qualifier.startsWith(PROPERTY_PREFIX)
    ? qualifier.slice(PROPERTY_PREFIX.length)
    : undefined;
}

/** Finds a property by its name in any case. Undefined when the repository doesn't list it. */
export function findProperty(
  properties: Properties,
  name: string,
): string | readonly string[] | null | undefined {
  return [...properties].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

function actualValues(term: Term, { details, properties }: Subject): readonly string[] {
  const { qualifier } = term;
  const name = propertyNameOf(term);
  const value =
    name !== undefined
      ? properties && findProperty(properties, name)
      : isDetail(qualifier)
        ? details?.[qualifier]
        : undefined;
  return [value ?? []].flat().map((item) => String(item).toLowerCase());
}

export function matches(filter: Filter, subject: Subject): boolean {
  return filter.every((term) => {
    const isMatch =
      term.qualifier === 'repo'
        ? term.values.some((pattern) => fits(subject.name.toLowerCase(), pattern))
        : actualValues(term, subject).some((value) => term.values.includes(value));
    return isMatch !== term.isNegated;
  });
}

/** The custom properties that a filter asks for, in lower case. */
export function propertyNamesIn(filter: Filter): readonly string[] {
  return filter.flatMap((term) => propertyNameOf(term) ?? []);
}

/** Whether a filter asks for {@link Details}. */
export function asksForDetails(filter: Filter): boolean {
  return filter.some(({ qualifier }) => isDetail(qualifier));
}

import {
  Category,
  LOCKFILE_PATH,
  LockfileError,
  parseLockfile,
  serializeLockfile,
  verifyLocal,
  WorkflowError,
  type Finding,
  type Lockfile,
  type LockOptions,
  type RepoFiles,
} from '@actions-fyi/actions-lock';
import { isAction, isWorkflow, WORKFLOWS_DIRECTORY } from './paths.ts';

const NO_LOCKFILE: Lockfile = { workflows: new Map(), dependencies: new Map() };
/** A `uses:` that names an action of the same repository. */
const LOCAL_USE = /\buses["']?\s*:\s*["']?[.$]\//;

/** What a pull request changes about the lockfile, seen from where it branched off. */
export interface Comparison {
  /** The workflows whose locked actions the pull request can have changed. */
  readonly paths: readonly string[];
  /**
   * The lockfile to update. It is the pull request's own, but with the pins it
   * dropped, so that an action it still uses keeps its reviewed commit.
   */
  readonly start: string | undefined;
  /** Problems in the other workflows. The pull request didn't cause them. */
  readonly known: readonly Finding[];
  /** What a reviewer should know, although it's no mistake. */
  readonly notes: readonly Finding[];
  /**
   * Whether the update follows from the pull request alone. Otherwise it also
   * repairs what was wrong before, and that isn't for the app to commit.
   */
  readonly isOwnUpdate: boolean;
}

async function readLockfile(files: RepoFiles): Promise<Lockfile> {
  const text = await files.read(LOCKFILE_PATH);
  return text === undefined ? NO_LOCKFILE : parseLockfile(text);
}

/** The lockfile of the base. One that can't be used holds no reviewed pins. */
async function readBaseLockfile(files: RepoFiles): Promise<Lockfile> {
  try {
    return await readLockfile(files);
  } catch (error) {
    if (error instanceof LockfileError) {
      return NO_LOCKFILE;
    }
    throw error;
  }
}

async function readWorkflows(files: RepoFiles): Promise<ReadonlyMap<string, string>> {
  const names = await files.list(WORKFLOWS_DIRECTORY);
  const paths = names.map((name) => `${WORKFLOWS_DIRECTORY}/${name}`).filter(isWorkflow);
  const texts = await Promise.all(
    paths.map(async (path) => [path, (await files.read(path)) ?? ''] as const),
  );
  return new Map(texts);
}

/** The errors that show without asking GitHub. */
async function findErrors(
  files: RepoFiles,
  lockfile: Lockfile,
  { ignoreLocalActions = false }: LockOptions,
): Promise<readonly Finding[]> {
  const text = serializeLockfile(lockfile);
  try {
    const { findings } = await verifyLocal(withLockfile(files, text), { ignoreLocalActions });
    return findings.filter(({ severity }) => severity === 'error');
  } catch (error) {
    // There is no workflow that could have an error.
    if (error instanceof WorkflowError) {
      return [];
    }
    throw error;
  }
}

/** The same files with another lockfile. */
export function withLockfile(files: RepoFiles, lockfile: string | undefined): RepoFiles {
  return {
    list: async (directory) => await files.list(directory),
    read: async (path) => (path === LOCKFILE_PATH ? lockfile : await files.read(path)),
  };
}

/** Everything the lockfile records for a workflow, as text to compare. */
function recordOf({ workflows, dependencies }: Lockfile, workflow: string): string {
  const keys = new Set(workflows.get(workflow));
  // A set also visits what is added to it on the way.
  for (const key of keys) {
    dependencies.get(key)?.uses.forEach((use) => keys.add(use));
  }
  const entries = [...keys].toSorted().map((key) => [key, dependencies.get(key)]);
  return JSON.stringify([workflows.has(workflow), entries]);
}

/**
 * Puts the pins back that the pull request dropped. Updating the lockfile then
 * removes those that no workflow uses any more.
 */
function restorePins(
  base: Lockfile,
  head: Lockfile,
  paths: readonly string[],
  { onboard = true }: LockOptions,
): Lockfile {
  const workflows = paths.flatMap((path) => {
    const own = head.workflows.get(path);
    // Without onboarding, a workflow may leave the lockfile on purpose.
    const before = own || onboard ? base.workflows.get(path) : undefined;
    return own || before
      ? [[path, [...new Set([...(own ?? []), ...(before ?? [])])]] as const]
      : [];
  });
  return {
    workflows: new Map(workflows),
    dependencies: new Map([...base.dependencies, ...head.dependencies]),
  };
}

/** Drops the algorithm that a lockfile writes in front of a commit. */
function bareSha(commit: string): string {
  return commit.slice(commit.indexOf('-') + 1);
}

function movedPins(base: Lockfile, head: Lockfile): readonly Finding[] {
  return [...head.dependencies].flatMap(([dependency, { commit }]) => {
    const before = base.dependencies.get(dependency)?.commit;
    return before === undefined || before === commit
      ? []
      : [
          {
            category: Category.RefMoved,
            severity: 'warning',
            dependency,
            detail: `this pull request locks ${dependency} to another commit, ${bareSha(commit)} instead of ${bareSha(before)}`,
            remediation: 'review what changed between these commits',
          } as const,
        ];
  });
}

/**
 * Compares a pull request's files with those of the commit it branched off.
 *
 * @param changed The paths the pull request changes, or undefined when unknown.
 * @throws {LockfileError} when the pull request's lockfile can't be used.
 */
export async function compareWithBase(
  baseFiles: RepoFiles,
  headFiles: RepoFiles,
  changed: readonly string[] | undefined,
  options: LockOptions,
): Promise<Comparison> {
  const [before, after, base, head] = await Promise.all([
    readWorkflows(baseFiles),
    readWorkflows(headFiles),
    readBaseLockfile(baseFiles),
    readLockfile(headFiles),
  ]);
  const [baseErrors, headErrors] = await Promise.all([
    findErrors(baseFiles, base, options),
    findErrors(headFiles, head, options),
  ]);

  const changesActions = !changed || changed.some(isAction);
  const paths = [...after].flatMap(([path, text]) =>
    text !== before.get(path) ||
    recordOf(base, path) !== recordOf(head, path) ||
    (changesActions && LOCAL_USE.test(text))
      ? [path]
      : [],
  );

  // A workflow that is gone without being deleted here is an older problem.
  const kept = [...head.workflows.keys()].filter((path) => !after.has(path) && !before.has(path));
  const start = restorePins(base, head, [...after.keys(), ...kept], options);
  const broken = new Set(baseErrors.flatMap(({ workflow }) => workflow ?? []));
  const brokenPaths = paths.filter((path) => broken.has(path));
  return {
    paths,
    start: serializeLockfile(start),
    known: headErrors.filter(({ workflow }) => workflow && !paths.includes(workflow)),
    notes: [
      ...movedPins(base, head),
      ...brokenPaths.map(
        (workflow) =>
          ({
            category: Category.IncompleteLockfile,
            severity: 'info',
            workflow,
            detail: 'this workflow already had a problem before this pull request',
            remediation: 'the app only commits updates that the pull request itself causes',
          }) as const,
      ),
    ],
    isOwnUpdate: brokenPaths.length === 0,
  };
}

/** Whether every pin of one lockfile that the other still has is the same. */
export function keepsPins(before: string | undefined, after: string): boolean {
  const pins = before === undefined ? NO_LOCKFILE : parseLockfile(before);
  return [...parseLockfile(after).dependencies].every(([key, { commit, repoId }]) => {
    const pin = pins.dependencies.get(key);
    return !pin || (pin.commit === commit && pin.repoId === repoId);
  });
}

import { LOCKFILE_PATH } from '@actions-fyi/actions-lock';

export const WORKFLOWS_DIRECTORY = '.github/workflows';
export const CONFIG_PATH = '.github/actions-lock.yml';

const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION_FILE = /(?:^|\/)action\.ya?ml$/;

export function isAction(path: string): boolean {
  return ACTION_FILE.test(path);
}

export function isWorkflow(path: string): boolean {
  return WORKFLOW_FILE.test(path);
}

/** Whether a change to the file can make the lockfile wrong. */
export function affectsLockfile(path: string): boolean {
  return path === LOCKFILE_PATH || isWorkflow(path) || isAction(path);
}

/**
 * What the Worker needs to know about its GitHub App. The app can only be
 * registered once the Worker has an address, so the first deployment has none of these.
 */
export interface Secrets {
  readonly GITHUB_APP_ID: string;
  readonly GITHUB_PRIVATE_KEY: string;
  readonly GITHUB_WEBHOOK_SECRET: string;
  /** Only an app with a listing on GitHub Marketplace has this one. */
  readonly GITHUB_MARKETPLACE_SECRET?: string;
}

export function hasSecrets<T extends Partial<Secrets>>(env: T): env is T & Secrets {
  return !!(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY && env.GITHUB_WEBHOOK_SECRET);
}

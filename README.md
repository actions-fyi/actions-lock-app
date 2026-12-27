# actions-lock-app

A GitHub App that keeps [GitHub Actions lockfiles](https://docs.github.com/actions/concepts/security/workflow-dependency-lockfiles) (`.github/workflows/actions.lock`) correct. It checks every pull request, without a workflow in the repository.

**In development:** the app isn't available to install yet. It checks lockfiles and shows the diff that would fix them, but doesn't commit the fix.

## What it checks

The check **Actions lockfile** appears on every pull request, and on pushes to the default branch that change a workflow, an action or the lockfile.

| Result  | Meaning                                                                                                                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Success | The lockfile is correct, or the pull request changes no workflow, action file or lockfile.                                   |
| Failure | The lockfile needs an update, and the check shows the diff. Or a person has to look, for example because a tag moved.        |
| Neutral | The repository has workflows but no lockfile yet. This is provisional until it's decided what installing the app does there. |

If GitHub doesn't answer, the app tries again up to three times over about 36 minutes. After that the check fails and asks for a re-run.

## Configuration

The app needs no configuration. To change a default, add `.github/actions-lock.yml` to the default branch. The app ignores the version in a pull request.

| Key                     | Default | Effect                                                                                                   |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `mode`                  | `fix`   | `report` never commits, and `off` turns the app off. Until the app can commit, `fix` acts like `report`. |
| `onboard`               | `true`  | With `false`, workflows and actions that have no entry yet are pointed out but not added.                |
| `narrow`                | `true`  | A new `v4` becomes the full version, such as `v4.2.1`.                                                   |
| `migrate-local-actions` | `false` | With `true`, `./…` actions of the repository become `$/…`.                                               |
| `local-actions`         | `error` | With `warn`, a `./…` action that uses remote actions no longer fails the check.                          |

An unknown key or value fails the check.

## How it works

One Cloudflare Worker receives the webhooks, checks their signature and puts a job on a queue. The same Worker takes the jobs from the queue, reads the files through GitHub's API and checks them with [`@actions-fyi/actions-lock`](https://github.com/actions-fyi/actions-lock-ts). It runs no code from the repository, and stores nothing but the jobs in the queue.

Each job gets a token for its one repository, which can read its files and write checks, but can't change files.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm format
pnpm build
```

`pnpm dev` starts the Worker locally, with the secrets below in `.dev.vars`.

## Deployment

Cloudflare builds every push to `main` with `npx cf build` and deploys it with `npx cf deploy --prebuilt --force`. The first deployment creates the Worker, its queues and its address `lock.actions.fyi`. `--force` lets the configuration in this repository win over changes made in Cloudflare's dashboard. The build's API token needs the permissions to edit Queues and, for the zone `actions.fyi`, Workers Routes.

The Worker answers webhooks with the status 503 until it has these secrets, which are set in its settings on Cloudflare and stay there across deployments:

| Secret                  | Value                                                                        |
| ----------------------- | ---------------------------------------------------------------------------- |
| `GITHUB_APP_ID`         | The numeric ID of the GitHub App.                                            |
| `GITHUB_PRIVATE_KEY`    | Its private key, converted with `openssl pkcs8 -topk8 -nocrypt -in key.pem`. |
| `GITHUB_WEBHOOK_SECRET` | The secret that the app's webhook is set up with.                            |

The GitHub App needs these settings:

- **Webhook URL:** `https://lock.actions.fyi/webhook`
- **Repository permissions:** Checks (read and write), Contents (read), Pull requests (read)
- **Events:** Pull request, Push, Check run

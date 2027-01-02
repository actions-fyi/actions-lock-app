# actions-lock-app

A GitHub App that keeps [GitHub Actions lockfiles](https://docs.github.com/actions/concepts/security/workflow-dependency-lockfiles) (`.github/workflows/actions.lock`) correct. It checks every pull request, without a workflow in the repository.

The hosted app has a website at [lock.actions.fyi](https://lock.actions.fyi), where it's called Actions Lock Bot. The website isn't part of this repository, and a deployment of your own doesn't need it.

To use it, [install the app on GitHub](https://github.com/apps/actions-lock) and choose your repositories.

## What it checks

The check **Actions Lockfile** appears on every pull request, in merge queues, and on pushes to the default branch that change a workflow, an action or the lockfile.

| Result  | Meaning                                                                                                                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Success | The lockfile is correct, or the pull request changes no workflow, action file or lockfile.                                                                                                                                     |
| Failure | The lockfile needs an update that the app can't commit, and the check shows the diff. Or a person has to look, for example because a tag moved. Or the repository has no lockfile, but [has to have one](#require-a-lockfile). |
| Neutral | The app just committed the corrected lockfile, and the new commit has its own check. Or the repository has workflows but no lockfile yet, and none is required.                                                                |

On a pull request, the check only covers what the pull request changes: the actions it adds or updates, and the lockfile entries it touches. Problems from before are listed, but don't fail the check, even in a workflow that the pull request edits. There is one exception: if the lockfile leaves out an existing workflow, a pull request that adds or updates an action there fails until the whole workflow is locked. With `onboard: false`, this is only pointed out. Entries that stay the same aren't looked up on GitHub again. The check of the default branch covers everything. In a merge queue, the check works like on a pull request, but never commits.

GitHub keeps one result per commit. When the same commit is checked for several pull requests, for a push or for a merge queue, the check shows the worst of these results: a check that passes doesn't say so while another one failed or is still running, and names that one instead. A failure in one pull request can therefore hold back another one with the same commit. A closed pull request doesn't count.

If GitHub doesn't answer, the app tries again up to three times over about 36 minutes. After that the check fails, says whether the cause was GitHub, the app or missing access, and asks for a re-run.

When GitHub reports a rate limit, the app tries again at the time GitHub names. An organization or user account can also start about 30 checks a minute. Further ones show that they are waiting and begin a little later. None is dropped. A check that had to wait is skipped if the pull request has a newer commit by then.

## What it commits

A lockfile makes sure that the code you reviewed is the code that runs. So the app only commits what follows from the pull request itself, compared with the commit it branched off:

- An action that the pull request adds, or whose version it changes, gets a new entry, along with the actions it uses in turn.
- An action that is still used keeps its commit. If the pull request drops its entry, the app restores the commit from before, even if the tag has moved since.
- Entries that nothing uses any more are removed.
- Problems from before the pull request stay as they are.

If a pull request itself locks an action to another commit without changing its version, for example after `gh actions-lock --relock`, the new commit has to be the one that the tag or branch names now. The app then leaves it in place, and the check passes with a warning that names both commits. An older commit is replaced with the current one, also for an action that the pull request adds. An action that `uses:` names by its commit SHA stays at that commit.

The app commits to the branch of the pull request, and never writes another file. It only shows the diff, and says why, when:

- a `uses:` line has to change as well, for example because a new `v4` becomes `v4.2.1`. With `narrow: false`, that `v4` stays as it is and the app can commit the lockfile.
- the repository has no lockfile yet, but has to have one. The first lockfile locks every action, not only what the pull request changes.
- the pull request comes from the default branch, or it deletes the lockfile.
- the pull request comes from a fork that does not allow edits by maintainers. With that box ticked, the app tries to commit to the fork's branch.
- the author of the pull request has no write access to the repository. Pull requests of other apps are exempt.
- the last commit changed nothing but the lockfile. Otherwise two tools that disagree could overwrite each other forever.
- the app lacks the permission, or a rule of the repository refuses the commit.

## Configuration

The app needs no configuration. To change a default, add `.github/actions-lock.yml` to the default branch. The app always reads it from there, so a pull request can't relax its own check. If a pull request changes the file, the app only checks the new version for mistakes.

| Key                     | Default | Effect                                                                                    |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `mode`                  | `fix`   | `report` never commits, and `off` turns the app off.                                      |
| `required`              | `false` | With `true`, the check fails when the repository has workflows but no lockfile.           |
| `onboard`               | `true`  | With `false`, workflows and actions that have no entry yet are pointed out but not added. |
| `narrow`                | `true`  | A new `v4` becomes the full version, such as `v4.2.1`.                                    |
| `migrate-local-actions` | `false` | With `true`, `./…` actions of the repository become `$/…`.                                |
| `local-actions`         | `error` | With `warn`, a `./…` action that uses remote actions no longer fails the check.           |

An unknown key or value fails the check.

### Settings for a whole organization

An organization or user account can set all of this in one place, in the file `.github/actions-lock-org.yml` of its repository `.github`. It lists rules:

```yaml
rules:
  - settings:
      mode: report
  - match: visibility:private props.team:core,infra -repo:octo/sandbox-*
    settings:
      mode: fix
      required: true
```

- **`settings`** takes the keys above.
- **`match`** says which repositories the rule applies to, in the filter syntax that GitHub has for [the repositories of a ruleset](https://docs.github.com/en/organizations/managing-organization-settings/creating-rulesets-for-repositories-in-your-organization). Without it, the rule applies to all of them. These qualifiers work:
  - `visibility:` with `public`, `private` or `internal`
  - `props.NAME:` with a value of the [custom property](https://docs.github.com/en/organizations/managing-organization-settings/managing-custom-properties-for-repositories-in-your-organization) NAME
  - `fork:` with `true` or `false`
  - `language:` with the repository's main language
  - `repo:` with the repository and its owner. Other than in GitHub's syntax, `*` stands for any text.
- All terms of a filter have to match. A comma means "or" between values, `-` before a term means "not", and quotes hold a value with spaces. For an "or" between terms, add another rule. Upper and lower case don't matter.
- Any other qualifier is a mistake, so that no rule silently matches too much or nothing.
- The file can hold up to 100 rules and 50,000 characters. More count as a mistake.
- If several rules apply, the later one wins, one setting at a time.
- The rules win over the file in the repository, which decides what they leave open. If a rule sets `required: true`, the repository can't get around it: `mode: off` works like `report`, and `onboard: false` has no effect.

The app has to be installed on the repository `.github` too. If it isn't, **no rule applies**, because GitHub doesn't tell the app whether the repository exists. The filters need no further permission.

A mistake in the file fails the check in all repositories, so that no rule is dropped silently. A pull request that changes the file is checked for such mistakes before, also in the filters. If a filter names a property that `.github` itself has no value for, the check passes with a warning, because the name may be misspelled. The app can't see the list of all properties. Nothing is checked where `mode: off` applies to `.github`.

A changed setting or property applies from the next check on. To repeat a check that has ended, press **Re-run**.

### Require a lockfile

With `required: true`, a pull request that changes a workflow, an action or the lockfile fails while the repository has no lockfile, also in a merge queue. The check shows the first lockfile as a diff, along with the lines in workflows that have to change. Other pull requests still pass, so that turning this on doesn't stop all work. The check only stops a merge if a ruleset requires it. In the same file, `mode: off` still turns the whole app off, and with it this check.

## How it works

One Cloudflare Worker receives the webhooks, checks their signature and puts a job on a queue. The same Worker takes the jobs from the queue, reads the files through GitHub's API and checks them with [`@actions-fyi/actions-lock`](https://github.com/actions-fyi/actions-lock-ts). It runs no code from the repository, and stores nothing but the jobs in the queue and its logs.

Cloudflare keeps the logs for up to seven days. They name the installation, the repository and the commit by ID, how each job went, and errors with their [cause](#status). Requests aren't logged, so no IP addresses are stored. Only the [test app](#the-test-app) logs them, and records traces. For an error while answering a request, Cloudflare's [Issues](https://developers.cloudflare.com/workers/observability/issues/) also keeps the URL without its query string, the sender's country and its user agent.

At most 10 jobs run at once. A job that has to wait, for example for GitHub's rate limit, goes back into the queue with a delay, so nothing runs in the meantime. Cloudflare's [rate limiter](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) counts the jobs of each installation. It's approximate and counts separately in each Cloudflare location. The limits are in `cloudflare.config.ts`.

GitHub sends each webhook only once, even if the app doesn't answer. Every 5 minutes, the Worker therefore looks through GitHub's list of the last three days and has the webhooks that never arrived sent again, up to five times over about a day and a half. If a webhook still fails after that, the logs name it, without its content. After an outage, at most 60 are sent again per run, the newest first. If the list is very long, a run only reads the newest 5,000 entries. A pull request webhook that arrives late is only checked while the pull request is open and still at that commit.

Each job gets a token for its one repository, which can read its files and write checks, but can't change files. A second token can only read the files of the owner's repository `.github`, for the rules. Only when there is something to commit, the job gets another token, which it only uses to write the lockfile.

## Status

Two public addresses say whether the app works, for a status page or a monitoring service. They answer with the status 200 or 503 and a short reason as text, which never names a customer:

| Address          | 503 when                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/status/events` | A webhook didn't arrive, even if it arrived the next time, or the search for lost webhooks failed or didn't run.                                                   |
| `/status/checks` | A job failed because of the app, even if the next attempt worked, or jobs wait too long in the queue. A probe goes through the queue every 5 minutes to show that. |

Both look back 7 minutes, so a service that asks every 5 minutes sees each fault, however short. An answer is used again for up to a minute.

Each failure in the logs has a cause, which depends on what GitHub answered. Only `app` leads to a 503:

| Cause      | Examples                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| `app`      | A crash, a wrong key, a job that Cloudflare stopped at a limit, and everything that fits nowhere else      |
| `github`   | GitHub has an error or doesn't answer within 30 seconds                                                    |
| `customer` | The app was suspended or removed, or the repository was deleted, archived or taken out of the installation |
| `limit`    | GitHub's rate limit                                                                                        |

A mistake in a config file is the result of a check, not a failure. The app reads its own log lines through Cloudflare's [Analytics SQL binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/), which is in beta. If it can't read them within 5 seconds, both addresses answer 503, and webhooks and jobs go on as usual. The test app has no status, because the live test doesn't need one. After the very first deployment, they do so until the first scheduled run.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm format
pnpm build
```

`pnpm dev` starts the Worker locally, with the secrets below in `.dev.vars`.

## Live test

The tests above use a simulated GitHub. Before a pull request is merged, the workflow `live-test.yml` also tests it on the real GitHub and Cloudflare. In the merge queue, it deploys the queued commit to a test app, opens pull requests in a test repository, and waits for the app's checks and commits. If one isn't as expected, the pull request leaves the queue and nothing is deployed to the live app. The pull requests cover these cases:

- A new action with the right entry in the lockfile passes.
- A new action without an entry gets one, and the app's commit is signed, changes nothing else and passes.
- A new action that is locked to an older commit gets the current one.
- A new action in a workflow that the lockfile leaves out fails.
- A new action in a repository without a lockfile fails, because the test repository's config requires one.
- Two pull requests with the same commit show the worse result, until the one that fails is closed.

A case that fails is tried once more. The cases are in `live-test/scenarios.ts`, and `pnpm test` runs them against the simulated GitHub, so a change to the app that needs other expectations shows up before the merge queue.

Not covered are the settings for a whole organization, merge queues, forks, the Re-run button, the limits, the status addresses, webhooks that GitHub sends again, and two checks of one commit that end at the same moment. The test app also doesn't show whether the live app's own settings on GitHub and Cloudflare are right.

### The test app

The test app is a GitHub App and a Worker of its own, so a test never touches the live app. `cloudflare.config.ts` gives it another name, address, limit and pair of queues when `cf` runs with `--mode live-test`. It's installed only in the test repository. The live app is installed there too, but `.github/actions-lock.yml` turns it off. Rules of the organization that set `mode` or `required` have to leave out the test repository, or the live app answers there. The test app reads `.github/actions-lock-test.yml` instead, which has to contain `required: true`.

The workflow finds them through these variables of the environment `live-test` of this repository on GitHub. Limit the environment to the branches `gh-readonly-queue/main/*`, so that only the merge queue can use it. Each live test in the queue is recorded there as a deployment, which succeeds only if the whole test has passed.

| Variable               | Value                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `LIVE_TEST_REPOSITORY` | The test repository, as `owner/name`                                                                      |
| `LIVE_TEST_APP`        | The test GitHub App's name in the address of its page, such as `actions-lock-test`. Not the Worker's name |
| `LIVE_TEST_DOMAIN`     | The test Worker's address, without `https://`                                                             |
| `OPENBAO_ADDRESS`      | The OpenBao server that hands out the Cloudflare token. It's also the audience of the login.              |

The environment also needs the secret `CLOUDFLARE_ACCOUNT_ID`, the Cloudflare account of the test Worker.

The workflow only replaces the code, with a token that may edit nothing but the test Worker. It can't create anything. The Worker, its queues, triggers, address, limits and bindings come from a build on Cloudflare, like those of the live app, with these settings:

| Setting        | Value                                   |
| -------------- | --------------------------------------- |
| Project name   | `actions-lock-app-test`                 |
| Build command  | see below                               |
| Deploy command | `npx cf deploy --prebuilt --force`      |
| Preview builds | Off                                     |
| Build variable | `APP_DOMAIN`, the test Worker's address |

Cloudflare starts a new project on `main`, so the build command switches to the branch whose settings should apply:

```sh
git fetch origin <branch> && git checkout FETCH_HEAD && npx cf build --mode live-test
```

Disconnect the repository from the test Worker after the build, or a later push could replace the version that a live test is running on. Connect it again, with the pull request's branch in the command, when a change adds a binding or changes one of these settings. Until then, the live test fails if a binding is missing, and otherwise runs with the old settings. A build that is connected to the wrong one of the two Workers fails before it deploys anything.

The test Worker needs the same three secrets as the live app, with the values of the test GitHub App.

## Deployment

Cloudflare builds every push to `main` with `npx cf build` and deploys it with `npx cf deploy --prebuilt --force`. The first deployment creates the Worker, its queues and its address. `--force` lets the configuration in this repository win over changes made in Cloudflare's dashboard. The build's API token needs the permissions to edit Queues and, for the zone of the domain, Workers Routes.

The address comes from the build variable `APP_DOMAIN`, which is set on Cloudflare under **Settings > Build > Build variables and secrets**. It's either a domain in the same Cloudflare account, such as `lock.example.com`, or `workers.dev` for an address that Cloudflare chooses. A build without the variable fails, and the version before stays online.

The Worker answers webhooks with the status 503 until it has these secrets, which are set in its settings on Cloudflare and stay there across deployments:

| Secret                  | Value                                                            |
| ----------------------- | ---------------------------------------------------------------- |
| `GITHUB_APP_ID`         | The numeric ID of the GitHub App.                                |
| `GITHUB_PRIVATE_KEY`    | Its private key, the whole content of the file GitHub downloads. |
| `GITHUB_WEBHOOK_SECRET` | The secret that the app's webhook is set up with.                |

### Requests per address

This is optional. Cloudflare's [Web assets](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-management/) can show the requests and errors of each of the app's addresses. To register them after every deployment:

1. Under [My Profile > API Tokens](https://dash.cloudflare.com/profile/api-tokens), add two permissions to the build's API token for the zone of `APP_DOMAIN`: API Gateway (edit) and Zone (read).
2. Under **Settings > Build**, change the deploy command to `npx cf deploy --prebuilt --force && node scripts/register-addresses.ts`.

The script reads the addresses from `src/routes.ts`, the same table that the Worker answers from. It adds the ones that Cloudflare doesn't have yet and removes the others, but only for `APP_DOMAIN`. That includes addresses of this domain that were added by hand. It also gives each address the labels from the same file and removes any others, except the `cf-risk-` ones that Cloudflare sets by itself. The label `cf-rss-feed` keeps [Bot Fight Mode](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/) from blocking GitHub's webhooks. If the script fails, the build fails, although the new version is already online.

The permission covers the whole zone, so the token could also change what API Shield has for its other hosts. A separate token would protect nothing, because every command of a build can read the build's secrets.

### Going back to the previous version

If a deployment breaks the app, its check may fail everywhere, also on the pull request that would fix it. Going back needs no merge:

1. In Cloudflare, open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), select `actions-lock-app` and then **Deployments**. Open the menu next to the last version that worked, and select **Rollback**.
2. Revert the faulty pull request on GitHub right away. Cloudflare deploys every merge to `main`, so any other one, such as an update by Renovate, would bring the fault back. If the revert has to wait, disconnect the repository under **Settings > Builds** until then.
3. Press **Re-run** on checks that failed because of the fault. Webhooks that got lost arrive again by themselves.

A version holds the code, the bindings and the secrets. If a secret was replaced since that version, the rollback brings the old one back, which GitHub may no longer accept. Then choose a version after the change, or only revert. The version doesn't bring back the queues' settings, the schedule or the address, so a fault in those needs a change in the dashboard until the revert is deployed.

If the private key or the webhook secret may have leaked, follow the [security guide](docs/security-guide.md).

The GitHub App needs these settings:

- **Webhook URL:** `https://<address>/webhook`
- **Repository permissions:** Checks (read and write), Contents (read), Pull requests (read), Single file (read and write) with the path `.github/workflows/actions.lock`, Workflows (read and write)
- **Events:** Pull request, Push

Leave the event Check run off, or GitHub sends one for every check of every app. According to [GitHub's documentation](https://docs.github.com/en/webhooks/webhook-events-and-payloads#check_run), a press on **Re-run** reaches the app anyway, because it may write checks. Check suite and installation events also arrive unasked, and the app ignores them.

Merge queues need no further event or permission. Their temporary branches arrive as pushes.

### A listing on GitHub Marketplace

This is only needed if you list your app on [GitHub Marketplace](https://docs.github.com/en/apps/github-marketplace), which [requires a webhook](https://docs.github.com/en/apps/github-marketplace/creating-apps-for-github-marketplace/requirements-for-listing-an-app) for orders, changes and cancellations. The app logs what happened and the name of the plan, but not the customer. Every plan gets the same.

Make up a secret, for example with `openssl rand -hex 32`, and add it to the Worker's settings on Cloudflare as `GITHUB_MARKETPLACE_SECRET`. Then open **Webhook** in [your listing](https://github.com/marketplace/manage) and enter:

- **Payload URL:** `https://<address>/marketplace`
- **Content type:** `application/json`
- **Secret:** the same secret

Without the secret, this address answers with the status 503, and everything else works. GitHub doesn't send these webhooks again, and the app doesn't look for lost ones.

## License

Copyright (C) 2026 Matthias Fax

The app is open source under the [GNU Affero General Public License, version 3](LICENSE) only (`AGPL-3.0-only`). You may use, change and host it, also commercially. If you change it and let others use your copy, for example by installing it in their repositories, section 13 of the license requires you to offer them the source code of your version. A prominent link in your GitHub App's description is one way to do that.

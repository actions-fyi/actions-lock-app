# Security guide

This guide is for whoever runs a deployment of the app. To report a vulnerability, follow the [security policy](https://github.com/actions-fyi/actions-lock-app/security/policy) instead.

## Replacing a leaked key or secret

Whoever has the private key can act as the app in every repository where it's installed. If it may have leaked, replace it right away:

1. In the settings of the GitHub App, open **Credentials** > **Key pairs** and select **New key**. GitHub downloads the new key.
2. In Cloudflare, open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), select `actions-lock-app` and then **Settings**. Under **Variables and Secrets**, replace `GITHUB_PRIVATE_KEY` with the whole content of the downloaded file, and select **Deploy**.
3. Press **Re-run** on a check. If it finishes, the new key works.
4. Delete the old key on GitHub. Until then, it still works for whoever has it. Don't wait with this if step 3 fails: a stopped app does less harm than a leaked key.
5. Delete the downloaded file.
6. Check that the webhook URL in the GitHub App's settings is unchanged, and replace the webhook secret too, because the key can also change both.
7. Look for commits by the app that change anything but `.github/workflows/actions.lock`, or that aren't on the branch of a pull request. The app never makes such commits itself. Access tokens made with the old key can last up to an hour, so look again after that.
8. If somebody used the key, tell the owners of the affected repositories.

With the webhook secret alone, somebody can make the app run checks of their choice, but can't act as the app. To replace it, make up a new random value, for example with `openssl rand -hex 32`. Set it in the GitHub App's webhook settings and as `GITHUB_WEBHOOK_SECRET` in Cloudflare, one right after the other. The app refuses webhooks that arrive in between, and later asks GitHub to send them again.

With the secret of a Marketplace listing, somebody can only add false orders to the logs. Replace it the same way, in the listing's webhook settings and as `GITHUB_MARKETPLACE_SECRET` in Cloudflare.

Afterwards, don't roll back to a version from before the change, because that brings the old secret back.

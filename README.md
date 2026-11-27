# GitHub Agent Workflow

This repository contains one TypeScript CLI for a narrowly scoped private
GitHub App. It validates and inspects the protected local inventory, prepares
agent branches, publishes draft pull requests, and runs a child with a
repository-scoped token. It does not create or install the App, onboard
repositories, change repository settings, or merge pull requests.

The normative [CLI product contract](docs/cli-product-contract.md) defines the
v1 command hierarchy and policy boundary. Repository planning and onboarding
remain owner procedures and are not implemented by this CLI.

## Prerequisites

- Node.js 24 or newer and Git on `PATH`
- A Moonbreeze owner who can create and install the private GitHub App

## Local setup

1. Follow the owner and operator procedure in
   [docs/github-app-bootstrap.md](docs/github-app-bootstrap.md).
2. Keep the downloaded key and the completed JSON configuration outside every
   Git repository, under
   `${XDG_CONFIG_HOME:-$HOME/.config}/github-agent-workflow/` by default.
3. Build and verify the installation:

   ```sh
   cd agent-cli
   npm install
   npm run build
   npm run cli -- status
   ```

   For an alternate configuration:

   ```sh
   npm run cli -- --config PATH status
   ```

4. Run a GitHub CLI command with a token present only in its child environment:

   ```sh
   npm run cli -- token exec --repository Moonbreeze/github-agent-workflow -- \
     gh repo view Moonbreeze/github-agent-workflow
   ```

Use `--config /absolute/path/config.json` before the command to select a
non-default configuration. `token exec` always requires one exact `OWNER/NAME`.
The token is scoped to that repository and is supplied only as replacement
`GH_TOKEN` and `GITHUB_TOKEN` values in the child environment. There is no
token-printing mode.

Creating local directories and configuration files performs no network access.
`status` uses a metadata-only, installation-wide inspection token
and paginates the complete selected-repository inventory. `token exec` issues a
separate token for exactly one active repository; its child may use the network.

## Local agent pull-request lifecycle

The TypeScript package is self-contained under `agent-cli/`:

The package exposes exactly one binary, `github-agent`.

It enforces the documented configuration and credential security rules. Each
repository must be owner-approved before enrollment,
manually added to the selected-repository App installation, and listed in both
`allowed_repositories` and the exact-keyed `repository_policies` object. A policy
selects `enforced` with `trust_based_risk_accepted: false`, or `trust-based` with
that flag `true`. Trust-based enrollment is only eligible for private GitHub
Free repositories whose owner explicitly accepts the lack of a server-side
security boundary. The tools do not verify the GitHub plan or branch protection.
The operational commands require the exact six-field v1 inventory. The legacy
five-field pilot configuration is not accepted by these commands. Do not commit
a private fleet inventory. The public reference pilot completed
successfully on 2026-11-10 through PR #1. From the configured, allowlisted
repository, prepare a task branch:

```sh
npm run cli -- prepare --task issue-123 --approve
```

`prepare` requires a clean worktree and validates the configuration,
credentials, repository, exact HTTPS origin owner and allowlist, task, and
branch locally before contacting GitHub. It creates or switches only to
`agent/<task>`, retrieves the authenticated App identity, and sets
repository-local bot name and email values.
Both `prepare` and `publish` display the selected repository's assurance mode.
For enforced mode, the owner must verify the server-side controls; for
trust-based mode, the notice states that no server-side security boundary exists
and that the owner accepted the risk.

After committing the work, publish it:

```sh
npm run cli -- publish --title "Implement issue 123" --body-file ./pr-body.md --approve
```

`--body TEXT` may replace `--body-file`; they are mutually exclusive. `publish`
validates the clean worktree, allowlisted origin, and current `agent/<task>`
branch before authentication. It mints a short-lived token limited to the
inspected current repository with Metadata read, Contents write, and Pull
requests write; pushes only that branch to its canonical GitHub HTTPS URL with
process-scoped askpass authentication, credential helpers disabled, and
pre-push hooks bypassed; then creates a draft PR when none exists or updates
only the title and body of the sole existing open PR for that head. An existing
PR is not forcibly converted back to draft. Because the branch push occurs
before PR API creation or update, a later API failure may leave a pushed branch
without a PR; rerun `publish` to recover. GitHub's repository `default_branch`
is the PR base, including `main` or `master`.

JWTs and tokens are never printed or stored in Git configuration or credential
storage. Pushes to `main`, `master`, and non-agent branches are rejected. The
fetch origin must be HTTPS; SSH origins, separate push URLs, and Git URL
rewrites are rejected before authentication. Push authentication accepts only
the expected GitHub HTTPS username and password prompts.
The CLI has no merge capability. Its only arbitrary child execution surface is
the exact, active-repository-scoped `token exec` command. Review and merge
remain human-controlled.

See [Workflow assurance modes](docs/workflow-assurance.md) for the distinction
between server-side enforcement and the accepted risks of trust-based use. The
pilot confirmed that the App bot authored and pushed the agent branch and
opened the PR; the server-side ruleset rejected a direct `main` update; the
owner independently approved; a later App commit dismissed the stale approval;
and the owner re-approved and merged. The pilot did not use CI: the agreed
local checks were recorded in the PR body.

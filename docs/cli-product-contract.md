# CLI product contract

**Normative contract version: v1**

This document defines the target v1 command-line product. It is normative for
future implementation, but it is not a claim that v1 is implemented today.
The [transitional surface](#compatibility-and-migration) currently consists of
the TypeScript `github-agent-pr prepare|publish` CLI and two Python scripts.
Where older documentation describes those commands, it describes current
transitional behavior rather than the complete v1 interface below.

Normative terms **MUST**, **MUST NOT**, **SHOULD**, and **MAY** have their usual
requirements meaning.

## Product and authority boundary

V1 has one authoritative TypeScript CLI and policy engine, exposed as
`github-agent`. Skills, documentation-driven workflows, and Python entry points
are adapters or transitional shims only. V1 adapters MUST invoke the TypeScript
engine for policy decisions and MUST NOT become independent policy or security
boundaries. Skill text is guidance, not enforcement.

The CLI is a local operator tool. Its checks reduce mistakes; they do not
create a server-side security boundary. GitHub branch protection or rulesets
provide that boundary in enforced mode. The CLI never substitutes for GitHub's
authorization decisions.

## Stable v1 command matrix

All commands accept `--config PATH`, `--json`, and `--dry-run` before the
command, except that `token exec` cannot promise JSON output after launching the
child (see [Output contract](#output-contract)). `PATH` defaults to the
protected local configuration location documented in the bootstrap runbook.
Repository arguments use the exact `OWNER/NAME` form.

| Command | Required inputs | Reads | Possible writes and approval gate | Result and failure/idempotence contract |
| --- | --- | --- | --- | --- |
| `github-agent repo plan --repository OWNER/NAME --assurance enforced\|trust-based` | Candidate repository absent from the active inventory and its proposed assurance mode | Protected local config/inventory and local repository facts; MAY make explicitly reported, read-only remote observations | None | Emits a preview and the pre-enrollment owner checklist. It stores no plan or pending record. Repetition is read-only. An already-active or malformed candidate fails closed. |
| `github-agent repo onboard --repository OWNER/NAME --assurance enforced\|trust-based --confirm-app-private [--confirm-controls-checked \| --accept-trust-risk --confirm-private-github-free] --approve` | Exact repository, assurance mode, explicit approval, and the applicable owner confirmations | Protected local inputs plus required read-only GitHub App, installation, complete membership, repository visibility, and permission observations | Only after all owner actions and checks are complete, atomically replaces the protected local inventory to activate the repository. It performs no GitHub write. | Verifies completed enrollment before activation and emits `changed`. Failure leaves the prior file intact. An active repository is rejected rather than treated as a pending or repeatable enrollment. The sole legacy migration exception is defined below. |
| `github-agent doctor` | No command-specific input | Protected local state; GitHub App, installation, complete repository-selection membership, repository visibility, and exact permission observations | No configuration, Git, or GitHub administrative write. Normal operation MAY mint the inspection token defined below. | Verifies active inventory membership and permissions, local credential protections, and assurance consistency. API-unverifiable owner confirmations are reported as declarations, not observations. Repetition is observational. Any incomplete, extra, stale, or inconsistent result fails closed. |
| `github-agent status` | No command-specific input | Protected local state, current Git state, and the same read-only GitHub observations as `doctor` | None; normal operation MAY mint the inspection token defined below | Reports distinct `local_readiness`, `remote_observations`, and `owner_declarations` objects. Unknown/stale/unavailable values remain visibly unknown and never become approval. Repetition is observational. |
| `github-agent prepare --task TASK --approve` | Valid task slug, allowlisted current repository, and explicit approval | Protected local state, current Git worktree/origin/branch, and read-only App identity | May create/switch only `agent/TASK` and set repository-local Git identity/config. No remote write | Validates before mutation and reports each local change. Repeating on the already prepared clean branch is `unchanged`; a failure after an individual Git operation reports the observed local state and never attempts remote recovery. It MUST NOT reset, delete, or overwrite work. |
| `github-agent publish --title TITLE [--body TEXT \| --body-file PATH] --approve` | Clean prepared `agent/TASK` branch, PR content, and explicit approval | Protected local state, exact Git origin/branch, App identity, repository default branch, and matching PRs | Mints a token for exactly the current allowlisted repository; pushes only `agent/TASK`; creates a draft PR or updates title/body of the sole matching open PR. It never merges | Safe repetition updates the same sole open PR. It rejects ambiguous PR matches and non-agent pushes. Push happens before PR mutation. If push succeeds but PR creation/update fails, output MUST classify `push_succeeded_pr_failed`, identify the branch, and state that a later approved publish may reconcile it; it MUST NOT roll back or hide the pushed branch. |
| `github-agent token exec --repository OWNER/NAME -- COMMAND [ARGS...]` | Exactly one explicitly selected active repository that exactly matches an allowlist entry, plus a non-empty command | Protected local state; token endpoint | Mints one short-lived token scoped to exactly that repository and approved permissions, then places it only in the child environment as defined below. The child owns any writes it performs | Pre-launch validation/mint/launch failures use v1 wrapper exit classes. Once launched, stdout, stderr, and exit status are the child's, transparently. The wrapper never prints or persists the token. It does not retry or interpret child effects. |

`repo plan` and `repo onboard` never create an App, install it, change its
selected repositories, or perform any enrollment/admin operation in GitHub.
Planning tells the owner to approve the candidate, add it to the App's
selected-repository installation, confirm private App visibility, and check the
assurance-specific controls. The owner completes those actions before
onboarding. Onboarding verifies the API-observable results, requires
`--confirm-app-private`, and then activates the repository. Enforced mode also
requires `--confirm-controls-checked` and rejects both trust flags. Trust-based
mode requires `--accept-trust-risk` and `--confirm-private-github-free` and
rejects the enforced flag. These confirmations are declarations for facts the
API cannot establish; output MUST NOT describe them as observed facts.

There is no persisted pending state. The lifecycle is exactly: absent from the
active inventory; planned externally by a read-only `repo plan`; active only
after successful `repo onboard`. A plan has no durable identity. Until
activation, `prepare`, `publish`, and `token exec` reject the repository as
unapproved.

Normal onboarding constructs the proposed six-field inventory in memory and
requires the current installation's complete selected-repository membership to
equal exactly its resulting allowlist, including the candidate, with no missing
or extra repository. It also requires the candidate's observed owner and
repository name to match, requires trust-based candidates to be observed as
private, and requires the App's observed permission map to contain exactly
Metadata read, Contents write, and Pull requests write. Only then may the single
atomic local replacement activate the candidate. A failed check does not
authorize a partial or pending entry.

Publish and `token exec` request an installation token for exactly one active
repository with exactly `Metadata: read`, `Contents: write`, and `Pull
requests: write`; no other repository or permission is requested. `token exec`
copies the parent environment for the child, replaces any inherited `GH_TOKEN`
and `GITHUB_TOKEN` values with that same minted token, and introduces no other
token variable. It does not modify the parent environment.

To inspect complete installation membership, `repo onboard`, `doctor`, and
`status` mint a separate ephemeral installation token whose request omits both
repository selectors so it covers the installation's full selected membership,
and whose permissions map contains exactly `Metadata: read`. It requests no
Contents, Pull requests, Administration, or other write permission. That token
is used only for read-only installation/repository inspection and is never
passed to Git or a child. App-JWT reads needed to identify the installation are
also read-only. If GitHub cannot return complete membership under this request,
the required observation fails closed.

Approval is command-specific and explicit. `--approve` authorizes only the
single invocation after validation; it is not stored, inferred from a previous
run, or broadened to another repository or operation. In an interactive UI an
equally explicit confirmation MAY supply this gate, but non-interactive use
MUST pass `--approve`. Trust-based onboarding additionally requires an explicit
risk-acceptance input; general command approval is not risk acceptance.

## Output contract

### Human output

On success, stdout contains the requested result or concise action summary.
Progress, warnings, approval prompts, and diagnostics go to stderr. On failure,
stderr states the error code, exit class, what did and did not change, and a
safe next action when one is known. Output MUST NOT contain a private key, JWT,
installation token, token-bearing URL/header/environment value, or private
fleet inventory beyond the result explicitly requested. Secret-like values are
redacted before interpolation, including in unexpected-error paths.

### JSON v1

With `--json`, stdout is exactly one UTF-8 JSON object and wrapper-owned stderr
is empty; wrapper warnings and errors are fields in the envelope. The stable
envelope is:

```json
{
  "contract_version": 1,
  "schema_version": 1,
  "command": "status",
  "ok": true,
  "exit_class": "success",
  "data": {},
  "warnings": [],
  "error": null
}
```

Every key shown is required. `command` is the canonical command name (`repo
plan`, `repo onboard`, `doctor`, `status`, `prepare`, `publish`, or `token
exec`), or `null` only when argument parsing cannot select a canonical command.
`ok` is a boolean. `exit_class` is one of the stable names below.
`data` is the command payload described below. `warnings` is an array of warning
objects with exactly string `code`, string `message`, and object `details`.
`error` is `null` on success; on failure it has exactly stable string `code`,
safe string `message`, and object `details`. Once a canonical command is
selected, a failed command still returns its command payload, using `null`,
empty arrays, and `not_performed` outcomes where no result exists. A
pre-dispatch usage error has `command: null` and `data` containing only the
required `dry_run` object. Every payload contains that object:

```json
{
  "requested": false,
  "network_performed": true,
  "writes_performed": false
}
```

Those three fields are booleans. For any dry-run all three values are
`true`, `false`, and `false`, respectively. `writes_performed` covers local and
remote writes by the wrapper, not token minting or read-only calls. The
non-dry-run values report what actually occurred.

The following fields are required in each command's `data`. `string[]` means an
array of strings, and `object[]` an array of JSON objects. Repository values are
exact `OWNER/NAME` strings. An `outcome` is the listed stable string, not free
text.

| Command | Required `data` fields and types |
| --- | --- |
| `repo plan` | `dry_run` (object), `repository` (string or `null`), `assurance_mode` (`enforced`, `trust-based`, or `null`), `outcome` (`planned` or `not_performed`), `proposed_inventory_change` (object), `validation_findings` (object[]), `owner_actions` (string[]) |
| `repo onboard` | `dry_run` (object), `repository` (string or `null`), `assurance_mode` (`enforced`, `trust-based`, or `null`), `outcome` (`onboard_preview`, `changed`, `migration_preview`, `migrated`, or `not_performed`), `remote_observations` (observation object), `owner_declarations` (owner-declaration object), `resulting_record` (active-record object or `null`) |
| `doctor` | `dry_run` (object), `outcome` (`ready`, `not_ready`, or `not_performed`), `local_checks` (object[]), `remote_observations` (observation object), `owner_declarations` (owner-declaration object) |
| `status` | `dry_run` (object), `outcome` (`ready`, `not_ready`, or `not_performed`), `local_readiness` (object), `remote_observations` (observation object), `owner_declarations` (owner-declaration object) |
| `prepare` | `dry_run` (object), `repository` (string or `null`), `task` (string or `null`), `branch` (string or `null`), `assurance_mode` (`enforced`, `trust-based`, or `null`), `outcome` (`changed`, `unchanged`, `partial_local_change`, or `not_performed`), `local_changes` (object[]) |
| `publish` | `dry_run` (object), `repository` (string or `null`), `branch` (string or `null`), `outcome` (`created`, `updated`, `unchanged`, `push_failed`, `pr_failed`, `push_succeeded_pr_failed`, or `not_performed`), `push_succeeded` (boolean), `pr_succeeded` (boolean), `pull_request_url` (string or `null`) |
| `token exec` | Before child launch only: `dry_run` (object), `repository` (string or `null`), `outcome` (`not_launched` or `not_performed`), `token_minted` (boolean), `child_launched` (boolean) |

The following exact reusable types define the nested payloads. Unless a row
explicitly says otherwise, every listed key is required and no other key is
allowed.

| Type | Exact keys and JSON types |
| --- | --- |
| policy object | `assurance_mode` (`enforced` or `trust-based`), `trust_based_risk_accepted` (boolean) |
| active-record object | `repository` (string), `assurance_mode` (`enforced` or `trust-based`), `trust_based_risk_accepted` (boolean) |
| proposed-inventory-change object | `operation` (`activate` or `none`), `repository` (string or `null`), `policy` (policy object or `null`), `resulting_repository_count` (non-negative integer or `null`) |
| validation-finding object | `check` (`repository_syntax`, `assurance_mode`, `inventory_shape`, `repository_absent`, `owner_match`, `local_protections`, or `remote_observation`), `outcome` (`passed`, `failed`, `unknown`, or `not_performed`), `message` (string) |
| local-check object | `check` (`protected_directory`, `config_file`, `private_key_file`, `inventory_shape`, or `policy_consistency`), `outcome` (`passed`, `failed`, `unknown`, or `not_performed`), `message` (string) |
| local-readiness object | `protected_state_valid` (boolean fact), `repository` (string fact), `branch` (string fact), `worktree_clean` (boolean fact), `prepared_branch` (boolean fact) |
| local-change object | `operation` (`create_branch`, `switch_branch`, `set_git_user_name`, `set_git_user_email`, or `set_repository_config`), `outcome` (`changed`, `unchanged`, `failed`, or `not_performed`), `target` (string or `null`) |

Thus `proposed_inventory_change` is exactly a proposed-inventory-change
object; `validation_findings`, `local_checks`, and `local_changes` are arrays
of their respective object types; and `local_readiness` is exactly a
local-readiness object. For a failed or not-performed plan,
`proposed_inventory_change.operation` is `none`; unavailable proposed values
are `null`. A validation or local-check array MAY be empty only when dispatch
did not reach that category of checks. `local_changes` contains one entry per
attempted or proposed operation, in operation order; it is empty when no local
operation was reached or proposed.

An owner-declaration object has exactly `repository_policies` (an object keyed
by active repository name whose values are policy objects),
`invocation_confirmations` (an invocation-confirmations object), and
`unrecorded_checks` (an array whose entries are
`app_private_visibility`, `github_plan_eligibility`, `enforced_controls`, or
`absence_of_bypass_grants`). An invocation-confirmations object has exactly the
boolean keys `confirm_app_private`, `confirm_controls_checked`,
`accept_trust_risk`, and `confirm_private_github_free`; a key is `true` only
when that confirmation was supplied to the current invocation and is otherwise
`false`. `doctor` and `status` therefore use four `false` values; this output
does not imply another persistence store.

Every fact is an exact object with required keys `status` and `value`.
`status` is `observed`, `unknown`, or `not_performed`. With `observed`, `value`
MUST have the fact's value type and MUST NOT be `null`; with `unknown` or
`not_performed`, `value` MUST be `null`. `unknown` uniformly represents a fact
that was unavailable, stale, malformed, incomplete, or not established after
an attempted check; `not_performed` means its check was not attempted. The fact
types are:

| Fact type | Non-null `value` type when `status` is `observed` |
| --- | --- |
| integer fact | positive JSON integer |
| string fact | non-empty JSON string |
| boolean fact | JSON boolean |
| visibility fact | `public`, `private`, or `internal` |
| permissions fact | exact object with `metadata: "read"`, `contents: "write"`, and `pull_requests: "write"` |
| visibility-list fact | array of exact objects with `repository` (exact `OWNER/NAME` string) and `visibility` (`public`, `private`, or `internal`), with each active repository appearing exactly once and no other repository |

An observation object has exactly `observed_at` (a UTC timestamp in exact
`YYYY-MM-DDTHH:MM:SSZ` form, or `null`), `freshness` (`fresh`, `stale`,
`unavailable`, or `not_performed`), and `facts` (one of the exact fact-set
objects below). `fresh` means obtained during this invocation; v1 does not
persist or authorize from cached observations. Therefore non-current data is
`stale`, and absent/failed data is `unavailable`. Other timestamps in JSON use
the same exact UTC form.

| Command | Exact required keys in `facts` |
| --- | --- |
| `repo onboard` | `app_id` (integer fact), `installation_id` (integer fact), `installation_owner` (string fact), `selected_membership_complete` (boolean fact), `selected_membership_matches_proposed_inventory` (boolean fact), `candidate_repository` (string fact), `candidate_visibility` (visibility fact), `app_permissions` (permissions fact) |
| `doctor`, `status` | `app_id` (integer fact), `installation_id` (integer fact), `installation_owner` (string fact), `selected_membership_complete` (boolean fact), `selected_membership_matches_active_inventory` (boolean fact), `repository_visibilities` (visibility-list fact), `app_permissions` (permissions fact) |

For dry-run, `observed_at` is `null`, `freshness` is `not_performed`, and every
required fact has `status: "not_performed"` and `value: null`; the facts object
is not omitted or emptied. For an unavailable observation, `observed_at` is
`null`, `freshness` is `unavailable`, and facts not established by a completed
check use the uniform `unknown` representation. A stale observation has its
source timestamp, but every stale fact is `unknown` and MUST NOT authorize an
operation. Partial failed observations MAY retain only facts actually obtained
in this invocation as `observed`; all remaining facts are `unknown`.

The stable wrapper error-code registry is:

| Error code | Exit class | Use |
| --- | --- | --- |
| `INVALID_USAGE` | `usage` | Invalid command, option, value type, combination, or empty child command. |
| `UNSUPPORTED_VERSION` | `usage` | Unsupported contract, output, or inventory schema. |
| `APPROVAL_REQUIRED` | `approval_required` | `--approve` or an interactive equivalent is absent. |
| `OWNER_CONFIRMATION_REQUIRED` | `approval_required` | A required assurance or App-visibility confirmation is absent or contradictory. |
| `PROTECTED_FILE_INVALID` | `local_precondition` | Config, key, directory, link, ownership, or mode protection failed. |
| `INVENTORY_INVALID` | `local_precondition` | Inventory shape or policy-key/value invariants failed. |
| `INVENTORY_WRITE_FAILED` | `local_precondition` | The approved atomic inventory replacement could not complete. |
| `REPOSITORY_NOT_ACTIVE` | `local_precondition` | A repository is absent from active inventory. |
| `REPOSITORY_ALREADY_ACTIVE` | `local_precondition` | Planning/onboarding attempted for an active repository. |
| `LOCAL_REPOSITORY_INVALID` | `local_precondition` | Origin, branch, worktree, task, or local Git precondition failed. |
| `LOCAL_OPERATION_FAILED` | `local_precondition` | An approved local Git prepare operation failed after validation. |
| `IDENTITY_OR_SCOPE_MISMATCH` | `authorization` | Owner, App identity or credential rejection, allowlist, selected repository, visibility, or token scope mismatched. |
| `PERMISSION_MISMATCH` | `authorization` | Observed, requested, or issued permissions were rejected, missing, extra, or at the wrong level. |
| `TOKEN_MINT_SERVICE_FAILED` | `token_mint_failed` | The token-mint endpoint, transport, or GitHub service failed for `repo onboard`, `doctor`, `status`, `publish`, or `token exec`. A conclusive credential, scope, or permission rejection is instead `authorization`. |
| `OBSERVATION_UNAVAILABLE` | `observation_failed` | A required current read-only observation could not be completed. |
| `OBSERVATION_INCONSISTENT` | `observation_failed` | Current remote facts were malformed, incomplete, extra, or contradictory. |
| `PUSH_FAILED` | `remote_operation_failed` | The branch push failed before a PR operation. |
| `PR_OPERATION_FAILED` | `remote_operation_failed` | PR create/update failed without a successful push in this invocation. |
| `PUSH_SUCCEEDED_PR_FAILED` | `remote_operation_failed` | Push succeeded but PR creation/update failed. |
| `CHILD_LAUNCH_FAILED` | `child_launch_failed` | The validated child could not be launched. |
| `INTERNAL_ERROR` | `internal` | Safely redacted unexpected wrapper failure. |

Warnings use stable codes from `ASSURANCE_ENFORCED_OWNER_CHECK_REQUIRED`,
`TRUST_BASED_NO_SERVER_BOUNDARY`, `REMOTE_CHECK_NOT_PERFORMED`, and
`DEPRECATION`. A condition outside this registry is not assigned an ad hoc
code in schema v1; a new code requires a later schema version. Likewise,
additive or removed envelope, payload, warning, or error fields require a later
schema version. Consumers MUST select a supported `schema_version` rather than
infer behavior.

`token exec` is the deliberate transparent exception: after child launch it
does not wrap, parse, redact, or combine child stdout/stderr and returns the
child status exactly. Consequently `--json` applies only to classified wrapper
failures before launch; a launched child owns whether its output is JSON. The
wrapper documents this limitation in help output and does not label child
output as wrapper JSON.

## Exit classes

V1 reserves the following wrapper statuses and names:

| Status | Exit class | Meaning |
| ---: | --- | --- |
| 0 | `success` | Requested operation completed, including an explicitly reported no-op. |
| 2 | `usage` | Invalid command, option, input shape, or unsupported schema/contract version. |
| 3 | `approval_required` | Required operation approval or trust-based risk acceptance was absent or declined. |
| 4 | `local_precondition` | Protected-file, config, inventory, repository, worktree, branch, or local-tool precondition failed. |
| 5 | `authorization` | Identity, allowlist, repository scope, credential, or permission validation failed. |
| 6 | `observation_failed` | Required read-only GitHub/network observation was unavailable, stale, malformed, or inconsistent. |
| 7 | `remote_operation_failed` | Push or PR operation failed, including the classified partial publish outcome. |
| 8 | `child_launch_failed` | `token exec` validated and minted as needed but could not launch the child. |
| 9 | `token_mint_failed` | An expected token-endpoint, transport, or service failure prevented minting; authorization rejection remains class 5. |
| 1 | `internal` | Unexpected internal failure, safely redacted. |

These meanings are stable within contract v1. After `token exec` launches, any
status (including a number above) is the child's status and is not a wrapper
classification.

## Strict dry-run contract

`--dry-run` has a zero-write, zero-network meaning for every command. It MUST
NOT mutate configuration or inventory, invoke a Git command that can mutate
state, mint a token, launch a child, make any network call, push, or create or
update a pull request. It validates operator inputs and locally available facts
and reports intended actions and facts that could not be observed offline.

Read-only commands (`repo plan`, `doctor`, and `status`) MAY treat dry-run as
validation/no-op mode, but retain those guarantees and MUST label remote checks
as not performed rather than reuse stale data as authorization. `repo onboard`,
`prepare`, and `publish` report proposed writes only. `token exec --dry-run`
validates through the point before token minting and child launch and reports
both as not performed. Dry-run success never authorizes a later invocation.

## Protected local state and assurance

The local configuration/inventory is the sole local source of active approved
repositories. It and private keys live outside every Git repository in a mode
`0700` directory; files are regular, non-symlinked, single-link files with mode
`0600`. Atomic onboarding writes a protected temporary file in the same
directory, fully validates it, and uses one atomic replacement. Validation,
temporary-file, or replacement failure leaves the prior config intact and
creates no backup, journal, or rollback artifact. Real or private fleet
configuration MUST NOT be committed to Git. Tracked examples contain only
non-secret public examples.

Inventory schema v1 is the exact existing six-field JSON object. It has no
embedded version field and no extra keys:

| Field | Required v1 type and invariant |
| --- | --- |
| `app_id` | positive integer |
| `installation_id` | positive integer |
| `expected_owner` | non-empty GitHub owner string; repository arguments must match it exactly |
| `allowed_repositories` | non-empty array of unique repository-name strings, without owners |
| `repository_policies` | object keyed by exactly the names in `allowed_repositories`, with no missing or extra key |
| `private_key_path` | absolute non-empty path string to the protected key |

Each `repository_policies` value is an exact two-field object:
`assurance_mode` is `enforced` or `trust-based`, and
`trust_based_risk_accepted` is a boolean. Enforced stores `false`; trust-based
stores `true`. This policy entry is the sole persisted owner-approved assurance
declaration. There is no pending record, separate attestation store, journal,
or recovery file. The protected file rules above apply both before and after
replacement. Missing, unknown, duplicate, or contradictory inventory and
policy entries fail closed.

The six-field shape is called inventory schema v1 by this contract rather than
by an embedded discriminator. The JSON envelope's `schema_version` versions
command output, and `contract_version` identifies this behavioral contract;
neither is an inventory field or package version.

Each active repository has exactly one policy:

- `enforced`: risk acceptance is false, and an owner attests that GitHub branch
  protection or a ruleset supplies the intended server-side boundary.
- `trust-based`: permitted only for an owner-confirmed private GitHub Free
  repository, risk acceptance is true, and output always states that no
  server-side boundary exists.

The supported APIs can observe repository visibility, installation membership,
and App permissions, but not all UI/control facts. Private App visibility,
GitHub plan eligibility, applicable enforced controls, and absence of bypass
grants remain explicit owner confirmations. The CLI displays those declarations
separately from observations and never fabricates an API observation. Only the
policy mode and its required risk boolean persist; command-line confirmations
do not create another store.

## Trust and threat model

Operator-owned arguments and protected local configuration are not treated as
adversarial. They can nevertheless be malformed, stale, or mutually
inconsistent, and those cases fail closed before writes or broader access.
Repository contents, Git metadata, GitHub responses, and network observations
are untrusted and may be stale. They are validated against the protected exact
owner/repository allowlist and MUST NOT authorize another repository, broader
permissions, or a bypass.

Secret material is minimized, redacted from all tool-owned output, never
persisted by the CLI, and passed only to the intended operation or child
environment. Child programs remain responsible for their own output and use of
their environment. Local controls, skills, and operator procedure do not claim
to enforce policy against a malicious local user or replace GitHub's
server-side controls.

## Non-goals and prohibitions

V1 provides no operation for:

- GitHub App creation, installation, key creation/download, or installation
  repository enrollment/administration;
- repository settings, ruleset, branch-protection, role, or bypass changes;
- pull-request approval or merge, direct protected-branch push, or policy
  bypass;
- printing or persisting private keys, JWTs, or installation tokens;
- hidden configuration, Git, network, push, or PR writes; or
- a TypeScript arbitrary-command wrapper beyond the exact, allowlisted
  `token exec` contract above.

## Compatibility and migration

The only legacy inventory accepted by v1, and only by the migration path below,
is the exact five-field shape
containing `app_id`, `installation_id`, `expected_owner`,
`allowed_repositories`, and `private_key_path`, with
`expected_owner: "Moonbreeze"` and `allowed_repositories:
["github-agent-workflow"]`. It represents the sole public pilot; no private or
multi-repository legacy shape is accepted.

Migration is an explicit exception path on `repo onboard`, not a general
migration command or framework:

```text
github-agent repo onboard \
  --repository Moonbreeze/github-agent-workflow \
  --assurance enforced \
  --confirm-app-private \
  --confirm-controls-checked \
  --migrate-legacy \
  --approve
```

`--migrate-legacy` is rejected for every other input shape or repository. With
`--dry-run`, this invocation performs no network or write and returns
`migration_preview` with the proposed `repository_policies` entry. Without
dry-run it performs the same current read-only enrollment, complete-membership,
visibility, and exact-permission checks as normal onboarding, then atomically
adds only `repository_policies.github-agent-workflow` with enforced mode and
false risk acceptance. It returns `migrated`. Missing approval or confirmation,
failed observation, validation, temporary-file operation, or replacement
leaves the exact prior five-field file intact. There is no automatic migration,
backup/journal artifact, second legacy case, or standalone migration lifecycle.

The following are transitional, not v1-complete:

| Current entry point | V1 destination | Transitional facts |
| --- | --- | --- |
| `github-agent-pr prepare` | `github-agent prepare` | Current TypeScript behavior has local prepare safeguards, but not the complete v1 common options, JSON envelope, exit classes, or approval interface. |
| `github-agent-pr publish` | `github-agent publish` | Current TypeScript behavior pushes an agent branch and creates/updates a draft PR with the documented partial outcome, but not the complete v1 common options, JSON envelope, exit classes, or approval interface. |
| `scripts/verify-github-app-installation.py` | `github-agent doctor` (with observations also used by `status`) | Current Python verification is inspection-oriented and returns handled failures as status 2. It is not yet a TypeScript adapter. |
| `scripts/with-github-app-token.py` | `github-agent token exec` | Current Python wrapper already selects one allowlisted repository, avoids token printing/persistence, and returns the child status after launch. Handled wrapper failures return 2. It is not yet a TypeScript adapter. |

Today the TypeScript CLI maps all handled and unexpected failures to status 1;
the Python scripts map handled `BootstrapError` failures to status 2. Those are
compatibility facts, not v1 exit-class compliance. Existing entry points MAY
remain during a documented migration window, preserving their current security
constraints. Once a v1 replacement exists, they SHOULD emit a non-secret
deprecation warning naming the replacement for at least one documented release
before removal. A shim MUST NOT weaken exact repository scoping, permission
limits, credential-file checks, redaction, agent-branch restrictions, or the
no-merge boundary.

No current entry point is claimed to delegate to the future TypeScript engine.
Migration is complete only when policy decisions have one TypeScript
implementation and every retained Python or skill entry point is an adapter to
it rather than a parallel implementation.

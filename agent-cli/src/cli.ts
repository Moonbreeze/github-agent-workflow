import { loadConfig } from "./config.js";
import { AgentError, EXIT_STATUS, usage, type ExitClass } from "./error.js";
import { currentBranch, ensureClean, inspectRepository, isPreparedBranch, runProcess, taskBranch } from "./git.js";
import { prepare, publish, readBodyFile } from "./operations.js";
import { executeWithToken } from "./token.js";
import { verifyInstallation, type VerificationSummary } from "./verification.js";
import { operationReport, type OperationReport } from "./report.js";

type CommandName = "status" | "prepare" | "publish" | "token exec";
type Common = { config?: string; json: boolean; dryRun: boolean };
type Parsed =
  | (Common & { command: "status" })
  | (Common & { command: "prepare"; task: string; approve: boolean })
  | (Common & { command: "publish"; title: string; body?: string; approve: boolean })
  | (Common & { command: "token exec"; repository: string; child: string[] });

function options(args: string[], allowedValues: string[], allowedFlags: string[]): { values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>(); const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (allowedFlags.includes(item)) { if (flags.has(item)) throw usage(`Duplicate option ${item}`); flags.add(item); continue; }
    if (!allowedValues.includes(item) || values.has(item) || args[index + 1] === undefined || args[index + 1].startsWith("--")) throw usage("Invalid command arguments");
    values.set(item, args[++index]);
  }
  return { values, flags };
}

export function parseArgs(input: string[]): Parsed {
  const args = [...input]; const common: Common = { json: false, dryRun: false };
  while (args[0] === "--config" || args[0] === "--json" || args[0] === "--dry-run") {
    const option = args.shift()!;
    if (option === "--config") { if (common.config !== undefined || !args[0] || args[0].startsWith("--")) throw usage("--config requires one path"); common.config = args.shift(); }
    else if (option === "--json") { if (common.json) throw usage("Duplicate --json"); common.json = true; }
    else { if (common.dryRun) throw usage("Duplicate --dry-run"); common.dryRun = true; }
  }
  const first = args.shift();
  if (first === "status") { if (args.length) throw usage(`${first} accepts no command options`); return { ...common, command: first }; }
  if (first === "prepare") {
    const parsed = options(args, ["--task"], ["--approve"]); const task = parsed.values.get("--task");
    if (!task) throw usage("prepare requires --task TASK");
    return { ...common, command: "prepare", task, approve: parsed.flags.has("--approve") };
  }
  if (first === "publish") {
    const parsed = options(args, ["--title", "--body", "--body-file"], ["--approve"]); const title = parsed.values.get("--title");
    if (!title) throw usage("publish requires --title TITLE");
    if (parsed.values.has("--body") && parsed.values.has("--body-file")) throw usage("Use only one of --body or --body-file");
    const body = parsed.values.has("--body-file") ? readBodyFile(parsed.values.get("--body-file")!) : parsed.values.get("--body");
    return { ...common, command: "publish", title, body, approve: parsed.flags.has("--approve") };
  }
  if (first === "token" && args.shift() === "exec") {
    const separator = args.indexOf("--"); if (separator < 0) throw usage("token exec requires -- before the child command");
    const parsed = options(args.slice(0, separator), ["--repository"], []); const repository = parsed.values.get("--repository"); const child = args.slice(separator + 1);
    if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || child.length === 0) throw usage("token exec requires --repository OWNER/NAME -- COMMAND [ARGS...]");
    return { ...common, command: "token exec", repository, child };
  }
  throw usage("Command must be status, prepare, publish, or token exec");
}

const dryRun = (requested: boolean, network = false, writes = false) => ({ requested, network_performed: network, writes_performed: writes });
type Fact = { status: "observed" | "unknown" | "not_performed"; value: unknown };
const fact = (value: unknown): Fact => ({ status: "observed", value });
const unknownFact = (): Fact => ({ status: "unknown", value: null });
const declarations = (config: ReturnType<typeof loadConfig>) => ({
  repository_policies: Object.fromEntries(Object.entries(config.repositoryPolicies).map(([name, policy]) => [name, { assurance_mode: policy.assuranceMode, trust_based_risk_accepted: policy.trustBasedRiskAccepted }])),
  invocation_confirmations: { confirm_app_private: false, confirm_controls_checked: false, accept_trust_risk: false, confirm_private_github_free: false },
  unrecorded_checks: ["app_private_visibility", "github_plan_eligibility", "enforced_controls", "absence_of_bypass_grants"],
});
function observations(summary: VerificationSummary) { return { observed_at: summary.observedAt, freshness: "fresh", facts: { app_id: fact(summary.appId), installation_id: fact(summary.installationId), installation_owner: fact(summary.owner), selected_membership_complete: fact(true), selected_membership_matches_active_inventory: fact(true), repository_visibilities: fact(summary.repositories), app_permissions: fact(summary.permissions) } }; }
function unobserved(status: "not_performed" | "unknown") { const f = { status, value: null }; return { observed_at: null, freshness: status === "not_performed" ? "not_performed" : "unavailable", facts: { app_id: f, installation_id: f, installation_owner: f, selected_membership_complete: f, selected_membership_matches_active_inventory: f, repository_visibilities: f, app_permissions: f } }; }

function baseData(command: CommandName, requested: boolean): Record<string, unknown> {
  const d = dryRun(requested);
  if (command === "status") return { dry_run: d, outcome: "not_performed", local_readiness: { protected_state_valid: fact(false), repository: unknownFact(), branch: unknownFact(), worktree_clean: unknownFact(), prepared_branch: unknownFact() }, remote_observations: unobserved("not_performed"), owner_declarations: { repository_policies: {}, invocation_confirmations: { confirm_app_private: false, confirm_controls_checked: false, accept_trust_risk: false, confirm_private_github_free: false }, unrecorded_checks: [] } };
  if (command === "prepare") return { dry_run: d, repository: null, task: null, branch: null, assurance_mode: null, outcome: "not_performed", local_changes: [] };
  if (command === "publish") return { dry_run: d, repository: null, branch: null, outcome: "not_performed", push_succeeded: false, pr_succeeded: false, pull_request_url: null };
  return { dry_run: d, repository: null, outcome: "not_performed", token_minted: false, child_launched: false };
}

async function dispatch(parsed: Parsed, report: OperationReport): Promise<Record<string, unknown> | number> {
  const config = loadConfig(parsed.config);
  report.protectedStateValid = true; report.checks.push("protected_state");
  if (parsed.command === "status") {
    report.ownerDeclarations = declarations(config);
    if (parsed.dryRun) {
      const common = { dry_run: dryRun(true), outcome: "not_performed", remote_observations: unobserved("not_performed"), owner_declarations: declarations(config) };
      let repository: Fact = unknownFact(), branch: Fact = unknownFact(), clean: Fact = unknownFact(), prepared: Fact = unknownFact();
      try {
        const repo = await inspectRepository(config); repository = fact(`${repo.owner}/${repo.name}`);
        const branchResult = await runProcess("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo.root });
        const statusResult = await runProcess("git", ["status", "--porcelain"], { cwd: repo.root });
        if (branchResult.code === 0 && branchResult.stdout.trim()) { const value = branchResult.stdout.trim(); branch = fact(value); prepared = fact(isPreparedBranch(value)); }
        if (statusResult.code === 0) clean = fact(statusResult.stdout.trim() === "");
      } catch { /* unavailable local facts stay unknown */ }
      return { ...common, local_readiness: { protected_state_valid: fact(true), repository, branch, worktree_clean: clean, prepared_branch: prepared } };
    }
    const summary = await verifyInstallation(config, undefined, undefined, report);
    let repository: Fact = unknownFact(), branch: Fact = unknownFact(), clean: Fact = unknownFact(), prepared: Fact = unknownFact();
    try {
      const repo = await inspectRepository(config); repository = fact(`${repo.owner}/${repo.name}`);
      const branchResult = await runProcess("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo.root });
      const statusResult = await runProcess("git", ["status", "--porcelain"], { cwd: repo.root });
      if (branchResult.code === 0 && branchResult.stdout.trim()) { const value = branchResult.stdout.trim(); branch = fact(value); prepared = fact(isPreparedBranch(value)); }
      if (statusResult.code === 0) clean = fact(statusResult.stdout.trim() === "");
    } catch { /* unavailable local facts stay unknown */ }
    const ready = repository.status === "observed" && branch.status === "observed" && clean.value === true && prepared.value === true;
    return { dry_run: dryRun(false, true), outcome: ready ? "ready" : "not_ready", local_readiness: { protected_state_valid: fact(true), repository, branch, worktree_clean: clean, prepared_branch: prepared }, remote_observations: observations(summary), owner_declarations: declarations(config) };
  }
  if (parsed.command === "prepare") {
    const repo = await inspectRepository(config); const branch = taskBranch(parsed.task); await ensureClean(repo); report.repository = `${repo.owner}/${repo.name}`; report.branch = branch; report.checks.push("repository", "worktree", "task");
    if (parsed.dryRun) {
      const current = await runProcess("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo.root });
      if (current.stdout.trim() === branch) report.localChanges.push({ operation: "switch_branch", outcome: "unchanged", target: branch });
      else { const exists = await runProcess("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo.root }); report.localChanges.push({ operation: exists.code === 0 ? "switch_branch" : "create_branch", outcome: "not_performed", target: branch }); }
      report.localChanges.push({ operation: "set_git_user_name", outcome: "not_performed", target: null }, { operation: "set_git_user_email", outcome: "not_performed", target: null });
      return { dry_run: dryRun(true), repository: report.repository, task: parsed.task, branch, assurance_mode: config.repositoryPolicies[repo.name].assuranceMode, outcome: "not_performed", local_changes: report.localChanges };
    }
    if (!parsed.approve) throw new AgentError("prepare requires --approve", "APPROVAL_REQUIRED", "approval_required");
    await prepare(parsed.task, parsed.config, { ...(parsed.json ? { notice: () => {} } : {}), report });
    const changed = report.localChanges.some(change => change.outcome === "changed");
    return { dry_run: dryRun(false, report.networkAttempted, changed), repository: report.repository, task: parsed.task, branch, assurance_mode: config.repositoryPolicies[repo.name].assuranceMode, outcome: changed ? "changed" : "unchanged", local_changes: report.localChanges };
  }
  if (parsed.command === "publish") {
    const repo = await inspectRepository(config); await ensureClean(repo); const branch = await currentBranch(repo);
    report.repository = `${repo.owner}/${repo.name}`; report.branch = branch; report.checks.push("repository", "worktree", "branch");
    const data = { dry_run: dryRun(parsed.dryRun), repository: report.repository, branch, outcome: parsed.dryRun ? "not_performed" : "unchanged", push_succeeded: false, pr_succeeded: false, pull_request_url: null };
    if (parsed.dryRun) return data;
    if (!parsed.approve) throw new AgentError("publish requires --approve", "APPROVAL_REQUIRED", "approval_required");
    const result = await publish(parsed.title, parsed.body, parsed.config, { ...(parsed.json ? { notice: () => {} } : {}), report }); return { ...data, dry_run: dryRun(false, report.networkAttempted, report.pushSucceeded || report.prSucceeded), outcome: result, push_succeeded: report.pushSucceeded, pr_succeeded: report.prSucceeded };
  }
  if (parsed.command !== "token exec") throw new AgentError("Unexpected command dispatch", "INTERNAL_ERROR", "internal");
  const [owner, name] = parsed.repository.split("/");
  if (owner !== config.expectedOwner || !config.allowedRepositories.includes(name)) throw new AgentError("Requested repository is not active", "REPOSITORY_NOT_ACTIVE", "local_precondition");
  if (parsed.dryRun) return { dry_run: dryRun(true), repository: parsed.repository, outcome: "not_performed", token_minted: false, child_launched: false };
  report.repository = parsed.repository;
  const result = await executeWithToken(config, name, parsed.child, undefined, undefined, undefined, report);
  if (result.signal) { process.kill(process.pid, result.signal); return 1; }
  return result.code ?? 1;
}

export function failureEnvelope(command: CommandName | null, requested: boolean, error: AgentError, observed: OperationReport, task: string | null = null) {
  const data = command ? baseData(command, requested) : { dry_run: dryRun(requested) } as Record<string, unknown>;
  data.dry_run = dryRun(requested, observed.networkAttempted, observed.localChanges.some(change => change.outcome === "changed") || observed.pushSucceeded || observed.prSucceeded);
  if (command === "prepare") { data.repository = observed.repository; data.branch = observed.branch; data.task = task; data.local_changes = observed.localChanges; data.outcome = observed.localChanges.some(change => change.outcome === "changed") ? "partial_local_change" : "not_performed"; }
  if (command === "publish") { data.repository = observed.repository; data.branch = observed.branch; data.push_succeeded = observed.pushSucceeded; data.pr_succeeded = observed.prSucceeded; data.outcome = error.code === "PUSH_SUCCEEDED_PR_FAILED" ? "push_succeeded_pr_failed" : error.code === "PUSH_FAILED" ? "push_failed" : observed.pushSucceeded ? "pr_failed" : "not_performed"; }
  if (command === "token exec") { data.repository = observed.repository; data.token_minted = observed.tokenMinted; data.child_launched = observed.childLaunched; data.outcome = "not_launched"; }
  if (command === "status") {
    if (observed.protectedStateValid) {
      const readiness = data.local_readiness as Record<string, unknown>; readiness.protected_state_valid = fact(true);
      if (observed.ownerDeclarations) data.owner_declarations = observed.ownerDeclarations;
    }
    if (observed.networkAttempted) data.remote_observations = unobserved("unknown");
  }
  const reportDetails = { checks: observed.checks, network_attempted: observed.networkAttempted, token_minted: observed.tokenMinted, repository: observed.repository, branch: observed.branch, local_changes: observed.localChanges, push_succeeded: observed.pushSucceeded, pr_succeeded: observed.prSucceeded, child_launched: observed.childLaunched, protected_state_valid: observed.protectedStateValid };
  return { contract_version: 1, schema_version: 1, command, ok: false, exit_class: error.exitClass, data, warnings: [], error: { code: error.code, message: error.message, details: { ...error.details, operation_report: reportDetails } } };
}

function parseFailureContext(args: string[]): { json: boolean; dryRun: boolean; command: CommandName | null } {
  let index = 0, json = false, requestedDryRun = false;
  while (index < args.length) {
    if (args[index] === "--json") { json = true; index++; continue; }
    if (args[index] === "--dry-run") { requestedDryRun = true; index++; continue; }
    if (args[index] === "--config" && args[index + 1] && !args[index + 1].startsWith("--")) { index += 2; continue; }
    break;
  }
  const first = args[index]; const command = first === "token" && args[index + 1] === "exec" ? "token exec" : first === "status" || first === "prepare" || first === "publish" ? first : null;
  return { json, dryRun: requestedDryRun, command };
}
export async function main(args = process.argv.slice(2)): Promise<number> {
  let parsed: Parsed | undefined; const context = parseFailureContext(args); const report = operationReport();
  try {
    parsed = parseArgs(args);
    const result = await dispatch(parsed, report);
    if (typeof result === "number") return result;
    if (parsed.json) process.stdout.write(JSON.stringify({ contract_version: 1, schema_version: 1, command: parsed.command, ok: true, exit_class: "success", data: result, warnings: [], error: null }) + "\n");
    else if (parsed.command === "status") process.stdout.write(`status: ${result.outcome}; checks=${report.checks.join(",") || "installation"}; network_attempted=${report.networkAttempted}\n`);
    else if (parsed.command === "prepare") process.stdout.write(`prepare: ${result.outcome}; repository=${report.repository}; branch=${report.branch}; local_changes=${report.localChanges.filter(change => change.outcome === "changed").length}\n`);
    else process.stdout.write(`publish: ${result.outcome}; repository=${report.repository}; branch=${report.branch}; token_minted=${report.tokenMinted}; push_succeeded=${report.pushSucceeded}; pr_succeeded=${report.prSucceeded}\n`);
    return 0;
  } catch (unknown) {
    const error = unknown instanceof AgentError ? unknown : new AgentError("Unexpected internal failure", "INTERNAL_ERROR", "internal");
    const command = parsed?.command ?? context.command; const observed = error.report ?? report;
    const envelope = failureEnvelope(command, parsed?.dryRun ?? context.dryRun, error, observed, parsed?.command === "prepare" ? parsed.task : null);
    if (context.json || parsed?.json) process.stdout.write(JSON.stringify(envelope) + "\n");
    else {
      const ownerDeclarations = command === "status" && observed.ownerDeclarations ? JSON.stringify(observed.ownerDeclarations) : observed.ownerDeclarations ? "available" : "unavailable";
      process.stderr.write(`${error.code} (${error.exitClass}): ${error.message}\nEffects: protected_state_valid=${observed.protectedStateValid}, owner_declarations=${ownerDeclarations}, repository=${observed.repository ?? "unknown"}, branch=${observed.branch ?? "unknown"}, checks=${observed.checks.join(",") || "none"}, network_attempted=${observed.networkAttempted}, token_minted=${observed.tokenMinted}, local_changes=${observed.localChanges.filter(change => change.outcome === "changed").length}, push_succeeded=${observed.pushSucceeded}, pr_succeeded=${observed.prSucceeded}, child_launched=${observed.childLaunched}.\n`);
    }
    return EXIT_STATUS[error.exitClass as ExitClass];
  }
}

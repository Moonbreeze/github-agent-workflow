import { readFileSync } from "node:fs";
import { AgentError } from "./error.js";
import { apiRequest, createAppJwt, mintCommandToken, type Request } from "./auth.js";
import { currentBranch, ensureClean, inspectRepository, pushBranch, setLocalIdentity, switchAgentBranch, taskBranch, type Runner, runProcess } from "./git.js";
import { loadConfig } from "./config.js";
import { createOrUpdatePullRequest } from "./pr.js";
import { operationReport, type OperationReport } from "./report.js";

export interface Dependencies { runner?: Runner; request?: Request; cwd?: string; notice?: (message: string) => void; report?: OperationReport; }

function emitAssuranceNotice(mode: "enforced" | "trust-based", notice = console.error): void {
  notice(mode === "enforced"
    ? "Assurance mode: enforced. Server-side controls still require owner verification."
    : "Assurance mode: trust-based. There is no server-side security boundary; this risk was explicitly accepted by the owner.");
}

export async function prepare(task: string, configPath?: string, deps: Dependencies = {}): Promise<void> {
  const report = deps.report ?? operationReport();
  try {
  const runner = deps.runner ?? runProcess;
  const config = loadConfig(configPath, deps.cwd);
  const repo = await inspectRepository(config, runner, deps.cwd);
  report.repository = `${repo.owner}/${repo.name}`; report.checks.push("repository", "worktree");
  emitAssuranceNotice(config.repositoryPolicies[repo.name].assuranceMode, deps.notice);
  const branch = taskBranch(task);
  await ensureClean(repo, runner);
  const jwt = createAppJwt(config);
  report.networkAttempted = true;
  const app = await (deps.request ?? apiRequest)("GET", "/app", jwt);
  if (!app || typeof app !== "object" || Array.isArray(app)) throw new AgentError("GitHub App response is invalid", "OBSERVATION_INCONSISTENT", "observation_failed");
  const data = app as Record<string, unknown>;
  const owner = data.owner;
  if (!Number.isSafeInteger(data.id) || typeof data.slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(data.slug) || !owner || typeof owner !== "object" || Array.isArray(owner) || typeof (owner as Record<string, unknown>).login !== "string") throw new AgentError("GitHub App response is invalid", "OBSERVATION_INCONSISTENT", "observation_failed");
  if (data.id !== config.appId || (owner as Record<string, unknown>).login !== config.expectedOwner) throw new AgentError("GitHub App identity does not match configuration", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  report.checks.push("app_identity"); report.branch = branch;
  await switchAgentBranch(repo, branch, runner, report);
  await setLocalIdentity(repo, data.slug, config.appId, runner, report);
  } catch (error) { if (error instanceof AgentError) throw error.withReport(report); throw error; }
}

export async function publish(title: string, body: string | undefined, configPath?: string, deps: Dependencies = {}): Promise<"created" | "updated"> {
  const report = deps.report ?? operationReport();
  try {
  const runner = deps.runner ?? runProcess;
  const request = deps.request ?? apiRequest;
  const config = loadConfig(configPath, deps.cwd);
  const repo = await inspectRepository(config, runner, deps.cwd);
  report.repository = `${repo.owner}/${repo.name}`; report.checks.push("repository", "worktree", "branch");
  emitAssuranceNotice(config.repositoryPolicies[repo.name].assuranceMode, deps.notice);
  await ensureClean(repo, runner);
  const branch = await currentBranch(repo, runner);
  report.branch = branch;
  const jwt = createAppJwt(config);
  report.networkAttempted = true;
  const appResponse = await request("GET", "/app", jwt);
  if (!appResponse || typeof appResponse !== "object" || Array.isArray(appResponse)) throw new AgentError("GitHub App response is invalid", "OBSERVATION_INCONSISTENT", "observation_failed");
  const app = appResponse as Record<string, unknown>; const owner = app.owner;
  if (!Number.isSafeInteger(app.id) || !owner || typeof owner !== "object" || Array.isArray(owner) || typeof (owner as Record<string, unknown>).login !== "string") throw new AgentError("GitHub App response is invalid", "OBSERVATION_INCONSISTENT", "observation_failed");
  if (app.id !== config.appId || (owner as Record<string, unknown>).login !== config.expectedOwner) throw new AgentError("GitHub App identity does not match configuration", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  report.checks.push("app_identity");
  const token = await mintCommandToken(config, jwt, repo.name, request, report);
  await pushBranch(repo, branch, token, runner);
  report.pushSucceeded = true;
  try {
    const metadata = await request("GET", `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, token);
    const base = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).default_branch : undefined;
    if (typeof base !== "string" || !base) throw new AgentError("GitHub repository metadata has no valid default branch");
    const result = await createOrUpdatePullRequest(repo, branch, base, { title, body }, token, request); report.prSucceeded = true; return result;
  } catch (error) {
    throw new AgentError("Push succeeded but the pull request operation failed; rerun approved publish to reconcile it", "PUSH_SUCCEEDED_PR_FAILED", "remote_operation_failed", { branch, push_succeeded: true }).withReport(report);
  }
  } catch (error) { if (error instanceof AgentError) throw error.withReport(report); throw error; }
}

export function readBodyFile(value: string): string {
  try { return readFileSync(value, "utf8"); } catch { throw new AgentError("Body file is not readable"); }
}

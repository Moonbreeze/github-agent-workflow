import { AgentError } from "./error.js";
import { apiRequest, COMMAND_PERMISSIONS, createAppJwt, mintInspectionToken, type Request } from "./auth.js";
import type { Config } from "./config.js";
import type { OperationReport } from "./report.js";

export interface VerificationSummary {
  appId: number;
  installationId: number;
  owner: string;
  repositories: Array<{ repository: string; visibility: "public" | "private" | "internal" }>;
  permissions: typeof COMMAND_PERMISSIONS;
  observedAt: string;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AgentError(`GitHub ${label} response is invalid`, "OBSERVATION_INCONSISTENT", "observation_failed");
  return value as Record<string, unknown>;
}

function exactPermissions(value: unknown, label: string): void {
  const permissions = record(value, `${label} permissions`);
  if (JSON.stringify(Object.keys(permissions).sort()) !== JSON.stringify(Object.keys(COMMAND_PERMISSIONS).sort()) || Object.entries(COMMAND_PERMISSIONS).some(([key, level]) => permissions[key] !== level)) {
    throw new AgentError(`GitHub ${label} permissions do not exactly match configured permissions`, "PERMISSION_MISMATCH", "authorization");
  }
}

export async function verifyInstallation(config: Config, request: Request = apiRequest, suppliedJwt?: string, report?: OperationReport): Promise<VerificationSummary> {
  const jwt = suppliedJwt ?? createAppJwt(config);
  const inspectionToken = await mintInspectionToken(config, jwt, request, report);
  if (report) report.networkAttempted = true;
  const app = record(await request("GET", "/app", jwt), "App");
  const installation = record(await request("GET", `/app/installations/${config.installationId}`, jwt), "installation");
  const appOwner = record(app.owner, "App owner");
  const installationOwner = record(installation.account, "installation owner");
  if (app.id !== config.appId || appOwner.login !== config.expectedOwner || installation.id !== config.installationId || installationOwner.login !== config.expectedOwner) {
    throw new AgentError("GitHub App or installation identity does not match configuration", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  }
  if (installation.repository_selection !== "selected") throw new AgentError("GitHub installation is not in selected-repositories mode", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  exactPermissions(app.permissions, "App");
  exactPermissions(installation.permissions, "installation");
  report?.checks.push("app_identity", "installation_identity", "selected_repository_mode", "app_permissions", "installation_permissions");

  const found: Array<{ repository: string; visibility: "public" | "private" | "internal" }> = [];
  let total: number | undefined;
  for (let page = 1; total === undefined || found.length < total; page++) {
    const response = record(await request("GET", `/installation/repositories?per_page=100&page=${page}`, inspectionToken), "repository inventory");
    const repositories = response.repositories;
    const pageTotal = response.total_count;
    if (!Array.isArray(repositories) || !Number.isSafeInteger(pageTotal) || (pageTotal as number) < 0 || repositories.length > 100 || (total !== undefined && total !== pageTotal) || (repositories.length === 0 && found.length < (pageTotal as number))) {
      throw new AgentError("GitHub repository inventory is incomplete or malformed", "OBSERVATION_INCONSISTENT", "observation_failed");
    }
    total = pageTotal as number;
    for (const item of repositories) {
      const repository = record(item, "repository");
      const fullName = repository.full_name;
      const visibility = repository.visibility ?? (repository.private === true ? "private" : repository.private === false ? "public" : undefined);
      if (typeof fullName !== "string" || (visibility !== "public" && visibility !== "private" && visibility !== "internal")) throw new AgentError("GitHub repository inventory is malformed", "OBSERVATION_INCONSISTENT", "observation_failed");
      found.push({ repository: fullName, visibility });
    }
    if (found.length > total) throw new AgentError("GitHub repository inventory count is inconsistent", "OBSERVATION_INCONSISTENT", "observation_failed");
  }
  const expected = config.allowedRepositories.map(name => `${config.expectedOwner}/${name}`).sort();
  const actual = found.map(item => item.repository).sort();
  if (total !== found.length || new Set(actual).size !== actual.length || JSON.stringify(actual) !== JSON.stringify(expected)) throw new AgentError("Selected repository inventory does not exactly match the active allowlist", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  for (const item of found) {
    const name = item.repository.slice(config.expectedOwner.length + 1);
    if (config.repositoryPolicies[name]?.assuranceMode === "trust-based" && item.visibility !== "private") throw new AgentError("Trust-based assurance is permitted only for private repositories", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  }
  report?.checks.push("selected_repository_inventory", "repository_visibility");
  return { appId: config.appId, installationId: config.installationId, owner: config.expectedOwner, repositories: found.sort((a, b) => a.repository.localeCompare(b.repository)), permissions: COMMAND_PERMISSIONS, observedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
}

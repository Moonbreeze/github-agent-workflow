import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { AgentError } from "./error.js";
import type { Config } from "./config.js";
import type { OperationReport } from "./report.js";

export const COMMAND_PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write" } as const;
export const INSPECTION_PERMISSIONS = { metadata: "read" } as const;
export type Request = (method: string, path: string, token: string, payload?: object) => Promise<unknown>;

function b64url(value: string | Buffer): string { return Buffer.from(value).toString("base64url"); }

export function createAppJwt(config: Config, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.appId }));
  const input = `${header}.${payload}`;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(input);
    signer.end();
    return `${input}.${signer.sign(readFileSync(config.privateKeyPath)).toString("base64url")}`;
  } catch { throw new AgentError("Unable to sign the GitHub App JWT"); }
}

export const apiRequest: Request = async (method, apiPath, token, payload) => {
  if (!apiPath.startsWith("/")) throw new AgentError("Invalid internal GitHub API path");
  let response: Response;
  try {
    response = await fetch(`https://api.github.com${apiPath}`, {
      method,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-agent", ...(payload ? { "Content-Type": "application/json" } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch { throw new AgentError("GitHub API request failed (network error)", "OBSERVATION_UNAVAILABLE", "observation_failed"); }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new AgentError(`GitHub rejected the App credential or scope (HTTP ${response.status})`, "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
    throw new AgentError(`GitHub API request failed (HTTP ${response.status})`, "OBSERVATION_UNAVAILABLE", "observation_failed");
  }
  try { return await response.json(); } catch { throw new AgentError("GitHub API returned an invalid response", "OBSERVATION_INCONSISTENT", "observation_failed"); }
};

function responseRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AgentError("GitHub token response is malformed", "OBSERVATION_INCONSISTENT", "observation_failed");
  return value as Record<string, unknown>;
}

function validatePermissions(value: unknown, expected: Record<string, string>): void {
  const permissions = responseRecord(value);
  if (JSON.stringify(Object.keys(permissions).sort()) !== JSON.stringify(Object.keys(expected).sort()) || Object.entries(expected).some(([key, level]) => permissions[key] !== level)) throw new AgentError("Issued token permissions do not exactly match the requested permissions", "PERMISSION_MISMATCH", "authorization");
}

export async function mintCommandToken(config: Config, jwt: string, repository: string, request: Request = apiRequest, report?: OperationReport): Promise<string> {
  if (!config.allowedRepositories.includes(repository)) throw new AgentError("Requested repository is not in the configured allowlist", "REPOSITORY_NOT_ACTIVE", "local_precondition");
  let result: unknown;
  try { if (report) report.networkAttempted = true; result = await request("POST", `/app/installations/${config.installationId}/access_tokens`, jwt, { repositories: [repository], permissions: COMMAND_PERMISSIONS }); }
  catch (error) { if (error instanceof AgentError && error.exitClass === "authorization") throw error; throw new AgentError("GitHub installation token service failed", "TOKEN_MINT_SERVICE_FAILED", "token_mint_failed"); }
  const response = responseRecord(result);
  const token = response.token;
  if (typeof token !== "string" || !token) throw new AgentError("GitHub API did not return an installation token", "TOKEN_MINT_SERVICE_FAILED", "token_mint_failed");
  if (report) report.tokenMinted = true;
  validatePermissions(response.permissions, COMMAND_PERMISSIONS);
  const repositories = response.repositories;
  const expected = `${config.expectedOwner}/${repository}`;
  if (!Array.isArray(repositories) || repositories.length !== 1 || !repositories[0] || typeof repositories[0] !== "object" || (repositories[0] as Record<string, unknown>).full_name !== expected) throw new AgentError("Issued token repository scope does not exactly match the requested repository", "IDENTITY_OR_SCOPE_MISMATCH", "authorization");
  report?.checks.push("token_permissions", "token_repository_scope");
  return token;
}

export async function mintInspectionToken(config: Config, jwt: string, request: Request = apiRequest, report?: OperationReport): Promise<string> {
  let result: unknown;
  try { if (report) report.networkAttempted = true; result = await request("POST", `/app/installations/${config.installationId}/access_tokens`, jwt, { permissions: INSPECTION_PERMISSIONS }); }
  catch (error) { if (error instanceof AgentError && error.exitClass === "authorization") throw error; throw new AgentError("GitHub inspection token service failed", "TOKEN_MINT_SERVICE_FAILED", "token_mint_failed"); }
  const response = responseRecord(result);
  const token = response.token;
  if (typeof token !== "string" || !token) throw new AgentError("GitHub API did not return an inspection token", "TOKEN_MINT_SERVICE_FAILED", "token_mint_failed");
  if (report) report.tokenMinted = true;
  validatePermissions(response.permissions, INSPECTION_PERMISSIONS);
  report?.checks.push("inspection_token_permissions");
  return token;
}

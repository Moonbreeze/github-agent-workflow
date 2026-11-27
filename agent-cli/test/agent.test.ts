import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import test from "node:test";
import { COMMAND_PERMISSIONS, INSPECTION_PERMISSIONS, mintCommandToken } from "../src/auth.js";
import { loadConfig, type Config } from "../src/config.js";
import { AgentError } from "../src/error.js";
import { assertPushableBranch, inspectRepository, isPreparedBranch, parseOrigin, pushBranch, setLocalIdentity, taskBranch, type Repository, type Runner } from "../src/git.js";
import { createOrUpdatePullRequest } from "../src/pr.js";
import { failureEnvelope, main, parseArgs } from "../src/cli.js";
import { prepare, publish } from "../src/operations.js";
import { executeWithToken } from "../src/token.js";
import { verifyInstallation } from "../src/verification.js";
import { operationReport } from "../src/report.js";

function fixture(): { root: string; configPath: string; key: string; data: Record<string, unknown> } {
  const root = mkdtempSync(path.join(tmpdir(), "agent-cli-"));
  const credentials = path.join(root, "credentials");
  mkdirSync(credentials, { mode: 0o700 });
  const key = path.join(credentials, "app.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const configPath = path.join(credentials, "config.json");
  const data = { app_id: 123, installation_id: 456, expected_owner: "Moonbreeze", allowed_repositories: ["github-agent-workflow"], repository_policies: { "github-agent-workflow": { assurance_mode: "enforced", trust_based_risk_accepted: false } }, private_key_path: key };
  writeFileSync(configPath, JSON.stringify(data), { mode: 0o600 });
  const cwd = path.join(root, "work"); mkdirSync(cwd);
  return { root: cwd, configPath, key, data };
}

test("strict config accepts only the fixed schema and allowlist", () => {
  const good = fixture();
  const loaded = loadConfig(good.configPath, good.root);
  assert.equal(loaded.appId, 123);
  assert.deepEqual(loaded.repositoryPolicies["github-agent-workflow"], { assuranceMode: "enforced", trustBasedRiskAccepted: false });
  const { repository_policies: _removed, ...legacy } = good.data;
  writeFileSync(good.configPath, JSON.stringify(legacy)); chmodSync(good.configPath, 0o600);
  assert.throws(() => loadConfig(good.configPath, good.root), /Legacy five-field/);
  for (const changed of [{ ...good.data, extra: true }, { ...good.data, app_id: "123" }, { ...good.data, expected_owner: "Other" }, { ...good.data, allowed_repositories: ["other"] }]) {
    writeFileSync(good.configPath, JSON.stringify(changed), { mode: 0o600 }); chmodSync(good.configPath, 0o600);
    assert.throws(() => loadConfig(good.configPath, good.root), AgentError);
  }
});

test("multi-repository policies are normalized and invalid policies are rejected", () => {
  const good = fixture();
  const policies = {
    "github-agent-workflow": { assurance_mode: "enforced", trust_based_risk_accepted: false },
    "private-repo": { assurance_mode: "trust-based", trust_based_risk_accepted: true },
  };
  const multi = { ...good.data, allowed_repositories: ["github-agent-workflow", "private-repo"], repository_policies: policies };
  writeFileSync(good.configPath, JSON.stringify(multi)); chmodSync(good.configPath, 0o600);
  assert.equal(loadConfig(good.configPath, good.root).repositoryPolicies["private-repo"].assuranceMode, "trust-based");
  for (const changed of [
    { ...good.data, allowed_repositories: ["one", "two"] },
    { ...good.data, allowed_repositories: ["same", "same"], repository_policies: {} },
    { ...good.data, allowed_repositories: ["bad/name"], repository_policies: {} },
    { ...good.data, repository_policies: {} },
    { ...good.data, repository_policies: { "github-agent-workflow": { assurance_mode: "trust-based", trust_based_risk_accepted: false } } },
    { ...good.data, repository_policies: { "github-agent-workflow": { assurance_mode: "unknown", trust_based_risk_accepted: false } } },
    { ...good.data, repository_policies: { "github-agent-workflow": { assurance_mode: "enforced", trust_based_risk_accepted: 0 } } },
    { ...good.data, repository_policies: { "github-agent-workflow": { assurance_mode: "enforced", trust_based_risk_accepted: false, extra: true } } },
  ]) {
    writeFileSync(good.configPath, JSON.stringify(changed)); chmodSync(good.configPath, 0o600);
    assert.throws(() => loadConfig(good.configPath, good.root), AgentError);
  }
});

test("credential modes, symlinks, and hard links are rejected", () => {
  const insecure = fixture(); chmodSync(insecure.configPath, 0o644);
  assert.throws(() => loadConfig(insecure.configPath, insecure.root), /Insecure/);
  const linked = fixture(); linkSync(linked.configPath, path.join(path.dirname(linked.configPath), "copy.json"));
  assert.throws(() => loadConfig(linked.configPath, linked.root), /hard links/);
  const symlinked = fixture(); const target = path.join(path.dirname(symlinked.configPath), "target.pem");
  writeFileSync(target, "key", { mode: 0o600 }); symlinkSync(target, path.join(path.dirname(symlinked.configPath), "alias.pem"));
  symlinked.data.private_key_path = path.join(path.dirname(symlinked.configPath), "alias.pem"); writeFileSync(symlinked.configPath, JSON.stringify(symlinked.data)); chmodSync(symlinked.configPath, 0o600);
  assert.throws(() => loadConfig(symlinked.configPath, symlinked.root), /symbolic links/);
  for (const special of [0o4000, 0o2000, 0o1000]) {
    const fileMode = fixture(); chmodSync(fileMode.configPath, 0o600 | special);
    assert.throws(() => loadConfig(fileMode.configPath, fileMode.root), /Insecure/);
    const directoryMode = fixture(); chmodSync(path.dirname(directoryMode.configPath), 0o700 | special);
    assert.throws(() => loadConfig(directoryMode.configPath, directoryMode.root), /Insecure/);
  }
});

test("symlink checks preserve relative and tilde dot-dot components", () => {
  const relative = fixture();
  symlinkSync(relative.root, path.join(relative.root, "jump"));
  assert.throws(() => loadConfig("jump/../credentials/config.json", relative.root), /symbolic links/);

  const name = `agent-cli-link-${process.pid}-${Date.now()}`;
  const homeLink = path.join(homedir(), name);
  symlinkSync(relative.root, homeLink);
  try {
    assert.throws(() => loadConfig(`~/${name}/../credentials/config.json`, relative.root), /symbolic links/);
  } finally {
    rmSync(homeLink);
  }
});

const config: Config = { appId: 123, installationId: 456, expectedOwner: "Moonbreeze", allowedRepositories: ["github-agent-workflow"], repositoryPolicies: { "github-agent-workflow": { assuranceMode: "enforced", trustBasedRiskAccepted: false } }, privateKeyPath: "/secure/key", path: "/secure/config" };

test("origin parsing and repository allowlist are exact", async () => {
  assert.throws(() => parseOrigin("git@github.com:Moonbreeze/github-agent-workflow.git"), /HTTPS/);
  assert.throws(() => parseOrigin("ssh://git@github.com/Moonbreeze/github-agent-workflow.git"), /HTTPS/);
  assert.deepEqual(parseOrigin("https://github.com/Moonbreeze/github-agent-workflow.git"), { owner: "Moonbreeze", name: "github-agent-workflow" });
  assert.throws(() => parseOrigin("https://example.com/Moonbreeze/github-agent-workflow"), AgentError);
  const runner: Runner = async (_command, args) => ({ code: 0, stdout: args[0] === "rev-parse" ? "/repo\n" : "https://github.com/Moonbreeze/other.git\n" });
  await assert.rejects(inspectRepository(config, runner), /allowlist/);
});

test("repository inspection rejects push destinations and rewrites before authentication", async () => {
  const inspectWith = async (configResult: (args: string[]) => { code: number; stdout: string }) => inspectRepository(config, async (_command, args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: "/repo\n" };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\n" };
    return configResult(args);
  });
  await assert.rejects(inspectWith(args => args.includes("remote.origin.pushurl")
    ? { code: 0, stdout: "ssh://attacker.example/repo\n" }
    : { code: 1, stdout: "" }), /push URL/);
  await assert.rejects(inspectWith(args => args.includes("--get-regexp")
    ? { code: 0, stdout: "url.ssh://attacker.example/.pushinsteadof https://github.com/\n" }
    : { code: 1, stdout: "" }), /rewrites/);
});

test("repository inspection rejects an additional SSH origin URL", async () => {
  const calls: string[][] = [];
  const runner: Runner = async (_command, args) => {
    calls.push(args);
    if (args[0] === "rev-parse") return { code: 0, stdout: "/repo\n" };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\ngit@github.com:Moonbreeze/github-agent-workflow.git\n" };
    return { code: 1, stdout: "" };
  };
  await assert.rejects(inspectRepository(config, runner), /exactly one URL/);
  assert.deepEqual(calls[1], ["remote", "get-url", "--all", "origin"]);
});

test("repository inspection detects Git-canonicalized lowercase URL rewrites", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-cli-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runGit = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  runGit(["init"]);
  runGit(["remote", "add", "origin", "https://github.com/Moonbreeze/github-agent-workflow.git"]);
  runGit(["config", "--local", "url.ssh://attacker.example/.pushInsteadOf", "https://github.com/"]);
  await assert.rejects(inspectRepository(config, undefined, root), /rewrites/);
});

test("task and protected branch guards reject invalid targets locally", () => {
  assert.equal(taskBranch("issue-123"), "agent/issue-123");
  for (const value of ["Main", "bad/slug", "-bad", "main", "master", "feature/x"]) {
    if (value === "main" || value === "master" || value.includes("/")) assert.throws(() => assertPushableBranch(value), AgentError);
    else assert.throws(() => taskBranch(value), AgentError);
  }
  assert.equal(isPreparedBranch("agent/task"), true);
  for (const value of ["agent/", "agent/task/extra", "agent/Bad", "agent/-bad"]) assert.equal(isPreparedBranch(value), false);
});

test("publish completes repository and branch guards before auth or network", async () => {
  const local = fixture(); let networkCalls = 0;
  const runner: Runner = async (_command, args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: `${local.root}\n` };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\n" };
    if (args[0] === "config") return { code: 1, stdout: "" };
    if (args[0] === "status") return { code: 0, stdout: "" };
    if (args[0] === "symbolic-ref") return { code: 0, stdout: "main\n" };
    throw new Error("unexpected command");
  };
  await assert.rejects(publish("Title", undefined, local.configPath, { cwd: local.root, runner, request: async () => { networkCalls++; return {}; } }), /valid agent/);
  assert.equal(networkCalls, 0);
});

test("prepare rejects an invalid task before branch changes, auth, or network", async () => {
  const local = fixture(); let networkCalls = 0; const calls: string[][] = [];
  const runner: Runner = async (_command, args) => {
    calls.push(args);
    if (args[0] === "rev-parse") return { code: 0, stdout: `${local.root}\n` };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\n" };
    if (args[0] === "config") return { code: 1, stdout: "" };
    throw new Error("branch command occurred before task validation");
  };
  await assert.rejects(prepare("../main", local.configPath, { cwd: local.root, runner, request: async () => { networkCalls++; return {}; } }), /lowercase slug/);
  assert.equal(networkCalls, 0);
  assert.deepEqual(calls.map(args => args[0]), ["rev-parse", "remote", "config", "config"]);
});

test("prepare and publish emit mode-specific assurance notices after repository inspection", async () => {
  const local = fixture();
  const runner: Runner = async (_command, args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: `${local.root}\n` };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\n" };
    if (args[0] === "config") return { code: 1, stdout: "" };
    if (args[0] === "status") return { code: 0, stdout: "dirty" };
    throw new Error("unexpected command");
  };
  const notices: string[] = [];
  await assert.rejects(prepare("../bad", local.configPath, { cwd: local.root, runner, notice: message => notices.push(message) }), /lowercase slug/);
  assert.match(notices.pop() ?? "", /enforced.*owner verification/i);

  local.data.repository_policies = { "github-agent-workflow": { assurance_mode: "trust-based", trust_based_risk_accepted: true } };
  writeFileSync(local.configPath, JSON.stringify(local.data)); chmodSync(local.configPath, 0o600);
  await assert.rejects(publish("Title", undefined, local.configPath, { cwd: local.root, runner, notice: message => notices.push(message) }), /clean/);
  assert.match(notices.pop() ?? "", /trust-based.*no server-side security boundary.*owner/i);
});

test("bot identity uses repository-local git config only", async () => {
  const calls: string[][] = [];
  const runner: Runner = async (_command, args) => { calls.push(args); return { code: 0, stdout: "" }; };
  await setLocalIdentity({ root: "/repo", owner: "Moonbreeze", name: "github-agent-workflow" }, "agent-app", 123, runner);
  assert.deepEqual(calls, [["config", "--local", "--get", "user.name"], ["config", "--local", "user.name", "agent-app[bot]"], ["config", "--local", "--get", "user.email"], ["config", "--local", "user.email", "123+agent-app[bot]@users.noreply.github.com"]]);
  assert.equal(calls.flat().includes("--global"), false);
});

test("command token is scoped to one validated repository with exact permissions", async () => {
  let observed: unknown;
  const request = async (method: string, endpoint: string, auth: string, payload?: object) => { observed = { method, endpoint, auth, payload }; return { token: "token-secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] }; };
  const token = await mintCommandToken(config, "jwt-secret", "github-agent-workflow", request);
  assert.equal(token, "token-secret");
  assert.deepEqual(observed, { method: "POST", endpoint: "/app/installations/456/access_tokens", auth: "jwt-secret", payload: { repositories: ["github-agent-workflow"], permissions: COMMAND_PERMISSIONS } });
  await assert.rejects(mintCommandToken(config, "jwt-secret", "other", request), /allowlist/);
});

test("token mint rejects returned command and inspection scope mismatches", async () => {
  await assert.rejects(mintCommandToken(config, "jwt", "github-agent-workflow", async () => ({ token: "secret", permissions: { metadata: "read" }, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] })), error => error instanceof AgentError && error.code === "PERMISSION_MISMATCH");
  await assert.rejects(mintCommandToken(config, "jwt", "github-agent-workflow", async () => ({ token: "secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/other" }] })), error => error instanceof AgentError && error.code === "IDENTITY_OR_SCOPE_MISMATCH");
  const { mintInspectionToken } = await import("../src/auth.js");
  await assert.rejects(mintInspectionToken(config, "jwt", async () => ({ token: "secret", permissions: COMMAND_PERMISSIONS })), error => error instanceof AgentError && error.code === "PERMISSION_MISMATCH");
});

test("rejected returned-token scope JSON reports that minting occurred", async () => {
  const report = operationReport(); report.repository = "Moonbreeze/github-agent-workflow";
  let rejected: AgentError | undefined;
  try { await mintCommandToken(config, "jwt", "github-agent-workflow", async () => ({ token: "withheld-secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/other" }] }), report); }
  catch (error) { if (error instanceof AgentError) rejected = error; }
  assert.ok(rejected); assert.equal(report.tokenMinted, true);
  const envelope = JSON.parse(JSON.stringify(failureEnvelope("token exec", false, rejected, report)));
  assert.equal(envelope.ok, false); assert.equal(envelope.error.code, "IDENTITY_OR_SCOPE_MISMATCH"); assert.equal(envelope.data.token_minted, true); assert.equal(envelope.data.child_launched, false); assert.equal(JSON.stringify(envelope).includes("withheld-secret"), false);
});

test("push failure JSON uses the push_failed publish outcome", () => {
  const report = operationReport(); report.protectedStateValid = true; report.repository = "Moonbreeze/github-agent-workflow"; report.branch = "agent/task"; report.networkAttempted = true; report.tokenMinted = true;
  const envelope = JSON.parse(JSON.stringify(failureEnvelope("publish", false, new AgentError("Git push failed", "PUSH_FAILED", "remote_operation_failed"), report)));
  assert.equal(envelope.error.code, "PUSH_FAILED"); assert.equal(envelope.data.outcome, "push_failed"); assert.equal(envelope.data.push_succeeded, false); assert.equal(envelope.data.pr_succeeded, false);
});

test("push uses canonical HTTPS, disables helpers and hooks, and keeps token out of argv", async () => {
  let args: string[] = []; let env: NodeJS.ProcessEnv = {};
  const runner: Runner = async (_command, actual, options) => { args = actual; env = options?.env ?? {}; return { code: 0, stdout: "" }; };
  await pushBranch({ root: "/repo", owner: "Moonbreeze", name: "github-agent-workflow" }, "agent/task", "super-secret", runner);
  assert.deepEqual(args, ["-c", "credential.helper=", "-c", "credential.interactive=never", "-c", "credential.useHttpPath=false", "push", "--no-verify", "https://github.com/Moonbreeze/github-agent-workflow.git", "HEAD:refs/heads/agent/task"]);
  assert.equal(args.join(" ").includes("super-secret"), false);
  assert.equal(env.GITHUB_AGENT_INSTALLATION_TOKEN, "super-secret");
  assert.match(env.GIT_ASKPASS ?? "", /askpass\.js$/);
});

test("askpass fails closed except for exact GitHub HTTPS credential prompts", () => {
  const askpass = path.resolve("dist/askpass.js");
  const run = (prompt: string) => spawnSync(askpass, [prompt], { encoding: "utf8", env: { ...process.env, GITHUB_AGENT_INSTALLATION_TOKEN: "secret" } });
  assert.deepEqual({ status: run("Username for 'https://github.com': ").status, stdout: run("Username for 'https://github.com': ").stdout }, { status: 0, stdout: "x-access-token" });
  assert.deepEqual({ status: run("Password for 'https://x-access-token@github.com': ").status, stdout: run("Password for 'https://x-access-token@github.com': ").stdout }, { status: 0, stdout: "secret" });
  assert.notEqual(run("Password for 'https://attacker.example': ").status, 0);
});

test("built github-agent npm-style bin symlink executes from a path containing spaces", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agent cli bin "));
  const binDirectory = path.join(root, "node_modules", ".bin");
  mkdirSync(binDirectory, { recursive: true });
  const bin = path.join(binDirectory, "github-agent");
  symlinkSync(path.resolve("dist/bin.js"), bin);
  const result = spawnSync(bin, ["merge"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /INVALID_USAGE.*usage/);
});

test("documented npm CLI script executes the built entry point", () => {
  const result = spawnSync("npm", ["run", "cli", "--", "merge"], { cwd: path.resolve("."), encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /INVALID_USAGE.*usage/);
});

test("JSON wrapper failures use the v1 envelope, exit class, and silent stderr", () => {
  const result = spawnSync(path.resolve("dist/bin.js"), ["--json", "merge"], { encoding: "utf8" });
  assert.equal(result.status, 2); assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ["contract_version", "schema_version", "command", "ok", "exit_class", "data", "warnings", "error"]);
  assert.equal(output.command, null); assert.equal(output.ok, false); assert.equal(output.exit_class, "usage"); assert.equal(output.error.code, "INVALID_USAGE");
});

const repo: Repository = { root: "/repo", owner: "Moonbreeze", name: "github-agent-workflow" };
test("PR orchestration creates a draft or updates only title and body", async () => {
  const createCalls: Array<{ method: string; endpoint: string; payload?: object }> = [];
  const created = await createOrUpdatePullRequest(repo, "agent/task", "main", { title: "T", body: "B" }, "token", async (method, endpoint, _token, payload) => {
    createCalls.push({ method, endpoint, payload }); return method === "GET" ? [] : {};
  });
  assert.equal(created, "created");
  assert.deepEqual(createCalls[1]?.payload, { title: "T", body: "B", head: "agent/task", base: "main", draft: true });
  const updateCalls: object[] = [];
  const updated = await createOrUpdatePullRequest(repo, "agent/task", "master", { title: "New" }, "token", async (method, _endpoint, _token, payload) => {
    if (payload) updateCalls.push(payload); return method === "GET" ? [{ number: 7, draft: false }] : {};
  });
  assert.equal(updated, "updated");
  assert.deepEqual(updateCalls, [{ title: "New", body: "" }]);
});

test("CLI exposes the supported v1 routing without repo mutation commands", () => {
  assert.deepEqual(parseArgs(["prepare", "--task", "task", "--approve"]), { command: "prepare", task: "task", approve: true, json: false, dryRun: false });
  assert.equal(parseArgs(["publish", "--title", "Title", "--approve"]).command, "publish");
  assert.equal(parseArgs(["status"]).command, "status");
  assert.equal(parseArgs(["token", "exec", "--repository", "Moonbreeze/github-agent-workflow", "--", "true"]).command, "token exec");
  for (const args of [["merge"], ["run", "git", "status"], ["prepare", "--unknown", "x"], ["publish", "--title", "T", "--body", "x", "--body-file", "y"]]) assert.throws(() => parseArgs(args), AgentError);
});

test("token exec replaces child token variables without mutating parent or argv", async () => {
  const parentGh = process.env.GH_TOKEN; const parentGithub = process.env.GITHUB_TOKEN;
  let observed: { command?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {};
  const request = async (_method: string, _endpoint: string, _auth: string, payload?: object) => {
    assert.deepEqual(payload, { repositories: ["github-agent-workflow"], permissions: COMMAND_PERMISSIONS });
    return { token: "child-secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] };
  };
  const result = await executeWithToken(config, "github-agent-workflow", ["tool", "arg"], request, async (command, args, env) => { observed = { command, args, env }; return { code: 23, signal: null }; }, "jwt");
  assert.deepEqual(result, { code: 23, signal: null });
  assert.deepEqual({ command: observed.command, args: observed.args }, { command: "tool", args: ["arg"] });
  assert.equal(observed.env?.GH_TOKEN, "child-secret"); assert.equal(observed.env?.GITHUB_TOKEN, "child-secret");
  assert.equal(JSON.stringify(observed.args).includes("child-secret"), false);
  assert.equal(process.env.GH_TOKEN, parentGh); assert.equal(process.env.GITHUB_TOKEN, parentGithub);
});

test("verification uses metadata-only unfiltered token and complete pagination", async () => {
  const multi: Config = { ...config, allowedRepositories: ["github-agent-workflow", "private-repo"], repositoryPolicies: { ...config.repositoryPolicies, "private-repo": { assuranceMode: "trust-based", trustBasedRiskAccepted: true } } };
  const calls: Array<{ method: string; endpoint: string; payload?: object }> = [];
  const request = async (method: string, endpoint: string, _auth: string, payload?: object): Promise<unknown> => {
    calls.push({ method, endpoint, payload });
    if (method === "POST") return { token: "inspection", permissions: INSPECTION_PERMISSIONS };
    if (endpoint === "/app") return { id: 123, owner: { login: "Moonbreeze" }, permissions: COMMAND_PERMISSIONS };
    if (endpoint.startsWith("/app/installations/")) return { id: 456, account: { login: "Moonbreeze" }, repository_selection: "selected", permissions: COMMAND_PERMISSIONS };
    if (endpoint.endsWith("page=1")) return { total_count: 2, repositories: [{ full_name: "Moonbreeze/github-agent-workflow", visibility: "public", private: false }] };
    return { total_count: 2, repositories: [{ full_name: "Moonbreeze/private-repo", visibility: "private", private: true }] };
  };
  const result = await verifyInstallation(multi, request, "jwt");
  assert.equal(result.repositories.length, 2);
  assert.deepEqual(calls[0], { method: "POST", endpoint: "/app/installations/456/access_tokens", payload: { permissions: INSPECTION_PERMISSIONS } });
  assert.equal(calls.some(call => call.endpoint.includes("per_page=100&page=1")), true);
  assert.equal(calls.some(call => call.endpoint.includes("per_page=100&page=2")), true);
});

test("verification rejects exact inventory, mode, permission, and trust visibility mismatches", async () => {
  const trust: Config = { ...config, repositoryPolicies: { "github-agent-workflow": { assuranceMode: "trust-based", trustBasedRiskAccepted: true } } };
  const responses = (permissions: object, repositories: object[]) => async (method: string, endpoint: string): Promise<unknown> => {
    if (method === "POST") return { token: "inspection", permissions: INSPECTION_PERMISSIONS };
    if (endpoint === "/app") return { id: 123, owner: { login: "Moonbreeze" }, permissions };
    if (endpoint.startsWith("/app/installations/")) return { id: 456, account: { login: "Moonbreeze" }, repository_selection: "selected", permissions: COMMAND_PERMISSIONS };
    return { total_count: repositories.length, repositories };
  };
  await assert.rejects(verifyInstallation(config, responses({ ...COMMAND_PERMISSIONS, issues: "read" }, [{ full_name: "Moonbreeze/github-agent-workflow", visibility: "public" }]), "jwt"), /permissions/);
  await assert.rejects(verifyInstallation(config, responses(COMMAND_PERMISSIONS, [{ full_name: "Moonbreeze/extra", visibility: "private" }]), "jwt"), /inventory/);
  await assert.rejects(verifyInstallation(trust, responses(COMMAND_PERMISSIONS, [{ full_name: "Moonbreeze/github-agent-workflow", visibility: "public" }]), "jwt"), /private repositories/);
});

function preparedRunner(root: string, current = "agent/task", failNameWrite = false): Runner {
  return async (_command, args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: `${root}\n` };
    if (args[0] === "remote") return { code: 0, stdout: "https://github.com/Moonbreeze/github-agent-workflow.git\n" };
    if (args[0] === "status") return { code: 0, stdout: "" };
    if (args[0] === "symbolic-ref") return { code: 0, stdout: `${current}\n` };
    if (args[0] === "show-ref") return { code: 1, stdout: "" };
    if (args[0] === "switch") return { code: 0, stdout: "" };
    if (args[0] === "config" && args.includes("--get-regexp")) return { code: 1, stdout: "" };
    if (args[0] === "config" && args.includes("remote.origin.pushurl")) return { code: 1, stdout: "" };
    if (args[0] === "config" && args.includes("--get") && args.includes("user.name")) return { code: current === "agent/task" ? 0 : 1, stdout: current === "agent/task" ? "agent-app[bot]\n" : "" };
    if (args[0] === "config" && args.includes("--get") && args.includes("user.email")) return { code: current === "agent/task" ? 0 : 1, stdout: current === "agent/task" ? "123+agent-app[bot]@users.noreply.github.com\n" : "" };
    if (args[0] === "config" && args.includes("user.name") && failNameWrite) return { code: 1, stdout: "" };
    if (args[0] === "config") return { code: 0, stdout: "" };
    if (args.includes("push")) return { code: 0, stdout: "" };
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
}

test("prepare reports no-op and partial local mutation accurately", async () => {
  const local = fixture();
  const noOp = operationReport();
  await prepare("task", local.configPath, { cwd: local.root, runner: preparedRunner(local.root), report: noOp, request: async () => ({ id: 123, slug: "agent-app", owner: { login: "Moonbreeze" } }), notice: () => {} });
  assert.equal(noOp.localChanges.every(change => change.outcome === "unchanged"), true);

  const partial = operationReport();
  await assert.rejects(prepare("task", local.configPath, { cwd: local.root, runner: preparedRunner(local.root, "main", true), report: partial, request: async () => ({ id: 123, slug: "agent-app", owner: { login: "Moonbreeze" } }), notice: () => {} }), error => error instanceof AgentError && error.report === partial);
  assert.deepEqual(partial.localChanges.map(change => [change.operation, change.outcome]), [["create_branch", "changed"], ["set_git_user_name", "failed"]]);
});

test("prepare classifies malformed App observations and identity mismatches", async () => {
  const local = fixture();
  await assert.rejects(prepare("task", local.configPath, { cwd: local.root, runner: preparedRunner(local.root), request: async () => [], notice: () => {} }), error => error instanceof AgentError && error.code === "OBSERVATION_INCONSISTENT" && error.exitClass === "observation_failed");
  await assert.rejects(prepare("task", local.configPath, { cwd: local.root, runner: preparedRunner(local.root), request: async () => ({ id: 999, slug: "agent-app", owner: { login: "Moonbreeze" } }), notice: () => {} }), error => error instanceof AgentError && error.code === "IDENTITY_OR_SCOPE_MISMATCH" && error.exitClass === "authorization");
});

test("publish validates App identity before token mint or push", async () => {
  const local = fixture();
  for (const [app, expectedCode] of [[[], "OBSERVATION_INCONSISTENT"], [{ id: 999, owner: { login: "Moonbreeze" } }, "IDENTITY_OR_SCOPE_MISMATCH"]] as const) {
    let posts = 0, pushes = 0;
    const runner = preparedRunner(local.root);
    await assert.rejects(publish("Title", undefined, local.configPath, { cwd: local.root, runner: async (command, args, options) => { if (args.includes("push")) pushes++; return runner(command, args, options); }, request: async method => { if (method === "POST") posts++; return app; }, notice: () => {} }), error => error instanceof AgentError && error.code === expectedCode);
    assert.equal(posts, 0); assert.equal(pushes, 0);
  }
});

test("publish report preserves push success when PR observation fails", async () => {
  const local = fixture(); const report = operationReport();
  const request = async (method: string, endpoint: string): Promise<unknown> => {
    if (endpoint === "/app") return { id: 123, owner: { login: "Moonbreeze" } };
    if (method === "POST") return { token: "secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] };
    throw new AgentError("metadata unavailable", "OBSERVATION_UNAVAILABLE", "observation_failed");
  };
  await assert.rejects(publish("Title", undefined, local.configPath, { cwd: local.root, runner: preparedRunner(local.root), request, report, notice: () => {} }), error => error instanceof AgentError && error.code === "PUSH_SUCCEEDED_PR_FAILED" && error.report?.pushSucceeded === true && error.report.prSucceeded === false);
});

test("token launch failure reports a validated minted token without leaking it", async () => {
  const report = operationReport();
  await assert.rejects(executeWithToken(config, "github-agent-workflow", ["missing"], async () => ({ token: "secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] }), async () => { throw new Error("launch"); }, "jwt", report), error => error instanceof AgentError && error.code === "CHILD_LAUNCH_FAILED" && error.report?.tokenMinted === true && error.report.childLaunched === false && !error.message.includes("secret"));
});

test("child-only --json never selects wrapper JSON mode on failure", async () => {
  let stdout = "", stderr = "";
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; }) as typeof process.stderr.write;
  try { assert.equal(await main(["--config", "/missing/config.json", "token", "exec", "--repository", "Moonbreeze/github-agent-workflow", "--", "child", "--json"]), 4); }
  finally { process.stdout.write = out; process.stderr.write = err; }
  assert.equal(stdout, ""); assert.match(stderr, /PROTECTED_FILE_INVALID/);
});

test("status observation failure JSON reports the attempted network effect", async () => {
  const local = fixture(); let calls = 0, stdout = "";
  const originalFetch = globalThis.fetch, out = process.stdout.write;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ token: "inspection-secret", permissions: INSPECTION_PERMISSIONS }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error("offline");
  }) as typeof fetch;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; }) as typeof process.stdout.write;
  try { assert.equal(await main(["--json", "--config", local.configPath, "status"]), 6); }
  finally { globalThis.fetch = originalFetch; process.stdout.write = out; }
  const output = JSON.parse(stdout); assert.equal(output.error.code, "OBSERVATION_UNAVAILABLE"); assert.equal(output.data.dry_run.network_performed, true); assert.equal(output.data.remote_observations.freshness, "unavailable"); assert.deepEqual(output.data.local_readiness.protected_state_valid, { status: "observed", value: true }); assert.deepEqual(output.data.local_readiness.repository, { status: "unknown", value: null }); assert.deepEqual(output.data.owner_declarations.repository_policies, { "github-agent-workflow": { assurance_mode: "enforced", trust_based_risk_accepted: false } }); assert.equal(output.error.details.operation_report.token_minted, true); assert.equal(stdout.includes("inspection-secret"), false);
});

test("token launch failure JSON reports mint and launch effects", async () => {
  const local = fixture(); let stdout = "";
  const originalFetch = globalThis.fetch, out = process.stdout.write;
  globalThis.fetch = (async () => new Response(JSON.stringify({ token: "command-secret", permissions: COMMAND_PERMISSIONS, repositories: [{ full_name: "Moonbreeze/github-agent-workflow" }] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; }) as typeof process.stdout.write;
  try { assert.equal(await main(["--json", "--config", local.configPath, "token", "exec", "--repository", "Moonbreeze/github-agent-workflow", "--", `/missing/github-agent-${Date.now()}`]), 8); }
  finally { globalThis.fetch = originalFetch; process.stdout.write = out; }
  const jsonStart = stdout.indexOf('{"contract_version"');
  const output = JSON.parse(stdout.slice(jsonStart, stdout.indexOf("\n", jsonStart))); assert.equal(output.error.code, "CHILD_LAUNCH_FAILED"); assert.equal(output.data.token_minted, true); assert.equal(output.data.child_launched, false); assert.equal(output.error.details.operation_report.token_minted, true); assert.equal(stdout.includes("command-secret"), false);
});

import { spawn } from "node:child_process";
import { AgentError } from "./error.js";
import { apiRequest, createAppJwt, mintCommandToken, type Request } from "./auth.js";
import type { Config } from "./config.js";
import { operationReport, type OperationReport } from "./report.js";

export type ChildRunner = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

export const runChild: ChildRunner = (command, args, env) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { env, shell: false, stdio: "inherit" });
  child.once("error", reject);
  child.once("close", (code, signal) => resolve({ code, signal }));
});

export async function executeWithToken(config: Config, repository: string, command: string[], request: Request = apiRequest, runner: ChildRunner = runChild, suppliedJwt?: string, suppliedReport?: OperationReport): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const report = suppliedReport ?? operationReport(); report.repository = `${config.expectedOwner}/${repository}`;
  if (!config.allowedRepositories.includes(repository)) throw new AgentError("Requested repository is not active", "REPOSITORY_NOT_ACTIVE", "local_precondition");
  if (command.length === 0) throw new AgentError("A command is required after --", "INVALID_USAGE", "usage");
  let token: string;
  try { token = await mintCommandToken(config, suppliedJwt ?? createAppJwt(config), repository, request, report); }
  catch (error) { if (error instanceof AgentError) throw error.withReport(report); throw error; }
  const childEnvironment = { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token };
  try { const result = await runner(command[0], command.slice(1), childEnvironment); report.childLaunched = true; return result; }
  catch { throw new AgentError("Unable to launch the requested child command", "CHILD_LAUNCH_FAILED", "child_launch_failed").withReport(report); }
}

export type ExitClass = "usage" | "approval_required" | "local_precondition" | "authorization" | "observation_failed" | "remote_operation_failed" | "child_launch_failed" | "token_mint_failed" | "internal";

export const EXIT_STATUS: Record<ExitClass | "success", number> = {
  success: 0, internal: 1, usage: 2, approval_required: 3,
  local_precondition: 4, authorization: 5, observation_failed: 6,
  remote_operation_failed: 7, child_launch_failed: 8, token_mint_failed: 9,
};

export class AgentError extends Error {
  constructor(message: string, public readonly code = "LOCAL_REPOSITORY_INVALID", public readonly exitClass: ExitClass = "local_precondition", public readonly details: Record<string, unknown> = {}, public report?: OperationReport) {
    super(message);
    this.name = "AgentError";
  }

  withReport(report: OperationReport): this { this.report = report; return this; }
}

export function usage(message: string): AgentError { return new AgentError(message, "INVALID_USAGE", "usage"); }
import type { OperationReport } from "./report.js";

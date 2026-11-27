export interface LocalChange {
  operation: "create_branch" | "switch_branch" | "set_git_user_name" | "set_git_user_email" | "set_repository_config";
  outcome: "changed" | "unchanged" | "failed" | "not_performed";
  target: string | null;
}

export interface OperationReport {
  checks: string[];
  networkAttempted: boolean;
  tokenMinted: boolean;
  repository: string | null;
  branch: string | null;
  localChanges: LocalChange[];
  pushSucceeded: boolean;
  prSucceeded: boolean;
  childLaunched: boolean;
  protectedStateValid: boolean;
  ownerDeclarations: Record<string, unknown> | null;
}

export function operationReport(): OperationReport {
  return { checks: [], networkAttempted: false, tokenMinted: false, repository: null, branch: null, localChanges: [], pushSucceeded: false, prSucceeded: false, childLaunched: false, protectedStateValid: false, ownerDeclarations: null };
}

type ReleasePlan = {
  version: string;
  previous: string;
  summary: string;
  migrations: readonly { file: string; target: string; change: string; apply: string; rollback: string }[];
};

export const plan: ReleasePlan = {
  version: "v1.3.0",
  previous: "v1.2.0",
  summary: "Add tenant-scoped account workspaces. Legacy mode remains the default.",
  migrations: [{
    file: "003_workspace_sessions.sql",
    target: "Town accounts database only",
    change: "Add a session UUID and expose it through `active_sessions`.",
    apply: "Check the column and view against migration 003. Apply only if both changes are absent. Stop on partial state.",
    rollback: "Keep migration 003 in place when restoring the sign-in-only preview.",
  }],
};

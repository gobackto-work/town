export const gateNames = ["artifacts", "database", "transport", "isolation", "routes", "smoke"] as const;

type ReleasePlan = {
  version: string;
  previous: string;
  summary: string;
  platform: string;
  pestilence: string;
  scarab: string;
  migrations: readonly { file: string; target: string; change: string; apply: string; rollback: string }[];
  config: readonly string[];
  order: readonly string[];
  rollback: readonly string[];
  gates: Readonly<Record<(typeof gateNames)[number], string>>;
  limits: readonly string[];
};

export const plan: ReleasePlan = {
  version: "v1.3.0",
  previous: "v1.2.0",
  summary: "Add tenant-scoped account workspaces. Legacy mode remains the default.",
  platform: "1.0.5",
  pestilence: "1.3.0",
  scarab: "1.1.0",
  migrations: [{
    file: "003_workspace_sessions.sql",
    target: "Town accounts database only",
    change: "Add a session UUID and expose it through `active_sessions`.",
    apply: "Check the column and view against migration 003. Apply only if absent. Stop on partial state.",
    rollback: "Keep migration 003 in place. Restore the sign-in-only configuration without reverting the schema.",
  }],
  config: [
    "Set `TOWN_AUTH_MODE=accounts` and keep `DATABASE_URL` on the Town database.",
    "Leave `TOWN_WORKSPACE_TENANT_ID` unset until accounts Pestilence is ready.",
    "Grant the Town runtime role `SELECT` on `active_memberships`.",
    "Set the assertion audience to `pestilence-accounts-api` on both services.",
    "Set `PESTILENCE_URL` to the private, encrypted accounts API. Do not reuse the rehearsal HTTP address.",
    "Use an empty Pestilence workspace database and distinct user and revocation signing keys.",
  ],
  order: [
    "Publish the Town image before the Helm chart. Keep account workspaces off during the image update.",
    "Back up both stores. Verify Town migration 003 and the runtime grant before the outage.",
    "Stage private TLS, maintenance routes and the zero-replica accounts controller before the outage.",
    "Block legacy traffic and mutations. Stop the legacy controller, brokers, agents and worker Jobs.",
    "Test the retained-name guard against a reserved slug and an unused slug.",
    "Start accounts Pestilence and verify the private API. Check the ForwardAuth target before enabling the tenant.",
    "Create, list and open a workspace over HTTPS. Sign out and verify the saved grant returns `403`.",
  ],
  rollback: [
    "Block accounts workspace traffic. Stop accounts Pestilence and compute before restoring legacy.",
    "Retain accounts records and volumes. Fence accounts slugs from the legacy controller.",
    "Restore the saved sign-in-only and legacy settings, routes, broker bindings and replica counts.",
    "Verify legacy access before reopening routes. Do not delete or combine either store.",
  ],
  gates: {
    artifacts: "Record the platform chart digest. Match its rendered Town image to the published index or verified `linux/amd64` manifest.",
    database: "Record backup references, migration status, the runtime grant and proof that the new workspace store is empty.",
    transport: "Check TLS configuration before the outage. Verify the private API certificate, hostname and route before exposure.",
    isolation: "Record compute shutdown, legacy route denial and retained-name guard results before the accounts controller starts.",
    routes: "Verify the private Service selector and effective ForwardAuth settings before workspace exposure.",
    smoke: "Record browser HTTPS access, broker reporting, workspace creation and `403` after sign-out.",
  },
  limits: [
    "Durable revocation delivery and closure of open sessions are not part of this release.",
    "The platform chart pin does not configure accounts mode or apply database migrations.",
  ],
};

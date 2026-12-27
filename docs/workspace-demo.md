# Account workspace demo and cutover

## Run the local demo

Use Node.js 22.18 or newer, PostgreSQL server tools and a Traefik v3 binary.
Build the tools from local checkouts of [pestilence v1.3.0](https://github.com/gobackto-work/pestilence/tree/v1.3.0) and [scarab v1.1.0](https://github.com/gobackto-work/scarab/tree/v1.1.0).

```sh
(cd /path/to/pestilence-v1.3.0 && go build -o /path/to/bin/pestilence ./cmd/control-plane)
(cd /path/to/scarab-v1.1.0 && go build -o /path/to/bin/verify-assertion ./cmd/verify-assertion)
npm ci
PESTILENCE_BIN=/path/to/bin/pestilence TRAEFIK_BIN=/path/to/bin/traefik \
  SCARAB_VERIFY_BIN=/path/to/bin/verify-assertion bash scripts/workspace-demo.sh
```

Set `PG_BIN` if `pg_config --bindir` does not point to the PostgreSQL tools.
Set `PG_SHARE` if `initdb` needs a separate directory for its input files.
The script starts a new loopback database and does not read an existing connection URL or kubeconfig.
It stops its processes and retains fixture data in the printed directory.
Do not use the demo's database authentication outside this disposable test.

The test uses Town over HTTP, the Pestilence release binary, PostgreSQL, Traefik and Scarab's assertion verifier.
A GitHub fixture supplies the OAuth response and stable subject.
A database fixture supplies the `RUNNING` transition instead of Kubernetes.
The test client carries cookies and follows redirects itself. It does not test browser cookie policy or TLS.
Traefik uses its file provider, not the Kubernetes Ingress provider.
A test backend runs Scarab's verifier, not the bridge, broker, agent or worker runtime.

| Step | Expected result |
|---|---|
| Provision and sign in | The callback issues an account cookie. `/api/me` returns the Town user UUID. |
| Create and list | Pestilence returns a `PROVISIONING` record and lists it for the same user and tenant. |
| Check scope | Another user or tenant cannot list or open the record. Pestilence rejects the legacy audience. |
| Open the host | Traefik returns the host cookie and removes the handoff from the URL. |
| Use the host cookie | Traefik admits the request and the backend verifies the hostname assertion. |
| Revoke membership | New workspace requests return `403`. The account session remains active. |
| Restore membership, then sign out | The workspace opens again before sign-out. The saved grant returns `403` after sign-out. |

## Stage the same-cluster cutover

This plan allows downtime. It switches one workspace controller at a time.
Do not run both identity modes against the shared broker and reporting addresses.
Start with Town's sign-in-only preview. Keep its hostname, database, OAuth app and sessions for the workspace cutover.
Leave the workspace tenant unset until accounts Pestilence is ready. Save this sign-in-only configuration for rollback.
Do not transfer legacy ownership, rows, namespaces or volumes into the new store.

Complete these checks before the outage:

1. Record the deployed images, manifests, service selectors, ingress settings and workload replica counts for rollback.
   Inventory both database stores, workspace slugs, claims, running Jobs and pending deletions.
   Take backups without replacing the retained databases or claims.
2. Apply the pending [account migrations](account-store.md#apply-and-verify) to the Town database.
   Apply migration `003` if the sign-in preview has `001` and `002`.
   Check the provisioned GitHub subject and membership in the selected tenant.
   Use a separate migration owner and runtime role. Check the grants below.
3. Create an empty Pestilence PostgreSQL database for workspaces, runs and events.
   Grant its runtime role access to that database only, with schema ownership for startup migrations.
   Allow Pestilence to reach PostgreSQL and Town to reach its own database.
4. Stage Pestilence `v1.3.0` at zero replicas. Remove the SQLite `-db` flag from the staged manifest.
   Supply `PESTILENCE_POSTGRES_URL` from a Secret. Retain the legacy volume and its deployment configuration.
   Set `-town-accounts`, `-assertion-issuer=town`, `-assertion-audience=pestilence-accounts-api` and `-hostname-suffix=workspaces.example.com`.
   Set `-assertion-pubkey` and `-town-revocation-pubkey` to separate PKIX PEM public key mounts.
   Set `PESTILENCE_BROKER_IMAGE`, `PESTILENCE_AGENT_IMAGE` and the matching broker TLS mode.
5. Use separate Ed25519 pairs for the user and revocation signers.
   Give the workspace Town instance the user private key via `ASSERTION_KEY_FILE`.
   Keep the revocation private key out of Town's web process. No delivery process needs it for this demo.
   Retain the legacy keys for rollback. The account grant key is separate from the legacy grant key.
6. Configure Town with `TOWN_AUTH_MODE=accounts`, `TOWN_WORKSPACE_TENANT_ID` and its own `DATABASE_URL`.
   Set `ASSERTION_AUDIENCE=pestilence-accounts-api` and `ASSERTION_TTL_SECONDS=120`.
   Set `PESTILENCE_URL` to the private, encrypted accounts API address. Do not fall back to legacy.
   Keep `TOWN_URL` and the existing `/auth/callback` registration when the hostname does not change.
7. Plan the `pestilence.pestilence.svc:8080` selector switch for broker reports.
   Keep that Service private. Permit only Town and the expected runtime callers on the required paths.
   Do not expose the Pestilence API or its revocation routes through a public ingress.
8. Apply the scoped [Pestilence role changes](https://github.com/gobackto-work/pestilence/blob/v1.3.0/docs/workspace-revocation.md#kubernetes-role-based-access-control).
   Preserve existing admission constraints and provisioning verbs. Town needs no Kubernetes credentials.
9. Check DNS and TLS for Town and the new workspace hosts.
   You can reuse the existing wildcard with the retained-name fence.
   Prepare maintenance routes. Check the ForwardAuth target before you open workspace access.

### Scoped Kubernetes grants

| Binding | Add or verify these verbs |
|---|---|
| Control plane ClusterRole | `get` on `namespaces` |
| `pestilence-tenant` in each workspace | `get`, `patch` on `deployments`; `list`, `patch` on `replicasets`; `list`, `delete` on `pods` |
| `pestilence-tenant` in each workspace | `get`, `list`, `patch` on `jobs`; `get`, `delete` on `rolebindings` |
| `pestilence-platform` in `scarab` | `get`, `patch` on `deployments`; `list`, `patch` on `replicasets`; `list`, `delete` on `pods` |

Grant `patch` on the resources, not only the scale subresources.
Do not grant cluster-wide access to Pods or Jobs.

### Town database grants

Grant `CONNECT` on the Town database and `USAGE` on its schema.
The migration owner owns the tables and views. The runtime role must not own them.
Retain existing grants if the account configuration already supplies them.

| Relation | Runtime grants |
|---|---|
| `oauth_credentials` | `SELECT` |
| `users` | `SELECT (id, disabled_at)`, `UPDATE (created_at)` |
| `sessions` | `INSERT (token_digest, user_id, expires_at, login, display_name)`, `SELECT (token_digest, user_id)`, `DELETE` |
| `active_sessions`, `active_memberships` | `SELECT` |

PostgreSQL requires `UPDATE` privilege on one column for the `FOR SHARE` lock on `users`.
Do not grant updates to `users.id` or `users.disabled_at` for that lock.
The demo verifies these grants on PostgreSQL. It does not change the sign-in-only runtime role.

### Stop legacy work and switch the routes

1. Block legacy workspace mutations and workspace ingress. Leave sign-in-only ingress alone.
   Suspend any automation that restores legacy replicas or routes during the switch.
2. Scale the legacy Pestilence controller to zero. Wait only for Pods that its ReplicaSet owns.
   Do not wait for unrelated migration Jobs that share its labels.
   Confirm no accepted workspace deletion will remove data you intend to retain.
3. For each verified legacy slug, scale `scarab` Deployment `broker-<slug>` and its ReplicaSets to zero.
   Withdraw RoleBinding `broker` in `ws-<slug>` and retain its definition for rollback.
   Scale Deployment `root-agent` and its ReplicaSets in `ws-<slug>` to zero.
   Suspend active scarab worker Jobs before their Pods stop. Confirm neither Jobs nor brokers can replace Pods.
   Check Pod owners and nodes. Fence an unreachable node before treating its processes as stopped.
4. Keep all legacy records, namespaces, claims, keys, stored results and run history.
   Fence retained names before starting accounts Pestilence. A fresh database does not reserve existing slugs.
   Deny controller writes to legacy `ws-<slug>` namespaces, their contents and corresponding shared objects.
   Include objects in `scarab` and signing Secrets such as `<slug>-token-key` in `pestilence`.
   Test that an admission guard denies updates and deletes for a reserved slug and permits an unused slug.
   Do not proceed until this guard is in place. A hostname suffix alone does not prevent adoption of retained objects.
5. Start only accounts Pestilence and switch the private Service to it. Check readiness and startup identity mode.
   Check that legacy workspace endpoints remain blocked after the selector switch.
6. Point `traefik/forwardauth` at the accounts Town Service's `/authz` before exposing workspaces.
   Keep the existing target when the Town Service remains the same.
   Keep the generated order `traefik-strip-untrusted-user@kubernetescrd,traefik-security-headers@kubernetescrd,traefik-forwardauth@kubernetescrd`.
   Strip client identity headers before ForwardAuth, and copy back `X-Auth-User` and `X-Scarab-Assertion` on success.
   Use Traefik's original host and URI. Do not accept client overrides of forwarded headers.
   Restrict direct access to ForwardAuth. Check that the bridge verifies the accounts key and exact workspace hostname.
7. Open the Town route to demo users. Check `/api/me` and `/api/workspaces` through public ingress before creating a workspace.
   Wait for the workspace to reach `RUNNING`. Open it over HTTPS and confirm the bridge responds.
   Check denial without a grant and after membership loss or sign-out.
   Use a browser to verify cookie handling. A command-line smoke check cannot replace this check.
   Check that legacy routes remain blocked. Roll back if isolation, provisioning or either ingress check fails.

## Roll back without deleting data

1. Block accounts workspace ingress and mutations. Stop accounts Pestilence before restoring legacy.
2. Stop accounts brokers, root agents and active worker Jobs with the same checks above.
   Retain accounts data and keep its slugs fenced from the legacy controller.
3. Restore the legacy Service selectors, controller image, arguments, storage, keys and network settings.
   Restore Town's saved sign-in-only configuration and the prior ForwardAuth target. Keep accounts workspace ingress blocked.
4. Restore the saved legacy broker RoleBindings and replica counts for workspaces in scope.
   Resume only approved legacy Jobs. Do not assume the controller restores root replicas or resumes Jobs.
5. Verify the legacy host with a legacy session before reopening it. Keep the sign-in-only preview unchanged.
   Do not copy, merge or delete either mode's database or claims during rollback.

## Follow-up checks

Town rechecks access for new requests. It does not send durable account revocations to Pestilence or close open connections.
The demo does not verify compute shutdown or broker reporting. Check both in Kubernetes during a controlled rehearsal.
Add transactional revocation delivery and connection closure separately. Neither is required for the first limited demo.

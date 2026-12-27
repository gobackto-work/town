# Release process

## Prepare a release

Update [`scripts/release-plan.ts`](../scripts/release-plan.ts) in the release pull request.
Record the previous and target tags, chart target, and compatible service versions.
List new migrations in order. State their database, apply conditions and rollback behaviour.
Record configuration changes, cutover order, rollback steps and acceptance checks.
Keep the plan free of credentials and environment values.

Run these commands with Node.js 22.18 or newer. Use a checkout with both release history and tags.

```sh
npm run release:verify
npm run --silent release:packet
```

The verifier compares migration files with the previous tag. It rejects missing entries and changes to released migrations.
The release workflow checks that a stable tag matches the plan. It writes the packet to the job summary.
After the image push, the summary records the source commit and the digest-qualified image reference.
The summary does not verify registry access, a Helm chart, or any deployment gate.
Pre-release tags build images but do not publish a deployment packet. Tags with build metadata are not supported.

The packet for `v1.3.0` is recorded after the image release. Render it from a revision that contains the packet.
For future releases, check out its tag and pass it to the render command. Without a tag, the output is a draft.

## Hand off a deployment

Use the packet first. Use the [workspace cutover](workspace-demo.md#stage-the-same-cluster-cutover) for the accounts rollout commands and checks.
Record the target, release commit, image digest, chart digest and phase in the deployment record.
Keep one evidence row per gate. Include the verifier, time, target revision, outcome and evidence reference.
Do not include credentials, connection strings, cookies, signing keys or raw Secret manifests.
Missing or stale evidence leaves a gate unverified. Recheck evidence when the target configuration changes.
Only the operator may approve a phase transition. A successful offline check does not approve a deployment.

| Before | Required evidence |
|---|---|
| Outage | Record artifacts, backups, grants, staged TLS and the restore configuration. |
| Controller start | Verify exclusive compute shutdown and retained-name protection. |
| Workspace exposure | Verify controller readiness, private TLS, Service selector and effective ForwardAuth path. |
| Acceptance | Verify browser access, broker reports and denial after sign-out. |
| Legacy reopening | Verify accounts compute is stopped and fenced. Check legacy access before reopening routes. |

### Scope agent checks

Give each agent only the named packet section, the target revision and the permitted evidence.
Use read-only tools. Allow no cluster calls unless the operator grants them for the named target.
Do not delegate writes, tag creation, rollout, rollback or approval.
These scopes are task instructions, not a tool sandbox. Restrict tool access separately where available.

| Agent | Inputs | Check |
|---|---|---|
| Build | Artifacts, release summary and rendered image references | Match source commit, digest, architecture and chart image. |
| Database | Migrations and redacted backup, schema and grant evidence | Check apply conditions, store separation and the restore point. |
| Route and isolation | Configuration, deployment order and redacted route and workload evidence | Check private TLS, controller exclusivity, ForwardAuth and guard results. |
| Acceptance | Deployment evidence and smoke results | Check broker reporting, browser access and denial after sign-out. |

Ask each agent to return one row per check: `gate`, `target revision`, `status`, `evidence reference`, `gap`.
Use `pass`, `fail` or `unverified`. Do not convert missing evidence to `pass`.
Stop on a failed gate. Ask the operator before a state change.

import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { gateNames, plan } from "./release-plan.ts";

const root = resolve(import.meta.dirname, "..");
const directory = "db/migrations";
const tagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const identifierPattern = /^[a-zA-Z0-9-]+$/;
const leadingZero = /^0\d+$/;
const filePattern = /^\d{3}_[a-z0-9_]+\.sql$/;

function git(...args: string[]): string {
  // The release tool uses the Git installation from the operator's toolchain.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function classify(tag: string): "stable" | "prerelease" {
  if (tagPattern.test(tag)) return "stable";
  const separator = tag.indexOf("-");
  const identifiers = tag.slice(separator + 1).split(".");
  if (separator > 0 && tagPattern.test(tag.slice(0, separator))
    && identifiers.every((id) => identifierPattern.test(id) && !leadingZero.test(id))) {
    return "prerelease";
  }
  throw new Error("Use vMAJOR.MINOR.PATCH with an optional prerelease suffix. Build metadata is not supported.");
}

function verifyMetadata(): void {
  for (const [name, version] of Object.entries({ platform: plan.platform, pestilence: plan.pestilence, scarab: plan.scarab })) {
    if (!tagPattern.test(`v${version}`)) throw new Error(`Missing or invalid ${name} version.`);
  }
  for (const gate of gateNames) {
    if (!plan.gates[gate]?.trim()) throw new Error(`Missing deployment evidence check: ${gate}`);
  }
  const sections = [plan.config, plan.order, plan.rollback, plan.limits];
  const notes = plan.migrations.flatMap(({ target, change, apply, rollback }) => [target, change, apply, rollback]);
  if (sections.some((section) => section.length === 0) || [plan.summary, ...sections.flat(), ...notes].some((text) => !text?.trim())) {
    throw new Error("Release summary, configuration, deployment order, rollback, limits and migration notes must not be blank.");
  }
}

function requireTags(tag?: string): void {
  if (!tagPattern.test(plan.version) || !tagPattern.test(plan.previous)
    || plan.version.localeCompare(plan.previous, "en", { numeric: true }) <= 0) {
    throw new Error("Use increasing stable release tags (vMAJOR.MINOR.PATCH).");
  }
  const base = `refs/tags/${plan.previous}`;
  if (git("rev-parse", `${base}^{commit}`) === git("rev-parse", "HEAD")) {
    throw new Error("The previous release must precede the release commit.");
  }
  git("merge-base", "--is-ancestor", base, "HEAD");
  const latest = git("tag", "--merged", "HEAD", "--sort=-version:refname").split("\n")
    .find((candidate) => candidate !== plan.version && tagPattern.test(candidate));
  if (latest !== plan.previous) {
    throw new Error(`Expected the latest prior stable tag ${latest ?? "(missing)"}, got ${plan.previous}.`);
  }
  if (tag !== undefined && (tag !== plan.version || git("rev-parse", `refs/tags/${tag}^{commit}`) !== git("rev-parse", "HEAD"))) {
    throw new Error(`Expected tag ${plan.version} at HEAD, got ${tag}.`);
  }
}

function migrationsAt(tag: string): string[] {
  const tree = git("ls-tree", "--name-only", `refs/tags/${tag}`, `${directory}/`);
  return tree ? tree.split("\n") : [];
}

function currentMigrations(): string[] {
  const entries = readdirSync(resolve(root, directory), { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !filePattern.test(entry.name)) {
      throw new Error(`Invalid migration file: ${entry.name}`);
    }
  }
  return entries.map(({ name }) => `${directory}/${name}`).sort((a, b) => a.localeCompare(b, "en"));
}

function verifyImmutable(tag: string, current: string[]): void {
  for (const path of migrationsAt(tag)) {
    const before = git("rev-parse", `refs/tags/${tag}:${path}`);
    if (!current.includes(path) || git("hash-object", "--no-filters", "--", path) !== before) {
      throw new Error(`Do not edit or remove a released migration: ${path}`);
    }
  }
}

function verifyTaggedTree(tag: string, current: string[]): void {
  const tagged = migrationsAt(tag);
  const planPath = "scripts/release-plan.ts";
  const expected = git("rev-parse", `refs/tags/${tag}:${planPath}`);
  if (current.join("\n") !== tagged.join("\n") || git("hash-object", "--no-filters", "--", planPath) !== expected) {
    throw new Error(`The release plan and migration files must match tag ${tag}.`);
  }
}

function verifyMigrations(tag?: string): void {
  const current = currentMigrations();
  const baseline = migrationsAt(plan.previous);
  verifyImmutable(plan.previous, current);
  if (git("tag", "--list", plan.version)) {
    git("merge-base", "--is-ancestor", `refs/tags/${plan.version}`, "HEAD");
    verifyImmutable(plan.version, current);
  }
  if (tag !== undefined) verifyTaggedTree(tag, current);
  const added = current.filter((path) => !baseline.includes(path));
  const expected = plan.migrations.map(({ file }) => `${directory}/${file}`);
  if (added.join("\n") !== expected.join("\n")) {
    throw new Error(`List every new migration in order. Found: ${added.join(", ") || "none"}.`);
  }
  const numbers = current.map((path) => path.slice(directory.length + 1, directory.length + 4));
  if (new Set(numbers).size !== numbers.length || added.some((path) => path <= (baseline.at(-1) ?? ""))) {
    throw new Error("Append migrations with a new, higher sequence number.");
  }
}

function bullets(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function steps(items: readonly string[]): string {
  return items.map((item, index) => `${index + 1}. ${item}`).join("\n");
}

function packet(tag?: string): string {
  const migrations = plan.migrations.map(({ file, target, change, apply, rollback }) =>
    `- \`${directory}/${file}\` (${target}): ${change}\n  ${apply}\n  ${rollback}`);
  return `# Town ${plan.version} release packet

${tag === undefined ? "Working-tree draft.\n\n" : ""}${plan.summary}

Release metadata and migration checks passed. Deployment gates are **unverified**. This packet does not approve a deployment.

## Artifacts

- Previous Town release: \`${plan.previous}\`.
- Town image: \`ghcr.io/gobackto-work/town:${plan.version.slice(1)}\`.
- Platform chart target: \`oci://ghcr.io/gobackto-work/charts/platform\` at \`${plan.platform}\`.
- Accounts dependencies: Pestilence \`${plan.pestilence}\`, Scarab \`${plan.scarab}\`.

## Migrations

${migrations.join("\n") || "No new Town migrations."}

## Configuration

${bullets(plan.config)}

## Deploy in this order

${steps(plan.order)}

## Roll back

${steps(plan.rollback)}

## Deployment evidence

${Object.entries(plan.gates).map(([gate, check]) => `- [ ] **${gate}:** ${check}`).join("\n")}

## Limits

${bullets(plan.limits)}
`;
}

function main(args: string[]): void {
  const [command, tag] = args;
  if (command === "classify" && tag !== undefined && args.length === 2) {
    console.log(classify(tag));
    return;
  }
  if ((command !== "verify" && command !== "render") || args.length > 2) {
    throw new Error("Usage: node scripts/release-packet.ts <verify|render> [release-tag], or classify <release-tag>");
  }
  verifyMetadata();
  requireTags(tag);
  verifyMigrations(tag);
  console.log(command === "render" ? packet(tag) : `Verified ${plan.version} metadata and migrations. Deployment gates unverified.`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

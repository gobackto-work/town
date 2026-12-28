import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { plan } from "./release-plan.ts";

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
  const notes = plan.migrations.flatMap(({ target, change, apply, rollback }) => [target, change, apply, rollback]);
  if ([plan.summary, ...notes].some((text) => !text?.trim())) {
    throw new Error("Release summary and migration notes must not be blank.");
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

function releaseNotes(tag?: string): string {
  const migrations = plan.migrations.map(({ file, target, change, apply, rollback }) =>
    `- \`${directory}/${file}\` (${target}): ${change}\n  ${apply}\n  ${rollback}`);
  return `# Town ${plan.version} release notes

${tag === undefined ? "Working-tree draft.\n\n" : ""}${plan.summary}

Release metadata and migration checks passed. This does not verify a platform deployment.

## Artifacts

- Previous Town release: \`${plan.previous}\`.
- Town image: \`ghcr.io/gobackto-work/town:${plan.version.slice(1)}\`.

## Migrations

${migrations.join("\n") || "No new Town migrations."}
`;
}

function main(args: string[]): void {
  const [command, tag] = args;
  if (command === "classify" && tag !== undefined && args.length === 2) {
    console.log(classify(tag));
    return;
  }
  if ((command !== "verify" && command !== "render") || args.length > 2) {
    throw new Error("Usage: node scripts/release-notes.ts <verify|render> [release-tag], or classify <release-tag>");
  }
  verifyMetadata();
  requireTags(tag);
  verifyMigrations(tag);
  console.log(command === "render" ? releaseNotes(tag) : `Verified ${plan.version} metadata and migrations.`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

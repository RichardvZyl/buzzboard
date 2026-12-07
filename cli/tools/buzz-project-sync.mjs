#!/usr/bin/env node
// buzz-project-sync.mjs — link a repository into a user's GitHub Projects v2 board.
// Public-safe: arguments are only a project title and an "owner/repo" slug; no
// PII, tokens, or hostnames are logged. Auth comes from `gh` itself.
//
// Usage:
//   node cli/tools/buzz-project-sync.mjs --project "My Board" --repo RichardvZyl/buzzboard [--owner RichardvZyl]
//
// Steps (all via `gh api graphql`):
//   1. Look up ProjectsV2 owned by --owner (default: repo owner) matching --project title.
//   2. Create the project via createProjectV2 when missing.
//   3. Resolve the repository node id for --repo.
//   4. Link it via linkProjectV2ToRepository.
//
// Requires: gh CLI authenticated with `project` + `repo` scopes.

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);

function usage(exitCode = 1) {
  console.error(
    "Usage: node cli/tools/buzz-project-sync.mjs --project <title> --repo <owner/repo> [--owner <login>] [--json]",
  );
  process.exit(exitCode);
}

function flagValue(name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

const hasFlag = (name) => args.includes(name);

const project = flagValue("--project");
const repo = flagValue("--repo");
let owner = flagValue("--owner");
const asJson = hasFlag("--json");

if (!project || !repo) usage();
if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
  console.error(`Invalid --repo "${repo}": expected <owner/repo>.`);
  process.exit(1);
}
owner ??= repo.split("/")[0];
const [repoOwner, repoName] = repo.split("/");

function ghGraphql(query, variables) {
  const argv = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables ?? {})) {
    argv.push("-F", `${key}=${value}`);
  }
  try {
    const out = execFileSync("gh", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out);
  } catch (err) {
    const stderr = err?.stderr?.toString?.() ?? err?.message ?? String(err);
    throw new Error(`gh api graphql failed: ${String(stderr).slice(0, 2000)}`);
  }
}

function findProjectId(ownerLogin, title) {
  const lookup = `
    query($owner: String!) {
      user(login: $owner) { projectsV2(first: 50) { nodes { id title closed } } }
      organization(login: $owner) { projectsV2(first: 50) { nodes { id title closed } } }
    }`;
  const data = ghGraphql(lookup, { owner: ownerLogin });
  const nodes = [
    ...(data?.user?.projectsV2?.nodes ?? []),
    ...(data?.organization?.projectsV2?.nodes ?? []),
  ];
  const wanted = title.trim().toLowerCase();
  const open = nodes.filter((n) => !n.closed && String(n.title ?? "").trim().toLowerCase() === wanted);
  if (open.length > 0) return { id: open[0].id, title: open[0].title, created: false };
  const anyMatch = nodes.find((n) => String(n.title ?? "").trim().toLowerCase() === wanted);
  if (anyMatch) return { id: anyMatch.id, title: anyMatch.title, created: false };
  return null;
}

function ownerId(ownerLogin) {
  const data = ghGraphql(
    `query($owner: String!) {
       user(login: $owner) { id }
       organization(login: $owner) { id }
     }`,
    { owner: ownerLogin },
  );
  return data?.user?.id ?? data?.organization?.id ?? null;
}

function createProject(ownerLogin, title) {
  const oid = ownerId(ownerLogin);
  if (!oid) throw new Error(`GitHub owner "${ownerLogin}" not found.`);
  const data = ghGraphql(
    `mutation($ownerId: ID!, $title: String!) {
       createProjectV2(input: { ownerId: $ownerId, title: $title }) {
         projectV2 { id title }
       }
     }`,
    { ownerId: oid, title },
  );
  const projectV2 = data?.createProjectV2?.projectV2;
  if (!projectV2?.id) throw new Error("createProjectV2 returned no project id.");
  return { id: projectV2.id, title: projectV2.title ?? title, created: true };
}

function repositoryId(repoOwnerLogin, repoNameValue) {
  const data = ghGraphql(
    `query($owner: String!, $name: String!) {
       repository(owner: $owner, name: $name) { id nameWithOwner }
     }`,
    { owner: repoOwnerLogin, name: repoNameValue },
  );
  const repoNode = data?.repository;
  if (!repoNode?.id) throw new Error(`Repository "${repoOwnerLogin}/${repoNameValue}" not found (check name + repo scope).`);
  return repoNode;
}

function linkProject(projectId, repoNodeId) {
  ghGraphql(
    `mutation($projectId: ID!, $repositoryId: ID!) {
       linkProjectV2ToRepository(input: { projectId: $projectId, repositoryId: $repositoryId }) {
         repository { id nameWithOwner }
       }
     }`,
    { projectId, repositoryId: repoNodeId },
  );
}

try {
  const cleanTitle = project.trim();
  if (!cleanTitle) throw new Error("Project title must not be blank.");
  const existing = findProjectId(owner, cleanTitle);
  const resolved = existing ?? createProject(owner, cleanTitle);
  const repoNode = repositoryId(repoOwner, repoName);
  linkProject(resolved.id, repoNode.id);
  const result = {
    ok: true,
    project: { id: resolved.id, title: resolved.title, created: resolved.created },
    repository: { id: repoNode.id, nameWithOwner: repoNode.nameWithOwner ?? repo },
    owner,
  };
  if (asJson) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `${resolved.created ? "Created" : "Found"} project "${resolved.title}" for ${owner}; linked repository ${repoNode.nameWithOwner ?? repo}.`,
    );
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (asJson) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`buzz-project-sync failed: ${message}`);
  process.exit(1);
}

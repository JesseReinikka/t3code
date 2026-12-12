#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- plain node runs it from the repo root, where effect does not resolve
// Rebuilds `combined` as an upstream release tag with every feature/* branch merged in. See FORK.md.
import * as NodeChildProcess from "node:child_process";

const UPSTREAM_URL = "https://github.com/pingdotgg/t3code";
const FEATURE_PREFIX = "feature/";

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();

const stop = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const lines = (output: string) => output.split("\n").filter((line) => line !== "");

/** Every feature branch, local or only on origin, each with a local branch. */
const featureBranches = () => {
  const local = lines(
    git("for-each-ref", "--format=%(refname:strip=2)", `refs/heads/${FEATURE_PREFIX}`),
  );
  const remote = lines(
    git("for-each-ref", "--format=%(refname:strip=3)", `refs/remotes/origin/${FEATURE_PREFIX}`),
  );
  for (const branch of remote.filter((name) => !local.includes(name))) {
    git("branch", "--track", branch, `origin/${branch}`);
  }
  return [...new Set([...local, ...remote])].toSorted();
};

const tryGit = (...args: ReadonlyArray<string>) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};

const tag = process.argv[2] ?? stop("Usage: node fork/integrate.ts <upstream release tag>");
if (git("status", "--porcelain") !== "") stop("Commit or stash your changes first.");

git("fetch", "origin");
git("fetch", "--no-tags", UPSTREAM_URL, `refs/tags/${tag}:refs/tags/${tag}`);
const features = featureBranches();

for (const feature of features) {
  if (!tryGit("rebase", tag, feature)) {
    stop(
      `${feature} conflicts with ${tag}. Resolve it, git rebase --continue, then run this again.`,
    );
  }
}

git("switch", "-C", "combined", tag);
for (const feature of features) {
  if (!tryGit("merge", "--no-ff", "--no-edit", "-m", `Merge ${feature} into combined`, feature)) {
    git("merge", "--abort");
    stop(
      `${feature} conflicts with an earlier feature. Make them compatible, then run this again.`,
    );
  }
}

console.log(`combined = ${tag} + ${features.join(", ")}`);
console.log(`Push: git push --force-with-lease origin combined ${features.join(" ")}`);

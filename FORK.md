# Fork flow

This is Jesse's fork of T3 Code. It ships an official upstream release with Jesse's features on top.

| Remote   | URL                                     |
| -------- | --------------------------------------- |
| `origin` | https://github.com/JesseReinikka/t3code |
| upstream | https://github.com/pingdotgg/t3code     |

## Branches

| Branch           | Starts at                     | Holds                                                                                     |
| ---------------- | ----------------------------- | ----------------------------------------------------------------------------------------- |
| `feature/<name>` | upstream release tag `vX.Y.Z` | One feature. List them with `git branch -r --list 'origin/feature/*'`.                    |
| `combined`       | the same tag                  | The tag plus a `--no-ff` merge of every `feature/*` branch. Agent threads work from here. |
| `main`           | -                             | Upstream `main`, fast-forward only.                                                       |
| `windows-ssh-v*` | -                             | Before this flow. History only.                                                           |

`feature/fork-flow` holds this file, its link in `AGENTS.md` and `fork/integrate.ts`.

Rules:

- Never commit on `combined`. `integrate.ts` rebuilds it from the features, so a commit there is lost.
- Every feature branch starts at the same release tag as `combined`.
- A feature keeps upstream conventions (AGENTS.md): conventional commit title, its tests, its user docs.

## Change or add a feature

```sh
git worktree add ../t3code-<name> feature/<name>                # existing feature
git worktree add -b feature/<name> ../t3code-<name> <tag>       # new feature, <tag> = combined's tag
```

Commit there, then rebuild `combined` from the checkout that has it:

```sh
node fork/integrate.ts <tag>
git push --force-with-lease origin feature/<name> combined
git worktree remove ../t3code-<name>
```

## Move to a new upstream release

```sh
node fork/integrate.ts vX.Y.Z
```

It rebases every feature onto `vX.Y.Z`, then rebuilds `combined`. On a conflict it stops: resolve it, `git rebase --continue` (or commit the merge), and run it again. Then run each feature's tests and the typechecks of the packages it touches, and push every rebased branch with `--force-with-lease`.

## Release

A release is a `combined` commit. The Windows PC's Releases thread builds the patch from `git diff <tag> combined`, tests it on Windows 10 and 11, and publishes `vX.Y.Z-combined.N` with `T3Code-X.Y.Z-Combined-Windows-x64.zip`, whose installer applies every feature. Hand it the tag, the `combined` commit and each feature's checks. Tags before this flow are `vX.Y.Z-windows-ssh.N`.

SSH launches of a `X.Y.Z-combined.N` build download their runtime from this fork's release of that version, never upstream's. So every release also publishes, built by `fork/build-runtime.sh X.Y.Z-combined.N <public-config.env>` in a throwaway worktree of the `combined` commit:

| Asset                                  | Host                      |
| -------------------------------------- | ------------------------- |
| `t3-X.Y.Z-combined.N-linux-x64.tar.gz` | Linux x64                 |
| `t3-X.Y.Z-combined.N-win32-x64.zip`    | Windows x64               |
| `SHA256SUMS`                           | checked before installing |

`public-config.env` holds the official release's public T3 Connect values (`T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, `T3CODE_RELAY_URL`). The patch packs the `apps/server/dist` and `apps/desktop/dist-electron` the same run stamped with the release version. Publish the runtimes with the patch: a desktop on the new patch cannot start a server on an SSH host that cannot download them.

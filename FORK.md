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
| `custom`         | the same tag                  | The tag plus a `--no-ff` merge of every `feature/*` branch. Agent threads work from here. |
| `main`           | -                             | Upstream `main`, fast-forward only.                                                       |
| `windows-ssh-v*` | -                             | Before this flow. History only.                                                           |

`feature/fork-flow` holds this file, its link in `AGENTS.md` and `fork/integrate.ts`.

Rules:

- Never commit on `custom`. `integrate.ts` rebuilds it from the features, so a commit there is lost.
- Every feature branch starts at the same release tag as `custom`.
- A feature keeps upstream conventions (AGENTS.md): conventional commit title, its tests, its user docs.

## Change or add a feature

```sh
git worktree add ../t3code-<name> feature/<name>                # existing feature
git worktree add -b feature/<name> ../t3code-<name> <tag>       # new feature, <tag> = custom's tag
```

Commit there, then rebuild `custom` from the checkout that has it:

```sh
node fork/integrate.ts <tag>
git push --force-with-lease origin feature/<name> custom
git worktree remove ../t3code-<name>
```

## Move to a new upstream release

```sh
node fork/integrate.ts vX.Y.Z
```

It rebases every feature onto `vX.Y.Z`, then rebuilds `custom`. On a conflict it stops: resolve it, `git rebase --continue` (or commit the merge), and run it again. Then run each feature's tests and the typechecks of the packages it touches, and push every rebased branch with `--force-with-lease`.

## Release

A release is a `custom` commit. The Windows PC's Releases thread builds the patch from `git diff <tag> custom`, tests it on Windows 10 and 11, and publishes `vX.Y.Z-custom.N`, whose installer applies every feature. Hand it the tag, the `custom` commit and each feature's checks. Tags before this flow are `vX.Y.Z-windows-ssh.N`.

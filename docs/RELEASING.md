# Releasing

A release is a tag `vX.Y.Z` on a commit on main, plus a published GitHub release. The Settings update box reads `releases/latest` and `src/updates/apply.ts` installs the tag, so nobody tags by hand.

## What runs when

The workflow `.github/workflows/release.yml` runs every night at 08:17 UTC, and on demand from the Actions tab (Run workflow). It only runs from main. The decisions live in `scripts/release.ts`. The workflow does the git and gh calls around it:

1. `bump` finds the last `vX.Y.Z` tag in main's history and reads the commits since it. With no tag, that is all of main's history.
2. If none of them is releasable, the run ends green and changes nothing.
3. Otherwise it rewrites the version files and adds a section to `CHANGELOG.md`, creating the file if it is missing.
4. The workflow commits `chore(release): vX.Y.Z` to main, tags that commit and pushes both in one atomic push.
5. It publishes a GitHub release for the tag (not a draft, not a prerelease) whose body is the changelog section. If the latest tag already has a release, it stops there.

Two runs in a row make one release: the second finds no releasable commits after the tag.

## How the version is picked

Commits are read from main's first-parent history, which is the squash titles `type(scope): subject (#123)`. A title that does not look like that, such as an old merge commit, counts as not releasable.

| Commit | Effect while the version starts with 0 |
| --- | --- |
| `feat`, or any type with `!` (`refactor(db)!:`), or a `BREAKING CHANGE:` line in the body | minor: 0.2.3 becomes 0.3.0 |
| `fix`, `perf` | patch: 0.2.3 becomes 0.2.4 |
| `chore`, `docs`, `test`, `ci`, `refactor`, `style`, anything else | no release |

The biggest bump among the commits wins. The first release is v0.2.0, from the 0.1.0 in package.json. The script refuses to run once the major version is 1, because the 1.0 rules are not decided yet.

The version lives in six places: `package.json`, `package-lock.json` (the top and `packages[""]`), `desktop/Cargo.toml`, `desktop/tauri.conf.json` and the `deorbital-desktop` entry in `desktop/Cargo.lock`. The script edits only that text. `test/release.test.ts` fails with the file and value that differ if one of them drifts, so CI catches a hand edit.

## Run it by hand

Print what the next release would be and change nothing:

```
node --disable-warning=ExperimentalWarning scripts/release.ts bump --dry-run
```

In GitHub, open Actions, pick Release, Run workflow and tick `dry_run`. The log shows the version and notes.

To release now, run the workflow without `dry_run`. Do not tag by hand: the updater refuses a tag unless `package.json` at that tag holds the same version, so the tag has to sit on the commit that bumped it.

## When a run fails

A failed run leaves main and the tags as they were, or finished. Fix the cause, then run the workflow again.

- The push was refused because main moved during the run: nothing was pushed. Run it again.
- The version files disagree, or `package.json` and the last tag disagree: the log names the file and value. Fix them in a pull request.
- The tag was pushed but the release was not created (the last step failed): run the workflow again. It finds the tag without a release and creates it. A manual `gh release create vX.Y.Z --verify-tag --notes-file <file>` has the same effect.
- A tag made by hand has no release and no changelog section: tonight's run skips it with a notice and passes. Run `gh release create` for it yourself if you want it published.
- A wrong release was published: delete the release and the tag, then revert the release commit in a pull request. Do not reuse the version number. Nobody who already updated is moved back.

The release commit is pushed with the workflow's own token, so GitHub starts no CI run on it. It holds only the version files and the changelog, which the script writes together.

## If main gets branch protection

Today main has no branch protection and no ruleset, and the repository's default workflow token is read-only. The `release` job asks for `contents: write` itself, which is enough to push. If a rule later blocks that push, the fix is a token that is allowed through the rule: a fine-grained personal access token or a GitHub App token with Contents: read and write on this repository, from an account or app the rule lets push to main. Store it as the secret `RELEASE_TOKEN` and pass it to `actions/checkout` as `token:`. Do not weaken the rule to make the job pass.

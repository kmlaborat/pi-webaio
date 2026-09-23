# Fork Workflow

How this fork stays in sync with upstream without producing divergent history.

This is a maintenance note for whoever drives the fork. It records why the
history diverged in September 2026, how that was resolved, and the discipline
that keeps it from recurring. Read it before the next upstream sync.

## Remotes

```text
origin    https://github.com/kmlaborat/pi-webaio.git   (the fork — you push here)
upstream  https://github.com/apmantza/pi-webaio.git    (the source — fetch only)
```

The fork exists to carry local fixes. It is **not** submitted upstream, so
fork commits live only on `origin/master` and nothing downstream depends on
their hashes. That single fact is what makes the recovery below safe.

## What went wrong

On 2026-09-14 the fork's CJK display-width fix was pushed to
`origin/master` as `dffced4`, based on upstream `dd094c9` (PR #123).

Later the local branch was advanced to a newer upstream base — through
#124 to #136: dependabot bumps, the process crash guard (#125), the Chrome
profile-dir resolver (#127), the 1.0.7 release, and upstream's own CJK
width fix. The fork fix was then **committed again by hand** on top of that
new base as `a8c27ed`.

Same subject, same author, same author date, different parent:

| Commit | Base | Meaning |
| --- | --- | --- |
| `dffced4` | `dd094c9` (PR #123) | the original, stranded on the remote |
| `a8c27ed` | `262fb94` (PR #136) | the same change, re-committed locally |

The original was never removed from `origin/master`, so the branch reported
`22 ahead, 1 behind` — and that one behind was a stale duplicate of a
commit already present locally.

### Proving nothing was lost

Before overwriting a remote commit, prove its content already exists locally.
`git cherry` is **not** sufficient on its own:

```text
$ git cherry HEAD dffced4
+ dffced4b3dd303859eb97f073a37e87bcd1d9100
```

The `+` means "not applied", but that verdict comes from `git patch-id`,
which hashes the diff **including its surrounding context**. A different
base produces a different patch-id even for an identical change, so `+`
here was a false alarm.

The direct file comparison is the real evidence:

```text
$ git diff dffced4 HEAD -- src/display-width.ts src/tools/lazy.ts \
                        src/tools/tui-compat.ts tests/display-width.test.mjs
(empty)
```

Empty diff means the fix is byte-identical in `HEAD`. Only then is
overwriting the stranded commit safe.

## How it was resolved

```bash
git fetch origin
git rev-parse --short origin/master        # confirm the tip is still dffced4
git tag backup/pre-forcepush-20260914 dffced4
git push --force-with-lease origin master
# + dffced4...4c19d37 master -> master (forced update)
```

Three points worth keeping:

- **Confirm the remote tip before pushing.** `--force-with-lease` refuses if
  the remote moved since your last fetch, but checking the tip yourself
  first costs nothing.
- **Tag the old tip before overwriting.** The backup tag makes recovery a
  one-liner and costs nothing.
- **Never bare `--force`.** `--force-with-lease` is the minimum. It is not
  ceremony: it is the only thing standing between a stale local view and a
  silent overwrite of someone else's work.

Recovery, if it were ever needed:

```bash
git push --force-with-lease origin backup/pre-forcepush-20260914:master
```

## The rule going forward

**Rebase the fork commits onto upstream. Do not re-commit them by hand.**

Re-committing reproduces the same change under a new hash and leaves the old
one stranded. That is exactly what produced this divergence.

Sync upstream with:

```bash
git fetch upstream
git rebase upstream/master
# resolve conflicts once, per fork commit
git push --force-with-lease origin master
```

A force-push on every sync is normal and expected for a fork whose commits
are rewritten. It is safe here precisely because no one else pushes to this
fork and nothing consumes these hashes downstream. If that ever changes —
another contributor, or someone pinning a commit — the rewrite stops being
free and the fork should switch to merge commits instead.

### Keeping the fork commits identifiable

The divergence was hard to see because the fork commit and the upstream
commits looked alike. Make them distinguishable at a glance:

- Prefix fork commit subjects, e.g. `fork: close idle pooled browsers so
  one-shot processes can exit`.
- Keep every fork commit on one topic. Do not mix a fork fix with an
  upstream cherry-pick in the same commit.
- Document each fork fix in the README Fork Note section. The Fork Note is
  the index of what this fork changes; if a fix is not listed there, it is
  not a fork fix.

Check what is fork-local at any time:

```bash
git log --oneline upstream/master..HEAD
```

## Note: the CJK width fix is now two fixes

Upstream landed its own CJK width fix (`e6d9185`, PR #135), which caps the
cited-answer composer at 76 visible columns. The fork's `display-width.ts`
covers a different surface — the fallback renderers in `src/tools/lazy.ts`
and `src/tools/tui-compat.ts`, which return raw `string[]` and therefore
bypass pi-tui's wrapping.

They coexist rather than conflict, but the split is easy to lose track of. If
you are ever tempted to delete one, check which render path it guards before
deleting it.

## Checklist before a sync

1. `git status` is clean.
2. `git fetch upstream && git rebase upstream/master` — not a hand
   re-commit.
3. `npm run lint && npm run test:all` green after the rebase.
4. `git log --oneline upstream/master..HEAD` shows only the fork's own
   fixes, each documented in the README Fork Note.
5. `git tag backup/pre-forcepush-$(date +%Y%m%d) origin/master`.
6. `git push --force-with-lease origin master`.

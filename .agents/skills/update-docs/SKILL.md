---
name: update-docs
description: "Refresh README, GitHub Wiki pages, and Showcase Workspace screenshots, stop once for review, then push."
disable-model-invocation: true
---

# Update Docs

Refresh `README.md`, `docs/images/`, and the GitHub Wiki (`outpost.wiki.git` pages and `images/`) from `origin/main`, stop once for user review, then push on explicit approval.

Single sources of truth:
- Domain vocabulary: `GLOSSARY.md`
- Straight-to-`main` docs rules, PR rules for code/tests, and commit hygiene: `AGENTS.md` and `docs/agents/landing.md`
- Screenshot capture harness: `scripts/docs-screenshots` and `web/e2e/docs/screenshots.ts`
- Run helpers and tests: `.agents/skills/update-docs/scripts/update_docs.py` (`make test-update-docs`)

## Rules

- **Run straight to the review stop.** Execute Pre-flight and Steps 1–5 without pausing for questions. Ask for confirmation once, at Step 6.
- **Hold all pushes until Step 6 approval.** Push nothing to GitHub or `outpost.wiki.git` until the user explicitly says go.
- **Work in a clean detached worktree of `origin/main`.** Build, edit, and push only from `$work/repo` and `$work/wiki`, never from the caller's checkout, `~/outpost-live`, or `~/outpost-dev-data`.
- **Stay strictly in scope.** Edit only `$work/repo/README.md`, `$work/repo/docs/images/`, and files inside `$work/wiki` — plus `$work/repo/web/e2e/docs/screenshots.ts` (and `docs-screenshots.test.ts` when adding a new shot) only if a screenshot step breaks or a new feature requires a new shot. Leave every other `docs/*.md` file untouched.

## Steps

### Pre-flight

Fetch `origin`, create one temporary workspace `$work`, attach a clean detached worktree of `origin/main` at `$work/repo`, and install web dependencies there:

```sh
git fetch origin
work=$(mktemp -d "${TMPDIR:-/tmp}/outpost-update-docs.XXXXXX")
git worktree add --detach "$work/repo" origin/main
npm --prefix "$work/repo/web" ci
```

Keep `$work` until cleanup runs (on early exit, cancel, or at the end of Step 7):

```sh
git worktree remove --force "$work/repo"
rm -rf -- "$work"
```

**Done when:** `$work/repo` is checked out at `origin/main` with `web/node_modules` installed, and the caller's working tree is untouched.

### 1. Clone the wiki and read the sync baseline

Clone the public wiki into `$work/wiki` and detect the last synced `origin/main` commit:

```sh
git clone https://github.com/tumbleweedlabs/outpost.wiki.git "$work/wiki"
python3 "$work/repo/.agents/skills/update-docs/scripts/update_docs.py" baseline \
  --repo-dir "$work/repo" \
  --wiki-dir "$work/wiki" \
  --target-ref origin/main \
  --json > "$work/baseline.json"
```

Read `$work/baseline.json`:
- When `Home.md` contains a valid `<!-- docs-synced: <sha> -->`, `source` is `"marker"`.
- When no valid marker exists, the script infers the baseline commit on `origin/main` from the latest wiki commit date (falling back to a release tag named in recent wiki commits) and writes the explanation into `baseline_note`. Report that explicitly at Step 6.

**Done when:** `$work/wiki` is cloned and `$work/baseline.json` records `baseline.sha`, `target.sha`, `baseline_note`, and `up_to_date`.

### 2. Collect changes since baseline

Read `changelog_diff`, `merges`, and `non_merge_commits` from `$work/baseline.json`. When a merge commit subject does not make the user-facing impact clear, inspect the PR directly:

```sh
gh pr list -R tumbleweedlabs/outpost --state merged --base main --search "merged:>=<baseline-date>" --json number,title,mergedAt
gh pr view <number> -R tumbleweedlabs/outpost --json title,body
```

Build a working list of user-visible changes that affect `README.md` or any wiki page, and note any removed features that may make an existing wiki page redundant.

**Done when:** Every merged PR and `CHANGELOG.md` entry between `baseline.sha` and `origin/main` has been triaged into affected README/wiki sections (or confirmed internal-only).

### 3. Capture Showcase Workspace screenshots

Snapshot existing PNGs **once** before running capture so before/after comparisons survive in-place overwrites, then run the scripted capture inside `$work/repo`:

```sh
python3 "$work/repo/.agents/skills/update-docs/scripts/update_docs.py" snapshot-before \
  --readme-dir "$work/repo/docs/images" \
  --wiki-dir "$work/wiki" \
  --out "$work/before"

make -C "$work/repo" docs-screenshots WIKI_DIR="$work/wiki"
```

`make docs-screenshots` builds throwaway binaries from `$work/repo`, seeds a throwaway Showcase Workspace, retakes every shot, and overwrites a PNG only when it visibly changed.

When a shot step fails because the UI changed:
1. Fix the failing step in `$work/repo/web/e2e/docs/screenshots.ts`.
2. Run `npm --prefix "$work/repo/web" run typecheck` and `npm --prefix "$work/repo/web" test -- e2e/docs/docs-screenshots.test.ts`.
3. Re-run `make -C "$work/repo" docs-screenshots WIKI_DIR="$work/wiki"` until every shot passes.
4. Append a concise description of each fix to `$work/shot-fixes.json` (a JSON array of strings).

**Idempotent early exit:** If `$work/baseline.json` reports `"up_to_date": true`, `make docs-screenshots` reports `0 changed`, and no shot steps were modified, report that `README.md`, the wiki, and all screenshots are already up to date with `origin/main` (`<short-sha>`), run cleanup (`git worktree remove --force "$work/repo" && rm -rf -- "$work"`), and stop cleanly.

**Done when:** All shots succeed against the throwaway Showcase Workspace, `$work/before` holds the pre-run PNGs, and any shot-step fixes are recorded in `$work/shot-fixes.json` (or the run exited cleanly as already up to date).

### 4. Refresh affected README and wiki prose

Update **only** the sections of `$work/repo/README.md` and `$work/wiki/*.md` affected by the changes collected in Step 2:
- Use exact terms from `GLOSSARY.md` (for example: Instance, Workspace, Showcase Workspace, Workbench, Scratchpad, Mail Account, Mail Rule, Signature, Item Link, Sync Connection, App Password).
- Write plain, concise, human prose (`bro` and `unslop` style): lead with what the user can do, avoid hype and filler.
- Keep the README "Latest release" callout, app grid descriptions, and wiki link list aligned with the current release and features.
- **New feature:** You may create a new wiki page in `$work/wiki/<Page-Name>.md`, add it to `$work/wiki/_Sidebar.md`, `$work/wiki/Home.md`, the README wiki list, and (when appropriate) the README app grid. If it needs a new screenshot, add the entry to `$work/repo/web/e2e/docs/screenshots.ts` and `expectedReadmeShots`/`expectedWikiShots` in `$work/repo/web/e2e/docs/docs-screenshots.test.ts`, verify typecheck and unit tests, re-run `make -C "$work/repo" docs-screenshots WIKI_DIR="$work/wiki"`, and record the addition in `$work/shot-fixes.json`.
- **Removed feature:** Leave any redundant wiki page intact and append a deletion question to `$work/questions.json` (a JSON array of strings) so the user decides at Step 6. Never delete a wiki page on your own.

**Done when:** Every user-visible change from Step 2 is reflected in `$work/repo/README.md` and `$work/wiki/`, untouched sections stay unchanged, and any redundant-page questions are saved in `$work/questions.json`.

### 5. Update the sync marker

Write the current `origin/main` full SHA from `$work/baseline.json` (`target.sha`) to the bottom of `$work/wiki/Home.md`:

```sh
python3 "$work/repo/.agents/skills/update-docs/scripts/update_docs.py" set-marker \
  --wiki-dir "$work/wiki" \
  --sha "<target_sha>"
```

**Done when:** `$work/wiki/Home.md` ends with `<!-- docs-synced: <target_sha> -->`.

### 6. Single review stop

Render the review page directly from `$work/baseline.json` (passing no wiki text through the shell) and inspect its JSON summary:

```sh
review_args=(
  --repo-dir "$work/repo"
  --wiki-dir "$work/wiki"
  --before-dir "$work/before"
  --readme-dir "$work/repo/docs/images"
  --out "$work/review.html"
  --baseline-json "$work/baseline.json"
)
[[ -f "$work/shot-fixes.json" ]] && review_args+=(--shot-fixes-json "$work/shot-fixes.json")
[[ -f "$work/questions.json" ]] && review_args+=(--questions-json "$work/questions.json")
python3 "$work/repo/.agents/skills/update-docs/scripts/update_docs.py" render-review "${review_args[@]}"
```

Check `out_of_scope_repo_files` in the JSON output; revert any unexpected file in `$work/repo` and re-render before showing the review.

Show the side-by-side image comparisons and text diffs:
- When the host provides `html_preview` and `html_render`, call `html_preview` with `path: "<$work/review.html>"`, then call `html_render` with `path: "<$work/review.html>"`, a short `title`, and the `contentHeight` clamped to `80..2000`.
- Otherwise, print the clickable local path to `$work/review.html`.

In one plain-language chat message, present:
1. **Sync range:** `baseline.sha` → `target.sha` (explicitly noting `baseline_note` when no marker existed).
2. **Summary of changes:** changed repo files, changed/new wiki pages, and screenshot counts (changed vs unchanged).
3. **Shot-step fixes:** every change made to `web/e2e/docs/screenshots.ts` (if any).
4. **Page deletion questions:** every redundant wiki page question from `$work/questions.json` (if any).
5. **Non-docs PR decision (when `non_docs_repo_files` is non-empty):** flag that `web/e2e/docs/...` is a test file outside `AGENTS.md`'s straight-to-`main` docs list, and ask whether to land those edits on the open `fixes/<version>` branch (default per `AGENTS.md`, while pushing docs straight to `main`), open a dedicated PR, or push them directly to `main`.
6. **Go-ahead prompt:** ask the user to confirm before pushing anything.

Stop here and wait for the user's reply.

**Done when:** The review HTML is shown (or linked) and the single review message is waiting for the user's go-ahead.

### 7. Push on approval

Run this step **only** after the user explicitly approves pushing. If the user asks for edits first, apply them, re-render, and re-confirm. If the user cancels, run cleanup (`git worktree remove --force "$work/repo" && rm -rf -- "$work"`) and stop.

1. **Apply approved wiki page deletions:** Delete each approved page in `$work/wiki/` and remove its links from `$work/wiki/_Sidebar.md`, `$work/wiki/Home.md`, and `$work/repo/README.md`.
2. **Push docs-only repository changes (`README.md`, `docs/images/`):** If either changed, follow `docs/agents/landing.md#straight-to-main` from `$work/repo` (staging only `README.md` and `docs/images/`, committing per `AGENTS.md` commit rules, and pushing `git -C "$work/repo" push origin HEAD:main`).
   - Immediately after the docs push succeeds, advance the wiki marker to the pushed commit SHA when only docs refresh files changed since `<target_sha>`, so a second `/update-docs` run right after reports nothing to change:
     ```sh
     pushed_sha=$(git -C "$work/repo" rev-parse HEAD)
     python3 "$work/repo/.agents/skills/update-docs/scripts/update_docs.py" set-marker \
       --wiki-dir "$work/wiki" \
       --sha "$pushed_sha" \
       --repo-dir "$work/repo" \
       --only-if-docs-since "<target_sha>"
     ```
     (If a retry merge pulled an unrelated non-docs commit onto `main`, `--only-if-docs-since` leaves the marker at `<target_sha>` so the next run picks up that commit.)
3. **Land test / shot-list changes (`web/e2e/docs/`), if any:**
   - Default (open `fixes/<version>` branch per `AGENTS.md` and `docs/agents/landing.md#fixes-branch`), or a dedicated PR if the user asked for one: keep `web/e2e/docs/` out of the straight-to-`main` commit, build on a ticket branch from `origin/fixes/<version>` (or `origin/main` if the user explicitly asked for a standalone PR), run `npm --prefix "$work/repo/web" run typecheck`, `npm --prefix "$work/repo/web" test -- e2e/docs/docs-screenshots.test.ts`, and `make -C "$work/repo" check-new-tests`, and land as chosen.
   - Push `web/e2e/docs/` directly to `main` only if the user explicitly asked for a direct push by name (`AGENTS.md`).
4. **Commit and push the wiki:** If `$work/wiki` has changes (`git -C "$work/wiki" status --porcelain`), commit (per `AGENTS.md`) and push:
   ```sh
   git -C "$work/wiki" add -A
   git -C "$work/wiki" commit -m "Update wiki and screenshots for <tag or short-sha>"
   git -C "$work/wiki" push origin HEAD
   ```
   If the wiki push is rejected because the remote moved during the run, run `git -C "$work/wiki" fetch origin && git -C "$work/wiki" -c rerere.enabled=false merge "origin/$(git -C "$work/wiki" rev-parse --abbrev-ref HEAD)"`, resolve any conflict keeping both sides, and push again (never force-push).
5. **Clean up and report:**
   ```sh
   git worktree remove --force "$work/repo"
   rm -rf -- "$work"
   ```
   Report the pushed repo commit SHA, pushed wiki commit SHA, and any opened PR link.

**Done when:** Approved repo and wiki changes are pushed, `$work/repo` worktree and `$work` are removed, and the user has the pushed commit SHAs.

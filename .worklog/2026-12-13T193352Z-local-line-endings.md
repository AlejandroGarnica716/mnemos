# Fix script line endings locally

**Their words:**

Fine! Go with option 2, the local setting

**What I did:**

- I confirmed `check` and `try-plugin` had no local changes, set `core.autocrlf=input` in this repo's own Git config, and checked the two scripts out again. Git now reports them as LF both in the repo and in the folder, with no changes.
- I ran `./check` directly (no converted copy): plugin valid, no secrets, work log clean; the only FAIL is still the README, and the WARN is the uncommitted work log.

**Files changed:** none in the repo (local Git config only; check and try-plugin rewritten with the same content as committed), .worklog/2026-12-13T193352Z-local-line-endings.md

**Where it stands:** done. The scripts are ready for WSL once Ubuntu is installed.

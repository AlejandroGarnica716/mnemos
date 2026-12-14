# Explain the line-ending question

**Their words:**

Don't get it. Why to add .gitattributes? Is it for testings in Windows and Linux?

**What I did:**

- I explained that `core.autocrlf=true` gives the bash scripts Windows line endings in their local folder only, so `./check` and `./try-plugin` would fail when run from WSL. GitHub and the judges get the correct version, and the Node files are not affected.
- I offered three options (a committed `.gitattributes`, a local-only Git setting, or a second clone inside WSL) and recommended the local setting, because it leaves the submission untouched. I changed nothing.

**Files changed:** .worklog/2026-12-13T193025Z-line-endings-explained.md

**Where it stands:** waiting for them to choose an option, once WSL is ready.

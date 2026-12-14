# WSL install attempt and deadline update

**Their words:**

Let's solve the first two problems:
1. The deadline was extended until 14th December. We have more days to complete this project, but as non-participant. Instead, I will be evaluated by my agentic skills and the plugin
2. I can install WSL and run the scripts in this environment to test my plugin. Analyze if this is possible and fits the hackaton requierements. If so, run in the terminal the command "wsl --install"

**What I did:**

- I worked out that WSL fits the requirements: the README needs macOS or Linux, and WSL runs a real Linux in which the bash scripts and the Linux build of Claude Code work. The judges run the plugin on their own machine, so the plugin itself has to stay POSIX-portable.
- I checked the machine: WSL was not installed, and my shell is not running as Administrator.
- I ran `wsl --install` as asked. It exited with code 1 and only printed "The Windows Subsystem for Linux is not installed", which points to missing elevation. I did not retry it.
- I saved two notes to my own memory, outside the repo: the deadline is extended to 14 Dec with them taking part as a non-participant, and the plan to test through WSL with portable plugin code.

**Files changed:** .worklog/2026-12-10T210306Z-wsl-install-attempt.md

**Where it stands:** blocked. WSL has to be installed by them from an Administrator PowerShell, followed by a reboot.

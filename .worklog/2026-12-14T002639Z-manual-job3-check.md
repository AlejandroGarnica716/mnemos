**Their words:** "Testing Job 3. I'm in the second prompt. I sent a "/clear" and the prompt.  It is working, right? It mentioned the rule" [pasted: a screenshot of Claude adding a Liquid comment to the header template, following the saved include rule]

**What I did:** Checked the user's manual test project in %TEMP%. Its delivery stats show the template rule was delivered once, by the UserPromptSubmit hook (via "prompt"), at the time of their message. There were no hook errors. That confirms the rule came from Mnemos and not from Claude remembering the earlier turn, which /clear had wiped. No code changed.

**Files changed:** none (this entry only).

**Where it stands:** Job 3 step 2 is confirmed working in the user's own interactive session. They are continuing with the remaining manual steps.

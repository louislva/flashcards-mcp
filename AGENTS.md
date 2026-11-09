# Agent instructions

## Ship changes

After making a change in this repository, **test, commit, push, and deploy it to production** unless the user explicitly requests otherwise. A local edit is not a completed fix.

- Run `npm test`. For API changes, also type-check the affected API files; the normal build covers only `src/`.
- Commit the relevant changes and push them to GitHub. Do not include secrets, local deployment credentials, or unrelated work.
- Pushing `master` triggers the Vercel production deployment. Wait for it to become Ready; if it does not trigger, deploy the linked `flashcards-mcp` project explicitly.
- Verify the change at `https://flashcards.louisarge.com`, not just locally or on a preview URL. Do not mutate real user data in smoke tests.
- Report the commit and verified deployment status. If testing, pushing, or deployment fails, resolve it or clearly report the blocker; never describe an undeployed change as live.

See `CLAUDE.md` for architecture and development details.

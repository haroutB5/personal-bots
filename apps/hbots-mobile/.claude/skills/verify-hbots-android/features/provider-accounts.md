# Provider accounts (flow 18)

Since 1.67.92 Antigravity can have more than one Google account. Each account is its own provider instance with its own sign-in profile, and each bot picks one; nothing switches accounts by itself.

## What flow 18 checks

1. Chats > Settings > Providers. On Harout's laptop Antigravity is installed and has its own row. The throwaway server has no Antigravity runtime, so its row is missing and Add provider would open the install page; the flow then opens the first account's page by its link (`hbots://settings/providers/antigravity`) and says which way it went (`f18-providers`, `f18-first-account`). The first account must not offer "Remove this account".
2. Add account, name `Gemini test`, Add (`f18-add-name`). The new account's own page opens (`f18-new-account`). The throwaway server's `settings.json` gains exactly one Antigravity instance, `antigravity-gemini-test-xxxx`.
3. Rename this account to `Gemini work`, Save: the phone says "Renamed to Gemini work." and the server's settings carry the new name (`f18-renamed`).
4. Planner > Edit Planner > Provider: the picker lists `Gemini work` (`f18-bot-picker`). Nothing is saved.
5. Planner is pointed at the new account in the throwaway DB (the account lists no models without a runtime, so the bot form cannot save onto it there; the server reads bots from the DB on every check). Remove this account must show "Planner uses Gemini work. Move it to another account first, then remove it." and the account stays (`f18-remove-blocked`). The phone may block it before asking, or ask and have the server refuse; the result says which.
6. Planner is put back. Remove this account asks "Remove Gemini work?" (`f18-remove-confirm`); Remove deletes the account from the server's settings within 45 s, and the first account's settings are unchanged (`f18-removed`).

## Not covered

Google sign-in itself (the throwaway server never signs in to real Google), usage numbers per account, and the profile folders on disk (the server's unit tests cover isolation and safe removal: `ProviderAccounts.test.ts`, `AntigravityAuth.test.ts`).

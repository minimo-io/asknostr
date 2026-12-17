# asknostr — Active Roadmap

**Status:** The compact `/help` output and English documentation are implemented and deployed. V2 commands, per-user model selection, per-model pricing, and the NIP-57 receipt ledger are implemented. Docker runs OpenCode with `opencode/deepseek-v4.1-flash-free` (0 sats, default) and `opencode/big-pickle` (100 sats) from the shared `.env`; its configured Ollama fallback is currently unreachable.
**Updated:** 2026-12-17.
**Current focus:** verify per-model pricing and command output in Docker. No real Zap or payment validation has been performed.

## Historical record

Design, implementation details, and test evidence for the first public bot tests are in [`history/v1-implementation.md`](history/v1-implementation.md).

## Verified implementation

- The bot reconstructs the thread root, direct parent, and quoted notes, sends context to the agent, and publishes a signed NIP-10 reply directly under the mention.
- The first public bot test is recorded in the [implementation history](history/v1-implementation.md), with its Primal event link.
- SQLite deduplicates repeated deliveries of the same event. A startup backup uses `VACUUM INTO`, integrity checks, restrictive permissions, and retention.
- `.env` is ignored by Git. `NOSTR_SECRET_KEY` is removed from child-process environments used by OpenCode and Codex.
- Local and Docker executions use `ASKNOSTR_DATA_DIR` for the same database. Docker bind-mounts the directory at `/app/data`; an instance lock prevents two asknostr processes from sharing a database.
- NIP-65 `kind:10002` relays are discovered at startup, with `NOSTR_RELAYS` as bootstrap and fallback.
- NIP-17 (`kind:1059`) and legacy NIP-04 (`kind:4`) DMs are supported. Replies use the incoming protocol; the bot publishes its NIP-17 relay list (`kind:10050`) if needed.
- `/help` is generated from the same command catalog as the parser. Public help omits DM-only commands. Its first line summarizes configured model prices (free, a fixed price, or a range); commands are always free.
- `/transparency` reports recorded NIP-57 Zap receipts. Its help description is “Shows the balance for the project. Zap to keep it online.” Receipts are provider-signed statements, not independent cryptographic proof of payment; relay history may be incomplete.
- `/models` lists the administrator-configured comma-separated `AGENT_AVAILABLE_MODELS` entries (`model:priceSats`); its first entry is the default global model. Each model has its own sat price (0 = free), so no global billing mode or single price variable is used. `/config` and `/config/model N` store a per-pubkey `provider/model` preference in SQLite and revalidate it on every use. A removed model falls back to the first configured model.
- Verified NIP-57 receipts with whole-sat amounts are credited idempotently to the payer. Fractional-sat receipts remain recorded for transparency but are not rounded into credits.
- Model prices are configured per entry in `AGENT_AVAILABLE_MODELS` (`model:priceSats`; 0 = free), so billing mode is implicit in each model's price. `FREE_ACCESS_PUBKEYS` is a comma-separated list of pubkeys exempt from charges. Charges, refunds, and insufficient-credit handling are transactional/idempotent.
- Docker uses the same `.env` provider/model/fallback settings as local execution. The image includes OpenCode CLI 2.5.1; its XDG runtime paths use the writable `/tmp` tmpfs while the container root remains read-only.
- Docker starts with OpenCode `opencode/deepseek-v4.1-flash-free` (0 sats) as the default and `opencode/big-pickle` (100 sats) as a selectable paid model. The `.env` also configures Ollama as a fallback; it is unreachable from the container, so logs contain a fallback health warning. The primary provider is OpenCode.
- Documentation (`README.md`, `AGENT.md`, `prompts/system.md`, and all files under `docs/`) is in English. `AGENT.md` requires future project documentation to remain in English.
- Verification after adding per-model pricing: `bun test` (32 tests, 181 assertions), `bun run typecheck`, `git diff --check`, and `docker compose config --quiet` pass. Docker was rebuilt/restarted and DM `/help`, `/models`, `/config`, and `/config/model 2` were verified with the configured prices. No real Zap was sent.

## V1 — Production readiness

The default model is free and does not require a balance; paid models require credits unless the user is in `FREE_ACCESS_PUBKEYS`. Keep `AGENT_ALLOW_WEB=false` unless the deployment policy explicitly changes.

- [ ] Select and secure the production Nostr identity; keep the private key outside Git and store a secure backup.
- [ ] Verify relay coverage, profile, NIP-65 delivery, and a real mention from another account.
- [ ] Verify provider availability, policy, and fallback behavior. Decide whether the unreachable Ollama fallback should be removed from `.env`.
- [ ] Test orderly switching between local and Docker execution, restart recovery, and SQLite restoration.
- [ ] Complete an operational runbook for startup, shutdown, logs, backups, restoration, and rollback.
- [ ] Open access to the public only after production identity, inference, delivery, and recovery checks are complete.

## V2 — Commands and payments

### Commands

- [x] Shared command dispatcher handles public notes and private messages before model invocation.
- [x] `/status` returns only the requesting pubkey's answered, skipped, and failed request counts, plus `Balance: Free account` or the remaining balance in sats.
- [x] `/transparency` reports recorded NIP-57 receipt totals and uses the requested project-support description.
- [x] `/models`, `/config`, and `/config/model N` are implemented. Model listing and configuration are DM-only; selections are stored canonically and checked against the environment allowlist.
- [x] `/status` is the single user command for request totals and account balance; `/balance` was removed as a duplicate.
- [x] Verify the compact one-line `/help` formatter and public-command filtering with automated tests; deployed the update in Docker.
- [x] `/help` is the canonical command list. No external documentation website or Nostr profile change is required.
- [x] Unknown commands show a short error followed by the formatted `/help` list, filtered for public notes or DMs.

### Zap transparency and credits

- [x] Discover the trusted NIP-57 receipt key from LNURL metadata associated with the bot profile.
- [x] Validate receipt and embedded Zap-request signatures, recipient, invoice amount, and receipt signer; deduplicate by event ID.
- [x] Persist receipt amounts in millisats and report recorded totals, not wallet balance.
- [x] Credit the payer idempotently for receipts whose amounts are whole sats.
- [x] Debit and refund AI queries transactionally and idempotently; insufficient balance does not invoke the model.
- [x] Keep the default model free at 0 sats and require an explicit positive per-model price before charging.
- [x] Allow comma-separated `FREE_ACCESS_PUBKEYS` to bypass charges on paid models.
- [ ] Perform a real small Zap and confirm a provider-signed `kind:9735` receipt is observed on configured relays.
- [ ] Complete end-to-end payment acceptance tests before relying on paid model charges in production.
- [ ] Measure relay history coverage and decide whether additional relays or an audit snapshot are needed.

## Protocol and verification limits

NIP-57 receipts are statements signed by the LNURL provider, not independent cryptographic proof that a payment occurred. Relay archives may omit events, so recorded totals are not guaranteed to cover every Zap. Exact wallet balance is outside the project scope.

No real Zap has been performed for this deployment. Do not rely on paid model charges in production until pricing is approved and payment behavior has passed end-to-end validation.

## Documentation policy

Regardless of the language used in the agent conversation, all project deliverables and fixed user-facing text—including bot commands/help, documentation, prompts, examples, and generated files—must be in English. This rule is in [`AGENT.md`](../AGENT.md). Keep [`GUIDE.md`](GUIDE.md) aligned with implemented command behavior. `/help` remains the canonical user-facing command list.

## Handoff

Unknown-command responses include the formatted, visibility-filtered help list. `/help` and unknown-command help put the configured model price summary first; commands remain free. `/status` is the only user command for request totals and account balance, which appears first, separated from the stats by a blank line. Package version is 1.0.4. Docker uses per-model prices from `AGENT_AVAILABLE_MODELS`: the default DeepSeek model is free and `opencode/big-pickle` costs 100 sats. No real Zap has been sent; validating actual payment receipts remains pending.

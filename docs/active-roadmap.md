# asknostr — Active Roadmap

**Status:** The compact `/help` output and English documentation are implemented and deployed. V2 commands, per-user model selection, per-model pricing, and the NIP-57 receipt ledger are implemented. Direct private messages without a command now receive AI answers using the same model selection and credit rules as public mentions. Docker runs OpenCode as the only agent provider with `ollama/qwen3.5:4b` (0 sats, default), `opencode/big-pickle` (200 sats), `opencode/deepseek-v4.1-flash-free` (200 sats), `ollama/deepseek-r1:8b` (200 sats), `ollama/cloudroom:2bit` (500 sats), and the fast free `ollama/hf.co/mradermacher/Huihui-Qwen3.5-2B-abliterated-GGUF:Q4_K_M` (0 sats, shown as `Qwen3.5 2B (abliterated)`) from the shared `.env`.
**Updated:** 2026-12-17.
**Current focus:** verify direct private-message AI chat and paid-model behavior after OpenCode free usage limits reset. No real Zap or payment validation has been performed.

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
- Direct private messages that are not commands are sent to the selected model and replied to over the incoming DM protocol. The shared billing path does not debit free models; paid models require sufficient credits unless the sender is in `FREE_ACCESS_PUBKEYS`, debit the selected model's price, and refund if inference or private reply delivery fails.
- When inference fails, the bot publishes or sends a generic failure response in the same channel (`I couldn't process this request right now. Please try again later.`) without charging the request; internal error details are stored in SQLite/logs only. If publishing the failure response itself fails, the warning is logged.
- `/help` is generated from the same command catalog as the parser. Public help omits DM-only commands. Its first line summarizes configured model prices (free, a fixed price, or a range); commands are always free.
- `/transparency` reports recorded NIP-57 Zap receipts. Its help description is “Shows the balance for the project. Zap to keep it online.” Receipts are provider-signed statements, not independent cryptographic proof of payment; relay history may be incomplete.
- `/models` lists the administrator-configured comma-separated `AGENT_AVAILABLE_MODELS` entries (`model:priceSats`); its first entry is the default global model. Each model has its own sat price (0 = free), so no global billing mode or single price variable is used. `/config` and `/config/model N` store a per-pubkey `provider/model` preference in SQLite and revalidate it on every use. A removed model falls back to the first configured model.
- Verified NIP-57 receipts with whole-sat amounts are credited idempotently to the payer. Fractional-sat receipts remain recorded for transparency but are not rounded into credits.
- Model prices are configured per entry in `AGENT_AVAILABLE_MODELS` (`model:priceSats`; 0 = free), so billing mode is implicit in each model's price. `FREE_ACCESS_PUBKEYS` is a comma-separated list of pubkeys exempt from charges. Charges, refunds, and insufficient-credit handling are transactional/idempotent.
- Docker uses the same `.env` provider/model settings as local execution. The image includes OpenCode CLI 2.5.1; its XDG runtime paths use the writable `/tmp` tmpfs while the container root remains read-only.
- OpenCode is the only configured agent provider. Its isolated `OPENCODE_CONFIG_CONTENT` includes `providers.ollama.settings.baseURL` derived from `OLLAMA_BASE_URL`, so `ollama/<model>` entries in `AGENT_AVAILABLE_MODELS` are invoked through OpenCode (for example, `opencode --standalone run -m ollama/qwen3.5:4b`) rather than a direct Ollama provider. Docker maps `host.docker.internal` to the host gateway and sets `OLLAMA_BASE_URL=http://host.docker.internal:11434` so the container can reach host Ollama.
- Request scheduling allows hosted-model runs to start independently while limiting concurrent local Ollama inference to three requests; when all three local slots are busy, queued hosted requests can still start.
- The system prompt lives in ignored `private/system-prompt.md`, is mounted read-only in Docker, and is sent only to the selected model provider at inference time. OpenCode allows only its built-in `websearch` action when `AGENT_ALLOW_WEB=true`; all other tools remain denied.
- Docker starts with `ollama/qwen3.5:4b` (0 sats) as the free default model, `ollama/hf.co/mradermacher/Huihui-Qwen3.5-2B-abliterated-GGUF:Q4_K_M` (0 sats, displayed as `Qwen3.5 2B (abliterated)`) as a fast free option, `opencode/big-pickle`, `opencode/deepseek-v4.1-flash-free`, and `ollama/deepseek-r1:8b` at 200 sats each, and `ollama/cloudroom:2bit` (displayed as `Qwen4-35B-A3B (abliterated)`) at 500 sats. Direct Ollama fallback is disabled in `.env`.
- Documentation (`README.md`, `AGENT.md`, and all files under `docs/`) is in English. The private runtime prompt is excluded from Git. `AGENT.md` requires future project documentation to remain in English.
- Verification after adding per-model pricing: `bun test` (32 tests, 181 assertions), `bun run typecheck`, `git diff --check`, and `docker compose config --quiet` pass. Docker was rebuilt/restarted and DM `/help`, `/models`, `/config`, and `/config/model 2` were verified with the configured prices. No real Zap was sent.
- Verification after adding direct private-message AI chat and failure notices: `bun test` (39 tests, 229 assertions) and `bun run typecheck` pass. Tests cover free-model DM answers, paid-model debits, insufficient-credit handling, refunds when private reply delivery fails, and generic failure notices/refunds for failed private and public inference. A live NIP-04 DM inference attempt with the free Big Pickle model failed in Docker with OpenCode `HTTP 429` (`provider.free-limit`); the deployed bot sent the generic failure response, recorded the request as `failed` with `cost_sats = 0`, and did not change the user's balance or ledger.
- Added fast free option `ollama/qwen3.5:2b-q4_K_M` (label `Qwen3.5 2B`, 0 sats). Live NIP-04 DMs verified `/models` lists it as entry 6, `/config/model 6` reports `Model updated: Qwen3.5 2B — 0 sats.`, and a real DM returned `PONG`. The request was recorded as `replied` with provider `opencode:cli`, model `ollama/qwen3.5:2b-q4_K_M`, and `cost_sats = 0`; balance and `credit_ledger` were unchanged.
- Verification after routing Ollama models through OpenCode: `bun test` (39 tests, 235 assertions), `bun run typecheck`, `git diff --check`, and `docker compose config --quiet` pass. The rebuilt Docker container started with provider `opencode`, fallback `none`, and five selectable models. Live NIP-04 DMs verified `/models` listing `ollama/qwen3.5:4b`, `ollama/deepseek-r1:8b`, and `ollama/cloudroom:2bit` at 0 sats, selected `ollama/qwen3.5:4b`, and received a real answer (`PONG`) from the deployed bot. The request was recorded as `replied` with provider `opencode:cli`, model `ollama/qwen3.5:4b`, and `cost_sats = 0`; balance and `credit_ledger` were unchanged.
- `AGENT_MODEL_LABELS` maps a configured model ID to a display label shown by `/models` and `/config` without changing invocation. Labels are simplified user-facing model names without provider prefixes, author, or quantization format: `Big Pickle`, `DeepSeek V4.1 Flash`, `Qwen3.5 4B`, `DeepSeek R1 8B`, `Qwen4-35B-A3B (abliterated)` for `ollama/cloudroom:2bit` (Hugging Face `davidondrej/Qwen4-35B-A3B-Cloudroom-GGUF`, 2bit `IQ2_S`), and `Qwen3.5 2B (abliterated)` for `ollama/hf.co/mradermacher/Huihui-Qwen3.5-2B-abliterated-GGUF:Q4_K_M` (Hugging Face `huihui-ai/Huihui-Qwen3.5-2B-abliterated`, Q4_K_M GGUF).

## V1 — Production readiness

The default model is free and does not require a balance; paid models require credits unless the user is in `FREE_ACCESS_PUBKEYS`. `AGENT_ALLOW_WEB=true` enables only OpenCode's read-only `websearch` tool; all other tools remain denied.

- [ ] Select and secure the production Nostr identity; keep the private key outside Git and store a secure backup.
- [ ] Verify relay coverage, profile, NIP-65 delivery, and a real mention from another account.
- [x] Keep OpenCode as the only configured provider and expose host Ollama models through OpenCode's `ollama/<model>` provider without the direct Ollama fallback.
- [ ] Verify provider availability and policy for the configured OpenCode and Ollama-through-OpenCode models.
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

Unknown-command responses include the formatted, visibility-filtered help list. `/help` and unknown-command help put the configured model price summary first; commands remain free. `/status` is the only user command for request totals and account balance, which appears first, separated from the stats by a blank line. Package version is 1.0.5. Docker uses per-model prices from `AGENT_AVAILABLE_MODELS`: the default `opencode/big-pickle` model is free and `opencode/deepseek-v4.1-flash-free` costs 100 sats. Direct private messages without a command now use the selected model and shared billing path, with automated coverage for free, paid, insufficient-credit, and refund cases. The Docker container was rebuilt/restarted with the private-message chat change. A live NIP-04 DM without a command was verified against the deployed bot: with a paid model and zero balance it replied with an insufficient-credit message, `cost_sats = 0`, no ledger entry, and the request logged as `Completed private message`; the test identity was then switched back to the free model. Current per-model prices from `AGENT_AVAILABLE_MODELS`: `Qwen3.5 4B` (`ollama/qwen3.5:4b`) is 0 sats and default; `Big Pickle`, `DeepSeek V4.1 Flash`, and `DeepSeek R1 8B` are 200 sats; `Qwen4-35B-A3B (abliterated)` (`ollama/cloudroom:2bit`) is 500 sats. Live NIP-04 verification after the price update confirmed `/models` shows those prices and the simple labels, a zero-balance user receives `Insufficient credits. Price for this model: 200 sats.` for Big Pickle and `Insufficient credits. Price for this model: 500 sats.` for `Qwen4-35B-A3B (abliterated)` without charging, and the free `Qwen3.5 4B` model still answers `PONG` through OpenCode/Ollama. A live free-model DM attempt with Big Pickle still failed in Docker with OpenCode `HTTP 429` (`provider.free-limit`); both free models fail from the container because the host's OpenCode `auth.json` credential is not mounted in Docker. The deployed failure-notice change was verified live over NIP-04: the failed DM received the generic failure response with a valid signature, remained `failed` with `cost_sats = 0`, and produced no balance or ledger change. Host Ollama models are now configured as `ollama/<model>` entries routed through OpenCode, with `OLLAMA_BASE_URL` injected into OpenCode's isolated config; a live NIP-04 DM using `ollama/qwen3.5:4b` returned `PONG` through `opencode:cli` at 0 sats. Retry and verify OpenCode's own free/paid models after wiring a credential into the container or once the limitation is otherwise resolved. No real Zap has been sent; validating actual payment receipts remains pending.

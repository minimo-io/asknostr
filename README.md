# asknostr

A self-hosted, `@grok`-style Nostr AI responder daemon built with **Bun**, **TypeScript**, and **`nostr-tools`**, configured **100% via environment variables** across **OpenCode**, **Ollama**, **Codex**, and any **OpenAI-compatible** endpoint.

Plug a Nostr identity (`NOSTR_SECRET_KEY`) into `.env`, choose your agent engine (`AGENT_PROVIDER`) and ordered model list (`AGENT_AVAILABLE_MODELS`, comma-separated `model:priceSats` entries with the first model as default), and summon the bot inside a Nostr thread. The example configuration defaults to Ollama's `ollama/qwen3.5:4b` through OpenCode (0 sats) and includes `opencode/big-pickle` and `opencode/deepseek-v4.1-flash-free` as selectable paid models (200 sats each); model availability, access, pricing, and usage terms can change, so verify them before running. `asknostr` walks up the `NIP-10` parent chain, resolves quoted notes (`q` tags and `nostr:nevent1...` / `nostr:note1...`) and participant `kind:0` profiles, builds a structured XML thread prompt, and publishes a signed `NIP-10` child note directly under the user's mention (delivering to both the bot's relays and the user's `NIP-65` inbox relays).

## Key Capabilities

- **Environment-configured**: Set the Nostr signing key (`NOSTR_SECRET_KEY`), agent provider (`AGENT_PROVIDER=opencode|ollama|codex|openai`), and ordered model list (`AGENT_AVAILABLE_MODELS`) in `.env`. The account's public profile stays on Nostr and is not duplicated in environment variables.
- **Deep thread & quote awareness (`NIP-10` + `NIP-18` + `NIP-27`)**: Explicitly separates `<thread_root>`, `<thread_ancestors>`, `<direct_parent>` (*"the message above"*), `<quoted_notes>`, and `<user_summon>` so the model knows exactly which post is being questioned or fact-checked.
- **Private System Prompt**: Create `private/system-prompt.md` before starting the bot. This ignored file is mounted read-only in Docker; keep your prompt out of Git and set `AGENT_SYSTEM_PROMPT_FILE=./private/system-prompt.md`. See [private prompt setup](docs/GUIDE.md#private-system-prompt).
- **Web Search**: When `AGENT_ALLOW_WEB=true`, OpenCode exposes only its built-in web-search tool; shell, filesystem, and other tools stay denied. OpenCode's TinyFish provider runs in keyless mode by default and receives search queries.
- **No thread hijacking**: Ignores passive `p` tags inherited down long Nostr threads; responds only when explicitly mentioned inline (`nostr:npub1...`, `nostr:nprofile1...`, `@alias`) or directly replied to.
- **Prompt-injection & host isolation**: Runs OpenCode in an isolated `--standalone` session with every tool denied except read-only `websearch` when `AGENT_ALLOW_WEB=true`, and runs Codex in `--ephemeral --sandbox read-only` inside an empty temp directory.
- **Zap-ready SQLite store (`bun:sqlite`)**: Models are priced in sats in `AGENT_AVAILABLE_MODELS` (0 = free, positive = charged per answer) using `users`, `credit_ledger`, and `requests` tables ready for `NIP-57` Zap credit top-ups.

## Bot Behavior

The bot replies to explicit mentions and direct replies to its own notes in public threads, and answers direct private messages (NIP-17 and legacy NIP-04) without requiring a mention or command. Public replies use thread context; direct private messages without a command are sent to the selected model. Answers may be incorrect. Each model has its own sat price; models priced at 0 are free, and paid models require sufficient credits unless the sender is in `FREE_ACCESS_PUBKEYS`. When inference fails, the bot sends a generic error response in the same channel without charging the request; internal error details remain in logs. If reply publication itself fails, no response can be delivered. The bot's `/help` command is the source of truth for currently available commands; see [the local user guide](docs/GUIDE.md) as a quick reference.

## Prerequisites

- **Bun** installed (the project was verified with Bun 1.2.22).
- **One agent provider ready before starting the bot.** Set `AGENT_PROVIDER` and `AGENT_AVAILABLE_MODELS` (`model:priceSats`) in `.env` for the provider you choose (first model is the default and all listed models are user-selectable):
  - **OpenCode (default):** Install the OpenCode CLI on the host, make `opencode` available on `PATH` or set `OPENCODE_BIN`, authenticate it, and verify that the selected model is available to that account. `opencode/big-pickle` was tested here; access and pricing may change. OpenCode also exposes local Ollama models as `ollama/<model>` entries (for example, `ollama/qwen3.5:4b:0` in `AGENT_AVAILABLE_MODELS`); asknostr passes `OLLAMA_BASE_URL` to OpenCode so Ollama models still run through the OpenCode provider. Optional `AGENT_MODEL_LABELS` entries (`model=Display Name`, comma-separated) set the visible name in `/models` and `/config` without changing the model ID.
  - **Ollama:** Install and run Ollama, pull the selected model (for example, `ollama pull qwen3.5:4b`), and set `OLLAMA_BASE_URL` to an address reachable by asknostr. This direct provider is optional if you use `ollama/<model>` through OpenCode.
  - **Codex:** Install and authenticate the Codex CLI, then select a model available to that CLI account.
  - **OpenAI-compatible endpoint:** Have the endpoint URL, API key if required, and model identifier; configure `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `AGENT_AVAILABLE_MODELS`.
- **Nostr connectivity:** The machine must be able to make outbound WebSocket connections to the bootstrap relays in `NOSTR_RELAYS`. At startup, the bot looks up its own NIP-65 `kind:10002` event there and uses its read relays to listen and write relays to publish. If no usable NIP-65 list is found, it falls back to `NOSTR_RELAYS`. The bot uses the account's existing Nostr public key/profile; profile metadata is not duplicated in `.env` or overwritten by asknostr. Keep the private key in `.env`.
- **For 24/7 deployment:** Docker and local runs both load provider/model settings from `.env`; the Docker image includes the OpenCode CLI. See [Running Online 24/7](#running-online-247).

## Quick Start

```sh
bun install --frozen-lockfile
cp .env.example .env
chmod 600 .env
bun run keygen      # Paste NOSTR_SECRET_KEY=nsec1... into .env
bun run doctor      # Check key, SQLite, and provider configuration
bun run ask "Reply exactly: ASK NOSTR READY" # Verify real model inference before going online
bun run start       # Start listening & replying on Nostr relays
```

### Local Testing Commands

```sh
# Test your configured AGENT_PROVIDER + AGENT_AVAILABLE_MODELS from terminal
bun run ask "Explain Nostr NIP-10 in two short paragraphs"

# Reconstruct any real Nostr thread and simulate a reply without publishing
bun run ask --event nevent1...

# Inspect SQLite user & request metrics
bun run stats
```

## Running Online 24/7

- **macOS (`launchd`)**: First edit the absolute paths in `deploy/com.minimo.asknostr.plist.example` for your account and installation. Create its log/database directory with `mkdir -p data`, copy the edited file to `~/Library/LaunchAgents/com.minimo.asknostr.plist`, then load it with `launchctl load -w ~/Library/LaunchAgents/com.minimo.asknostr.plist`. Keep `.env` readable only by the service account.
- **Linux/VPS (`Docker`)**: `docker compose` loads `.env`, the same provider/model configuration as local execution. The image includes the OpenCode CLI; for `AGENT_PROVIDER=opencode`, set `AGENT_AVAILABLE_MODELS` there (for example, `ollama/qwen3.5:4b:0,opencode/big-pickle:200,opencode/deepseek-v4.1-flash-free:200,ollama/deepseek-r1:8b:200,ollama/cloudroom:2bit:500`) and run `docker compose up -d --build`. Inside Docker, `OLLAMA_BASE_URL` points to `host.docker.internal:11434` so OpenCode can reach Ollama running on the host.
- **Standalone Binary**: `bun run build:binary` -> `./dist/asknostr start`. Configure `.env` and verify the chosen provider with `bun run doctor` before starting.

Both modes use the same canonical directory: `ASKNOSTR_DATA_DIR` (default `./data`). Docker bind-mounts that host directory at `/app/data`; the local process stores `asknostr.db` in the configured directory. Stop one mode cleanly before starting the other. An application lock beside the database prevents a second asknostr bot from starting against the same file; if a crash leaves a stale lock, verify no bot is running before removing the lock file. Do not run two instances with the same bot key.

If upgrading an older Docker deployment that used the former named volume, do not remove that volume. Copy its database into `ASKNOSTR_DATA_DIR` before using the new bind mount; the application does not automatically move existing Docker-volume data.

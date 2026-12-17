# User Guide

## Private system prompt

The runtime system prompt is private configuration, not a repository example. Create `private/system-prompt.md` before starting asknostr and write your own assistant instructions there. Include the response language, tone, answer length, task behavior, and safety boundaries your deployment needs. Do not paste secrets such as Nostr keys or provider credentials into the prompt.

The repository ignores `private/`. Docker mounts this directory read-only at `/app/private`; local runs read the same file from the repository. Set `AGENT_SYSTEM_PROMPT_FILE=./private/system-prompt.md` in `.env`. Keep the file private and never commit it. The bot sends its contents to the selected model provider with each request, so this protects it from Git exposure, not from that provider.

For a private file, create the directory and file, then restrict permissions:

```sh
mkdir -p private
${EDITOR:-vi} private/system-prompt.md
chmod 600 private/system-prompt.md
```

## Web search

With `AGENT_ALLOW_WEB=true`, OpenCode exposes only its built-in `websearch` tool; shell, filesystem, MCP, and other tools remain denied. Search uses OpenCode's TinyFish provider in keyless mode unless `TINYFISH_API_KEY` is configured. Search queries are sent to TinyFish; set `AGENT_ALLOW_WEB=false` to disable search. Models must support tool calling to use it.

Mention asknostr in a new note or reply and ask your question. You can also reply to one of the bot's notes to continue a conversation. You can send a private message directly without a command or mention and receive a private AI answer. Private messages are supported through NIP-17 and legacy NIP-04; replies use the same protocol as the incoming message.

asknostr can explain a note, summarize a thread, or analyze a claim using the available context. It replies publicly in the language of your question.

AI can make mistakes; verify important information. Each model has its own price in sats; a price of 0 means that model is free, and paid models charge their configured price per answer.

## Commands

Public commands require an explicit mention of asknostr. In a DM, send the command directly; NIP-17 and NIP-04 are supported. `/models`, `/config`, and `/config/model N` are DM-only.

| Command | Description | Public note | Private message |
| --- | --- | --- | --- |
| `/help` | Lists available commands. | Mention asknostr and write `/help` | `/help` |
| `/status` | Shows your request totals and balance or free-account status. | `@asknostr /status` or `nostr:<asknostr mention> /status` | `/status` |
| `/transparency` | Shows the balance for the project. Zap to keep it online. | Mention asknostr and write `/transparency` | `/transparency` |
| `/models` | Lists models explicitly enabled by the administrator. | Not available | `/models` |
| `/config` | Shows your selected model. | Not available | `/config` |
| `/config/model N` | Selects model number N from `/models`. | Not available | `/config/model 2` |

The bot's `/help` response is the canonical command list. It is intentionally compact; this file is a local reference.
If a command is unknown, the bot explains that and follows with the same formatted command list as `/help` (public commands in a public note, all commands in a DM).
The first line of help summarizes the configured AI answer prices: free, a fixed price, or a range depending on the selected model. Commands themselves are free.

`FREE_ACCESS_PUBKEYS` is a comma-separated list of `npub` or hex pubkeys that receive free AI answers on paid models. `/status` reports `Balance: Free account` when all models are free or for those users; other users see their available credits in sats.

The `/transparency` command reports recorded NIP-57 Zap receipts signed by the provider key announced in the bot profile's LNURL metadata, after signature and amount validation. Receipts are provider-signed statements, and relays may not retain the complete history.

Public results appear in the thread, and asknostr attempts to send a private completion receipt. For DMs, the private response is the result. Direct messages without a command are treated as AI questions under the same model selection and pricing rules as public mentions; commands are handled separately and remain free. If inference fails, asknostr sends a generic error response in the same channel without charging the request; internal provider errors are only logged. If reply publication itself fails, no message can be delivered. asknostr automatically publishes its NIP-17 relay list (`kind:10050`) if one does not exist. Legacy NIP-04 replies are sent through the same protocol.

Selectable models are the administrator's comma-separated `AGENT_AVAILABLE_MODELS` list of `model:priceSats` entries; its first model is the default, each model's price is charged per AI answer, and a price of 0 means that model is free. Models provided by OpenCode include `opencode/<model>` entries and local Ollama models exposed through OpenCode as `ollama/<model>`. If the administrator sets an `AGENT_MODEL_LABELS` display name, `/models` and `/config` show that name while the underlying model ID remains unchanged. A user's `provider/model` preference is stored per pubkey and revalidated against that list for each request. Allowlisted free accounts are not charged. Credits are added only once for verified NIP-57 receipts with whole-sat amounts. Fractional-sat receipts are counted for transparency but are not rounded into credits. A NIP-57 receipt is a signed provider statement, not independent proof of payment.

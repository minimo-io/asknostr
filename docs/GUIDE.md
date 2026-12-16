# User Guide

Mention asknostr in a new note or reply and ask your question. You can also reply to one of the bot's notes to continue a conversation. Private messages are supported through NIP-17 and legacy NIP-04; replies use the same protocol as the incoming message.

asknostr can explain a note, summarize a thread, or analyze a claim using the available context. It replies publicly in the language of your question.

AI can make mistakes; verify important information. The default mode is free. If the administrator explicitly enables `credits` with a price, each AI answer is charged at that configured price.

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
The first lines of help show the configured price for each AI answer when credits are enabled, or say AI answers are currently free. Commands themselves are free.

`FREE_ACCESS_PUBKEYS` is a comma-separated list of `npub` or hex pubkeys that receive free AI answers when credits billing is enabled. `/status` reports `Balance: Free account` for those users; other users see their available credits in sats.

The `/transparency` command reports recorded NIP-57 Zap receipts signed by the provider key announced in the bot profile's LNURL metadata, after signature and amount validation. Receipts are provider-signed statements, and relays may not retain the complete history.

Public results appear in the thread, and asknostr attempts to send a private completion receipt. For DMs, the private response is the result. asknostr automatically publishes its NIP-17 relay list (`kind:10050`) if one does not exist. Legacy NIP-04 replies are sent through the same protocol.

Selectable models are limited to the administrator's `AGENT_AVAILABLE_MODELS` allowlist. A user's `provider/model` preference is stored per pubkey and revalidated against that list for each request. In `credits` mode, each AI answer costs the explicitly configured `AI_REPLY_PRICE_SATS`; allowlisted free accounts are not charged. Credits are added only once for verified NIP-57 receipts with whole-sat amounts. Fractional-sat receipts are counted for transparency but are not rounded into credits. A NIP-57 receipt is a signed provider statement, not independent proof of payment.

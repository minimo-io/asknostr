# asknostr v1 — Implementation History

**Scope:** Historical record of the v1 design, implementation, and early validation. This is not the active production roadmap; current work is tracked in [`../active-roadmap.md`](../active-roadmap.md).
**Historical update:** 2026-12-16.

## V1 objective

asknostr is a self-hosted Nostr bot. When mentioned in a note, it retrieves the direct parent and relevant thread context, interprets the question, and publishes a signed reply as a direct NIP-10 child of the mention.

- V1 is free: no payment, required balance, or Zap integration. SQLite stores processing state.
- The initial deployment target was a Mac running OpenCode with `opencode/big-pickle`, subject to the model remaining available at no cost. Provider and model selection must remain configurable without code changes.
- Core configuration includes `NOSTR_SECRET_KEY`, `NOSTR_RELAYS`, `AGENT_PROVIDER`, `AGENT_MODEL`, and `DB_PATH`. Providers include OpenCode, Ollama, Codex, and OpenAI-compatible endpoints.
- Replies should use the user's language, distinguish claims from verifiable facts, and acknowledge missing context. Web access remains disabled by default unless a deployment policy explicitly enables it.

## Milestone: first public bot test

- The first public bot test was recorded on Primal on 2026-12-16. The visible reply is [this Primal note](https://primal.net/e/nevent1qvzqqqqqqypzpcjrpv54uku563hlexveaxsxt4t3x7vq5hyhayxevejz4h05v0muqyt8wumn8ghj7un9d3shjtnswf5k6ctv9ehx2aqqyzhtufj98h4lxpkaksfqyzd5g3zq0njn6j6skglj6ccf8cjm8t2xzvrmkvl), event `aebe26453debf306ddb4120209b4444407ce53d4b50b23f2d63093e25b3ad461`.
- The test checked whether the bot followed the direct parent when the thread root contained an earlier, contradictory value and incorporated a quoted note. The bot answered 1988, distinguished the previous value of 1974, and cited the source in the thread.
- The response used OpenCode `opencode/big-pickle` and was published as a NIP-10 reply. The user confirmed that the supplied Primal link displayed the note.

## Implementation and test evidence

| Area | Historical evidence |
| --- | --- |
| Nostr flow | `src/nostr/bot.ts` subscribes to `kind:1` events tagged with the bot's pubkey. `mention.ts` evaluates mentions and builds replies; `thread.ts` reconstructs threads and queries NIP-65 relays. A plain `@asknostr` without a `p` tag is not discovered by that subscription alone. |
| Prompt | `prompts/system.md` and `src/prompt.ts` distinguish the root, ancestors, direct parent, quotes, and user question. |
| Agents | `src/llm/` contains provider adapters and routing. The tested CLI path used `opencode run --format json --standalone`. The real Big Pickle call succeeded without fallback. |
| Persistence | `src/store.ts` uses SQLite. `src/index.ts` provides `keygen`, `doctor`, `ask`, `start`, and `stats`. |
| Public E2E | A contextual public end-to-end test was completed with a temporary identity; details and event IDs follow. |

### P0 public and contextual validation

- `doctor` passed with `AGENT_PROVIDER=opencode`, `AGENT_MODEL=opencode/big-pickle`, fallback disabled, and web access disabled. Diagnostic SQLite data was isolated in a temporary directory.
- A direct Big Pickle inference returned the expected sentinel `BIG_PICKLE_OK`.
- An `ask --event` test reconstructed a prior public mention's parent and ancestor and generated a context-aware Spanish reply.
- In the first public E2E run, the root was accepted by 2/3 relays, the mention by 1/3, and the reply by 2/3. The listener received the mention, generated with Big Pickle without fallback, and published a child reply.
- Event IDs from that test: root `848c6366dff6ec0ef06fdc9a0c95c42e3b6169f3df2f26b940735ee97cbf33ca`, mention `83d128b16c41879e1444beaf90051bc88604b08cf56b1421d77ef7019bb30923`, and reply `4658ae05472c3fb42ead8a6078816430b31f776e1afe901bd284ecd9a02874c6`. Read-back confirmed the signature, bot author, NIP-10 `root` and `reply` tags, and requester `p` tag.
- A multi-level context test used root `2d1ba1abd8773f8c7cad1ca30b1cf7822ae8078e0a223e7df7205ec80dc7761a` (earlier value 1974), direct parent `486eeaea208e6a041e21f23dbbdc3386536de73f4264a623eb7f79da90eb0e35` (correction to 1988), quoted source `024a3561331953c1424aab176f38126a2ebdf15cf900a9f00a134f2cfc1d3120`, and mention `24e43c937a0c18054833bea4edb8192c032980cb63867395c400fff213081f33`. `ask --event` reconstructed the roles and quote; Big Pickle selected 1988, identified 1974 as the earlier value, and referenced the source.
- In the multi-level E2E run, the root was accepted by 2/3 relays, parent by 3/3, quote by 2/3, mention by 2/3, and reply `aebe26453debf306ddb4120209b4444407ce53d4b50b23f2d63093e25b3ad461` by 3/3. Read-back verified signature, author, NIP-10 tags, and requester tag. The user confirmed seeing it on Primal using the complete `nevent`.
- Re-delivering the same mention twice left one replied request in SQLite and exactly one corresponding reply on relays.
- At that historical checkpoint, the automated suite had 12 passing tests/66 assertions, and `tsc --noEmit` passed. OpenCode was v2.5.1 and Bun was 1.2.22. The bot identity and database used for E2E were temporary.
- A security review found that child processes inherited `NOSTR_SECRET_KEY`. `buildAgentProcessEnv` was added and is used for OpenCode and Codex; regression tests verify that the key is removed.

## Primal links and relay acknowledgments

- A relay acknowledgment proves only that the relay accepted an event; it does not prove that Primal indexed or rendered it.
- The multi-level reply was found directly on `wss://relay.primal.net` and `wss://nos.lol`; `wss://relay.damus.io` did not return it or timed out.
- An initial `primal.net/e/<nevent>` URL showed 404 even though the event was available on Primal's relay. A later `nevent` included the Primal relay hint, author, and kind, and the user confirmed that the link rendered. The relay hint was not proven to be the sole cause of the original 404.
- Before claiming that a shared Primal link is verified, query the destination relay, include relay/author/kind in the `nevent`, and confirm the page renders. Record relay-versus-UI differences without overstating the cause.

## Historical release-candidate checklist

- [x] Use a temporary bot identity, a second author identity, and an isolated SQLite database. Record only public keys and event IDs.
- [x] Verify that `opencode/big-pickle` is available and generate real text with fallback disabled.
- [x] Inspect reconstructed context with `ask --event` before publishing.
- [x] Publish a root, a distinct parent, and a mention; record relay acceptance.
- [x] Read the reply back and verify signature, author, NIP-10 root/reply tags, and requester tag.
- [x] Confirm visually in Primal and verify contextual use of the parent and quote.
- [x] Verify duplicate delivery does not create a second reply.
- [x] Keep the Nostr signing key out of OpenCode/Codex child-process environments.
- [x] Verify README setup requirements, `.env` exclusion, tests, typecheck, and Docker Compose syntax.

This checklist records the early v1 release-candidate validation, not current production readiness. Later Docker work added OpenCode CLI to the image and made Compose use the same provider/model values from `.env`; see the active roadmap for the current state.

## Later work identified at the time

The following were open items in the original v1 handoff; current status may have changed and is tracked in the active roadmap:

- Validate NIP-27 mentions, aliases, direct replies, inherited `p` tags, inaccessible parents/quotes, long threads, relay reconnections, rate limits, timeouts, and restart recovery.
- Exercise the service under `launchd`, document backup restoration and rollback, and verify a persistent deployment from a second Nostr account.
- Before public production, select the final bot identity, confirm provider availability and policies, separate test and production databases, and monitor errors, latency, and duplicates.
- Before enabling Zap credits, validate NIP-57 receipts and embedded Zap requests, recipient and amount, payer attribution, duplicate payments, charges, refunds, and SQLite migrations.

## Continuity

- Current implementation status, tests, blockers, and next actions belong in [`../active-roadmap.md`](../active-roadmap.md).
- Read `AGENT.md` before project work. Preserve local changes and never add private keys, `.env` contents, or sensitive user data to Git.

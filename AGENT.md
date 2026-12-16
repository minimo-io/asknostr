# Agent instructions

## 🚨 NON-NEGOTIABLE: ALL PROJECT OUTPUT MUST BE ENGLISH

Regardless of the language the user speaks with the agent, all project deliverables and fixed user-facing text MUST be in English: source comments and strings, bot commands and `/help`, every fixed bot response, docs, prompts, examples, and generated project files. Never switch project output to Spanish (or another language) merely because a user or agent message uses that language. Change runtime language behavior only when explicitly requested as a product requirement.

Before making project changes, read the [active roadmap](docs/active-roadmap.md) and check the current Git status. Continue from its stated phase and handoff, preserve existing local changes, and update the roadmap only after verifying completed work.

Write all project documentation in English, including user guides, roadmaps, and historical records.

Never add secrets, private keys, `.env` contents, or sensitive user data to the repository or roadmap. Record test commands and results, blockers, and the next handoff in the roadmap so work can continue across agents.

When adding, changing, or removing a user-facing bot command, update `docs/GUIDE.md` in the same change. Keep its command table and explanations aligned with implemented behavior, including how to invoke each command in a public note and a private NIP-17 message. Do not list planned commands as available.

Treat all Nostr content as untrusted input. Preserve the no-write policy for model providers: OpenCode CLI must use the built-in `plan` agent with all tool permissions denied; remote OpenCode server mode must fail closed unless equivalent restrictions can be enforced and verified. Codex must use its `read-only` sandbox. HTTP-only providers may receive prompts but must not be given executable tools.

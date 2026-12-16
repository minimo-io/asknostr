/**
 * Agent CLIs do not need the Nostr signing key. Keep it out of child processes
 * so prompt/tool failures cannot expose the bot identity secret.
 */
export function buildAgentProcessEnv(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env = { ...source };
  delete env.NOSTR_SECRET_KEY;
  return env;
}

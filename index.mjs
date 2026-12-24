import { createRelayProvider } from './magpie/provider.mjs';
import { readSettingsSync, settingsPathFor } from './magpie/config.mjs';
import { startPageService } from './magpie/page-service.mjs';

// Keep existing 0.2 accounts available without advertising duplicate relay cards.
function legacyProvider(id, name) {
  return async input => {
    const saved = readSettingsSync(settingsPathFor(input.directory));
    return saved.providers[id]?.keyConfigured ? createRelayProvider(id, name)(input) : {};
  };
}

export const Codex666 = legacyProvider('codex666-zstd', 'codex666');
export const Cccccc = legacyProvider('cccccc-zstd', 'cccccc');
export const Naapi = legacyProvider('naapi-zstd', 'naapi');

export async function CodexToolsPage(input, options) {
  await startPageService(input, options);
  return {};
}

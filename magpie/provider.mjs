import { createUpstreamFetch } from './upstream.mjs';
import { normalizeResponsesBase, parseModelIDs, readSettingsSync, settingsPathFor } from './config.mjs';

const responsesSdk = '@ai-sdk/openai';

function modelsFor(ids) {
  return Object.fromEntries(ids.map(([id, name]) => [id, { id, name, npm: responsesSdk }]));
}

export function createRelayProvider(id, name) {
  const displayName = name + ' · Zstd';
  return async function relayProvider(input) {
    const settingsPath = settingsPathFor(input.directory);
    return {
      config(config) {
        config.provider ??= {};
        config.provider[id] = { name: displayName, npm: responsesSdk, passthrough: true };
      },
      auth: {
        provider: id,
        methods: [{
          type: 'api',
          label: 'Upstream API key',
          labels: { zh: '中转站 API Key' },
          prompts: [
            { type: 'text', key: 'baseURL', message: 'Responses base URL', messages: { zh: 'Responses 接口地址' }, placeholder: 'https://relay.example.com/v1' },
            { type: 'text', key: 'models', message: 'Models (comma separated, auto = /models)', messages: { zh: '模型 ID，多个用逗号分隔。填 auto 自动获取' }, placeholder: 'auto' },
            { type: 'password', key: 'apiKey', message: 'Upstream API key', messages: { zh: '中转站 API Key' } },
          ],
          async authorize(values) {
            try {
              const baseURL = normalizeResponsesBase(values.baseURL ?? '');
              const key = values.apiKey?.trim();
              if (!key) return { type: 'failed', error: 'Enter an upstream API key.' };
              const modelIDs = parseModelIDs(values.models);
              return { type: 'success', key, metadata: { baseURL, modelIDs } };
            } catch (error) {
              return { type: 'failed', error: error.message };
            }
          },
        }],
        async loader(getAuth) {
          const account = await getAuth();
          const saved = readSettingsSync(settingsPath).providers[id];
          const baseURL = saved?.baseURL || account?.metadata?.baseURL;
          if (!baseURL || !account?.key) return {};
          return {
            baseURL,
            apiKey: account.key,
            fetch: createUpstreamFetch({
              responsesURL: baseURL + '/responses',
              enabled: () => readSettingsSync(settingsPath).providers[id]?.zstdEnabled === true,
              fetcher: globalThis.fetch,
              compress: (bytes) => Bun.zstdCompress(bytes, { level: 3 }),
            }),
          };
        },
      },
      provider: {
        id,
        name: displayName,
        async models(provider, { auth, signal } = {}) {
          if (!auth?.key) return provider.models ?? {};
          const saved = readSettingsSync(settingsPath).providers[id];
          const baseURL = saved?.baseURL || auth.metadata?.baseURL;
          const modelIDs = saved ? saved.modelIDs : auth.metadata?.modelIDs;
          if (!baseURL) return provider.models ?? {};
          if (modelIDs?.length) return modelsFor(modelIDs.map((model) => [model, model]));
          const response = await fetch(baseURL + '/models', {
            headers: { Authorization: 'Bearer ' + auth.key, Accept: 'application/json' },
            signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Upstream model list returned HTTP ' + response.status + '. You can enter model IDs manually.');
          }
          const { data } = await response.json();
          if (!Array.isArray(data)) throw new Error('Upstream model list did not return a data array.');
          return modelsFor(data.filter((model) => typeof model?.id === 'string' && model.id).map(
            (model) => [model.id, typeof model.name === 'string' && model.name ? model.name : model.id],
          ));
        },
      },
    };
  };
}

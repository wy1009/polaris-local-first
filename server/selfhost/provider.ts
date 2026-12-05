import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as requestProvider } from 'undici';
import type { AgentConfig } from './agent.js';
import type { WorkspaceSettings } from './workspace.js';
interface ProviderProfile {
  id: string;
  baseUrl: string;
  path?: string;
  model: string;
  apiKey?: string;
  protocol?: keyof typeof defaultPaths;
  capabilities?: { images?: boolean };
}

export const publicAddress = (address: string) =>
  ipaddr.process(address.replace(/^\[|\]$/g, '')).range() === 'unicast';
export const publicDispatcher = new Agent({
  connect: {
    lookup(host, options, callback) {
      lookup(
        host,
        { all: true, family: options.family === 4 || options.family === 6 ? options.family : 0 },
        (err, records) => {
          if (err || !records?.length || records.some((r) => !publicAddress(r.address))) {
            callback(err || Error('provider_address_not_public'), '', 0);
          } else if (options.all) callback(null, records);
          else callback(null, records[0].address, records[0].family);
        },
      );
    },
  },
});

const defaultPaths = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
  'gemini-generate-content': '/models/{model}:generateContent',
};
export function chatRoute(
  settings: WorkspaceSettings,
  fallback: AgentConfig,
  override?: string,
  selected?: string,
): AgentConfig {
  const routes = (settings.value('providers') ?? []) as ProviderProfile[];
  const id = selected || settings.value('activeProviderId') || routes[0]?.id;
  const route = routes.find((p) => p.id === id);
  if (!route && selected) throw Error('provider_not_found');
  if (!route || (!route.baseUrl && !route.model && !route.apiKey && route.id === 'provider-custom-default')) {
    if (!fallback.apiKey) throw Error('model_key_missing');
    return { ...fallback, modelId: override?.trim() || fallback.modelId };
  }
  const protocol = route.protocol || 'openai-completions';
  if (!Object.hasOwn(defaultPaths, protocol)) throw Error('provider_protocol_unsupported');
  if (!route.apiKey?.trim()) throw Error('model_key_missing');
  const modelId = override?.trim() || route.model?.trim();
  if (!modelId) throw Error('provider_model_missing');
  const base = new URL(route.baseUrl);
  let path = (route.path || defaultPaths[protocol]).replaceAll('{model}', encodeURIComponent(modelId));
  if (protocol === 'gemini-generate-content')
    path = path.replace(':generateContent', ':streamGenerateContent');
  const endpoint = new URL(base.href.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''));
  // An operator-configured private model server is already a trusted destination.
  const deployed = new URL(fallback.baseUrl);
  const trusted =
    base.origin === deployed.origin &&
    base.pathname.replace(/\/$/, '') === deployed.pathname.replace(/\/$/, '') &&
    path === defaultPaths['openai-completions'];
  if (
    base.username ||
    base.password ||
    endpoint.origin !== base.origin ||
    base.search ||
    base.hash ||
    (!trusted &&
      (base.protocol !== 'https:' ||
        (isIP(base.hostname.replace(/^\[|\]$/g, '')) && !publicAddress(base.hostname))))
  ) {
    throw Error('provider_endpoint_invalid');
  }
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(endpoint);
    if (protocol === 'gemini-generate-content') url.searchParams.set('alt', 'sse');
    const response = await requestProvider(url, {
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.arrayBuffer(),
      redirect: 'error',
      signal: request.signal,
      ...(trusted ? {} : { dispatcher: publicDispatcher }),
    });
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  };
  return {
    ...fallback,
    modelId,
    apiKey: route.apiKey,
    baseUrl: base.href.replace(/\/$/, ''),
    fetch: transport,
    protocol: protocol === 'gemini-generate-content' ? 'google-generative-ai' : protocol,
    vision: !!route.capabilities?.images,
  };
}

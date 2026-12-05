import { isIP } from 'node:net';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import { fetch as fetchPublic } from 'undici';
import { z } from 'zod';
import { publicAddress, publicDispatcher } from './provider.js';
import type { WorkspaceSettings } from './workspace.js';
import { runBingSearch, runBraveSearch, type SearchFetch } from '../../src/engines/server/searchProviders.js';

const configSchema = z.object({
  provider: z.enum(['bingLocal','brave','bocha','tavily','custom']).default('bingLocal'),
  apiKey: z.string().trim().default(''),
  customAdapter: z.enum(['brave','bocha','tavily']).default('tavily'),
  customEndpoint: z.string().trim().default(''),
  bochaSummary: z.boolean().default(true),
  bochaFreshness: z.string().default('noLimit'),
});
const argumentsSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  maxResults: z.number().int().min(1).max(20).default(8),
}).strict();
const defaults = {
  brave: 'https://api.search.brave.com/res/v1/web/search',
  bocha: 'https://api.bochaai.com/v1/web-search',
  tavily: 'https://api.tavily.com/search',
};

const publicRequest: SearchFetch = async (url, init) => {
  const host = url.hostname.replace(/^\[|\]$/g,'');
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (isIP(host) && !publicAddress(host)))
    throw Error('search_endpoint_not_public');
  const response = await fetchPublic(url, {
    method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
    body: typeof init.body === 'string' ? init.body : undefined, signal: init.signal,
    dispatcher: publicDispatcher, redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('search_http_' + response.status);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (response.body) for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw Error('search_response_too_large');
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks));
};

type SearchConfig = z.infer<typeof configSchema>;
async function search(config: SearchConfig, query: string, limit: number, request: SearchFetch) {
  if (config.provider === 'bingLocal') return runBingSearch(query,limit,request);
  const adapter = config.provider === 'custom' ? config.customAdapter : config.provider;
  const endpoint = config.provider === 'custom' ? config.customEndpoint : defaults[adapter];
  if (!config.apiKey) throw Error('search_key_missing');
  if (!endpoint) throw Error('search_endpoint_missing');
  if (adapter === 'brave') return runBraveSearch(query,limit,config.apiKey,request,endpoint);

  const body = adapter === 'tavily' ? {query, max_results:limit}
    : {query, count:limit, summary:config.bochaSummary, freshness:config.bochaFreshness};
  const response = await request(new URL(endpoint), {
    method:'POST', headers:{Authorization:'Bearer ' + config.apiKey,'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
  if (!response.ok) throw Error('search_http_' + response.status);
  const data = await response.json() as { results?: unknown; data?: {webPages?: {value?: unknown}} };
  const rows: unknown = adapter === 'tavily' ? data.results : data.data?.webPages?.value;
  if (!Array.isArray(rows)) throw Error('search_invalid_response');
  const results = rows.filter(r => typeof r?.url === 'string').slice(0,limit).map(r => ({
    title: String(r.title || r.name || r.url), url: r.url as string,
    snippet: String(r.content || r.summary || r.snippet || ''),
    ...(typeof r.datePublished === 'string' ? {publishedAt:r.datePublished} : {}),
  }));
  return {provider:adapter,results};
}

export function workspaceWebSearch(settings: Pick<WorkspaceSettings,'value'>, request: SearchFetch = publicRequest): AgentTool | undefined {
  const prefs = settings.value('toolPromptPreferences') as {web?: boolean} | undefined;
  if (prefs?.web !== true) return;
  const config = configSchema.safeParse(settings.value('search') ?? {});
  return {
    name:'webSearch', label:'联网搜索',
    description:'搜索公开网页，返回相关标题、链接和摘要。query 填搜索词。',
    parameters:normalizeMcpInputSchema({type:'object',properties:{query:{type:'string',minLength:1,maxLength:2000},
      maxResults:{type:'integer',minimum:1,maximum:20}},required:['query'],additionalProperties:false}),
    async execute(_id, args, signal) {
      if (!config.success) throw Error('联网搜索配置无效，请检查工具箱设置。');
      const {query,maxResults} = argumentsSchema.parse(args);
      const timeout = AbortSignal.timeout(20_000);
      const active = signal ? AbortSignal.any([signal,timeout]) : timeout;
      try {
        const result = await search(config.data,query,maxResults,(url,init)=>request(url,{...init,signal:active}));
        const items = result.results.slice(0,maxResults).map(r=>({
          ...r, snippet:r.snippet.slice(0,2000),
        }));
        return {content:[{type:'text',text:JSON.stringify({provider:result.provider,query,results:items})}],details:undefined};
      } catch (error) {
        signal?.throwIfAborted();
        const code = error instanceof Error ? error.message : '';
        if (code === 'search_key_missing') throw Error('请先在工具箱中保存搜索 API Key。');
        if (code === 'search_endpoint_missing' || code === 'search_endpoint_not_public') throw Error('请检查自定义搜索服务的 HTTPS 地址。');
        if (/^search_http_\d{3}$/.test(code)) throw Error('搜索服务返回 HTTP ' + code.slice(-3));
        throw Error(timeout.aborted ? '联网搜索超时。' : '联网搜索失败，请检查搜索供应商设置。');
      }
    },
  };
}

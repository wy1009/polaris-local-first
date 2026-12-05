import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { generate } from './agent.js';
import { Store } from './store.js';
import { workspaceWebSearch } from './webSearch.js';

it('uses the stored write-only search key in a Pi tool call and returns its results to the model', async () => {
  const store = new Store(':memory:');
  const upstream = Fastify();
  const key = 'synthetic-search-credential';
  store.workspace.replace('search', {provider:'tavily', apiKey:key});
  expect(workspaceWebSearch(store.workspace)).toBeUndefined();
  store.workspace.replace('toolPromptPreferences',{web:true});
  const view = store.workspace.view();
  expect(view.configured.search).toContain('/apiKey');
  expect(JSON.stringify(view)).not.toContain(key);
  let searched = 0, rounds = 0;
  const tool = workspaceWebSearch(store.workspace, async (url,init) => {
    expect(url.href).toBe('https://api.tavily.com/search');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + key);
    expect(JSON.parse(String(init.body))).toEqual({query:'public fixture',max_results:1});
    searched++;
    return Response.json({results:[{title:'Public fixture',url:'https://example.com/',content:'fixture evidence'}]});
  });
  upstream.post('/v1/chat/completions', async (req,reply) => {
    const data = req.body as {tools:{function:{name:string}}[];messages:unknown[]};
    expect(JSON.stringify(data)).not.toContain(key);
    expect(data.tools.map(t=>t.function.name)).toContain('webSearch');
    const first = ++rounds === 1;
    if (!first) expect(JSON.stringify(data.messages)).toContain('fixture evidence');
    const delta = first ? {role:'assistant', tool_calls:[{index:0,id:'call_search',type:'function',
      function:{name:'webSearch',arguments:'{"query":"public fixture","maxResults":1}'}}]} : {role:'assistant',content:'verified'};
    const chunks = [{delta,finish_reason:null},{delta:{},finish_reason:first?'tool_calls':'stop'}];
    return reply.type('text/event-stream').send(chunks.map(choice=>'data: '+JSON.stringify({
      id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,...choice}],
    })+'\n\n').join('')+'data: [DONE]\n\n');
  });
  const base = await upstream.listen({host:'127.0.0.1',port:0});
  try {
    const text = await generate({baseUrl:base+'/v1',modelId:'fixture',apiKey:'model-fixture',systemPrompt:'Test.',
      memory:{},webSearch:tool},'room',[{role:'user',text:'Search.',messageId:'m',versionId:'v',createdAt:1,parentId:null}],
      AbortSignal.timeout(10000),()=>{});
    expect(text).toBe('verified');
    expect([searched,rounds]).toEqual([1,2]);
  } finally { await upstream.close(); store.db.close(); }
});

it('applies custom provider settings and reports auth failures without exposing the credential',async()=>{
  const store = new Store(':memory:');
  try {
    store.workspace.replace('toolPromptPreferences',{web:true});
    store.workspace.replace('search',{provider:'custom',customAdapter:'bocha',customEndpoint:'https://example.com/bocha',
      bochaSummary:false,bochaFreshness:'oneWeek',apiKey:'secret-fixture'});
    const tool=workspaceWebSearch(store.workspace,async(url,init)=>{
      expect(url.href).toBe('https://example.com/bocha');
      expect(JSON.parse(String(init.body))).toEqual({query:'test',count:8,summary:false,freshness:'oneWeek'});
      return new Response('secret-fixture',{status:401});
    })!;
    await expect(tool.execute('call',{query:'test'})).rejects.toThrow('HTTP 401');
  } finally { store.db.close(); }
});

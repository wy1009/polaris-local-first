"""HTTP and MCP over one managed Serein copy. No scheduler or live capture."""
import hmac
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from mcp.server.fastmcp import FastMCP
from starlette.responses import JSONResponse
from serein.application import Application
from serein.api.gateway import routes as hook_routes
from serein.config import load_settings
from serein.core.store import Store
from serein_library.api import register, routes as library_routes

settings = load_settings(os.environ['POLARIS_SEREIN_CONFIG'])
state = Path(os.environ['POLARIS_STATE_DIR']).resolve()
pointer = state / 'active-generation'
if pointer.exists():
    state = state / 'generations' / pointer.read_text().strip()
if settings.database.resolve() != (state / 'memory/serein.db').resolve():
    raise ValueError('memory_database_mismatch')
token = os.environ['POLARIS_SEREIN_TOKEN']
if len(token) < 32:
    raise ValueError('memory_token_required')
mcp = FastMCP('Serein', stateless_http=True, json_response=True)
register(mcp, settings)
transport = mcp.streamable_http_app()

@asynccontextmanager
async def lifespan(_):
    async with mcp.session_manager.run():
        yield

app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(hook_routes(Application(settings).services, []))
app.include_router(library_routes(settings, []))

@app.middleware('http')
async def authorized(request, next_handler):
    if not hmac.compare_digest(request.headers.get('authorization','').encode(), ('Bearer '+token).encode()):
        return JSONResponse({'error':'unauthorized'}, status_code=401)
    return await next_handler(request)

@app.post('/evidence')
def evidence(payload: dict):
    groups = []
    visible = set(payload.get('visible', []))
    with Store(settings.database, read_only=True) as st, st.transaction():
        for card in payload.get('cards', [])[:3]:
            kind, _, key = card['id'].partition(':')
            doc = st.read(key)
            if not doc or kind not in ('scene','event') or doc['kind'] != kind or not st.surface_state(key)['can_surface']:
                continue
            if doc['metadata'].get('aru_import') or card.get('revision',doc['revision']) != doc['revision']:
                continue
            bindings = st.conn.execute('SELECT s.source_key,s.content FROM sources s JOIN evidence_bindings b ON b.source_id=s.id WHERE b.document_id=? AND b.active=1',(key,)).fetchall()
            if not bindings:
                continue
            quotes = []
            for row in bindings:
                ident = json.loads(row['source_key'])
                original = st.conn.execute('''SELECT o.role,o.text FROM aru_original o JOIN raw_events r ON
                    (r.source,r.session_id,r.source_event_id)=(o.source,o.session,o.mid)
                    JOIN aru_scope a ON a.session=o.session AND a.allowed=1
                    WHERE o.source=? AND o.session=? AND o.mid=? AND r.text=? AND o.text=r.text AND r.role=o.role''', (*ident, row['content'])).fetchone()
                if original is None:
                    break
                if original['text'] not in visible and len(quotes)<2:
                    quotes.append(('主人' if original['role']=='user' else '我')+'：'+original['text'][:1000])
            else:
                groups.append('这是此时，你脑中浮现起的记忆。相关才提及，不要复述。\n'+doc['title']+'\n'+doc['body_md'][:460]+'\n'+'\n'.join(quotes))
    return {'context':'\n\n'.join(groups)}

app.mount('/', transport)

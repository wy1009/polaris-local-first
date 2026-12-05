"""HTTP and MCP over one managed Serein copy. No scheduler or live capture."""
import asyncio
import fcntl
import signal
import hmac
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Header
from mcp.server.fastmcp import FastMCP
from starlette.responses import JSONResponse
from serein.application import Application
from serein.api.gateway import routes as hook_routes
from managed_settings import active_root, memory_settings
from serein.core.store import Store
from serein_library.api import register, routes as library_routes

base = Path(os.environ['POLARIS_STATE_DIR']).resolve()
state = active_root(base)
settings = memory_settings(state, os.environ['POLARIS_SEREIN_CONFIG'])
token = os.environ['POLARIS_SEREIN_TOKEN']
if len(token) < 32:
    raise ValueError('memory_token_required')
mcp = FastMCP('Serein', stateless_http=True, json_response=True)
from projected_sources import register_sources
register_sources()
register(mcp, settings)
transport = mcp.streamable_http_app()

@asynccontextmanager
async def lifespan(_):
    async def watch_generation():
        while active_root(base) == state:
            await asyncio.sleep(.5)
        # A supervised companion restarts on generation change. Stale requests already fail closed below.
        os.kill(os.getpid(), signal.SIGTERM)
    watcher = asyncio.create_task(watch_generation())
    try:
        async with mcp.session_manager.run():
            yield
    finally:
        watcher.cancel()

app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(hook_routes(Application(settings).services, []))
app.include_router(library_routes(settings, []))

@app.middleware('http')
async def authorized(request, next_handler):
    if not hmac.compare_digest(request.headers.get('authorization','').encode(), ('Bearer '+token).encode()):
        return JSONResponse({'error':'unauthorized'}, status_code=401)
    if active_root(base) != state:
        return JSONResponse({'error':'memory_generation_changed'}, status_code=503)
    return await next_handler(request)

@app.post('/evidence')
def evidence(payload: dict, x_serein_audience: str = Header(default='')):
    groups = []
    visible = set(payload.get('visible', []))
    with Store(settings.database, read_only=True) as st, st.transaction():
        hidden = set()
        if x_serein_audience != 'owner-direct':
            from serein_library.privacy import hidden_ids
            hidden = hidden_ids(st.conn)
        for card in payload.get('cards', [])[:3]:
            if card['id'] in hidden:
                continue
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
                    WHERE o.source=? AND o.session=? AND o.mid=? AND r.text=? AND o.text=r.text AND r.role=o.role
                    AND coalesce(json_extract(r.metadata_json,'$.polaris_room_hold'),0)=0''', (*ident, row['content'])).fetchone()
                if original is None:
                    break
                if original['text'] not in visible and len(quotes)<2:
                    quotes.append(('主人' if original['role']=='user' else '我')+'：'+original['text'][:1000])
            else:
                groups.append('这是此时，你脑中浮现起的记忆。相关才提及，不要复述。\n'+doc['title']+'\n'+doc['body_md'][:460]+'\n'+'\n'.join(quotes))
    return {'context':'\n\n'.join(groups)}

app.mount('/', transport)

class SnapshotBarrier:
    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or scope['method'] != 'POST':
            return await self.application(scope,receive,send)
        # Shared requests may run together. Projection and snapshot use the exclusive side.
        with (state/'projection.lock').open('a+b') as lock:
            await asyncio.to_thread(fcntl.flock,lock,fcntl.LOCK_SH)
            await self.application(scope,receive,send)

app = SnapshotBarrier(app)

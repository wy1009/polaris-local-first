"""HTTP and MCP over one managed Serein copy. No scheduler or live capture."""
import asyncio
import fcntl
import signal
import hmac
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Header
from mcp.server.fastmcp import FastMCP
from starlette.responses import JSONResponse
from serein.application import Application
from serein.api.gateway import routes as hook_routes
from managed_settings import active_root, memory_settings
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
    from serein_library.event_recollections import event_recollections
    return {'context': event_recollections(settings, payload['cards'], payload['query'],
        payload.get('visible', []), hook_context=payload.get('hook_context', ''),
        chars=payload.get('body_char_limit', 460), shared=x_serein_audience != 'owner-direct')}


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

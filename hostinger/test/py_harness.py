"""
py_harness.py — Ejecuta el bot FastAPI ORIGINAL (copia del código en PY_SRC) contra el servidor simulado
para poder compararlo con el port Node. No modifica el código del bot: solo redirige sus llamadas de red
al mock y escala las esperas.

  MODE=process   un ciclo de process_new_emails() y espera a las tareas en segundo plano
  MODE=serve     uvicorn con main.app (login, SSO, monitor, /pubsub, /eval-retroactive)

Redirecciones: httpx (Airtable, Bitrix24, Telegram) con un transporte que reescribe la URL; urllib (Bitly);
el cliente de Gmail (google-api-python-client) con api_endpoint propio y sin refrescar el token; OpenAI por
la variable OPENAI_BASE_URL que fija el orquestador.
"""
import asyncio
import os
import sys
from pathlib import Path

import httpx

SRC = os.environ["PY_SRC"]
sys.path.insert(0, SRC)
os.chdir(SRC)

MOCK = os.environ["MOCK_BASE"]                       # http://127.0.0.1:PUERTO/py
HOSTS = {
    "api.airtable.com": "/api.airtable.com",
    "tutrastero.bitrix24.eu": "/tutrastero.bitrix24.eu",
    "api.telegram.org": "/api.telegram.org",
}


class Rewrite(httpx.AsyncBaseTransport):
    def __init__(self):
        self._t = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request):
        prefix = HOSTS.get(request.url.host)
        if prefix:
            new = httpx.URL(MOCK + prefix + request.url.raw_path.decode("ascii"))
            request.url = new
            request.headers["Host"] = new.netloc.decode("ascii")
        return await self._t.handle_async_request(request)

    async def aclose(self):
        await self._t.aclose()


_orig_init = httpx.AsyncClient.__init__


def _init(self, *a, **kw):
    kw.setdefault("transport", Rewrite())
    _orig_init(self, *a, **kw)


httpx.AsyncClient.__init__ = _init

# ── Bitly (urllib) ───────────────────────────────────────────────────────────
import urllib.request as _ur  # noqa: E402

_orig_urlopen = _ur.urlopen


def _urlopen(req, *a, **kw):
    if isinstance(req, _ur.Request) and req.host == "api-ssl.bitly.com":
        req.full_url = MOCK + "/api-ssl.bitly.com" + req.selector
    return _orig_urlopen(req, *a, **kw)


_ur.urlopen = _urlopen

# ── Esperas escaladas (60 s y 180 s del original) ───────────────────────────
_real_sleep = asyncio.sleep
_SCALE = float(os.environ.get("SLEEP_SCALE", "1"))


async def _sleep(delay, *a, **kw):
    return await _real_sleep(delay * _SCALE, *a, **kw)


asyncio.sleep = _sleep

# ── Gmail: cliente real de Google apuntando al mock ─────────────────────────
from google.oauth2.credentials import Credentials  # noqa: E402
from googleapiclient.discovery import build  # noqa: E402

from services import gmail as _gmail  # noqa: E402


def _fake_build_service():
    creds = Credentials(token="tok", refresh_token="r", token_uri="https://oauth2.googleapis.com/token",
                        client_id="c", client_secret="s")
    return build("gmail", "v1", credentials=creds, cache_discovery=False,
                 client_options={"api_endpoint": MOCK + "/gmail.googleapis.com/"})


_gmail._build_service = _fake_build_service

MODE = os.environ.get("MODE", "process")

if MODE == "process":
    import logging  # noqa: E402

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")  # como main.py
    from handlers import clasificacion  # noqa: E402

    async def go():
        await clasificacion.process_new_emails()
        cur = asyncio.current_task()
        while True:
            pend = [t for t in asyncio.all_tasks() if t is not cur and not t.done()]
            if not pend:
                break
            await asyncio.gather(*pend, return_exceptions=True)

    asyncio.run(go())

elif MODE == "serve":
    from contextlib import asynccontextmanager  # noqa: E402

    import uvicorn  # noqa: E402

    import main  # noqa: E402

    main._AUTH_USERS_FILE = Path(os.environ["USERS_FILE"])
    main._BOT_SSO_SECRET = os.environ["SSO_SECRET"]
    main._AUTH_LOGO_URL = os.environ.get("LOGO_URL", "")

    @asynccontextmanager
    async def _noop(app):
        yield

    main.app.router.lifespan_context = _noop
    uvicorn.run(main.app, host="127.0.0.1", port=int(os.environ["PORT"]), log_level="warning")

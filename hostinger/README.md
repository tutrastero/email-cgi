# email-cgi — versión Node.js (Hostinger)

Port a Node.js de `main.py` (FastAPI) para correr en Hostinger Cloud (Passenger + cron). Mismo comportamiento que el
original: lee `cgi@tutrastero.com`, clasifica con OpenAI, escribe en Airtable, crea items/tareas en Bitrix24 y envía los
correos a clientes por Gmail. Los resultados se comparan con el Python original en `test/` (ver más abajo).

## Piezas

| Pieza | Qué hace |
|---|---|
| `server.js` | Web (Express, Passenger): `GET /`, `POST /pubsub`, `/login`, `/logout`, `/sso`, `/monitor`, `POST /eval-retroactive`. |
| `poll.js` | Un ciclo del bot: procesa el buzón, renueva el `users.watch` de Gmail (cada 6 días) y espera las tareas en segundo plano. Lo lanza el **cron de 1 minuto** y también `/pubsub`. |
| `handlers/` | Pipeline de clasificación y respuestas (`clasificacion.js`, `botHumano.js`, `correoClasif.js`, `respuestaGeneral.js`, `extraccion*.js`). |
| `lib/` | Clientes (Gmail, Airtable, Bitrix24, OpenAI, Telegram), plantillas de correo, monitor, utilidades que imitan a Python. |
| `templates/emails/` | Plantillas HTML de los correos. |
| `data/` (no versionado) | `summaries.json` (últimos 100 resúmenes), `watch.json`, `poll.lock`, `bot.log`, `users.json`. |

Un cerrojo de fichero (`data/poll.lock`) impide que dos ciclos corran a la vez: el cron y `/pubsub` pueden coincidir sin
duplicar correos a clientes. Si otro ciclo sigue en marcha, el nuevo sale sin hacer nada.

## Variables de entorno (`.env`, `chmod 600`, nunca en git)

`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `AIRTABLE_TOKEN`, `AIRTABLE_BASE_ID`, `OPENAI_KEY`,
`BITRIX_URL`, `BITLY_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PUBSUB_TOPIC`, `PUBSUB_TOKEN`,
`SSO_SHARED_SECRET`, `USERS_FILE`, `HILO_ROTO_VENTANA_HORAS`, `DATA_DIR`, `PORT`.
Solo para pruebas: `OPENAI_BASE_URL`, `MOCK_BASE`, `SLEEP_SCALE`, `LOGO_FILE`. Requiere Node ≥ 22.13.

## Diferencias deliberadas respecto a `main.py`

No se portan: `/webhook` (público, sin autenticación y con 0 usos en 30 días), el monitor de IP, los avisos de Telegram de
«servicio iniciado/detenido», `/deploy` y `/docs`. Además:

- El token del webhook de Bitrix24 sale como `***` (misma longitud) en los mensajes de error y avisos de Telegram.
- El parámetro `next` del SSO rechaza URLs que empiecen por `//` (redirección abierta).
- El monitor escapa `<` en el remitente, la categoría y el nombre (el original no lo hacía).
- Cada resumen guarda un `_id` interno extra.
- Se conservan por paridad: `/pubsub` protegido solo por el token en la URL y `GET /` público.

## Prueba de paridad (`test/`)

Ejecuta el **Python original** y este port contra los mismos servicios simulados (Gmail, Airtable, Bitrix24, OpenAI,
Telegram, Bitly) y compara peticiones salientes, correos enviados (MIME), etiquetas del buzón, resúmenes y respuestas HTTP.
Escenarios: reglas previas, área general, otros servicios, humano/franquicia con adjuntos, cadenas e hilo roto, etiqueta
nueva, errores y buzón vacío; más la fase web (login, bloqueo por intentos, SSO, monitor, `/pubsub`, `/eval-retroactive`).

```
# Python 3.10+ con las dependencias del original (mismas versiones que el servidor: openai 2.36.0, httpx 0.28.1, ...)
export PY_BIN=/ruta/al/venv/bin/python
node test/run.js process    # escenarios de procesado
node test/run.js web        # fase web
```

Los puertos de prueba son 8991 (simulador), 8992 (Python) y 8993 (Node). No hay forma de probar OpenAI ni Bitrix24 reales
sin escribir en producción: el primer correo real tras el corte es la comprobación definitiva.

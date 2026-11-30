# FastAPI Backend (Powered by uv)

FastAPI backend application for the Mapping project.

## Getting Started

### 1. Requirements
- Python 3.12 (matches the Render deployment)
- [`uv`](https://github.com/astral-sh/uv) package manager

### 2. Running the Development Server
From the `backend` directory:

```bash
uv run uvicorn app.main:app --reload --port 8000
```

Keep a stable, private `JWT_SECRET` in `backend/.env` for local development
or in Render environment variables for deployment. When no development secret
is configured, the backend generates a new one on startup and existing sessions
expire on restart.

### 3. API Documentation
Once the server is running:
- **Interactive Swagger UI**: [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs)
- **ReDoc UI**: [http://127.0.0.1:8000/redoc](http://127.0.0.1:8000/redoc)
- **Health Check**: [http://127.0.0.1:8000/api/v1/health](http://127.0.0.1:8000/api/v1/health)
- **Sample Items**: [http://127.0.0.1:8000/api/v1/items](http://127.0.0.1:8000/api/v1/items)

### 4. Managing Dependencies with `uv`
- **Add a dependency**: `uv add <package-name>`
- **Add dev dependency**: `uv add --dev <package-name>`
- **Remove a dependency**: `uv remove <package-name>`
- **Sync dependencies**: `uv sync`

## Ontology Knowledge Base

Set `GEMINI_API_KEYS` to a comma-separated list of Gemini credentials in
the backend environment. A single `GEMINI_API_KEY` also works. Uploads
extract text from PDFs and write 768-dimensional Gemini Embedding 001
vectors to MongoDB. Requests rotate through the configured keys and skip
throttled keys while another key is available. Re-upload older PDFs to
index them in the current retrieval space.

Create a **Vector Search** index named `ontology_gemini_001` on the
`ontology_chunks` collection in your Atlas database. If you use a different
name, set `ONTOLOGY_VECTOR_INDEX`. Use this index definition and wait until the
index is queryable:

```json
{
  "fields": [
    { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
    { "type": "filter", "path": "tenant_id" },
    { "type": "filter", "path": "ontology_id" },
    { "type": "filter", "path": "embedding_space" },
    { "type": "filter", "path": "document_id" }
  ]
}
```

When the configured server cannot run indexed search, Ask KB ranks the stored MongoDB
vectors directly for selections of up to 1,000 excerpts.

Architect retrieves PDF excerpts from the documents selected for the current request.
PDF scans need OCR before upload. Uploaded text is sent to Gemini to create embeddings.

## Deploy the backend on Render Free

Import the repository as a [Render Blueprint](https://render.com/docs/infrastructure-as-code)
using the root `render.yaml`. For an existing service, select the **Free** plan
and use the same settings in its dashboard. The API, event bus, and migration
workers share one Uvicorn process.

| Render setting | Value |
| --- | --- |
| Root Directory | `backend` |
| Build Command | `pip install -r requirements.txt` |
| Start Command | See `startCommand` in `render.yaml` |
| Health Check Path | `/api/v1/ready` |
| Temporary staging | `/tmp/migration-spool` |

Set `MONGODB_URI` to the Atlas connection URI and allow the Render service's
outbound network addresses in Atlas. Set `FRONTEND_URL` to the deployed HTTPS
frontend origin. The blueprint generates `JWT_SECRET` for a new service.
Keep the existing secret when updating an existing deployment to preserve sessions.
Set `DB_NAME` if the Atlas database differs from `mapping`.

Add `RESEND_API_KEY` and `RESEND_FROM_EMAIL` (a verified sender) in the Render
dashboard if users need signup, verification codes, or password resets.
The blueprint uses Resend over HTTPS because Render Free blocks SMTP.
Set `GROQ_API_KEYS` and `GEMINI_API_KEYS` for AI features.

On the frontend host, set `VITE_API_URL` to the Render backend HTTPS origin
and rebuild the frontend. Browser requests can come from any origin, and protected
routes still require a bearer token. Set `CORS_ALLOW_ALL_ORIGINS=false` and supply
`CORS_ORIGINS` if you want to restrict browser origins.

Use `/api/v1/ready` to check MongoDB connectivity. Render Free spins down
after 15 minutes without inbound traffic, so the next request can take about a minute.
MongoDB keeps application records. Temporary staged rows disappear on spin-down,
restart, or redeploy. If approval encounters missing staging, retry the migration to
stage the rows again. If a destination write may have started, verify the target
before attempting a new load.

Auto-deploy is off so deployments can be scheduled between migrations.
Startup-wide recovery is disabled because the new instance can overlap a running instance.
An abrupt termination can leave an old run marked active. Check the recorded
progress and destination before starting a new attempt.
See [Render Free limits](https://render.com/docs/free).

# Migration platform frontend

The TanStack Start application provides the project workspace, connector setup,
ontology editor, table matching, and migration screens. FastAPI serves the
versioned API.

## Local development

Run the backend on port 8000. From this directory:

```sh
npm ci
npm run dev
```

The frontend runs on port 3000 and defaults to `http://127.0.0.1:8000/api/v1`.
Set `VITE_API_URL` before starting or building to use another API origin.

## Build and deploy on Render

Use a Node Web Service rooted at `frontend`. With the public FastAPI service
origin configured as `VITE_API_URL`, build and start the frontend with:

```sh
npm ci
npm run build
node .output/server/index.mjs
```

Vite includes variables prefixed with `VITE_` in the browser bundle.

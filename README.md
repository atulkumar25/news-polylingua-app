# News AI Agent Frontend (Next.js)

Responsive frontend for your FastAPI backend:

- `POST /news` (returns `job_id`)
- `POST /tts-agent` (returns summary + recordings)
- WebSocket job updates for `/news` jobs
- Real-time upload progress for file uploads (when backend provides multipart endpoint)

## Quick Start

```bash
npm install
npm run dev
```

## Environment

Create `.env.local` (or `.env`) and set:

- `NEXT_PUBLIC_API_BASE_URL`: FastAPI base URL
- `NEXT_PUBLIC_NEWS_FILE_UPLOAD_ENDPOINT`: Optional multipart endpoint for file upload mode
- `NEXT_PUBLIC_TTS_FILE_UPLOAD_ENDPOINT`: Optional multipart endpoint for file upload mode

The `/news` API response returns the websocket `endpoint`, and the frontend now uses that directly.

## Note About File Upload Mode

The shared FastAPI docs only show JSON bodies for `/news` and `/tts-agent`. This UI includes file-upload mode with real upload progress, but it requires a backend multipart endpoint (or equivalent) that returns either:

- `{"job_id": "..."}`
- or a final response JSON for synchronous processing

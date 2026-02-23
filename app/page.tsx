"use client";

import {
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  startTransition,
  useDeferredValue,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type AgentKind,
  type InputMode,
  buildWsUrl,
  getDefaultApiBaseUrl,
  getFileEndpoint,
  getJsonEndpoint,
  joinUrl,
  normalizeWsEvent,
  parseMaybeJson,
  postJson,
  uploadMultipartJson,
} from "../lib/api";

type NewsResponse = { job_id: string; endpoint?: string };
type TtsResponse = { summary: string; saved_recordings: string[] };

type UiEvent = {
  id: number;
  at: string;
  label: string;
  level: "info" | "success" | "error";
  progress: number | null;
  payload: unknown;
};

type AudioPlaybackSource = {
  url: string;
  label: string;
  filename?: string;
};

type PendingAudioChunkStream = {
  filePath: string;
  mimeType: string;
  chunks: Map<number, Uint8Array>;
};

type RequestState = "idle" | "sending" | "queued" | "streaming" | "done" | "error";
type SocketState = "idle" | "connecting" | "open" | "closed" | "error";

type FormState = {
  backendBaseUrl: string;
  agent: AgentKind;
  inputMode: InputMode;
  sourceUrl: string;
  provider: string;
  model: string;
  bullets: number;
  temperature: number;
  speak: boolean;
  voiceId: string;
  audioDir: string;
  ttsModel: string;
  audioFormat: string;
  playAudio: boolean;
};

const DEFAULT_FORM: FormState = {
  backendBaseUrl: getDefaultApiBaseUrl(),
  agent: "news",
  inputMode: "url",
  sourceUrl: "",
  provider: "openai",
  model: "",
  bullets: 5,
  temperature: 0.2,
  speak: true,
  voiceId: "JBFqnCBsd6RMkjVDRZzb",
  audioDir: "audio",
  ttsModel: "eleven_multilingual_v2",
  audioFormat: "mp3_44100_128",
  playAudio: false,
};

export default function Page() {
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);

  const [requestState, setRequestState] = useState<RequestState>("idle");
  const [socketState, setSocketState] = useState<SocketState>("idle");
  const [statusText, setStatusText] = useState("Ready");
  const [errorText, setErrorText] = useState<string | null>(null);

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [jobProgress, setJobProgress] = useState<number | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [resultPayload, setResultPayload] = useState<unknown>(null);
  const [decodedAudioSources, setDecodedAudioSources] = useState<AudioPlaybackSource[]>([]);
  const [events, setEvents] = useState<UiEvent[]>([]);

  const deferredEvents = useDeferredValue(events);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const eventCounterRef = useRef(0);
  const primaryAudioRef = useRef<HTMLAudioElement | null>(null);
  const decodedAudioUrlRef = useRef<string[]>([]);
  const pendingAudioChunksRef = useRef<Map<string, PendingAudioChunkStream>>(new Map());

  useEffect(() => {
    return () => {
      wsRef.current?.close();
      xhrRef.current?.abort();
      abortControllerRef.current?.abort();
      revokeDecodedAudioUrls();
      pendingAudioChunksRef.current.clear();
    };
  }, []);

  const setFormField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const addEvent = (
    label: string,
    level: UiEvent["level"] = "info",
    payload: unknown = null,
    progress: number | null = null,
  ) => {
    const item: UiEvent = {
      id: ++eventCounterRef.current,
      at: new Date().toLocaleTimeString(),
      label,
      level,
      payload,
      progress,
    };

    startTransition(() => {
      setEvents((current) => [item, ...current].slice(0, 80));
    });
  };

  const revokeDecodedAudioUrls = () => {
    for (const url of decodedAudioUrlRef.current) {
      URL.revokeObjectURL(url);
    }
    decodedAudioUrlRef.current = [];
  };

  const resetRuntime = (options?: { keepEvents?: boolean }) => {
    wsRef.current?.close();
    wsRef.current = null;
    xhrRef.current?.abort();
    xhrRef.current = null;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;

    setRequestState("idle");
    setSocketState("idle");
    setStatusText("Ready");
    setErrorText(null);
    setUploadProgress(null);
    setJobProgress(null);
    setJobId(null);
    setResultPayload(null);
    revokeDecodedAudioUrls();
    setDecodedAudioSources([]);
    pendingAudioChunksRef.current.clear();

    if (!options?.keepEvents) {
      setEvents([]);
    }
  };

  const connectJobSocket = (
    backendBaseUrl: string,
    nextJobId: string,
    endpointPath?: string,
  ) => {
    wsRef.current?.close();

    const wsUrl = endpointPath
      ? buildWsUrlFromEndpoint(backendBaseUrl, endpointPath)
      : buildWsUrl(backendBaseUrl, nextJobId);
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    setSocketState("connecting");
    setRequestState("queued");
    setStatusText("Job queued. Connecting to live updates...");
    addEvent(`Connecting WebSocket: ${wsUrl}`, "info");

    ws.onopen = () => {
      setSocketState("open");
      setRequestState("streaming");
      setStatusText("Live updates connected");
      addEvent("WebSocket connected", "success");
    };

    ws.onmessage = (event) => {
      const parsed = typeof event.data === "string" ? parseMaybeJson(event.data) : event.data;
      const normalized = normalizeWsEvent(parsed);

      const wsAudioAssets = extractBase64AudioAssetsFromPayload(
        normalized.payload,
        nextJobId,
        normalized.label,
      );
      if (wsAudioAssets.length > 0) {
        try {
          const nextSources = wsAudioAssets.map((asset) => {
            const decoded = decodeBase64AudioToBlob(asset.base64, asset.mimeType);
            const objectUrl = URL.createObjectURL(decoded.blob);
            decodedAudioUrlRef.current.push(objectUrl);

            return {
              url: objectUrl,
              label: ensureFilenameForMime(asset.filename ?? asset.label, decoded.mimeType),
              filename: ensureFilenameForMime(asset.filename, decoded.mimeType),
            } satisfies AudioPlaybackSource;
          });

          setDecodedAudioSources((current) => mergeAudioSources(current, nextSources));
          addEvent(
            `Decoded ${nextSources.length} audio file${nextSources.length > 1 ? "s" : ""} from WebSocket`,
            "success",
          );
        } catch (decodeError) {
          addEvent(
            decodeError instanceof Error ? decodeError.message : "Failed to decode WebSocket audio",
            "error",
          );
        }
      }

      const completedChunkAudio = consumeChunkedAudioMessage(
        normalized.payload,
        nextJobId,
        pendingAudioChunksRef.current,
      );
      if (completedChunkAudio.length > 0) {
        for (const item of completedChunkAudio) {
          decodedAudioUrlRef.current.push(item.url);
        }
        setDecodedAudioSources((current) => mergeAudioSources(current, completedChunkAudio));
        addEvent(
          `Assembled ${completedChunkAudio.length} audio file${completedChunkAudio.length > 1 ? "s" : ""} from chunks`,
          "success",
        );
      }

      if (normalized.progress !== null) {
        setJobProgress(normalized.progress);
      }

      if (normalized.error) {
        setRequestState("error");
        setStatusText(normalized.label);
        setErrorText(typeof normalized.payload === "string" ? normalized.payload : normalized.label);
        addEvent(normalized.label, "error", normalized.payload, normalized.progress);
        return;
      }

      if (normalized.done) {
        setRequestState("done");
        setStatusText(normalized.label || "Translation complete");
        setJobProgress((current) => current ?? 100);
      } else {
        setStatusText(normalized.label);
      }

      if (
        normalized.payload &&
        typeof normalized.payload === "object" &&
        !Array.isArray(normalized.payload)
      ) {
        const payload = normalized.payload as Record<string, unknown>;
        if ("result" in payload) {
          setResultPayload(payload.result);
        } else if ("summary" in payload || "saved_recordings" in payload) {
          setResultPayload(payload);
        } else if ("data" in payload && normalized.done) {
          setResultPayload(payload.data);
        } else if (normalized.done) {
          setResultPayload(payload);
        }
      } else if (normalized.done) {
        setResultPayload(normalized.payload);
      }

      addEvent(
        normalized.label,
        normalized.done ? "success" : "info",
        normalized.payload,
        normalized.progress,
      );

      if (normalized.done) {
        ws.close();
      }
    };

    ws.onerror = () => {
      setSocketState("error");
      setRequestState((current) => (current === "done" ? current : "error"));
      setStatusText("WebSocket error");
      setErrorText("WebSocket connection failed. Check backend response endpoint/path.");
      addEvent("WebSocket error", "error");
    };

    ws.onclose = () => {
      setSocketState((current) => (current === "error" ? "error" : "closed"));
      addEvent("WebSocket closed", "info");
    };
  };

  const buildJsonPayload = () => {
    return {
      url: form.sourceUrl,
      provider: "deepseek",
      bullets: 2,
      speak: true,
    };
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!form.sourceUrl.trim()) {
      setErrorText("Please enter a news/article URL.");
      return;
    }

    wsRef.current?.close();
    wsRef.current = null;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    xhrRef.current?.abort();
    xhrRef.current = null;

    setErrorText(null);
    setResultPayload(null);
    setJobId(null);
    setJobProgress(null);
    setUploadProgress(null);
    revokeDecodedAudioUrls();
    setDecodedAudioSources([]);
    pendingAudioChunksRef.current.clear();
    setSocketState("idle");
    setRequestState("sending");
    setStatusText("Sending request...");
    addEvent("Starting news request (url)", "info");

    try {
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const response = await postJson<NewsResponse>(
        getJsonEndpoint(form.backendBaseUrl, "news"),
        buildJsonPayload(),
        controller.signal,
      );

      abortControllerRef.current = null;

      if (!response.job_id) {
        throw new Error("Backend did not return job_id.");
      }

      setJobId(response.job_id);
      addEvent(`Job created: ${response.job_id}`, "success", response);
      connectJobSocket(form.backendBaseUrl, response.job_id, response.endpoint);
      return;
    } catch (error) {
      const aborted =
        (error instanceof DOMException && error.name === "AbortError") ||
        (error instanceof Error && /aborted?/i.test(error.message));

      if (aborted) {
        setRequestState("idle");
        setStatusText("Stopped");
        setErrorText(null);
        addEvent("Request aborted", "info");
        return;
      }

      const message = error instanceof Error ? error.message : "Request failed";
      setRequestState("error");
      setSocketState((current) => (current === "open" ? current : "error"));
      setStatusText("Request failed");
      setErrorText(message);
      addEvent(message, "error");
    } finally {
      abortControllerRef.current = null;
      xhrRef.current = null;
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
    xhrRef.current?.abort();
    wsRef.current?.close();
    addEvent("Stopped active request/stream", "info");
    setStatusText("Stopped");
    setRequestState("idle");
    setSocketState("closed");
  };

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    setSelectedFile(file);
    if (file) {
      addEvent(`Selected file: ${file.name}`, "info", {
        name: file.name,
        size: file.size,
        type: file.type,
      });
    }
  };

  const onFileDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDraggingFile(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    setSelectedFile(file);
    if (file) {
      addEvent(`Dropped file: ${file.name}`, "info", {
        name: file.name,
        size: file.size,
        type: file.type,
      });
    }
  };

  const ttsResult =
    resultPayload &&
      typeof resultPayload === "object" &&
      !Array.isArray(resultPayload) &&
      "summary" in resultPayload
      ? (resultPayload as Partial<TtsResponse>)
      : null;

  const summaryText = extractSummaryText(resultPayload) ?? ttsResult?.summary ?? null;
  const payloadAudioSources = extractAudioSources(resultPayload, form.backendBaseUrl);
  const audioSources = mergeAudioSources(decodedAudioSources, payloadAudioSources);
  const canPlayAudio = requestState === "done" && audioSources.length > 0;

  const handlePlayAudio = async () => {
    if (!primaryAudioRef.current) {
      return;
    }

    try {
      if (primaryAudioRef.current.readyState === 0) {
        primaryAudioRef.current.load();
      }
      await primaryAudioRef.current.play();
      setErrorText(null);
      setStatusText("Playing audio");
    } catch (error) {
      primaryAudioRef.current.scrollIntoView({ behavior: "smooth", block: "center" });

      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setErrorText("Browser blocked autoplay. Use the audio controls below to play.");
        return;
      }

      if (error instanceof DOMException && error.name === "NotSupportedError") {
        setErrorText("Audio format is not supported. Check the base64 audio payload/mime type.");
        return;
      }

      setErrorText(error instanceof Error ? `Unable to play audio: ${error.message}` : "Unable to play audio.");
    }
  };

  const canSubmit =
    requestState !== "sending" && Boolean(form.sourceUrl.trim());

  return (
    <main className="page-shell">
      <div className="background-glow bg-1" />
      <div className="background-glow bg-2" />

      <section className="hero panel">
        <div>
          <p className="eyebrow">User App</p>
          <h1>Paste a News URL and Listen</h1>
          <p className="hero-copy">
            This screen is now simplified for end users: paste a news article link, start
            processing, and listen when audio is ready. Live progress still comes from WebSocket
            updates in the background.
          </p>
        </div>
      </section>

      <section className="main-grid">
        <form className="panel form-panel" onSubmit={handleSubmit}>
          <div className="panel-title-row">
            <div>
              <p className="eyebrow">Input</p>
              <h2>News URL</h2>
            </div>
          </div>

          <Field label="Article URL">
            <input
              type="url"
              value={form.sourceUrl}
              onChange={(event) => setFormField("sourceUrl", event.target.value)}
              placeholder="https://example.com/article"
            />
          </Field>

          {/* <p className="field-help">
            Audio generation is enabled by default. The app sends the URL to <code>/news</code> and
            waits for live updates from the backend WebSocket.
          </p> */}

          <div className="button-row">
            <button type="submit" className="primary-button" disabled={!canSubmit}>
              {requestState === "sending" ? "Starting..." : "Process News"}
            </button>
          </div>
        </form>

        <aside className="panel status-panel">
          <div className="panel-title-row">
            <div>
              <p className="eyebrow">Monitoring</p>
              <h2>Live Status</h2>
            </div>
            <span className={`pill pill-${statusTone(requestState)}`}>{statusText}</span>
          </div>

          {errorText && (
            <div className="alert alert-error">
              <strong>Error:</strong> {errorText}
            </div>
          )}

          <div className="progress-stack">
            {canPlayAudio ? (
              <button type="button" className="primary-button play-progress-button" onClick={handlePlayAudio}>
                Play News
              </button>
            ) : (
              <ProgressCard
                title="Processing Progress"
                value={jobProgress}
                emptyLabel="Waiting for Transcription"
                accent="job"
              />
            )}
          </div>
        </aside>
      </section>

      <section className="panel result-panel">
        <div className="panel-title-row">
          <div>
            <p className="eyebrow">Output</p>
            <h2>Listen & Read</h2>
          </div>
          <span className="pill pill-neutral">
            {resultPayload ? "Response available" : "Waiting for result"}
          </span>
        </div>

        <div className="result-stack">
          {summaryText && (
            <div className="tts-summary">
              <h3>Summary</h3>
              <p>{summaryText}</p>
            </div>
          )}

          {requestState === "done" && audioSources.length > 0 && (
            <div className="tts-files">
              <h3>Audio</h3>
              <ul className="audio-list">
                {audioSources.map((source, index) => (
                  <li key={`${source.url}-${index}`} className="audio-item">
                    <audio
                      controls
                      preload="none"
                      src={source.url}
                      ref={index === 0 ? primaryAudioRef : undefined}
                    >
                      Your browser does not support audio playback.
                    </audio>
                    <code>{source.label}</code>
                    {source.filename && (
                      <a className="audio-download" href={source.url} download={source.filename}>
                        Download
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!summaryText && (requestState !== "done" || audioSources.length === 0) && (
            <div className="tts-summary">
              <h3>Waiting for final result</h3>
              <p>
                The backend may send the final payload over WebSocket when processing finishes.
                Progress updates will appear above in real time.
              </p>
            </div>
          )}
        </div>

      </section>
    </main>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label className="field-label">{label}</label>
      {children}
    </div>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

function Metric({
  label,
  value,
  monospace = false,
}: {
  label: string;
  value: string;
  monospace?: boolean;
}) {
  return (
    <div className="metric-card">
      <span>{label}</span>
      <strong className={monospace ? "mono" : undefined}>{value}</strong>
    </div>
  );
}

function DataCell({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="data-cell">
      <span className="data-cell-label">{label}</span>
      <div className="data-cell-value">{children}</div>
    </div>
  );
}

function ProgressCard({
  title,
  value,
  emptyLabel,
  accent,
}: {
  title: string;
  value: number | null;
  emptyLabel: string;
  accent: "upload" | "job";
}) {
  const percent = value === null ? null : Math.max(0, Math.min(100, value));

  return (
    <div className="progress-card">
      <div className="progress-card-head">
        <h3>{title}</h3>
        <span>{percent === null ? "—" : `${percent}%`}</span>
      </div>
      <div className={`progress-bar ${accent}`}>
        <span style={{ width: `${percent ?? 0}%` }} />
      </div>
      <p>{percent === null ? emptyLabel : "Live progress updates"}</p>
    </div>
  );
}

function extractSummaryText(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const candidates = [
    record.summary,
    record.text,
    record.message,
    record.content,
    typeof record.result === "object" && record.result && !Array.isArray(record.result)
      ? (record.result as Record<string, unknown>).summary
      : null,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

function buildWsUrlFromEndpoint(baseUrl: string, endpointPath: string) {
  const preferSecure = shouldUseSecureWebSocket(baseUrl);

  if (/^wss?:\/\//i.test(endpointPath)) {
    const wsUrl = new URL(endpointPath);
    wsUrl.protocol = preferSecure ? "wss:" : "ws:";
    return wsUrl.toString();
  }

  const httpUrl = new URL(endpointPath, baseUrl);
  httpUrl.protocol = preferSecure || httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return httpUrl.toString();
}

function shouldUseSecureWebSocket(baseUrl: string) {
  try {
    if (new URL(baseUrl).protocol === "https:") {
      return true;
    }
  } catch {
    // Ignore malformed base URL; fallback to current page protocol.
  }

  return typeof window !== "undefined" && window.location.protocol === "https:";
}

function extractAudioSources(
  payload: unknown,
  backendBaseUrl: string,
): Array<{ url: string; label: string }> {
  const items: string[] = [];
  collectAudioCandidates(payload, items);

  const unique = Array.from(new Set(items));
  return unique.map((value) => ({
    label: value,
    url: toPlayableUrl(value, backendBaseUrl),
  }));
}

type Base64AudioAsset = {
  base64: string;
  mimeType: string;
  filename: string;
  label: string;
};

function extractBase64AudioAssetsFromPayload(
  payload: unknown,
  jobId: string,
  statusLabel?: string,
): Base64AudioAsset[] {
  const found: Base64AudioAsset[] = [];

  if (
    statusLabel &&
    !/audio|recording|voice|tts/i.test(statusLabel) &&
    !payloadContainsAudioBase64Fields(payload)
  ) {
    return found;
  }

  walkForBase64Audio(payload, found, {
    jobId,
    fallbackMimeType: "audio/mpeg",
  });

  return dedupeBase64AudioAssets(found);
}

function payloadContainsAudioBase64Fields(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  if (Array.isArray(payload)) {
    return payload.some(payloadContainsAudioBase64Fields);
  }

  return Object.keys(payload as Record<string, unknown>).some((key) =>
    /audio.*(base64|b64)|(?:base64|b64).*audio/i.test(key),
  );
}

function walkForBase64Audio(
  payload: unknown,
  out: Base64AudioAsset[],
  ctx: { jobId: string; fallbackMimeType: string; parent?: Record<string, unknown> },
) {
  if (payload == null) {
    return;
  }

  if (Array.isArray(payload)) {
    for (const item of payload) {
      walkForBase64Audio(item, out, ctx);
    }
    return;
  }

  if (typeof payload !== "object") {
    return;
  }

  const record = payload as Record<string, unknown>;

  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string" && isAudioBase64Key(key) && looksLikeBase64(value)) {
      const mimeType = resolveAudioMimeType(record, ctx.fallbackMimeType);
      const filename = resolveAudioFilename(record, key, mimeType, ctx.jobId, out.length);
      out.push({
        base64: value.replace(/\s+/g, ""),
        mimeType,
        filename,
        label: filename,
      });
      continue;
    }

    if (typeof value === "string" && /^data:audio\/[^;]+;base64,/i.test(value)) {
      const mimeType = value.match(/^data:([^;]+);base64,/i)?.[1] ?? ctx.fallbackMimeType;
      const base64 = value.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
      const filename = resolveAudioFilename(record, key, mimeType, ctx.jobId, out.length);
      out.push({
        base64,
        mimeType,
        filename,
        label: filename,
      });
      continue;
    }

    if (typeof value === "object" && value !== null) {
      walkForBase64Audio(value, out, { ...ctx, parent: record });
    }
  }
}

function decodeBase64AudioToBlob(base64: string, mimeType: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  const detectedMimeType = detectAudioMimeTypeFromBytes(bytes, mimeType);
  return {
    blob: new Blob([bytes], { type: detectedMimeType }),
    mimeType: detectedMimeType,
  };
}

function decodeBase64ToBytes(base64: string) {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function consumeChunkedAudioMessage(
  payload: unknown,
  fallbackJobId: string,
  store: Map<string, PendingAudioChunkStream>,
): AudioPlaybackSource[] {
  if (!isRecord(payload)) {
    return [];
  }

  if (payload.type !== "audio") {
    return [];
  }

  if (typeof payload.data !== "string" || !looksLikeBase64(payload.data)) {
    return [];
  }

  const filePath =
    (typeof payload.file_path === "string" && payload.file_path.trim()) ||
    `${fallbackJobId}-audio-${typeof payload.sentence_index === "number" ? payload.sentence_index : "1"}.mp3`;

  const mimeType =
    typeof payload.mime_type === "string" && payload.mime_type.trim()
      ? payload.mime_type
      : "audio/mpeg";

  const chunkIndex =
    typeof payload.chunk_index === "number" && Number.isFinite(payload.chunk_index)
      ? payload.chunk_index
      : 0;

  const streamKey = `${typeof payload.job_id === "string" ? payload.job_id : fallbackJobId}:${filePath}`;
  const existing = store.get(streamKey);
  const stream: PendingAudioChunkStream =
    existing ?? {
      filePath,
      mimeType,
      chunks: new Map<number, Uint8Array>(),
    };

  if (!existing) {
    store.set(streamKey, stream);
  }

  stream.mimeType = mimeType;
  stream.filePath = filePath;
  if (!stream.chunks.has(chunkIndex)) {
    stream.chunks.set(chunkIndex, decodeBase64ToBytes(payload.data));
  }

  const isFinal = payload.final === true;
  if (!isFinal) {
    return [];
  }

  const orderedChunks = Array.from(stream.chunks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, bytes]) => bytes);

  if (orderedChunks.length === 0) {
    store.delete(streamKey);
    return [];
  }

  const mergedBytes = concatUint8Arrays(orderedChunks);
  const detectedMimeType = detectAudioMimeTypeFromBytes(mergedBytes, stream.mimeType);
  const filename = ensureFilenameForMime(basename(stream.filePath), detectedMimeType);
  const blob = new Blob([mergedBytes], { type: detectedMimeType });
  const objectUrl = URL.createObjectURL(blob);

  store.delete(streamKey);

  return [
    {
      url: objectUrl,
      label: filename,
      filename,
    },
  ];
}

function concatUint8Arrays(chunks: Uint8Array[]) {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  return merged;
}

function mergeAudioSources(
  existing: AudioPlaybackSource[],
  incoming: AudioPlaybackSource[],
): AudioPlaybackSource[] {
  if (incoming.length === 0) {
    return existing;
  }

  const seen = new Set(existing.map((item) => `${item.filename ?? item.url}|${item.label}`));
  const merged = [...existing];

  for (const item of incoming) {
    const key = `${item.filename ?? item.url}|${item.label}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }

  return merged;
}

function dedupeBase64AudioAssets(items: Base64AudioAsset[]) {
  const seen = new Set<string>();
  const output: Base64AudioAsset[] = [];

  for (const item of items) {
    const key = `${item.filename}|${item.base64.slice(0, 32)}|${item.base64.length}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(item);
  }

  return output;
}

function isAudioBase64Key(key: string) {
  return /audio.*(base64|b64)|(?:base64|b64).*audio/i.test(key);
}

function looksLikeBase64(value: string) {
  const cleaned = value.replace(/\s+/g, "");
  if (cleaned.length < 64) {
    return false;
  }
  return /^[A-Za-z0-9+/=]+$/.test(cleaned);
}

function resolveAudioMimeType(record: Record<string, unknown>, fallback: string) {
  const directCandidates = [
    record.audio_mime_type,
    record.audio_mime,
    record.mime_type,
    record.content_type,
    record.mimetype,
    record.mime,
  ];

  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && /^audio\//i.test(candidate)) {
      return candidate;
    }
  }

  const formatCandidates = [record.audio_format, record.format, record.ext, record.extension];
  for (const candidate of formatCandidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const normalized = candidate.toLowerCase();
    if (normalized.includes("mp3")) {
      return "audio/mpeg";
    }
    if (normalized.includes("wav")) {
      return "audio/wav";
    }
    if (normalized.includes("ogg")) {
      return "audio/ogg";
    }
    if (normalized.includes("m4a") || normalized.includes("mp4")) {
      return "audio/mp4";
    }
    if (normalized.includes("aac")) {
      return "audio/aac";
    }
  }

  return fallback;
}

function resolveAudioFilename(
  record: Record<string, unknown>,
  key: string,
  mimeType: string,
  jobId: string,
  index: number,
) {
  const nameCandidates = [record.filename, record.file_name, record.audio_filename, record.audio_name];
  for (const candidate of nameCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  const ext = extensionFromMimeType(mimeType);
  return `${jobId}-${sanitizeNameFragment(key)}-${index + 1}.${ext}`;
}

function extensionFromMimeType(mimeType: string) {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes("mpeg")) {
    return "mp3";
  }
  if (normalized.includes("wav")) {
    return "wav";
  }
  if (normalized.includes("ogg")) {
    return "ogg";
  }
  if (normalized.includes("mp4")) {
    return "m4a";
  }
  if (normalized.includes("aac")) {
    return "aac";
  }
  return "bin";
}

function ensureFilenameForMime(filename: string, mimeType: string) {
  const desiredExt = extensionFromMimeType(mimeType);
  const trimmed = filename.trim();
  if (!trimmed) {
    return `audio.${desiredExt}`;
  }

  if (!/\.[A-Za-z0-9]+$/.test(trimmed)) {
    return `${trimmed}.${desiredExt}`;
  }

  return trimmed.replace(/\.[A-Za-z0-9]+$/, `.${desiredExt}`);
}

function detectAudioMimeTypeFromBytes(bytes: Uint8Array, fallback: string) {
  if (bytes.length >= 12) {
    const header = bytesToAscii(bytes.subarray(0, 16));
    if (header.startsWith("RIFF") && header.includes("WAVE")) {
      return "audio/wav";
    }
    if (header.startsWith("OggS")) {
      return "audio/ogg";
    }
    if (header.includes("ftyp")) {
      return "audio/mp4";
    }
    if (header.startsWith("ID3")) {
      return "audio/mpeg";
    }
  }

  if (bytes.length >= 2) {
    const b0 = bytes[0];
    const b1 = bytes[1];

    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
      if ((b1 & 0xf6) === 0xf0) {
        return "audio/aac";
      }
      return "audio/mpeg";
    }
  }

  return fallback;
}

function bytesToAscii(bytes: Uint8Array) {
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    const code = bytes[index];
    output += code >= 32 && code <= 126 ? String.fromCharCode(code) : ".";
  }
  return output;
}

function basename(path: string) {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

function sanitizeNameFragment(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "audio";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectAudioCandidates(payload: unknown, out: string[]) {
  if (payload == null) {
    return;
  }

  if (typeof payload === "string") {
    if (looksLikeAudioPath(payload)) {
      out.push(payload);
    }
    return;
  }

  if (Array.isArray(payload)) {
    for (const item of payload) {
      collectAudioCandidates(item, out);
    }
    return;
  }

  if (typeof payload !== "object") {
    return;
  }

  const record = payload as Record<string, unknown>;
  const preferredKeys = [
    "audio_url",
    "audio_path",
    "audio_file",
    "audio",
    "recording",
    "recordings",
    "saved_recordings",
    "files",
  ];

  for (const key of preferredKeys) {
    if (key in record) {
      collectAudioCandidates(record[key], out);
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (preferredKeys.includes(key)) {
      continue;
    }
    if (/audio|recording|file/i.test(key)) {
      collectAudioCandidates(value, out);
    }
  }
}

function looksLikeAudioPath(value: string) {
  return /(\.mp3|\.wav|\.m4a|\.ogg|\.aac)(\?|$)/i.test(value) || /^https?:\/\//i.test(value);
}

function toPlayableUrl(value: string, backendBaseUrl: string) {
  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  if (value.startsWith("/")) {
    return joinUrl(backendBaseUrl, value);
  }

  if (/^[a-zA-Z]:\\/.test(value)) {
    return value;
  }

  return joinUrl(backendBaseUrl, value);
}

function formatBytes(value: number) {
  if (value < 1024) {
    return `${value} B`;
  }
  const kb = value / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  return `${(kb / 1024).toFixed(1)} MB`;
}

function statusTone(state: RequestState) {
  switch (state) {
    case "done":
      return "success";
    case "error":
      return "error";
    case "sending":
    case "streaming":
    case "queued":
      return "warn";
    default:
      return "neutral";
  }
}

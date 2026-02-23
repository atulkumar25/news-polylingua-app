export type AgentKind = "news" | "tts";
export type InputMode = "url" | "file";

export type BackendMessage = Record<string, unknown> | string | number | boolean | null;

export type NormalizedWsEvent = {
  label: string;
  progress: number | null;
  done: boolean;
  error: boolean;
  payload: BackendMessage;
};

const DEFAULT_API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000";

export function getDefaultApiBaseUrl() {
  return DEFAULT_API_BASE;
}

export function joinUrl(baseUrl: string, path: string) {
  return new URL(path, ensureTrailingSlash(baseUrl)).toString();
}

export function getJsonEndpoint(baseUrl: string, agent: AgentKind) {
  return joinUrl(baseUrl, agent === "news" ? "/news" : "/tts-agent");
}

export function getFileEndpoint(baseUrl: string, agent: AgentKind) {
  const envEndpoint =
    agent === "news"
      ? process.env.NEXT_PUBLIC_NEWS_FILE_UPLOAD_ENDPOINT
      : process.env.NEXT_PUBLIC_TTS_FILE_UPLOAD_ENDPOINT;

  if (envEndpoint) {
    return envEndpoint;
  }

  return joinUrl(baseUrl, agent === "news" ? "/news-upload" : "/tts-agent-upload");
}

export function buildWsUrl(baseUrl: string, jobId: string) {
  const wsBase = toWebSocketBase(baseUrl);
  return `${wsBase}/ws/news/${encodeURIComponent(jobId)}`;
}

export async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });

  const rawText = await response.text();
  const parsed = parseMaybeJson(rawText);

  if (!response.ok) {
    throw new Error(
      formatHttpError(response.status, parsed ?? (rawText || "Request failed")),
    );
  }

  return parsed as T;
}

export function uploadMultipartJson<T>(options: {
  url: string;
  formData: FormData;
  onProgress?: (percent: number) => void;
  onRequestCreated?: (xhr: XMLHttpRequest) => void;
}) {
  const { url, formData, onProgress, onRequestCreated } = options;

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    onRequestCreated?.(xhr);
    xhr.open("POST", url);
    xhr.setRequestHeader("Accept", "application/json");

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) {
        return;
      }
      const percent = Math.round((event.loaded / event.total) * 100);
      onProgress?.(clamp(percent));
    };

    xhr.onerror = () => reject(new Error("Network error while uploading file"));
    xhr.onabort = () => reject(new Error("Upload aborted"));

    xhr.onload = () => {
      const rawText = xhr.responseText ?? "";
      const parsed = parseMaybeJson(rawText);

      if (xhr.status < 200 || xhr.status >= 300) {
        reject(
          new Error(formatHttpError(xhr.status, parsed ?? (rawText || "Upload failed"))),
        );
        return;
      }

      resolve(parsed as T);
    };

    xhr.send(formData);
  });
}

export function parseMaybeJson(value: string): unknown {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function normalizeWsEvent(input: unknown): NormalizedWsEvent {
  const payload = isRecord(input) ? input : (input as BackendMessage);
  const label = resolveLabel(input);
  const progress = resolveProgress(input);
  const done = resolveDone(input, label);
  const error = resolveError(input, label);

  return { label, progress, done, error, payload };
}

function ensureTrailingSlash(value: string) {
  return value.endsWith("/") ? value : `${value}/`;
}

function toWebSocketBase(apiBaseUrl: string) {
  const url = new URL(apiBaseUrl);
  const preferSecure =
    url.protocol === "https:" ||
    (typeof window !== "undefined" && window.location.protocol === "https:");
  url.protocol = preferSecure ? "wss:" : "ws:";
  return url.toString().replace(/\/$/, "");
}

function clamp(value: number) {
  return Math.max(0, Math.min(100, value));
}

function formatHttpError(status: number, payload: unknown) {
  const details =
    typeof payload === "string"
      ? payload
      : isRecord(payload) && Array.isArray(payload.detail)
        ? payload.detail
            .map((item) => {
              if (!isRecord(item)) {
                return String(item);
              }
              return item.msg ? String(item.msg) : JSON.stringify(item);
            })
            .join(", ")
        : JSON.stringify(payload);

  return `HTTP ${status}: ${details}`;
}

function resolveLabel(input: unknown) {
  if (!isRecord(input)) {
    return String(input ?? "Event");
  }

  const candidates = [
    input.message,
    input.status,
    input.event,
    input.type,
    input.stage,
    input.step,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return "WebSocket update";
}

function resolveProgress(input: unknown) {
  if (!isRecord(input)) {
    return null;
  }

  const candidates = [
    input.progress,
    input.percent,
    input.percentage,
    input.pct,
    isRecord(input.data) ? input.data.progress : null,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return clamp(candidate);
    }
    if (typeof candidate === "string") {
      const numeric = Number(candidate);
      if (Number.isFinite(numeric)) {
        return clamp(numeric);
      }
    }
  }

  return null;
}

function resolveDone(input: unknown, label: string) {
  if (isRecord(input)) {
    const explicitDone = input.done ?? input.completed ?? input.success;
    if (typeof explicitDone === "boolean") {
      return explicitDone;
    }
  }

  return /(done|complete|completed|finished|success)/i.test(label);
}

function resolveError(input: unknown, label: string) {
  if (isRecord(input)) {
    const explicitError = input.error ?? input.failed;
    if (typeof explicitError === "boolean") {
      return explicitError;
    }
    if (typeof explicitError === "string" && explicitError.trim()) {
      return true;
    }
    if (typeof input.status === "string" && /error|failed/i.test(input.status)) {
      return true;
    }
  }

  return /error|failed/i.test(label);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

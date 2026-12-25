/**
 * Backend API client & local preference persistence for PSR-SX920 Style Studio.
 *
 * Defaults to same-origin (`""`) so FastAPI-hosted deployments connect seamlessly,
 * while static hosts (GitHub Pages) gracefully fall back to `backendConnected = false`
 * with full browser-side playback, MIDI I/O, and SFF2 import/export.
 */

export type OutputMode = "browser" | "midi" | "both";

export interface HealthResponse {
  status: string;
  version: string;
  yamaha_voices: number;
  yamaha_drum_kits: number;
  ffmpeg_available: boolean;
  demucs_available: boolean;
  basic_pitch_onnx_available: boolean;
  samples_count: number;
}

export interface SampleItem {
  filename: string;
  name: string;
  size_bytes: number;
  url: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  source_type?: string;
  source_filename?: string;
  current_phase?: number;
  approved_phases?: Record<string, boolean>;
  bpm?: number | null;
  time_sig_num?: number | null;
  time_sig_denom?: number | null;
  genre?: string | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface HealthCheckResult {
  connected: boolean;
  health: HealthResponse | null;
  error: string | null;
}

const STORAGE_KEYS = {
  apiBaseUrl: "psr_sx920_api_base_url",
  geminiApiKey: "psr_sx920_gemini_api_key",
  outputMode: "psr_sx920_output_mode",
} as const;

function safeGetStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    if (value) {
      window.localStorage.setItem(key, value);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/** Normalize base URL (trim whitespace & trailing slashes; empty string = same-origin). */
export function normalizeApiBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "");
}

export function getApiBaseUrl(): string {
  return normalizeApiBaseUrl(safeGetStorage(STORAGE_KEYS.apiBaseUrl));
}

export function setApiBaseUrl(url: string): string {
  const normalized = normalizeApiBaseUrl(url);
  safeSetStorage(STORAGE_KEYS.apiBaseUrl, normalized);
  return normalized;
}

export function getGeminiApiKey(): string {
  return safeGetStorage(STORAGE_KEYS.geminiApiKey).trim();
}

export function setGeminiApiKey(key: string): string {
  const trimmed = key.trim();
  safeSetStorage(STORAGE_KEYS.geminiApiKey, trimmed);
  return trimmed;
}

export function getSavedOutputMode(): OutputMode {
  const raw = safeGetStorage(STORAGE_KEYS.outputMode);
  if (raw === "midi" || raw === "both" || raw === "browser") return raw;
  return "browser";
}

export function setSavedOutputMode(mode: OutputMode): void {
  safeSetStorage(STORAGE_KEYS.outputMode, mode);
}

export function buildApiUrl(path: string, baseUrl?: string): string {
  const base = normalizeApiBaseUrl(baseUrl ?? getApiBaseUrl());
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${normalizedPath}`;
}

export function buildWsUrl(path: string, baseUrl?: string): string {
  const base = normalizeApiBaseUrl(baseUrl ?? getApiBaseUrl());
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;

  if (base) {
    try {
      const parsed = new URL(base);
      const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
      const prefix = parsed.pathname.replace(/\/+$/, "");
      return `${wsProto}//${parsed.host}${prefix}${normalizedPath}`;
    } catch {
      // Fall through to current window origin.
    }
  }

  if (typeof window !== "undefined") {
    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProto}//${window.location.host}${normalizedPath}`;
  }
  return `ws://127.0.0.1:8000${normalizedPath}`;
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  baseUrl?: string,
  timeoutMs = 15000
): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  const signal = init.signal;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const res = await fetch(buildApiUrl(path, baseUrl), {
      ...init,
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { detail?: string; error?: string };
        if (body.detail) detail = body.detail;
        else if (body.error) detail = body.error;
      } catch {
        // Leave HTTP status fallback.
      }
      throw new Error(detail);
    }
    return (await res.json()) as T;
  } finally {
    window.clearTimeout(timeout);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Probe `GET ${base}/api/health`. Rejects non-JSON HTML responses (e.g. GitHub Pages 404/SPA fallback)
 * so static deployments cleanly report `connected: false`.
 */
export async function checkHealth(baseUrl?: string): Promise<HealthCheckResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 3500);
  try {
    const url = buildApiUrl("/api/health", baseUrl);
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        connected: false,
        health: null,
        error: `Backend responded HTTP ${res.status}`,
      };
    }
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      return {
        connected: false,
        health: null,
        error: "Static hosting detected (no JSON API).",
      };
    }
    const data = (await res.json()) as HealthResponse;
    if (data?.status !== "ok") {
      return {
        connected: false,
        health: null,
        error: "Unexpected health payload.",
      };
    }
    return { connected: true, health: data, error: null };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === "AbortError"
          ? "Connection timed out."
          : err.message
        : String(err);
    return { connected: false, health: null, error: msg };
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function listSamples(baseUrl?: string): Promise<SampleItem[]> {
  const res = await apiFetch<{ items: SampleItem[] }>("/api/samples", {}, baseUrl);
  return res.items ?? [];
}

export async function listProjects(baseUrl?: string): Promise<ProjectSummary[]> {
  const res = await apiFetch<{ items: ProjectSummary[] }>("/api/projects", {}, baseUrl);
  return res.items ?? [];
}

export async function getProject(
  projectId: string,
  baseUrl?: string
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    {},
    baseUrl
  );
}

export async function deleteProject(
  projectId: string,
  baseUrl?: string
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch<{ deleted: boolean; id: string }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE" },
    baseUrl
  );
}

export async function createProjectFromDemo(
  demo: "worship_4_4" | "indian_6_8",
  name?: string,
  baseUrl?: string
): Promise<ProjectSummary> {
  return apiFetch<ProjectSummary>(
    "/api/projects",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ demo, ...(name ? { name } : {}) }),
    },
    baseUrl
  );
}

export function getProjectExportUrl(
  projectId: string,
  format: "sty" | "mid" | "sxproj.json",
  baseUrl?: string
): string {
  return buildApiUrl(
    `/api/projects/${encodeURIComponent(projectId)}/export.${format}`,
    baseUrl
  );
}

export function triggerFileDownload(
  data: Uint8Array | string,
  filename: string,
  mimeType = "application/octet-stream"
): void {
  const blobPart: BlobPart =
    typeof data === "string"
      ? data
      : data.slice().buffer;
  const blob = new Blob([blobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

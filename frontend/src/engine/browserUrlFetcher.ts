/**
 * 100% Free browser-side audio URL fetcher (ZERO paid APIs!).
 *
 * - Supports direct audio links (`.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.aac`, `.webm`,
 *   Dropbox `?raw=1`, Archive.org, GitHub raw, Wikimedia, or `Content-Type: audio/*`).
 * - Supports YouTube URLs via user-provided `customPipedUrl` + free CORS-enabled public
 *   Piped & Invidious mirrors, with clear 8s timeouts and actionable free fallback guidance.
 */

export interface FetchAudioFromUrlOptions {
  customPipedUrl?: string;
  timeoutMs?: number;
  onProgress?: (stage: string, pct: number, msg: string) => void;
}

export interface FetchAudioFromUrlResult {
  arrayBuffer: ArrayBuffer;
  filename: string;
  title: string;
  sourceType: "url";
}

const DEFAULT_TIMEOUT_MS = 8000;

const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|flac|aac|webm|opus)(?:[?#]|$)/i;

const FREE_PIPED_MIRRORS = [
  "https://api.piped.private.coffee",
  "https://pipedapi.kavin.rocks",
] as const;

const FREE_INVIDIOUS_MIRRORS = [
  "https://inv.nadeko.net",
  "https://invidious.nerdvpn.de",
] as const;

const YOUTUBE_FREE_ERROR =
  "Browser CORS or YouTube bot checks blocked all free public mirrors. You have 2 zero-cost options: " +
  "(1) tap Audio File above with any saved MP3/M4A (runs 100% on your phone!), or " +
  "(2) connect the free 1-click Google Colab GPU backend (or local Python backend) in Settings.";

function emit(
  cb: FetchAudioFromUrlOptions["onProgress"],
  stage: string,
  pct: number,
  msg: string
): void {
  if (!cb) return;
  try {
    cb(stage, Math.max(0, Math.min(100, Math.round(pct))), msg);
  } catch {
    // Ignore callback errors.
  }
}

function normalizeMirrorBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function sanitizeFilename(name: string, fallbackExt = ".m4a"): string {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  const base = cleaned || "song_audio";
  return AUDIO_EXT_RE.test(base) ? base : `${base}${fallbackExt}`;
}

function extFromMime(mime?: string | null): string {
  const m = (mime ?? "").toLowerCase();
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("wav")) return ".wav";
  if (m.includes("flac")) return ".flac";
  if (m.includes("ogg") || m.includes("opus")) return ".ogg";
  if (m.includes("webm")) return ".webm";
  if (m.includes("aac")) return ".aac";
  return ".m4a";
}

function titleFromUrl(parsed: URL): string {
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? "audio";
  try {
    return decodeURIComponent(last).replace(/\.[a-z0-9]{2,5}$/i, "") || "audio";
  } catch {
    return last.replace(/\.[a-z0-9]{2,5}$/i, "") || "audio";
  }
}

function filenameFromUrl(parsed: URL, mime?: string | null): string {
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    decoded = last;
  }
  if (decoded && AUDIO_EXT_RE.test(decoded)) {
    return sanitizeFilename(decoded, "");
  }
  return sanitizeFilename(titleFromUrl(parsed), extFromMime(mime));
}

function rewriteDirectShareUrl(parsed: URL): string {
  const host = parsed.hostname.toLowerCase();
  // Convert Dropbox share links (?dl=0 -> ?raw=1).
  if (host.endsWith("dropbox.com")) {
    const copy = new URL(parsed.href);
    copy.searchParams.delete("dl");
    copy.searchParams.set("raw", "1");
    return copy.href;
  }
  return parsed.href;
}

/** Extract the 11-character YouTube video ID from standard, short, music, shorts, embed, or live URLs. */
export function extractYouTubeVideoId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const idPattern = /^[A-Za-z0-9_-]{11}$/;

  if (host === "youtu.be") {
    const seg = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
    return idPattern.test(seg) ? seg : null;
  }

  if (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com"
  ) {
    const vParam = parsed.searchParams.get("v");
    if (vParam && idPattern.test(vParam)) return vParam;

    const parts = parsed.pathname.split("/").filter(Boolean);
    if (
      parts.length >= 2 &&
      (parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live" || parts[0] === "v") &&
      idPattern.test(parts[1])
    ) {
      return parts[1];
    }
  }

  return null;
}

/** Return true when `url` is a recognized YouTube / YouTube Music link. */
export function isYouTubeUrl(url: string): boolean {
  return extractYouTubeVideoId(url) !== null;
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseBytesWithProgress(
  res: Response,
  onProgress: FetchAudioFromUrlOptions["onProgress"],
  startPct: number,
  spanPct: number,
  label: string
): Promise<ArrayBuffer> {
  const contentLen = Number.parseInt(res.headers?.get?.("content-length") ?? "0", 10);
  if (!res.body || typeof res.body.getReader !== "function" || !Number.isFinite(contentLen) || contentLen <= 0) {
    const buf = await res.arrayBuffer();
    emit(onProgress, "download", startPct + spanPct, label);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      const ratio = Math.min(1, loaded / contentLen);
      emit(
        onProgress,
        "download",
        startPct + spanPct * ratio,
        `${label} (${Math.round(ratio * 100)}%)`
      );
    }
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  return merged.buffer;
}

interface ResolvedStream {
  streamUrl: string;
  title: string;
  mimeType: string;
}

async function resolveFromPiped(
  mirrorBase: string,
  videoId: string,
  timeoutMs: number
): Promise<ResolvedStream> {
  const res = await fetchWithTimeout(`${mirrorBase}/streams/${encodeURIComponent(videoId)}`, timeoutMs);
  if (!res.ok) throw new Error(`Piped HTTP ${res.status}`);
  const json = (await res.json()) as {
    title?: string;
    audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
  };
  const streams = (json.audioStreams ?? []).filter((s) => typeof s.url === "string" && s.url.startsWith("http"));
  if (streams.length === 0) throw new Error("No audioStreams available");
  // Prefer mp4/m4a around 96–160 kbps for best mobile decode compatibility.
  streams.sort((a, b) => {
    const aM4a = (a.mimeType ?? "").includes("mp4") ? 1 : 0;
    const bM4a = (b.mimeType ?? "").includes("mp4") ? 1 : 0;
    if (aM4a !== bM4a) return bM4a - aM4a;
    return Math.abs((a.bitrate ?? 128000) - 128000) - Math.abs((b.bitrate ?? 128000) - 128000);
  });
  const picked = streams[0];
  return {
    streamUrl: picked.url as string,
    title: (json.title ?? `youtube_${videoId}`).trim(),
    mimeType: picked.mimeType ?? "audio/mp4",
  };
}

async function resolveFromInvidious(
  mirrorBase: string,
  videoId: string,
  timeoutMs: number
): Promise<ResolvedStream> {
  const res = await fetchWithTimeout(`${mirrorBase}/api/v1/videos/${encodeURIComponent(videoId)}`, timeoutMs);
  if (!res.ok) throw new Error(`Invidious HTTP ${res.status}`);
  const json = (await res.json()) as {
    title?: string;
    adaptiveFormats?: Array<{ url?: string; type?: string; bitrate?: string | number }>;
  };
  const formats = (json.adaptiveFormats ?? []).filter(
    (f) => typeof f.url === "string" && f.url.startsWith("http") && (f.type ?? "").startsWith("audio/")
  );
  if (formats.length === 0) throw new Error("No audio adaptiveFormats available");
  formats.sort((a, b) => {
    const aM4a = (a.type ?? "").includes("mp4") ? 1 : 0;
    const bM4a = (b.type ?? "").includes("mp4") ? 1 : 0;
    if (aM4a !== bM4a) return bM4a - aM4a;
    const aBr = Number(a.bitrate ?? 128000);
    const bBr = Number(b.bitrate ?? 128000);
    return Math.abs(aBr - 128000) - Math.abs(bBr - 128000);
  });
  const picked = formats[0];
  return {
    streamUrl: picked.url as string,
    title: (json.title ?? `youtube_${videoId}`).trim(),
    mimeType: (picked.type ?? "audio/mp4").split(";")[0],
  };
}

function isKnownAudioHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h.endsWith("dropbox.com") ||
    h.endsWith("dropboxusercontent.com") ||
    h.endsWith("archive.org") ||
    h === "raw.githubusercontent.com" ||
    h.endsWith("wikimedia.org")
  );
}

/**
 * Fetch real audio bytes directly in the browser from a direct audio URL or YouTube URL
 * using 100% free public CORS-enabled endpoints (zero paid APIs).
 */
export async function fetchAudioFromUrlInBrowser(
  url: string,
  opts: FetchAudioFromUrlOptions = {}
): Promise<FetchAudioFromUrlResult> {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error("Please paste a valid audio or YouTube URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL format. Include https:// at the start.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// links are allowed.`);
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const videoId = extractYouTubeVideoId(trimmed);

  // Path 1: YouTube URL -> try custom Piped mirror + free public Piped/Invidious mirrors.
  if (videoId) {
    const mirrors: Array<{ kind: "piped" | "invidious"; base: string }> = [];
    if (opts.customPipedUrl && opts.customPipedUrl.trim()) {
      mirrors.push({
        kind: "piped",
        base: normalizeMirrorBase(opts.customPipedUrl),
      });
    }
    for (const base of FREE_PIPED_MIRRORS) mirrors.push({ kind: "piped", base });
    for (const base of FREE_INVIDIOUS_MIRRORS) mirrors.push({ kind: "invidious", base });

    emit(opts.onProgress, "resolve", 10, `Looking up YouTube audio stream (${videoId}) via free mirrors...`);

    for (let i = 0; i < mirrors.length; i++) {
      const mirror = mirrors[i];
      try {
        emit(
          opts.onProgress,
          "resolve",
          12 + (i / mirrors.length) * 28,
          `Trying ${mirror.kind} mirror (${new URL(mirror.base).hostname})...`
        );
        const resolved =
          mirror.kind === "piped"
            ? await resolveFromPiped(mirror.base, videoId, timeoutMs)
            : await resolveFromInvidious(mirror.base, videoId, timeoutMs);

        emit(opts.onProgress, "download", 45, `Downloading audio: ${resolved.title}...`);
        const dlRes = await fetchWithTimeout(resolved.streamUrl, Math.max(timeoutMs, 20000));
        if (!dlRes.ok) throw new Error(`Stream HTTP ${dlRes.status}`);
        const arrayBuffer = await readResponseBytesWithProgress(
          dlRes,
          opts.onProgress,
          45,
          52,
          `Downloaded ${resolved.title}`
        );
        if (arrayBuffer.byteLength < 1024) {
          throw new Error("Audio stream returned too few bytes.");
        }
        const mime = dlRes.headers?.get?.("content-type") || resolved.mimeType;
        emit(opts.onProgress, "done", 100, `Loaded "${resolved.title}".`);
        return {
          arrayBuffer,
          filename: sanitizeFilename(resolved.title, extFromMime(mime)),
          title: resolved.title,
          sourceType: "url",
        };
      } catch {
        // Silently advance to next free public mirror.
      }
    }

    throw new Error(YOUTUBE_FREE_ERROR);
  }

  // Path 2: Direct audio link (MP3, WAV, M4A, OGG, FLAC, AAC, WebM, Archive.org, Dropbox, GitHub raw, Wikimedia).
  const fetchUrl = rewriteDirectShareUrl(parsed);
  emit(opts.onProgress, "download", 15, `Fetching audio from ${parsed.hostname}...`);

  let res: Response;
  try {
    res = await fetchWithTimeout(fetchUrl, Math.max(timeoutMs, 20000));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not fetch audio from ${parsed.hostname} (${reason}). ` +
        "The host may block browser CORS requests. Download the MP3/M4A and tap Audio File above, " +
        "or connect the free Google Colab backend in Settings."
    );
  }

  if (!res.ok) {
    throw new Error(`Audio link returned HTTP ${res.status} (${res.statusText || "error"}).`);
  }

  const contentType = (res.headers?.get?.("content-type") ?? "").toLowerCase();
  const hasAudioExt = AUDIO_EXT_RE.test(fetchUrl);
  const looksLikeAudio =
    contentType.startsWith("audio/") ||
    contentType.includes("octet-stream") ||
    contentType.includes("video/webm") ||
    contentType.includes("video/mp4");

  if (contentType.includes("text/html")) {
    throw new Error(
      "That link returned a web page instead of an audio file. Paste a direct MP3/WAV/M4A URL, " +
        "download the file and tap Audio File, or connect the free Google Colab backend in Settings."
    );
  }

  if (!hasAudioExt && !looksLikeAudio && !isKnownAudioHost(parsed.hostname)) {
    throw new Error(
      `URL did not return an audio file (Content-Type: ${contentType || "unknown"}). ` +
        "Try a direct .mp3/.wav/.m4a/.ogg/.flac link or tap Audio File above."
    );
  }

  const title = titleFromUrl(parsed);
  const arrayBuffer = await readResponseBytesWithProgress(
    res,
    opts.onProgress,
    20,
    75,
    `Downloaded ${title}`
  );
  if (arrayBuffer.byteLength < 64) {
    throw new Error("Downloaded audio file is empty.");
  }

  emit(opts.onProgress, "done", 100, `Loaded "${title}".`);
  return {
    arrayBuffer,
    filename: filenameFromUrl(parsed, contentType),
    title,
    sourceType: "url",
  };
}

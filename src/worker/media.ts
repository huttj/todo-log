// Stored audio is served from the app's own origin, so its Content-Type must
// never be one a browser renders as a page. Only audio/* types (with simple
// parameters such as codecs=opus) are kept; anything else becomes audio/webm.
const AUDIO_TYPE = /^audio\/[a-z0-9.+-]+(\s*;\s*[a-z0-9-]+=[a-z0-9.,"+-]+)*$/i;

export function safeAudioType(type: string | null | undefined): string {
  const t = (type ?? "").trim();
  return AUDIO_TYPE.test(t) ? t : "audio/webm";
}

/** Response headers for stored audio. `nosniff` stops type guessing, and the
 * sandbox CSP stops any script if the response is opened as a page. */
export function audioHeaders(type: string | null | undefined): Record<string, string> {
  return {
    "content-type": safeAudioType(type),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, max-age=3600",
  };
}

// Builds the export ZIP in the browser: the server sends one JSON document and
// each recording on request, so no Worker has to hold or compress the archive.
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { api, ApiError } from "./api";

type Row = Record<string, unknown>;

interface ExportData {
  exported_at: number;
  account: Row & { email: string };
  projects: Row[];
  todos: Row[];
  todo_schedules: Row[];
  logs: Row[];
  log_projects: { log_id: number; project_id: number }[];
  log_todos: { log_id: number; todo_id: number }[];
  sessions: Row[];
  messages: Row[];
  audio_segments: Row[];
  support_messages: Row[];
  [table: string]: unknown;
}

interface Recording {
  url: string;
  /** Path in the ZIP, without the extension. */
  path: string;
}

export interface ExportProgress {
  done: number;
  total: number;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  /** Recordings that could not be downloaded. */
  missing: number;
}

const str = (v: unknown): string => (v == null ? "" : String(v));

function when(ts: unknown, allDay = false): string {
  if (typeof ts !== "number") return "";
  const d = new Date(ts * 1000);
  return allDay
    ? d.toLocaleDateString(undefined, { dateStyle: "medium" })
    : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function isoDay(ts: unknown): string {
  const d = new Date(Number(ts) * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

const quote = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");

function parse<T>(json: unknown): T | null {
  try {
    return typeof json === "string" ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

function groupBy(rows: Row[], key: string): Map<number, Row[]> {
  const out = new Map<number, Row[]>();
  for (const r of rows) {
    const k = Number(r[key]);
    out.set(k, [...(out.get(k) ?? []), r]);
  }
  return out;
}

function chatRecordingPath(segment: Row): string {
  return `recordings/chats/message-${str(segment.message_id)}-part-${Number(segment.seq) + 1}-id-${str(segment.id)}`;
}

function todosFile(d: ExportData): string {
  const slots = groupBy(d.todo_schedules, "todo_id");
  const line = (t: Row) => {
    const out = [`- [${t.status === "done" ? "x" : " "}] **${str(t.title)}** (${str(t.status).replace("_", " ")})`];
    if (t.outcome) out.push(`  - Outcome: ${str(t.outcome).replaceAll("\n", "\n    ")}`);
    if (t.details) out.push(`  - Details: ${str(t.details).replaceAll("\n", "\n    ")}`);
    if (t.why) out.push(`  - Why: ${str(t.why).replaceAll("\n", "\n    ")}`);
    for (const s of slots.get(Number(t.id)) ?? []) {
      out.push(`  - Scheduled: ${when(s.scheduled_start, !!s.all_day)} (${str(s.status)})`);
    }
    out.push(`  - Created ${when(t.created_at)}, updated ${when(t.updated_at)}`);
    return out.join("\n");
  };
  const parts = ["# Projects and todos"];
  for (const p of d.projects) {
    parts.push(`## ${str(p.name)} (${str(p.kind)}, ${str(p.status)})`);
    if (p.description) parts.push(str(p.description));
    if (p.priority) parts.push(`Priority: ${str(p.priority)}`);
    if (p.why) parts.push(`Why: ${str(p.why)}`);
    const own = d.todos.filter((t) => t.project_id === p.id);
    parts.push(own.length ? own.map(line).join("\n") : "No todos.");
  }
  const loose = d.todos.filter((t) => t.project_id == null);
  if (loose.length) parts.push("## No project", loose.map(line).join("\n"));
  return parts.join("\n\n") + "\n";
}

function journalFile(d: ExportData): string {
  const projectNames = new Map(d.projects.map((p) => [p.id, str(p.name)]));
  const todoTitles = new Map(d.todos.map((t) => [t.id, str(t.title)]));
  const parts = ["# Journal"];
  for (const l of d.logs) {
    parts.push(`## ${when(l.occurred_at)}${l.title ? `: ${str(l.title)}` : ""}`);
    const about = [
      ...d.log_projects.filter((x) => x.log_id === l.id).map((x) => projectNames.get(x.project_id)),
      ...d.log_todos.filter((x) => x.log_id === l.id).map((x) => todoTitles.get(x.todo_id)),
    ].filter(Boolean);
    parts.push([`*${str(l.kind)}*`, ...(about.length ? [`About: ${about.join(", ")}`] : [])].join(" · "));
    parts.push(str(l.summary));
    const quotes = parse<{ text?: string }[]>(l.quotes_json);
    if (Array.isArray(quotes)) for (const q of quotes) if (q?.text) parts.push(quote(q.text));
  }
  return parts.join("\n\n") + "\n";
}

function chatFiles(d: ExportData): { path: string; text: string }[] {
  const messages = groupBy(d.messages, "session_id");
  const segments = groupBy(d.audio_segments, "message_id");
  const files: { path: string; text: string }[] = [];
  for (const s of d.sessions) {
    const own = messages.get(Number(s.id));
    if (!own) continue; // opened, but nothing was said
    const parts = [`# Chat ${str(s.id)}, ${when(s.started_at)}`];
    for (const m of own) {
      const segs = segments.get(Number(m.id)) ?? [];
      const spoken = segs.map((x) => str(x.transcript)).filter(Boolean).join(" ");
      const text = m.text == null ? spoken : str(m.text);
      if (!text && segs.length === 0) continue;
      const notSent = m.role === "user" && m.text == null ? " (not sent)" : "";
      parts.push(`**${m.role === "user" ? "You" : "Todo Log"}**, ${when(m.created_at)}${notSent}`);
      if (text) parts.push(text);
      if (segs.length) parts.push(`Recordings: ${segs.map((x) => chatRecordingPath(x)).join(", ")}`);
    }
    if (parts.length > 1) files.push({ path: `chats/${isoDay(s.started_at)}-chat-${str(s.id)}.md`, text: parts.join("\n\n") + "\n" });
  }
  return files;
}

function supportFile(d: ExportData): string {
  const parts = ["# Support messages"];
  for (const m of d.support_messages) {
    parts.push(`**${m.as_admin ? "Support" : "You"}**, ${when(m.created_at)}`, str(m.text));
  }
  return parts.join("\n\n") + "\n";
}

function readme(d: ExportData, recordings: Recording[] | null): string {
  return `Todo Log export for ${d.account.email}
Made on ${when(d.exported_at)}

todos.md      Your projects and todos
journal.md    Your journal entries and reflections
chats/        Your chats with the agent, one file for each chat
support.md    Your support messages (only if you have any)
data.json     Everything above and the rest of your data, in full
${
  recordings
    ? "recordings/   Your voice recordings"
    : "Your voice recordings are not in this file. To get them, export again with recordings on."
}

In data.json, times are in seconds since January 1, 1970 (UTC). Each
audio_segments row belongs to the message with the same message_id.
`;
}

function extension(type: string | null): string {
  const t = (type ?? "").toLowerCase();
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) return "m4a";
  if (t.includes("ogg")) return "ogg";
  if (t.includes("mpeg")) return "mp3";
  if (t.includes("wav")) return "wav";
  return "webm";
}

/** Null when the recording is gone from storage. Other failures throw after
 * three tries. */
async function download(r: Recording): Promise<{ bytes: Uint8Array; ext: string } | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(r.url);
      if (res.status === 404) return null;
      if (!res.ok) throw new ApiError(res.status, "a recording failed to download");
      return { bytes: new Uint8Array(await res.arrayBuffer()), ext: extension(res.headers.get("content-type")) };
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((ok) => setTimeout(ok, attempt * 1000));
    }
  }
}

export async function buildExport(opts: {
  recordings: boolean;
  onProgress: (p: ExportProgress) => void;
}): Promise<ExportResult> {
  const data = await api<ExportData>("/account/export");
  const recordings: Recording[] | null = opts.recordings
    ? [
        ...data.audio_segments.map((s) => ({
          url: `/api/account/recordings/chat/${str(s.id)}`,
          path: chatRecordingPath(s),
        })),
        ...data.support_messages
          .filter((m) => m.r2_key)
          .map((m) => ({
            url: `/api/account/recordings/support/${str(m.id)}`,
            path: `recordings/support/message-${str(m.id)}`,
          })),
      ]
    : null;

  // Finished bytes move into a Blob after each file, so the browser can keep a
  // large archive outside the page's memory.
  let blob = new Blob([]);
  let chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((err, chunk) => {
    if (err) failure = err;
    else chunks.push(chunk);
  });
  const flush = () => {
    if (failure) throw failure;
    blob = new Blob([blob, ...(chunks as BlobPart[])], { type: "application/zip" });
    chunks = [];
  };
  const encoder = new TextEncoder();
  const addText = (path: string, text: string) => {
    const file = new ZipDeflate(path, { level: 6 });
    zip.add(file);
    file.push(encoder.encode(text), true);
  };

  addText("README.txt", readme(data, recordings));
  addText("todos.md", todosFile(data));
  addText("journal.md", journalFile(data));
  for (const f of chatFiles(data)) addText(f.path, f.text);
  if (data.support_messages.length) addText("support.md", supportFile(data));
  addText("data.json", JSON.stringify(data, null, 2));
  flush();

  const missing: string[] = [];
  if (recordings) {
    const PARALLEL = 4;
    opts.onProgress({ done: 0, total: recordings.length });
    for (let i = 0; i < recordings.length; i += PARALLEL) {
      const batch = recordings.slice(i, i + PARALLEL);
      const files = await Promise.all(batch.map(download));
      files.forEach((f, j) => {
        if (!f) return void missing.push(batch[j].path);
        // Audio is compressed already, so it is stored as it is.
        const file = new ZipPassThrough(`${batch[j].path}.${f.ext}`);
        zip.add(file);
        file.push(f.bytes, true);
      });
      flush();
      opts.onProgress({ done: Math.min(i + PARALLEL, recordings.length), total: recordings.length });
    }
    if (missing.length) {
      addText("missing-recordings.txt", `These recordings are no longer in storage:\n\n${missing.join("\n")}\n`);
    }
  }
  zip.end();
  flush();
  return { blob, filename: `todolog-export-${isoDay(data.exported_at)}.zip`, missing: missing.length };
}

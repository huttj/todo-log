export interface Me {
  id: number;
  email: string;
  name: string | null;
  enabled: boolean;
  is_admin?: boolean;
}

export interface Project {
  id: number;
  name: string;
  description: string | null;
  motives_json?: string | null;
  urgency?: number | null;
  why?: string | null;
  kind: "bounded" | "ongoing";
  status: "active" | "paused" | "completed" | "abandoned";
}

export interface Todo {
  id: number;
  project_id: number | null;
  title: string;
  outcome: string | null;
  details: string | null;
  status: "idea" | "in_progress" | "done" | "abandoned";
  motives_json?: string | null;
  urgency?: number | null;
  why?: string | null;
  scheduled_start: number | null;
  all_day: number;
  /** Earliest planned slot (epoch), when the todo is scheduled. Derived. */
  next_planned?: number | null;
  updated_at: number;
}

export interface ScheduleEntry extends Todo {
  schedule_id: number;
  slot_start: number;
  slot_all_day: number;
  slot_status: string;
}

export interface AppNotification {
  id: number;
  slot: string;
  title: string;
  body: string | null;
  read: number;
  updated_at: number;
}

export interface BriefingProjectLine {
  project_id: number | null;
  name: string;
  line: string;
}

export interface Briefing {
  headline: string;
  today?: string[];
  today_more?: string[];
  oneoffs?: string[];
  oneoffs_more?: string[];
  coming?: string[];
  coming_more?: string[];
  projects?: BriefingProjectLine[];
  projects_more?: BriefingProjectLine[];
  /** Legacy keys from pre-split briefings; folded into `coming` on render. */
  tomorrow?: string[];
  week?: string[];
}

export interface Log {
  id: number;
  title?: string | null;
  message_id: number | null;
  action_id: number | null;
  /** Every project/todo the log touches (many-to-many). */
  project_ids?: number[];
  todo_ids?: number[];
  kind: "log" | "reflection";
  summary: string;
  quotes_json: string | null;
  delivery_json: string | null;
  occurred_at: number;
  /** Cost of the agent turn that produced this log. */
  cost_usd?: number | null;
}

export interface Quote {
  text: string;
  segment_id: number | null;
  start?: number | null;
  end?: number | null;
}

export interface EventRecord {
  id: number;
  message_id?: number | null;
  entity_type: string;
  entity_id: number;
  kind: string;
  payload_json: string | null;
  undone: number;
  created_at: number;
}

export interface LogTranscript {
  segments: { id: number; seq: number; transcript: string | null }[];
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface SegmentDetail {
  id: number;
  transcript: string | null;
  duration_sec: number | null;
  words: TranscriptWord[] | null;
}

export interface CaptureSession {
  id: number;
  context_type: string | null;
  context_id: number | null;
  about_session_id?: number | null;
  mode?: string | null;
  ended_at: number | null;
}

export interface SessionSummary extends CaptureSession {
  started_at: number;
  message_count: number;
  first_text: string | null;
  cost_usd?: number;
}

export interface UsageSummary {
  week: number;
  all_time: number;
  by_kind: {
    kind: string;
    model: string;
    n: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    cost: number;
  }[];
}

// -- Model management (Settings → Models) -----------------------------------

export type ThinkingLevel = "off" | "low" | "medium" | "high";

export interface UseCaseSetting {
  model: string | null;
  thinking: ThinkingLevel | null;
}

export interface AgentSchedule {
  interval_hours: number;
  start_hour: number;
  end_hour: number;
}

export interface AgentConfig {
  default: { model: string; thinking: ThinkingLevel };
  overrides: {
    chat: UseCaseSetting;
    briefing: UseCaseSetting;
    checkin: UseCaseSetting;
    distill: UseCaseSetting;
  };
  briefing_refresh: AgentSchedule;
  checkin_schedule: AgentSchedule;
  chat_briefing_updates: boolean;
  builtin_ai: boolean;
}

export interface ProviderStatus {
  id: string;
  label: string;
  key_hint: string;
  has_key: boolean;
  tail: string | null;
  created_at: number | null;
  /** All-time spend billed to this key (byok usage only). */
  spend: number;
}

export interface CatalogModel {
  slug: string;
  label: string;
  provider: string;
  /** 1–4, normalized across the whole catalog ($–$$$$). */
  tier: number;
  thinking: boolean;
  available: boolean;
}

export interface ModelsInfo {
  builtin_ai: boolean;
  providers: ProviderStatus[];
  models: CatalogModel[];
}

export interface Message {
  id: number;
  session_id: number;
  role: "user" | "assistant";
  text: string | null;
  thinking?: string | null;
  reply_to?: number | null;
  questions_json?: string | null;
  parts_json?: string | null;
}

export interface Segment {
  id: number;
  seq: number;
  transcript: string | null;
  duration_sec: number | null;
}

export type MessagePart = { t: "text"; text: string } | { t: "feed"; item: FeedItem };

export interface FeedItem {
  event_id: number;
  entity_type: string;
  entity_id: number;
  kind: string;
  label: string;
}

export interface SendResult {
  text: string;
  reply: string;
  feed: FeedItem[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Fired when any API call comes back 401 — the shell kicks to the landing
 * page if it thought it was signed in. */
export const UNAUTHORIZED_EVENT = "todolog:unauthorized";

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init);
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // non-JSON error body
    }
    if (res.status === 401) window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    throw new ApiError(res.status, message);
  }
  return res.json() as Promise<T>;
}

export function post<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body != null ? JSON.stringify(body) : "{}",
  });
}

export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: "DELETE" });
}

export function patch<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function uploadSegment(
  messageId: number,
  seq: number,
  durationSec: number,
  blob: Blob,
): Promise<Segment> {
  const res = await fetch(
    `/api/messages/${messageId}/segments?seq=${seq}&duration=${durationSec.toFixed(1)}`,
    { method: "POST", headers: { "content-type": blob.type || "audio/webm" }, body: blob },
  );
  if (!res.ok) throw new ApiError(res.status, "segment upload failed");
  return res.json() as Promise<Segment>;
}

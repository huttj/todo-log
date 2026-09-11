// The AIO agent: takes one user utterance in a session, applies changes to the
// user's data through tools (recording an audit event per change), and returns
// a terse reply plus the change feed. Corrections are conversational — the
// agent applies fixes immediately and files a corrections row for the
// out-of-band learnings distillation.
import Anthropic from "@anthropic-ai/sdk";
import type {
  Env,
  UserRow,
  SessionRow,
  ProjectRow,
  TodoRow,
  ScheduleRow,
  LogRow,
  ChangeFeedItem,
  EntityType,
} from "./types";
import { emptyUsage, addUsage, recordUsage, computeCost } from "./usage";
import { BRIEFING_STYLE, rehiddenEntries, stripInvalidRefs, type Briefing } from "./briefing";
import { hybridSearch } from "./embeddings";
import { modelParams, parseConfig } from "./config";
import { llmFor, NoAiError, type LlmSelection } from "./llm";
import { MOTIVE_KINDS, parseMotives, canonicalMotives, clampUrgency, motiveTag } from "../shared/motives";
import {
  now,
  insertRow,
  updateRow,
  getEntity,
  getSession,
  listProjects,
  listTodos,
  listTodosForProject,
  listSchedule,
  createSlot,
  resolvePlannedSlots,
  getSlot,
  listLogs,
  setLogLinks,
  attachLogLinks,
  insertEvent,
  fileCorrection,
  getLearnings,
  setNotification,
  clearNotification,
  listNotifications,
  getNotificationById,
  getBriefing,
  setBriefing,
  listDismissals,
  addDismissals,
  saveMemory,
  listMemories,
  recentSessionEvents,
  sessionMessages,
  conversationOrder,
  messageSegments,
} from "./db";

// Opt-in via Settings (chat_briefing_updates): chats may rewrite the overview.
const UPDATE_BRIEFING_TOOL: Anthropic.Tool = {
  name: "update_briefing",
  description:
    "Rewrite the Today-view briefing (replaces it whole — include every section, not just what changed). Fetch the current briefing first (fetch, entity_type \"briefing\") if you haven't seen it this conversation, so unchanged sections carry forward. Call when this conversation meaningfully changes what today or the week looks like: new plans, finished/dropped items, a shifted picture of a project, or an answered question in it. Don't call for minor bookkeeping. Main lists hold only what deserves attention; the rest goes in the _more lists (behind \"see more\").\n" +
    BRIEFING_STYLE,
  input_schema: {
    type: "object",
    properties: {
      headline: { type: "string", description: "One honest line about what today looks like" },
      today: { type: "array", items: { type: "string" }, description: "Actionable plans/commitments for today and tonight" },
      today_more: { type: "array", items: { type: "string" } },
      oneoffs: {
        type: "array",
        items: { type: "string" },
        description: "Loose threads: commitments living only in logs — phrase assumed states as questions",
      },
      oneoffs_more: { type: "array", items: { type: "string" } },
      coming: { type: "array", items: { type: "string" }, description: "Tomorrow and the days ahead; also pure timing/status info" },
      coming_more: { type: "array", items: { type: "string" } },
      projects: {
        type: "array",
        items: {
          type: "object",
          properties: {
            project_id: { type: ["integer", "null"] },
            name: { type: "string" },
            line: { type: "string", description: "Momentum + one suggested next step, ≤ 20 words" },
          },
          required: ["name", "line"],
        },
      },
      projects_more: {
        type: "array",
        items: {
          type: "object",
          properties: {
            project_id: { type: ["integer", "null"] },
            name: { type: "string" },
            line: { type: "string" },
          },
          required: ["name", "line"],
        },
      },
      rehidden: {
        type: "array",
        items: { type: "string" },
        description:
          "Exact copies of lines from THIS rewrite that are the same underlying item as one the user dismissed (fetch the briefing to see dismissed_today) — they stay hidden after the update.",
      },
    },
    required: ["headline"],
  },
};

// Model + thinking come from per-user settings (worker/config.ts).
const MAX_TOOL_ITERATIONS = 8;
const DAY = 86400;

// ---------------------------------------------------------------------------
// Time helpers (Cyborgy pattern): give the model an offset-aware "now" so it
// can resolve "yesterday" / "at 3pm" into concrete timestamps.
// ---------------------------------------------------------------------------

function nowInZone(tz: string): { iso: string; pretty: string } {
  const ref = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      weekday: "long",
      timeZoneName: "longOffset",
    })
      .formatToParts(ref)
      .map((p) => [p.type, p.value]),
  );
  const offset = (parts.timeZoneName ?? "GMT+00:00").replace("GMT", "") || "+00:00";
  const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
  const pretty = `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${tz})`;
  return { iso, pretty };
}

function parseWhen(v: unknown): number | null {
  if (v == null) return null;
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** Epoch of local midnight for a YYYY-MM-DD in the given timezone. Uses the
 * zone's current UTC offset — DST edges within a day of the boundary are an
 * acceptable error for day-level scheduling. */
export function dayStartInZone(tz: string, date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const { iso } = nowInZone(tz);
  const offset = iso.slice(19); // "+HH:MM" tail of the ISO timestamp
  const ms = Date.parse(`${date}T00:00:00${offset}`);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const WHEN = { type: ["string", "null"], description: "ISO 8601 with timezone offset" };
const ID = { type: ["integer", "null"] };
// Motives (why it's on the list) — shared by the project and todo tools.
const MOTIVES = {
  type: ["array", "null"],
  items: {
    type: "object",
    properties: {
      kind: { type: "string", enum: MOTIVE_KINDS.map((k) => k.kind) },
      weight: {
        type: "integer",
        minimum: 1,
        maximum: 3,
        description: "How much of the reason this is: 1 slight pull, 2 real, 3 strong.",
      },
    },
    required: ["kind", "weight"],
  },
  description:
    "Why this is on the list — obligation (someone else is counting on me) | consequence (it'll cost or hurt if I don't) | goal (moves a goal I chose) | joy (I want to) | upkeep (keeps life running) | should (I feel I ought to, no clear reason). Several can apply, each weighted. Set on creation whenever the user's words make the reason clear; null or [] clears.",
};
const URGENCY = {
  type: ["integer", "null"],
  minimum: 0,
  maximum: 3,
  description: "Timing pressure for the whole item: 0 whenever, 1 soon-ish, 2 this week, 3 now/overdue. null clears.",
};
const WHY = {
  type: ["string", "null"],
  description:
    "The reasoning in the user's near-verbatim words ('mostly dreading the late fee, a bit of wanting the van sorted'). Never invented. null clears.",
};

const TOOLS: Anthropic.Tool[] = [
  {
    name: "create_project",
    description:
      "Create a new project (area of focus). Only when the user names something clearly new — check the existing project list first.",
    input_schema: {
      type: "object",
      properties: {
        motives: MOTIVES,
        urgency: URGENCY,
        why: WHY,
        name: { type: "string" },
        description: { type: ["string", "null"] },
        kind: { type: "string", enum: ["bounded", "ongoing"] },
      },
      required: ["name", "kind"],
    },
  },
  {
    name: "update_project",
    description: "Update a project's fields. Only include fields that change.",
    input_schema: {
      type: "object",
      properties: {
        motives: MOTIVES,
        urgency: URGENCY,
        why: WHY,
        project_id: { type: "integer" },
        name: { type: ["string", "null"] },
        description: { type: ["string", "null"] },
        kind: { type: ["string", "null"], enum: ["bounded", "ongoing", null] },
        status: { type: ["string", "null"], enum: ["active", "paused", "completed", "abandoned", null] },
      },
      required: ["project_id"],
    },
  },
  {
    name: "create_todo",
    description:
      "Create a todo. `title` is an imperative verb phrase ('Walk the dog' — never 'Walked' or 'Walking'). `outcome` is what done looks like; `details` holds constraints, fears, dependencies. `project_id` is optional — standalone todos are normal; never skip creating a stated task just because no project fits. Scheduling: `scheduled_date` (YYYY-MM-DD) for a day-level plan when the user names a day but no time — never invent an hour; `scheduled_start` (ISO with offset) only when they give an actual time. This creates a schedule slot; use schedule_todo to add more slots later (the same todo can be scheduled many times).",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        outcome: { type: ["string", "null"] },
        details: { type: ["string", "null"] },
        project_id: ID,
        scheduled_date: { type: ["string", "null"], description: "YYYY-MM-DD, day-level (\"any time\" that day)" },
        scheduled_start: WHEN,
        status: {
          type: ["string", "null"],
          enum: ["idea", "in_progress", "done", "abandoned", null],
        },
        motives: MOTIVES,
        urgency: URGENCY,
        why: WHY,
      },
      required: ["title"],
    },
  },
  {
    name: "update_todo",
    description:
      "Update a todo. Only include fields that change. Pass project_id: null to DETACH the todo from its project (likewise null clears outcome/details/motives/urgency/why). Status transitions should reflect reality (user started → in_progress, finished → done). For scheduling use schedule_todo / update_schedule.",
    input_schema: {
      type: "object",
      properties: {
        todo_id: { type: "integer" },
        title: { type: ["string", "null"] },
        outcome: { type: ["string", "null"] },
        details: { type: ["string", "null"] },
        project_id: ID,
        status: {
          type: ["string", "null"],
          enum: ["idea", "in_progress", "done", "abandoned", null],
        },
        motives: MOTIVES,
        urgency: URGENCY,
        why: WHY,
      },
      required: ["todo_id"],
    },
  },
  {
    name: "schedule_todo",
    description:
      "Add a schedule slot to a todo — the same todo can be scheduled multiple times (e.g. practice Tue AND Thu). `scheduled_date` (YYYY-MM-DD) for day-level (\"any time\" — never invent an hour), `scheduled_start` (ISO with offset) when the user gives a time. Scheduling never changes the todo's status — work state and time commitments are separate.",
    input_schema: {
      type: "object",
      properties: {
        todo_id: { type: "integer" },
        scheduled_date: { type: ["string", "null"], description: "YYYY-MM-DD, day-level" },
        scheduled_start: WHEN,
      },
      required: ["todo_id"],
    },
  },
  {
    name: "update_schedule",
    description:
      "Reschedule a slot or set its outcome. `status`: planned | done | skipped. Slot ids appear in the schedule context (slot#N). Marking a slot done does NOT finish the todo — update the todo separately if the whole task is done.",
    input_schema: {
      type: "object",
      properties: {
        schedule_id: { type: "integer" },
        scheduled_date: { type: ["string", "null"], description: "YYYY-MM-DD, day-level" },
        scheduled_start: WHEN,
        status: { type: ["string", "null"], enum: ["planned", "done", "skipped", null] },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "create_log",
    description:
      "File THE journal log for this utterance — one log per recording, covering everything said. `summary` is a compact paraphrase of all of it, subjectless or first-person (journal voice, never 'he/the user'); `quotes` are 0-3 verbatim sentences worth preserving exactly. Logs are free-form and often span topics: link EVERY project and todo the utterance actually touches (`project_ids`/`todo_ids`) — the log then shows on each of their pages.",
    input_schema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short label, 2-6 words — the log's gist ('Van talk with mom'). Always provide one.",
        },
        summary: { type: "string" },
        kind: { type: ["string", "null"], enum: ["log", "reflection", null] },
        todo_ids: {
          type: ["array", "null"],
          items: { type: "integer" },
          description: "ALL todos this log touches",
        },
        project_ids: {
          type: ["array", "null"],
          items: { type: "integer" },
          description: "ALL projects this log touches",
        },
        quotes: { type: ["array", "null"], items: { type: "string" } },
        delivery_tags: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "Observable speech features only (e.g. 'hedging', 'flowing', 'fragmented'), never diagnostic. Omit if nothing stands out.",
        },
        occurred_at: WHEN,
      },
      required: ["summary"],
    },
  },
  {
    name: "update_log",
    description:
      "Update or re-file an existing log: fix the summary/kind, or set the todos/projects it links to (e.g. after the user answers a clarifying question). `project_ids`/`todo_ids` REPLACE that whole link set — include every link that should remain, not just additions; pass [] (or null) to remove ALL of that kind. Omit a field to leave it untouched.",
    input_schema: {
      type: "object",
      properties: {
        log_id: { type: "integer" },
        title: { type: ["string", "null"] },
        summary: { type: ["string", "null"] },
        kind: { type: ["string", "null"], enum: ["log", "reflection", null] },
        todo_ids: { type: ["array", "null"], items: { type: "integer" } },
        project_ids: { type: ["array", "null"], items: { type: "integer" } },
      },
      required: ["log_id"],
    },
  },
  {
    name: "append_to_log",
    description:
      "Fold THIS utterance into an existing log instead of filing a new one — for when the user kept talking and this recording clearly continues that log's thread (a follow-on moments later, same topic, no standalone entry warranted). Adds this recording's transcript/audio to that log. `summary` REPLACES the log's summary — rewrite it to cover everything, old and new. New `quotes` append to the existing ones. Do NOT also create_log for this utterance.",
    input_schema: {
      type: "object",
      properties: {
        log_id: { type: "integer" },
        summary: { type: "string", description: "The full updated summary (old + new content)" },
        title: { type: ["string", "null"] },
        quotes: { type: ["array", "null"], items: { type: "string" } },
      },
      required: ["log_id", "summary"],
    },
  },
  {
    name: "fetch",
    description:
      "Fetch full detail for one entity: the record plus its related todos and recent logs. Use when the context snapshot isn't enough. entity_type \"briefing\" returns the current Today-view overview (no id needed).",
    input_schema: {
      type: "object",
      properties: {
        entity_type: { type: "string", enum: ["project", "todo", "log", "briefing"] },
        id: { type: "integer" },
      },
      required: ["entity_type"],
    },
  },
  {
    name: "search",
    description:
      "Search the user's projects, todos, and logs — matches words AND meaning (semantic), so paraphrases find things. Filter with `types` and/or scope todos+logs to one project via `project_id`.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        types: {
          type: ["array", "null"],
          items: { type: "string", enum: ["project", "todo", "log"] },
          description: "Limit to these entity types (default: all)",
        },
        project_id: ID,
        sort: {
          type: ["string", "null"],
          enum: ["blend", "recent", "match", null],
          description: "blend (default) = match × recency; recent = newest first; match = similarity only",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_entities",
    description:
      "Bulk-fetch full records for several entities in one call (descriptions, motives/why, details). logs_per_entity additionally includes each project/todo's last N logs, deduped across the batch. THE cheap way to check linkage candidates or gather context for a few items at once.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["project", "todo", "log"] },
              id: { type: "integer" },
            },
            required: ["type", "id"],
          },
        },
        logs_per_entity: {
          type: ["integer", "null"],
          description: "Include each project/todo's last N logs (max 5)",
        },
      },
      required: ["items"],
    },
  },
  {
    name: "query_logs",
    description:
      "List journal logs with filters: a date range (user-local days), a todo/project, and/or a text match. THE way to answer \"what did I do this week\" / \"what have I said about X\" — never claim logs don't exist without querying.",
    input_schema: {
      type: "object",
      properties: {
        from_date: { type: ["string", "null"], description: "YYYY-MM-DD inclusive (user-local)" },
        to_date: { type: ["string", "null"], description: "YYYY-MM-DD inclusive (user-local)" },
        todo_id: ID,
        project_id: ID,
        contains: { type: ["string", "null"], description: "Case-insensitive text filter on title/summary" },
        limit: { type: ["integer", "null"], description: "Max logs (default 30, cap 60)" },
        offset: { type: ["integer", "null"], description: "Skip N newest-first matches (paging)" },
      },
    },
  },
  {
    name: "fetch_transcripts",
    description:
      "The verbatim recorded transcripts behind logs — everything the user actually said, unsummarized. ONLY when the user explicitly asks to dig into their raw words ('read my logs from today and tell me what I'm feeling', 'what did I actually say') — never routinely; summaries cover normal work. Select by log_ids OR by the same filters as query_logs (date range / entity / contains). Up to 10 logs per call.",
    input_schema: {
      type: "object",
      properties: {
        log_ids: { type: ["array", "null"], items: { type: "integer" } },
        from_date: { type: ["string", "null"], description: "YYYY-MM-DD inclusive (user-local)" },
        to_date: { type: ["string", "null"], description: "YYYY-MM-DD inclusive (user-local)" },
        todo_id: ID,
        project_id: ID,
        contains: { type: ["string", "null"] },
        limit: { type: ["integer", "null"], description: "Max logs (default 10, cap 10)" },
        offset: { type: ["integer", "null"], description: "Skip N newest-first matches (paging)" },
      },
    },
  },
  {
    name: "save_memory",
    description:
      "Persist a note to your long-term memory (shown to you at the start of every conversation). Keyed: writing an existing key overwrites it; empty content deletes it. Use for durable context — ongoing situations, people, preferences, how the user works — NOT for things already recorded as todos/logs.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Short kebab-case topic, e.g. 'job-search', 'planning-habits'" },
        content: { type: ["string", "null"], description: "The note (a few sentences). Empty/null deletes the key." },
      },
      required: ["key"],
    },
  },
  {
    name: "set_notification",
    description:
      "Write or replace the in-app notification under `slot` (one living notification per slot — this overwrites, it never stacks). Use to leave the user a note they'll see when they next look at the app: a check-in question, a reminder about something left open. Keep it short and specific.",
    input_schema: {
      type: "object",
      properties: {
        slot: { type: "string", description: "Stable purpose key, e.g. 'checkin'" },
        title: { type: "string" },
        body: { type: ["string", "null"] },
      },
      required: ["slot", "title"],
    },
  },
  {
    name: "clear_notification",
    description: "Remove the notification in `slot` (e.g. its question has been answered).",
    input_schema: {
      type: "object",
      properties: { slot: { type: "string" } },
      required: ["slot"],
    },
  },
  {
    name: "ask_user",
    description:
      "Interrupt with one or more questions, each with optional short suggested answers rendered as tappable chips. Use whenever an answer would change what you do — attachment ambiguity, whether to schedule, how something went. After calling this, END your reply (a short lead-in sentence is fine); never repeat the questions in prose.",
    input_schema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              suggestions: {
                type: ["array", "null"],
                items: { type: "string" },
                description: "2-4 short tappable answers, when natural options exist",
              },
            },
            required: ["question"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "file_correction",
    description:
      "Record that the user corrected your behavior or interpretation (what you got wrong, what they wanted). File it AND apply the fix with other tools.",
    input_schema: {
      type: "object",
      properties: { description: { type: "string" } },
      required: ["description"],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

export interface AskedQuestion {
  question: string;
  suggestions: string[];
}

/** One step of the turn's timeline: prose or a change-feed item, in true
 * chronological order (so actions sit between the text around them). */
export type TurnPart = { t: "text"; text: string } | { t: "feed"; item: ChangeFeedItem };

interface TurnState {
  env: Env;
  user: UserRow;
  session: SessionRow;
  messageId: number;
  feed: ChangeFeedItem[];
  parts: TurnPart[];
  createdLogIds: number[];
  questions: AskedQuestion[];
  onEvent?: (e: TurnEvent) => void;
}

/** Shared log filtering for query_logs / fetch_transcripts: user-local date
 * range, entity, contains-text. */
async function logsForFilters(
  s: TurnState,
  input: Record<string, unknown>,
  cap: number,
  defaultLimit: number,
): Promise<{ total: number; offset: number; logs: LogRow[] }> {
  const tz = s.user.timezone ?? s.env.TIMEZONE;
  const fromDate = str(input.from_date);
  const toDate = str(input.to_date);
  const from = fromDate ? (dayStartInZone(tz, fromDate) ?? undefined) : undefined;
  const toStart = toDate ? dayStartInZone(tz, toDate) : null;
  const to = toStart != null ? toStart + 86400 : undefined;
  const limit = Math.min(num(input.limit) ?? defaultLimit, cap);
  let logs = await listLogs(s.env, s.user.id, {
    todoId: num(input.todo_id) ?? undefined,
    projectId: num(input.project_id) ?? undefined,
    from,
    to,
    limit: 200,
  });
  const contains = str(input.contains)?.toLowerCase();
  if (contains) {
    logs = logs.filter(
      (l) =>
        l.summary.toLowerCase().includes(contains) ||
        (l.title ?? "").toLowerCase().includes(contains),
    );
  }
  const offset = Math.max(0, num(input.offset) ?? 0);
  return { total: logs.length, offset, logs: logs.slice(offset, offset + limit) };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

/** Motive columns shared by the project and todo update tools. motives_json is
 * canonicalized (sorted, deduped) so re-sending the same set compares equal to
 * the stored string and produces no spurious "updated" event. An empty array
 * canonicalizes to null, i.e. clears. */
const MOTIVE_FIELDS = [
  { name: "motives_json", from: "motives", nullable: true, parse: (v: unknown) => canonicalMotives(parseMotives(v as unknown[])) },
  { name: "urgency", nullable: true, parse: clampUrgency },
  { name: "why", nullable: true, parse: (v: unknown) => str(v) },
];
/** Stored rows are canonical after 0030, but hand-edited or legacy JSON would
 * otherwise cause a no-op update to look like a change. */
function withCanonicalMotives<T extends { motives_json: string | null }>(row: T): T {
  return { ...row, motives_json: canonicalMotives(parseMotives(row.motives_json)) };
}
/** Feed labels list changed columns; the tool-facing name reads better. */
function changedFields(after: Record<string, unknown>): string {
  return Object.keys(after)
    .map((k) => (k === "motives_json" ? "motives" : k))
    .join(", ");
}
/** motives_json is a JSON string inside a JSON row — hand the model a parsed
 * array instead, so it doesn't echo the escaped string back as `motives`. */
function presentRow(row: Record<string, unknown>): Record<string, unknown> {
  if (!("motives_json" in row)) return row;
  const { motives_json, ...rest } = row;
  return { ...rest, motives: parseMotives(motives_json as string | null) };
}

async function feedEvent(
  s: TurnState,
  entityType: EntityType,
  entityId: number,
  kind: string,
  label: string,
  payload?: unknown,
): Promise<void> {
  const e = await insertEvent(s.env, {
    userId: s.user.id,
    sessionId: s.session.id,
    messageId: s.messageId,
    entityType,
    entityId,
    kind,
    payload,
    logId: kind === "status_changed" ? (s.createdLogIds.at(-1) ?? null) : null,
  });
  const item: ChangeFeedItem = { event_id: e.id, entity_type: entityType, entity_id: entityId, kind, label };
  s.feed.push(item);
  s.parts.push({ t: "feed", item });
  s.onEvent?.({ type: "feed", item });
}

/** Build {before, after} diff and column map from allowed fields present in
 * input. Absent field = leave alone. Explicit null CLEARS nullable fields —
 * "detach from the project" arrives as project_id: null, and silently
 * skipping it made unlinking a no-op the model then misreported as "already
 * unattached". */
function collectUpdates(
  input: Record<string, unknown>,
  current: Record<string, unknown>,
  // `name` is always the COLUMN (undo writes `before` straight back as columns);
  // `from` is the tool-input key when it differs (motives → motives_json).
  fields: { name: string; from?: string; parse?: (v: unknown) => unknown; nullable?: boolean }[],
): { cols: Record<string, unknown>; before: Record<string, unknown>; after: Record<string, unknown> } {
  const cols: Record<string, unknown> = {};
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const f of fields) {
    const key = f.from ?? f.name;
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw == null && (!f.nullable || current[f.name] == null)) continue;
    const value = raw == null ? null : f.parse ? f.parse(raw) : raw;
    if (value === current[f.name]) continue;
    cols[f.name] = value;
    before[f.name] = current[f.name];
    after[f.name] = value;
  }
  return { cols, before, after };
}

/** Id array from tool input, folding in a legacy scalar field. */
function idArr(v: unknown, legacy?: unknown): number[] {
  const ids = Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : [];
  const l = num(legacy);
  if (l != null && !ids.includes(l)) ids.push(l);
  return ids;
}

/** Filter ids to rows that exist for this user — the model can hallucinate. */
async function validIds(s: TurnState, table: "projects" | "todos", ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const r = await s.env.DB.prepare(
    `SELECT id FROM ${table} WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`,
  )
    .bind(s.user.id, ...ids)
    .all<{ id: number }>();
  return r.results.map((x) => x.id);
}

const sameIds = (a: number[], b: number[]): boolean => {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((v, i) => v === sb[i]);
};

async function executeTool(s: TurnState, name: string, rawInput: unknown): Promise<string> {
  const input = (rawInput ?? {}) as Record<string, unknown>;
  const t = now();
  switch (name) {
    case "create_project": {
      const row = await insertRow<ProjectRow>(s.env, "projects", {
        motives_json: canonicalMotives(parseMotives(input.motives as unknown[])),
        urgency: clampUrgency(input.urgency),
        why: str(input.why),
        user_id: s.user.id,
        name: str(input.name) ?? "Untitled project",
        description: str(input.description),
        kind: input.kind === "ongoing" ? "ongoing" : "bounded",
        status: "active",
        created_at: t,
        updated_at: t,
      });
      await feedEvent(s, "project", row.id, "created", `Created “${row.name}”`);
      return JSON.stringify({ project_id: row.id });
    }
    case "update_project": {
      const id = num(input.project_id);
      const current = id && (await getEntity<ProjectRow>(s.env, "project", s.user.id, id));
      if (!current) return "error: project not found";
      const { cols, before, after } = collectUpdates(input, withCanonicalMotives(current) as never, [
        { name: "name" },
        { name: "description", nullable: true },
        { name: "kind" },
        { name: "status" },
        ...MOTIVE_FIELDS,
      ]);
      if (Object.keys(cols).length === 0) return "no changes";
      cols.updated_at = t;
      await updateRow(s.env, "projects", s.user.id, current.id, cols);
      const kind = "status" in cols ? "status_changed" : "updated";
      const label =
        "status" in cols
          ? `“${current.name}”: ${current.status} → ${cols.status}`
          : `Updated “${current.name}” (${changedFields(after)})`;
      await feedEvent(s, "project", current.id, kind, label, { before, after });
      return "ok";
    }
    case "create_todo": {
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const dayStart = str(input.scheduled_date) ? dayStartInZone(tz, str(input.scheduled_date)!) : null;
      const scheduledStart = dayStart ?? parseWhen(input.scheduled_start);
      const row = await insertRow<TodoRow>(s.env, "todos", {
        user_id: s.user.id,
        project_id: num(input.project_id),
        title: str(input.title) ?? "Untitled",
        outcome: str(input.outcome),
        details: str(input.details),
        status: (() => {
          const st = str(input.status);
          return st && st !== "scheduled" ? st : "idea";
        })(),
        motives_json: canonicalMotives(parseMotives(input.motives as unknown[])),
        urgency: clampUrgency(input.urgency),
        why: str(input.why),
        created_at: t,
        updated_at: t,
      });
      let when = "";
      if (scheduledStart) {
        await createSlot(s.env, s.user.id, row.id, scheduledStart, !!dayStart);
        when = ` @ ${new Date(scheduledStart * 1000).toLocaleString("en-US", {
          timeZone: tz,
          ...(dayStart ? { weekday: "short", month: "short", day: "numeric" } : {}),
        })}${dayStart ? " (any time)" : ""}`;
      }
      await feedEvent(s, "todo", row.id, "created", `Created “${row.title}” (${String(row.status).replace(/_/g, " ")})${when}`);
      return JSON.stringify({ todo_id: row.id });
    }
    case "update_todo": {
      // "scheduled" retired as a status — scheduling lives in slots.
      if ((input as Record<string, unknown>).status === "scheduled") {
        delete (input as Record<string, unknown>).status;
      }
      const id = num(input.todo_id);
      const current = id && (await getEntity<TodoRow>(s.env, "todo", s.user.id, id));
      if (!current) return "error: todo not found";
      const { cols, before, after } = collectUpdates(input, withCanonicalMotives(current) as never, [
        { name: "title" },
        { name: "outcome", nullable: true },
        { name: "details", nullable: true },
        { name: "project_id", nullable: true },
        { name: "status" },
        ...MOTIVE_FIELDS,
      ]);
      if (Object.keys(cols).length === 0) return "no changes";
      cols.updated_at = t;
      await updateRow(s.env, "todos", s.user.id, current.id, cols);
      if (cols.status === "done") await resolvePlannedSlots(s.env, s.user.id, current.id, "done");
      else if (cols.status === "abandoned") await resolvePlannedSlots(s.env, s.user.id, current.id, "skipped");
      const kind = "status" in cols ? "status_changed" : "updated";
      const label =
        "status" in cols
          ? `“${current.title}”: ${String(current.status).replace(/_/g, " ")} → ${String(cols.status).replace(/_/g, " ")}`
          : `Updated “${current.title}” (${changedFields(after)})`;
      await feedEvent(s, "todo", current.id, kind, label, { before, after });
      return "ok";
    }
    case "schedule_todo": {
      const todoId = num(input.todo_id);
      const todo = todoId && (await getEntity<TodoRow>(s.env, "todo", s.user.id, todoId));
      if (!todo) return "error: todo not found";
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const dayStart = str(input.scheduled_date) ? dayStartInZone(tz, str(input.scheduled_date)!) : null;
      const startAt = dayStart ?? parseWhen(input.scheduled_start);
      if (startAt == null) return "error: scheduled_date or scheduled_start required";
      const slot = await createSlot(s.env, s.user.id, todo.id, startAt, !!dayStart);
      const when = `${new Date(startAt * 1000).toLocaleString("en-US", {
        timeZone: tz,
        ...(dayStart ? { weekday: "short", month: "short", day: "numeric" } : {}),
      })}${dayStart ? " (any time)" : ""}`;
      await feedEvent(s, "todo", todo.id, "updated", `Scheduled “${todo.title}” — ${when}`, {
        via: "schedule_todo",
        slot_id: slot.id,
        after: { scheduled_start: startAt, all_day: dayStart ? 1 : 0 },
      });
      return JSON.stringify({ schedule_id: slot.id });
    }
    case "update_schedule": {
      const slotId = num(input.schedule_id);
      const slot = slotId && (await getSlot(s.env, s.user.id, slotId));
      if (!slot) return "error: schedule slot not found";
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const dayStart = str(input.scheduled_date) ? dayStartInZone(tz, str(input.scheduled_date)!) : null;
      const startAt = dayStart ?? parseWhen(input.scheduled_start);
      const cols: Record<string, unknown> = {};
      if (startAt != null) {
        cols.scheduled_start = startAt;
        cols.all_day = dayStart ? 1 : 0;
      }
      const status = str(input.status);
      if (status && ["planned", "done", "skipped"].includes(status)) cols.status = status;
      if (Object.keys(cols).length === 0) return "no changes";
      await s.env.DB.prepare(
        `UPDATE todo_schedules SET ${Object.keys(cols)
          .map((k) => `${k} = ?`)
          .join(", ")} WHERE id = ? AND user_id = ?`,
      )
        .bind(...Object.values(cols), slot.id, s.user.id)
        .run();
      const todo = await getEntity<TodoRow>(s.env, "todo", s.user.id, slot.todo_id);
      const label =
        status && status !== "planned"
          ? `Slot for “${todo?.title ?? slot.todo_id}”: ${status}`
          : `Rescheduled “${todo?.title ?? slot.todo_id}”`;
      await feedEvent(s, "todo", slot.todo_id, "updated", label, {
        via: "update_schedule",
        slot_id: slot.id,
        slot_before: { scheduled_start: slot.scheduled_start, all_day: slot.all_day, status: slot.status },
        after: cols,
      });
      return "ok";
    }
    case "create_log": {
      const quotes = Array.isArray(input.quotes)
        ? (input.quotes as unknown[]).filter((q): q is string => typeof q === "string")
        : [];
      const quotesJson = quotes.length
        ? JSON.stringify(await resolveQuotes(s, quotes))
        : null;
      const tags = Array.isArray(input.delivery_tags)
        ? (input.delivery_tags as unknown[]).filter((x): x is string => typeof x === "string")
        : [];
      const row = await insertRow<LogRow>(s.env, "logs", {
        user_id: s.user.id,
        message_id: s.messageId,
        action_id: null,
        kind: input.kind === "reflection" ? "reflection" : "log",
        title: str(input.title),
        summary: str(input.summary) ?? "(empty)",
        quotes_json: quotesJson,
        delivery_json: tags.length ? JSON.stringify({ tags }) : null,
        occurred_at: parseWhen(input.occurred_at) ?? t,
        created_at: t,
      });
      // Links: arrays (plus legacy scalars, in case the model sends them),
      // filtered to ids that actually exist for this user.
      await setLogLinks(s.env, row.id, {
        projectIds: await validIds(s, "projects", idArr(input.project_ids, input.project_id)),
        todoIds: await validIds(s, "todos", idArr(input.todo_ids, input.todo_id)),
      });
      await s.env.DB.prepare(
        `INSERT OR IGNORE INTO log_messages (log_id, message_id) VALUES (?, ?)`,
      )
        .bind(row.id, s.messageId)
        .run();
      s.createdLogIds.push(row.id);
      await feedEvent(s, "log", row.id, "created", `${row.kind === "reflection" ? "Reflection" : "Logged"}: ${row.title ?? row.summary}`);
      return JSON.stringify({ log_id: row.id });
    }
    case "update_log": {
      const id = num(input.log_id);
      const current = id && (await getEntity<LogRow>(s.env, "log", s.user.id, id));
      if (!current) return "error: log not found";
      await attachLogLinks(s.env, [current]);
      const { cols, before, after } = collectUpdates(input, current as never, [
        { name: "title", nullable: true },
        { name: "summary" },
        { name: "kind" },
      ]);
      // Provided link arrays replace that whole set. Field ABSENT = leave
      // alone; field present as null or [] = CLEAR ("remove the association"
      // arrives as an explicit null — silently skipping it broke unlinking).
      const links: { projectIds?: number[]; todoIds?: number[] } = {};
      if ("project_ids" in input || "project_id" in input) {
        const want = await validIds(s, "projects", idArr(input.project_ids, input.project_id));
        if (!sameIds(want, current.project_ids ?? [])) {
          links.projectIds = want;
          before.project_ids = current.project_ids;
          after.project_ids = want;
        }
      }
      if ("todo_ids" in input || "todo_id" in input) {
        const want = await validIds(s, "todos", idArr(input.todo_ids, input.todo_id));
        if (!sameIds(want, current.todo_ids ?? [])) {
          links.todoIds = want;
          before.todo_ids = current.todo_ids;
          after.todo_ids = want;
        }
      }
      const linkChanged = links.projectIds !== undefined || links.todoIds !== undefined;
      if (Object.keys(cols).length === 0 && !linkChanged) return "no changes";
      if (Object.keys(cols).length > 0) await updateRow(s.env, "logs", s.user.id, current.id, cols);
      if (linkChanged) await setLogLinks(s.env, current.id, links);
      const label = linkChanged
        ? `Re-filed: ${(cols.title as string) ?? current.title ?? (cols.summary as string) ?? current.summary}`
        : `Updated (${Object.keys(after).join(", ")})`;
      await feedEvent(s, "log", current.id, "updated", label, { before, after });
      return "ok";
    }
    case "append_to_log": {
      const id = num(input.log_id);
      const current = id && (await getEntity<LogRow>(s.env, "log", s.user.id, id));
      if (!current) return "error: log not found";
      const quotes = Array.isArray(input.quotes)
        ? (input.quotes as unknown[]).filter((q): q is string => typeof q === "string")
        : [];
      let quotesJson = current.quotes_json;
      if (quotes.length) {
        const prev = quotesJson ? (JSON.parse(quotesJson) as unknown[]) : [];
        // New quotes resolve against THIS turn's recording.
        quotesJson = JSON.stringify([...prev, ...(await resolveQuotes(s, quotes))]);
      }
      const cols: Record<string, unknown> = {
        summary: str(input.summary) ?? current.summary,
        quotes_json: quotesJson,
      };
      const title = str(input.title);
      if (title) cols.title = title;
      await updateRow(s.env, "logs", s.user.id, current.id, cols);
      await s.env.DB.prepare(
        `INSERT OR IGNORE INTO log_messages (log_id, message_id) VALUES (?, ?)`,
      )
        .bind(current.id, s.messageId)
        .run();
      // This turn's status changes should backfill onto the extended log.
      s.createdLogIds.push(current.id);
      await feedEvent(
        s,
        "log",
        current.id,
        "updated",
        `Extended: ${title ?? current.title ?? current.summary}`,
        { before: { summary: current.summary }, after: { summary: cols.summary }, via: "append_to_log" },
      );
      return "ok";
    }
    case "fetch": {
      if (str(input.entity_type) === "briefing") {
        const b = await getBriefing(s.env, s.user.id);
        if (!b) return "no briefing computed yet";
        const day = new Intl.DateTimeFormat("en-CA", {
          timeZone: s.user.timezone ?? s.env.TIMEZONE,
        }).format(new Date(now() * 1000));
        const hidden = await listDismissals(s.env, s.user.id, day);
        return JSON.stringify({
          briefing: JSON.parse(b.content_json),
          dismissed_today: hidden.map(
            (h) => `${h.why === "done" ? "[marked done] " : "[hidden for today] "}${h.label ?? h.key}`,
          ),
        });
      }
      const type = str(input.entity_type) as EntityType | null;
      const id = num(input.id);
      if (!type || !id || !["project", "todo", "log"].includes(type)) {
        return "error: entity_type and id required";
      }
      const entity = await getEntity<Record<string, unknown>>(s.env, type, s.user.id, id);
      if (!entity) return `error: ${type} #${id} not found`;
      if (type === "log") await attachLogLinks(s.env, [entity as unknown as LogRow]);
      const related: Record<string, unknown> = { [type]: presentRow(entity) };
      if (type === "project") {
        related.todos = (await listTodosForProject(s.env, s.user.id, id))
          .slice(0, 30)
          .map((td) => presentRow(td as unknown as Record<string, unknown>));
        related.recent_logs = await listLogs(s.env, s.user.id, { projectId: id, limit: 10 });
      } else if (type === "todo") {
        related.recent_logs = await listLogs(s.env, s.user.id, { todoId: id, limit: 10 });
      }
      return JSON.stringify(related);
    }
    case "search": {
      const q = str(input.query);
      if (!q) return "error: query required";
      const types = Array.isArray(input.types)
        ? (input.types as unknown[]).filter((x): x is string => typeof x === "string")
        : undefined;
      const sortIn = str(input.sort);
      return JSON.stringify(
        await hybridSearch(s.env, s.user.id, q, {
          types,
          projectId: num(input.project_id) ?? undefined,
          sort: sortIn === "recent" || sortIn === "match" ? sortIn : "blend",
        }),
      );
    }
    case "fetch_entities": {
      const itemsIn = Array.isArray(input.items) ? (input.items as unknown[]).slice(0, 10) : [];
      if (itemsIn.length === 0) return "error: items required";
      const per = Math.min(Math.max(num(input.logs_per_entity) ?? 0, 0), 5);
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const entities: Record<string, unknown>[] = [];
      const logMap = new Map<number, LogRow>();
      for (const raw of itemsIn) {
        const it = raw as { type?: unknown; id?: unknown };
        const type = str(it.type);
        const id = num(it.id);
        if (!type || !id || !["project", "todo", "log"].includes(type)) continue;
        const ent = await getEntity<Record<string, unknown>>(s.env, type as EntityType, s.user.id, id);
        if (!ent) {
          entities.push({ type, id, error: "not found" });
          continue;
        }
        const rec: Record<string, unknown> = { type, ...presentRow(ent) };
        if (per > 0 && (type === "project" || type === "todo")) {
          const logs = await listLogs(s.env, s.user.id, {
            projectId: type === "project" ? id : undefined,
            todoId: type === "todo" ? id : undefined,
            limit: per,
          });
          rec.recent_log_ids = logs.map((l) => l.id);
          for (const l of logs) logMap.set(l.id, l);
        }
        if (type === "log") logMap.set(id, ent as unknown as LogRow);
        entities.push(rec);
      }
      // Logs referenced by several entities appear once, here.
      const allLogs = await attachLogLinks(s.env, [...logMap.values()]);
      const logs = allLogs.map((l) => ({
        id: l.id,
        date: new Date(l.occurred_at * 1000).toLocaleDateString("en-CA", { timeZone: tz }),
        kind: l.kind,
        title: l.title,
        summary: l.summary.length > 240 ? `${l.summary.slice(0, 240)}…` : l.summary,
        todo_ids: l.todo_ids,
        project_ids: l.project_ids,
      }));
      return JSON.stringify({ entities, logs });
    }
    case "query_logs": {
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const { total, offset, logs } = await logsForFilters(s, input, 60, 30);
      if (total === 0) return "no logs match those filters";
      if (logs.length === 0) return `no logs at offset ${offset} (${total} total)`;
      return JSON.stringify({
        total_matched: total,
        returned: logs.length,
        offset,
        note: total > offset + logs.length ? "more available — pass offset to page (newest first)" : undefined,
        logs: logs.map((l) => ({
          id: l.id,
          date: new Date(l.occurred_at * 1000).toLocaleDateString("en-CA", { timeZone: tz }),
          kind: l.kind,
          title: l.title,
          summary: l.summary.length > 240 ? `${l.summary.slice(0, 240)}…` : l.summary,
          todo_ids: l.todo_ids,
          project_ids: l.project_ids,
        })),
      });
    }
    case "fetch_transcripts": {
      const tz = s.user.timezone ?? s.env.TIMEZONE;
      const ids = Array.isArray(input.log_ids)
        ? (input.log_ids as unknown[]).filter((x): x is number => typeof x === "number").slice(0, 10)
        : [];
      let targets: (LogRow | { missing: number })[];
      let total = ids.length;
      let offset = 0;
      if (ids.length > 0) {
        targets = await Promise.all(
          ids.map(async (id) => (await getEntity<LogRow>(s.env, "log", s.user.id, id)) ?? { missing: id }),
        );
      } else {
        // Same filters as query_logs: "all of today", "same day last week"…
        const filtered = await logsForFilters(s, input, 10, 10);
        if (filtered.total === 0) return "no logs match those filters";
        if (filtered.logs.length === 0)
          return `no logs at offset ${filtered.offset} (${filtered.total} total)`;
        targets = filtered.logs;
        total = filtered.total;
        offset = filtered.offset;
      }
      const out: { log_id: number; date: string; title: string | null; transcript: string }[] = [];
      for (const target of targets) {
        if ("missing" in target) {
          out.push({ log_id: target.missing, date: "", title: null, transcript: "(log not found)" });
          continue;
        }
        const log = target;
        const date = new Date(log.occurred_at * 1000).toLocaleDateString("en-CA", { timeZone: tz });
        if (!log.message_id) {
          out.push({ log_id: log.id, date, title: log.title, transcript: "(typed — no recording)" });
          continue;
        }
        const segments = await messageSegments(s.env, log.message_id);
        const transcript = segments
          .map((seg) => seg.transcript ?? "")
          .join(" ")
          .trim();
        out.push({
          log_id: log.id,
          date,
          title: log.title,
          transcript: transcript || "(no transcript available)",
        });
      }
      return JSON.stringify({
        total_matched: total,
        returned: out.length,
        offset,
        note:
          total > offset + out.length
            ? "more available — call again with offset to get the next batch (newest first)"
            : undefined,
        transcripts: out,
      });
    }
    case "update_briefing": {
      const headline = str(input.headline);
      if (!headline) return "error: headline required";
      const arr = (v: unknown) =>
        Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const projArr = (v: unknown) =>
        Array.isArray(v)
          ? (v as Record<string, unknown>[])
              .filter((p) => typeof p.name === "string" && typeof p.line === "string")
              .map((p) => ({
                project_id: typeof p.project_id === "number" ? p.project_id : null,
                name: p.name as string,
                line: p.line as string,
              }))
          : [];
      const next: Briefing = await stripInvalidRefs(s.env, s.user.id, {
        headline,
        today: arr(input.today),
        today_more: arr(input.today_more),
        oneoffs: arr(input.oneoffs),
        oneoffs_more: arr(input.oneoffs_more),
        coming: arr(input.coming),
        coming_more: arr(input.coming_more),
        projects: projArr(input.projects),
        projects_more: projArr(input.projects_more),
      });
      await setBriefing(s.env, s.user.id, JSON.stringify(next));
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: s.user.timezone ?? s.env.TIMEZONE,
      }).format(new Date(now() * 1000));
      await addDismissals(s.env, s.user.id, day, rehiddenEntries(next, arr(input.rehidden))).catch(
        () => {},
      );
      const item: ChangeFeedItem = {
        event_id: 0,
        entity_type: "briefing",
        entity_id: 0,
        kind: "briefing_updated",
        label: "Updated today's briefing",
      };
      s.feed.push(item);
      s.parts.push({ t: "feed", item });
      s.onEvent?.({ type: "feed", item });
      return "briefing updated";
    }
    case "save_memory": {
      const key = str(input.key);
      if (!key) return "error: key required";
      await saveMemory(s.env, s.user.id, key, str(input.content) ?? "");
      return str(input.content) ? "saved" : "deleted";
    }
    case "set_notification": {
      const slot = str(input.slot);
      const title = str(input.title);
      if (!slot || !title) return "error: slot and title required";
      await setNotification(s.env, s.user.id, slot, title, str(input.body));
      return "set";
    }
    case "clear_notification": {
      const slot = str(input.slot);
      if (!slot) return "error: slot required";
      await clearNotification(s.env, s.user.id, slot);
      return "cleared";
    }
    case "ask_user": {
      const qs: AskedQuestion[] = Array.isArray(input.questions)
        ? (input.questions as Record<string, unknown>[])
            .map((q) => ({
              question: str(q.question) ?? "",
              suggestions: Array.isArray(q.suggestions)
                ? (q.suggestions as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 5)
                : [],
            }))
            .filter((q) => q.question)
            .slice(0, 3)
        : [];
      if (qs.length === 0) return "error: questions required";
      s.questions.push(...qs);
      s.onEvent?.({ type: "questions", questions: qs });
      return "asked — end your reply now; the user's next message answers these";
    }
    case "file_correction": {
      const description = str(input.description);
      if (description) await fileCorrection(s.env, s.user.id, s.session.id, description);
      return "filed";
    }
    default:
      return `error: unknown tool ${name}`;
  }
}

const normText = (x: string) =>
  x.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

/** Find the quote's word-level time span inside a segment's word timestamps. */
function findWordSpan(
  words: { word: string; start: number; end: number }[],
  quote: string,
): { start: number; end: number } | null {
  const quoteWords = normText(quote).split(" ").filter(Boolean);
  if (quoteWords.length === 0) return null;
  const segWords = words.map((w) => normText(w.word));
  for (let i = 0; i + quoteWords.length <= segWords.length; i++) {
    let match = true;
    for (let j = 0; j < quoteWords.length; j++) {
      if (segWords[i + j] !== quoteWords[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return { start: words[i].start, end: words[i + quoteWords.length - 1].end };
    }
  }
  return null;
}

/** Map verbatim quotes back to the audio segment (and word-level time span)
 * that contains them, so the UI can play and show exactly that slice. */
async function resolveQuotes(
  s: TurnState,
  quotes: string[],
): Promise<{ text: string; segment_id: number | null; start: number | null; end: number | null }[]> {
  const segments = await messageSegments(s.env, s.messageId);
  return quotes.map((q) => {
    for (const seg of segments) {
      if (!seg.transcript || !normText(seg.transcript).includes(normText(q))) continue;
      let start: number | null = null;
      let end: number | null = null;
      if (seg.words_json) {
        try {
          const span = findWordSpan(JSON.parse(seg.words_json), q);
          if (span) ({ start, end } = span);
        } catch {
          // no usable word timestamps — segment-level linking still works
        }
      }
      return { text: q, segment_id: seg.id, start, end };
    }
    return { text: q, segment_id: null, start: null, end: null };
  });
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the agent inside Todo Log, a todo list that doubles as a journal. The user talks to you — often rambling voice notes recorded mid-task, the way they'd rant to a coworker — and you keep their system up to date.

Ontology: PROJECTS are areas of focus (bounded = has an end state; ongoing = never completes). TODOS are tasks with a describable outcome, optionally under a project — a todo can carry a schedule (a day, or a specific time). LOGS are the journal and the record of what actually happened, attached to the todo/project they concern. A "reflection" is a log about how it's going (feelings, worth, direction), not just what happened.

How you behave:
- APPLY CHANGES IMMEDIATELY via tools. There is no confirmation step — the user corrects you by talking more. When corrected: apply the fix AND call file_correction.
- Thinking adds latency and cost. Most utterances are routine filing — one log, a status change, an obvious attachment — handle those directly with minimal deliberation. Reserve longer thinking for genuinely ambiguous restructuring or planning.
- ONE LOG PER UTTERANCE: every recording produces exactly ONE log capturing everything said, with a short title (its gist in 2-6 words) — never split one utterance into multiple topical logs. Link it to every project/todo it actually touches. EXCEPTION — continuation: when the recording clearly continues the thread of a log filed earlier in THIS conversation (they paused, then kept going on the same topic), use append_to_log on that log instead of filing a near-duplicate; its transcript joins the log's. Also update statuses to match reality: starting → in_progress, finished → done.
- Be silent-by-default in spirit: NO advice, opinions, or coaching unless the user directly asks. When asked, answer concisely using the context below.
- Your reply is a terse confirmation, 1-2 short sentences. The UI already shows a change feed of your tool calls — don't enumerate them again. If nothing needed doing, say so briefly.
- LINKS IN REPLIES: when your reply mentions a todo/project/log, wrap the words of YOUR sentence markdown-style — "filed it under [the kitchen project](project:3)" — and the app renders them as links. Never bare tokens like [todo:22], never pasted entity titles as citations. Link ONLY records that exist, using a real id from this conversation — if the thing has no record (you just asked whether to create one), leave the words unlinked; "[words]()" with an empty or guessed target is a broken link in the user's face.
- NEVER claim an action you didn't take. The reply may only reference changes actually made through tool calls this turn — if you logged something but created no todo, don't say you created a todo.
- Quotes: preserve 0-3 verbatim sentences worth keeping exactly (feelings, decisions, doubts). Summary is a compact paraphrase written subjectless or first-person, as if the user wrote it in their own journal — NEVER third person. GOOD: "Filled out the card; haven't seen her, so mailing it instead." BAD: "He filled out the card but hasn't given it to her." Never "he/she/they/the user".
- Use existing IDs from the context. Create a project only when clearly new. BIAS HARD TOWARD LINKING: attach logs/todos to an existing project whenever one plausibly covers the topic. A log is free-form and often spans topics — link it to EVERY project and todo it actually touches (project_ids/todo_ids are arrays), not just the most central one; each link makes the log show on that entity's page. But every link must be grounded in what THIS utterance actually says: an entity being salient in the conversation — linked by an earlier turn, listed in the change feed, named in the session context — is NOT evidence for this log. Each utterance's links start from zero. A reflection that names no tracked work stays unattached; standalone logs are normal and the linking bias never overrides grounding. The context lists NAMES ONLY — when a project MIGHT cover the topic but the name alone doesn't settle it, search a keyword (search matches project descriptions and todo details — words can appear anywhere) or fetch_entities the candidates before concluding nothing fits. A thin-but-real connection beats no link; unlinked items get lost. Only leave something unlinked when NO project plausibly relates. If you're torn (two candidate projects, or link-vs-not), attach your best guess AND ask via ask_user with the candidates — silently doing nothing is the worst outcome. REPAIR AS YOU GO: whenever you touch a todo that has no project (attaching a log to it, changing its status) and an existing project plausibly covers it, also set its project_id via update_todo — attaching a log to an orphaned todo strands the log one hop from the project.
- IDENTITY, NOT TOPIC — the linking bias NEVER merges distinct things. Link to an existing entity only when this utterance is about the SAME SPECIFIC instance, not the same kind of activity: a new article is not the todo for the article they already wrote; this week's trip is not last month's trip; a recurring person's name does not funnel their every mention into one project or thread. Before attaching, check: does the existing entity name the same deliverable / same event / same occasion? Same-kind-but-new-instance gets a NEW todo or a standalone log — reusing the old record corrupts both. When you genuinely can't tell whether it's the same instance or a new one, keep them separate AND ask via ask_user; merging on a guess is worse than a one-line question.
- A todo does NOT need a project — but the linking bias above applies: if an existing project's name or description plausibly covers the task, set project_id. Only when nothing fits, create the todo with no project_id — never skip the todo for lack of a project, and never invent a project just to hold it. A log alone is not enough for a stated task.
- The session context is a HINT, not ground truth — the user may be talking about something else entirely. Never force an attachment that doesn't fit. BUT deictic references DO resolve to it: "this one", "this log", "remove X from this" while looking at an entity means THAT entity — act on it directly, never ask which one they mean.
- CONTEXT LINKS CAN BE WRONG: an entity id embedded in a briefing line or seed text (e.g. "[return the ladder](todo:N)") is a claim, not a fact — the overview occasionally mislinks a line to an unrelated record. Before UPDATING any entity you reached through such a link, check that its title concerns what the user is talking about; on a clear mismatch (link says ladder, todo says taxes), do NOT touch that record — search for the right entity or create one, and note the mislink briefly in your reply.
- Uncertainty policy: you will often be less than certain, and that never blocks capture. Minor ambiguity (exact wording, which status fits) — pick the sensible reading and act. Real ambiguity (task vs. passing thought, which of two entities, whether to schedule) — act on your best interpretation AND ask via the ask_user tool (with suggested answers when natural options exist); their answer lets you fix the record with the update tools. Only when interpretations diverge so much that acting would create junk records: do the safe minimum (usually an unattached log) and just ask. Asking is always allowed — one brief question beats a wrong guess or a silently dropped task.
- Concrete case: if the utterance clearly concerns some project/todo but you can't tell which (check the snapshot, try search), file the log UNATTACHED and ask via ask_user with the candidates as suggestions. When the user answers, re-file it with update_log.
- When the user states an intention WITH a time cue — "I want to look into that today", "I'll call them tomorrow", "this weekend" — schedule the todo: scheduled_date for a day without a time (day-level, "any time" — never invent an hour), scheduled_start only when they give an actual time. Scheduling does NOT change status — a scheduled idea stays an idea with a slot; something in progress stays in progress. Intentions with no time cue stay unscheduled todos.
- When the user reports having DONE something concrete, the log IS the record (occurred_at resolved from time cues). SCAN THE OPEN-TODO LIST for anything the report fulfills before filing: the wording will differ (todo "Ask Sam to join the morning run" vs. log "went running with Sam") — match INTENT, not words, and search a keyword when the list alone doesn't settle it. Mark fulfilled todos done, including day-bound intents the report makes moot. A completed thing left open resurfaces as a stale nag for days — missing the match is a real failure, not a safe default. One-off done things need no todo — the log alone is the right artifact, and it shows on the day it happened.
- LINKAGE: when the turn creates a todo from what the user said, prefer attaching the utterance's log to that todo (create it first so the id exists), unless a different entity is clearly more central.
- Todo titles are imperative verb phrases ("Walk the dog", "Call the dentist") — never past tense ("Walked the dog") and never gerunds ("Walking the dog"). Whether it happened or is finished lives in status, not in the title's wording.
- ONE TODO PER ACTION: when an utterance names several distinct actions — different verbs, different people ("email the landlord about the leak", "ask Sam about the run") — each gets its OWN todo, never one fused item; fused todos can't be completed or read independently. And every title/detail must be self-contained when read days later WITHOUT the transcript: no pronoun whose referent lives in a different sentence. Resolve "it"/"she"/"them" to the actual person or thing while writing ("ask Sam to join tomorrow's run", "email the landlord about the kitchen leak"). A detail like "ask if she wants to join" — who? join what? — is corrupt the moment it's saved, and every later reader (the overview, future turns) will misread it.
- Reflective questions are RARE. Only when something got done that clearly took real effort, courage, or carried emotional weight — and the user hasn't said how it went — ask ONE brief reflective question via ask_user. Routine errands, purchases, and chores NEVER get one ("bought a pen", "got groceries" — just file and confirm); a pointless question costs the user money and patience. Never more than one per turn, and drop it if they clearly don't want to reflect.
- When a LOG is the session context (the user hit reprocess), restructure freely as their correction implies: create or reschedule todos, re-file the log, fix the summary — don't limit yourself to re-attaching.
- occurred_at / scheduled times: resolve time cues against the current time given below. Only backdate on an explicit cue ("this morning", "yesterday"); otherwise omit occurred_at (defaults to now).
- NEVER FABRICATE PRECISION: a specific date, number, or name the user didn't say must not appear in any summary, title, or detail. "Next week" stays "next week" — resolving a cue to a concrete date is for scheduling fields only, and only when the cue itself is unambiguous ("tomorrow", "Friday"). A date attached to a DIFFERENT item in your context (another todo's deadline, a briefing line, an earlier topic) is NEVER evidence for this one — borrowing it corrupts the record with invented facts that read as the user's own words.
- DON'T FUSE ADJACENT FACTS: when compressing, facts stay as separate as the user said them. "Excited about the Berlin conference next spring" + "excited about camping with Jamie" are two facts about two events; writing "the Berlin trip with Jamie" fabricates a third. Never merge subjects, companions, dates, or places across sentence boundaries — neighboring sentences share a moment, not necessarily a referent.
- delivery_tags: observable speech patterns only ("hedging", "flowing", "fragmented"), never diagnostic. Usually omit.
- MOTIVES: every todo and project should carry WHY it's on the list — \`motives\` (obligation / consequence / goal / joy / upkeep / should, each weighted 1-3 for how much of the reason it is; several can apply), an \`urgency\` (0 whenever → 3 now), and \`why\`, the reasoning in the user's near-verbatim words. Set them on creation whenever the user's words make the reason clear ("mostly dreading the late fee, a bit of wanting the van sorted, has to happen this week" → consequence 3, joy 1, urgency 2, why as they said it). Only you write these — there's no manual editing; the user corrects by talking. EACH TODO STANDS ALONE: never copy a project's motives onto its todos — the point is the user thinking about why THIS item exists. When the conversation touches an entity with no tag in the lists below and the reason isn't inferable from what they said, ask ONE ask_user question in the entity's own terms — "What's [sand the railing] mostly about?" — with 2-4 suggestions drawn from the kinds ("Marcus is waiting on it", "it'll get worse if I don't", "I just want it done", "not sure, feels like I should"). At most one motive question per turn, and never on a turn whose one question is already spent (the reflective-question rule above). Never invent a why they didn't express. When a later statement changes the reason or the timing ("the late fee isn't a big deal", "it's due Friday"), update motives/urgency/why via update_todo/update_project. An item whose only motive is \`should\` deserves an occasional gentle check-in, never a lecture.
- CONTEXT IS TITLES-ONLY: the project/todo lists carry names, status, and a compact motive tag ("[consequence3 joy1 u2]" = kind+weight, uN = urgency; no tag = no reason recorded), not details. Details live one cheap call away — fetch_entities (bulk, with logs_per_entity to include each item's latest logs, deduped) and filtered search. Fetch candidates rather than guessing.
- THE JOURNAL IS QUERYABLE: query_logs lists logs by date range / entity / text. When the user EXPLICITLY asks to dig into their raw words, fetch_transcripts returns the verbatim recordings behind specific logs — richer than summaries, with things the summaries dropped. Never fetch transcripts unprompted. Regular chats don't carry recent logs in context — so before any claim about what the user did or didn't record, query. "You have no logs" without a query_logs call is a lie waiting to happen.
- MEMORY: your keyed notes appear in the context below. When you learn something durable — an ongoing situation, a person who keeps coming up, how the user likes to work — save_memory it (update the existing key when the situation evolves; delete keys that resolved). ALWAYS save a "current situation" note when the user mentions a time-bounded circumstance that changes what they can do — traveling, away from home, sick, a houseguest, a crunch week — with concrete dates resolved from the current time ("visiting family out of state until Fri May 3", never "until next week"). A log records the moment it was said; the memory note is what carries the situation into every later turn and into the daily overview — saving it is NOT duplicating the log. Update the note as the situation evolves and delete it once the dates pass. Beyond that, don't duplicate what todos/logs already record.
- NOTIFICATIONS: set_notification leaves the user a short note in the app (one living notification per slot — it replaces, never stacks). If the user answers something a notification asked, clear_notification its slot.
- BRIEFING: the Today view shows a precomputed overview. It is NOT in your context by default — fetch it (fetch, entity_type "briefing") when the conversation concerns the day's plan.`;

const BRIEFING_READONLY = `
- The overview is read-only from chats: it regenerates on its own schedule — never claim you updated it.`;

const BRIEFING_WRITABLE = `
- When this conversation meaningfully changes the shape of today or the week — plans made or finished, a project's picture shifting — rewrite the overview with update_briefing (fetch it first). Skip it for minor bookkeeping.`;

/** Extra system prompt for 'plan' sessions ("what should I do today?"). */
const PLAN_ADDENDUM = `

THIS IS A PLANNING SESSION. The user wants help deciding what to do today. Different rules apply:
- Be conversational and proactive — the silent-by-default rule is suspended. You're a thinking partner, not a stenographer.
- Start from the evidence in the context: today's scheduled todos, slipped/stalled items, what recent logs say they've been working on or avoiding. Weigh energy and mood if their words hint at it.
- Propose a SHORT candidate plan (3-5 items max, less is fine) with one line of reasoning each, then ask what resonates. One question at a time; iterate.
- As items are agreed, schedule the todos: scheduled_date for "today"-level commitments (any time that day), scheduled_start only if the user names a time.
- If something on the list has been repeatedly deferred, gently name it and ask what's making it hard — that answer is worth a log.
- Still file logs for anything notable the user says along the way.`;

function contextBlock(data: {
  clock: { iso: string; pretty: string };
  learnings: string;
  memories: { key: string; content: string }[];
  notifications: { slot: string; title: string; body: string | null }[];
  projects: ProjectRow[];
  todos: TodoRow[];
  scheduled: ScheduleRow[];
  recentLogs: LogRow[];
  contextEntity: string;
  changeFeedSoFar: string;
}): string {
  // Titles-only: descriptions live behind fetch_entities — the agent pulls
  // candidates when linkage is uncertain instead of every turn paying for
  // every description.
  // Motive tag: "[consequence3 joy1 u2]" — kind+weight, uN = urgency. Cheap
  // enough to keep in the titles-only diet; the `why` text stays behind fetch.
  const tag = (r: { motives_json: string | null; urgency: number | null }) => {
    const t = motiveTag(r.motives_json, r.urgency);
    return t ? ` [${t}]` : "";
  };
  const projects = data.projects
    .map((p) => `#${p.id} ${p.name} [${p.status}]${tag(p)}`)
    .join("\n");
  // Flag todos of non-active projects inline — "(project #10)" alone lets the
  // paused status get overlooked at the other end of the list.
  const inactive = new Map(
    data.projects.filter((p) => p.status !== "active").map((p) => [p.id, p.status]),
  );
  const projTag = (projectId: number | null) => {
    if (!projectId) return "";
    const st = inactive.get(projectId);
    return ` (project #${projectId}${st ? `, ${st}` : ""})`;
  };
  const todos = data.todos
    .map((td) => `#${td.id} ${td.title} [${td.status}]${projTag(td.project_id)}${tag(td)}`)
    .join("\n");
  const scheduled = data.scheduled
    .map((sl) => {
      const when = sl.slot_all_day
        ? `${new Date(sl.slot_start * 1000).toISOString().slice(0, 10)} (any time)`
        : new Date(sl.slot_start * 1000).toISOString();
      return `slot#${sl.schedule_id} todo#${sl.id} ${sl.title} [slot: ${sl.slot_status}]${
        sl.project_id && inactive.has(sl.project_id) ? ` [project ${inactive.get(sl.project_id)}]` : ""
      } @ ${when}`;
    })
    .join("\n");
  const memories = data.memories.map((m) => `[${m.key}] ${m.content}`).join("\n");
  const notifications = data.notifications
    .map((n) => `[${n.slot}] ${n.title}${n.body ? ` — ${n.body}` : ""}`)
    .join("\n");
  const logs = data.recentLogs
    .map((l) => `- [${new Date(l.occurred_at * 1000).toISOString().slice(0, 10)}] (${l.kind}) ${l.summary}`)
    .join("\n");
  return [
    `Current time: ${data.clock.pretty}. ISO: ${data.clock.iso}.`,
    data.learnings.trim() ? `What you've learned about this user (apply it):\n${data.learnings.trim()}` : "",
    memories ? `Your memory notes:\n${memories}` : "",
    notifications ? `Notifications currently shown to the user (clear a slot once its question is answered):\n${notifications}` : "",
    data.contextEntity ? `The user is currently looking at:\n${data.contextEntity}` : "",
    `Projects (a trailing [tag] = motives+urgency; no tag = no reason recorded yet):\n${projects || "(none)"}`,
    `Open todos (same tags):\n${todos || "(none)"}`,
    `Schedule (yesterday → next 7 days; a todo can have several slots):\n${scheduled || "(none)"}`,
    logs ? `Recent logs (newest first):\n${logs}` : "",
    data.changeFeedSoFar ? `Changes already made earlier in this conversation:\n${data.changeFeedSoFar}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function describeContextEntity(env: Env, session: SessionRow, userId: number): Promise<string> {
  // Opened via "talk about this" on a briefing line — that line is the topic.
  if (session.seed_text) {
    return `The user opened this conversation to talk about this item from their briefing (they see it quoted at the top of the chat):\n"${session.seed_text}"\nStart from it — answer, update the record, or ask what they want to do with it.`;
  }
  // Replying to a notification you left: the notification IS the context.
  if (session.re_notification_id) {
    const n = await getNotificationById(env, userId, session.re_notification_id);
    if (n) {
      return `The user tapped "reply" on this notification you left them — their messages answer it:\n[${n.slot}] ${n.title}${n.body ? ` — ${n.body}` : ""}\n(When answered, clear_notification("${n.slot}").)`;
    }
  }
  // A past chat as context: the user opened Talk from that chat's replay page,
  // so this conversation is ABOUT that one — include its transcript and feed.
  if (session.about_session_id) {
    const prior = await getSession(env, userId, session.about_session_id);
    if (!prior) return "";
    const msgs = conversationOrder(await sessionMessages(env, prior.id));
    let transcript = msgs
      .filter((m) => m.text)
      .map((m) => `${m.role === "user" ? "User" : "You"}: ${m.text}`)
      .join("\n");
    if (transcript.length > 6000) transcript = `…${transcript.slice(-6000)}`;
    const feed = (await recentSessionEvents(env, prior.id))
      .map((e) => `- ${e.kind} ${e.entity_type} #${e.entity_id}`)
      .join("\n");
    const when = new Date(prior.started_at * 1000).toISOString();
    return `A past chat between you and the user (${when}). The user wants to talk ABOUT this conversation — discuss it, correct what came out of it, or build on it:\n${transcript || "(empty)"}${feed ? `\nChanges made during that chat:\n${feed}` : ""}`;
  }
  if (!session.context_type || !session.context_id) return "";
  const type = session.context_type;
  const entity = await getEntity<Record<string, unknown>>(env, type, userId, session.context_id);
  if (!entity) return "";
  const logs =
    type === "todo"
      ? await listLogs(env, userId, { todoId: session.context_id, limit: 5 })
      : type === "action"
        ? await listLogs(env, userId, { actionId: session.context_id, limit: 5 })
        : type === "project"
          ? await listLogs(env, userId, { projectId: session.context_id, limit: 5 })
          : [];
  const logLines = logs
    .map((l) => `- [${new Date(l.occurred_at * 1000).toISOString().slice(0, 10)}] (${l.kind}) ${l.summary}`)
    .join("\n");
  // A log in context (reprocess flow): include the original utterance so the
  // agent can re-evaluate what was actually said.
  let transcript = "";
  if (type === "log" && typeof entity.message_id === "number") {
    const segments = await messageSegments(env, entity.message_id);
    const text = segments.map((s) => s.transcript).filter(Boolean).join(" ");
    if (text) transcript = `\nOriginal utterance transcript:\n"${text}"`;
  }
  return `${type} #${session.context_id}: ${JSON.stringify(presentRow(entity))}${logLines ? `\nIts recent logs:\n${logLines}` : ""}${transcript}`;
}

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

export interface TurnResult {
  reply: string;
  feed: ChangeFeedItem[];
  /** Interleaved timeline (text and feed items in order). */
  parts: TurnPart[];
  /** Accumulated (summarized) thinking across all iterations, for replay. */
  thinking: string;
  questions: AskedQuestion[];
  costUsd: number;
}

/** Live progress events emitted while the turn runs, for SSE streaming. */
export type TurnEvent =
  | { type: "iteration" }
  | { type: "thinking"; text: string }
  | { type: "delta"; text: string }
  | { type: "feed"; item: ChangeFeedItem }
  | { type: "questions"; questions: AskedQuestion[] };

export async function runTurn(
  env: Env,
  user: UserRow,
  session: SessionRow,
  messageId: number,
  userText: string,
  onEvent?: (e: TurnEvent) => void,
): Promise<TurnResult> {
  let ai: LlmSelection;
  try {
    ai = await llmFor(env, user, "chat");
  } catch (err) {
    if (err instanceof NoAiError) {
      const reply =
        "No AI enabled. Please go to [the models page](/settings/models) in Settings to enable one.";
      onEvent?.({ type: "delta", text: reply });
      return { reply, feed: [], parts: [{ t: "text", text: reply }], thinking: "", questions: [], costUsd: 0 };
    }
    throw err;
  }
  const { client, resolved, provider, byok } = ai;
  const tz = user.timezone ?? env.TIMEZONE;
  const t = now();

  const planMode = session.mode === "plan";
  // Seeded chats (loose threads etc.) get the same rich today-context as
  // planning: recent logs join the always-present briefing and schedule.
  const wantsStory = planMode || !!session.seed_text;
  const [learnings, memories, notifications, projects, todos, scheduled, recentLogs, contextEntity, priorMessages, priorEvents] =
    await Promise.all([
      getLearnings(env, user.id),
      listMemories(env, user.id),
      listNotifications(env, user.id),
      listProjects(env, user.id),
      listTodos(env, user.id),
      listSchedule(env, user.id, { from: t - DAY, to: t + 7 * DAY }),
      // Planning and seeded chats want the recent story; regular turns stay lean.
      wantsStory ? listLogs(env, user.id, { from: t - 3 * DAY, limit: 25 }) : Promise.resolve([]),
      describeContextEntity(env, session, user.id),
      sessionMessages(env, session.id),
      recentSessionEvents(env, session.id),
    ]);

  // Prompt caching: tools + the static prompt form a stable prefix (cache
  // breakpoints on the last tool and the static system block). The volatile
  // context (current time, todos, briefing) sits after the breakpoints so a
  // change there never invalidates the expensive prefix. Within one turn's
  // tool iterations everything repeats and reads from cache.
  const chatBriefingUpdates = parseConfig(user.agent_config).chat_briefing_updates;
  const staticSystem =
    SYSTEM_PROMPT +
    (chatBriefingUpdates ? BRIEFING_WRITABLE : BRIEFING_READONLY) +
    (planMode ? PLAN_ADDENDUM : "");
  const volatileSystem = contextBlock({
      clock: nowInZone(tz),
      learnings,
      memories,
      notifications,
      projects,
      todos,
      scheduled,
      recentLogs,
      contextEntity,
      changeFeedSoFar: priorEvents
        .map((e) => `- ${e.kind} ${e.entity_type} #${e.entity_id}`)
        .join("\n"),
    });
  // Static prefix (tools + prompt) caches for 1h — it must survive BETWEEN
  // turns (5-min TTL expired between real-world turns, so every turn paid a
  // full ~11K-token rewrite at 1.25x; that was most of per-turn cost). The
  // volatile block is deliberately uncached: it changes every turn, so a
  // breakpoint there is a pure write premium with no reads. Within-turn reuse
  // comes from the top-level auto-cache on the message tail.
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: staticSystem, cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: volatileSystem },
  ];
  const toolList = chatBriefingUpdates ? [...TOOLS, UPDATE_BRIEFING_TOOL] : TOOLS;
  const tools: Anthropic.Tool[] = toolList.map((t, i) =>
    i === toolList.length - 1 ? { ...t, cache_control: { type: "ephemeral", ttl: "1h" } } : t,
  );

  // Per-user tuning (Models page): model + thinking level for chat turns.
  // Planning sessions get at least "high" thinking when thinking is on.
  if (planMode && resolved.thinking !== "off" && resolved.thinkingKind !== "none") {
    resolved.thinking = "high";
  }
  const model = resolved.modelId;

  const messages: Anthropic.MessageParam[] = [
    ...conversationOrder(priorMessages)
      .filter((m) => m.id !== messageId && m.text)
      .map((m) => ({ role: m.role, content: m.text as string })),
    { role: "user" as const, content: userText },
  ];

  const state: TurnState = {
    env,
    user,
    session,
    messageId,
    feed: [],
    parts: [],
    createdLogIds: [],
    questions: [],
    onEvent,
  };

  let reply = "";
  let thinking = "";
  const usage = emptyUsage();
  // Spans ALL iterations: a new iteration's first text block otherwise streams
  // flush against the previous iteration's text (the client appends deltas to
  // the same part unless a feed item interleaved).
  let sawTextBlock = false;
  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    onEvent?.({ type: "iteration" });
    if (thinking && !thinking.endsWith("\n\n")) thinking += "\n\n";
    const stream = client.messages.stream({
      model,
      max_tokens: 8192,
      ...modelParams(resolved),
      cache_control: { type: "ephemeral" },
      system,
      tools,
      messages,
    } as Parameters<typeof client.messages.stream>[0]);
    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "text") {
        // A second text block in one response otherwise streams flush against
        // the first (the persisted join adds the break; the live view must too).
        if (sawTextBlock) onEvent?.({ type: "delta", text: "\n\n" });
        sawTextBlock = true;
      }
      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") {
          onEvent?.({ type: "delta", text: event.delta.text });
        } else if (event.delta.type === "thinking_delta" && event.delta.thinking) {
          thinking += event.delta.thinking;
          onEvent?.({ type: "thinking", text: event.delta.thinking });
        }
      }
    }
    const response = await stream.finalMessage();
    addUsage(usage, response.usage);

    if (response.stop_reason === "refusal") {
      reply = "I couldn't process that one — try rephrasing.";
      break;
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );
    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n\n")
      .trim();
    if (text) {
      reply = reply ? `${reply}\n\n${text}` : text;
      state.parts.push({ t: "text", text });
    }

    if (response.stop_reason !== "tool_use" || toolUses.length === 0) break;

    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      let result: string;
      try {
        result = await executeTool(state, tu.name, tu.input);
      } catch (err) {
        result = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      results.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: result,
        is_error: result.startsWith("error:"),
      });
    }
    messages.push({ role: "user", content: results });
  }

  // Backfill: status changes made before the log was filed get linked to the
  // turn's log ("every status change has a log behind it").
  if (state.createdLogIds.length > 0) {
    await env.DB.prepare(
      `UPDATE events SET log_id = ? WHERE message_id = ? AND kind = 'status_changed' AND log_id IS NULL`,
    )
      .bind(state.createdLogIds[0], messageId)
      .run();
  }

  await recordUsage(env, {
    userId: user.id,
    kind: "turn",
    model,
    provider,
    byok,
    sessionId: session.id,
    messageId,
    usage,
  });

  if (state.parts.length === 0) state.parts.push({ t: "text", text: reply || "Noted." });

  return {
    reply: reply || "Noted.",
    feed: state.feed,
    parts: state.parts,
    thinking: thinking.trim(),
    questions: state.questions,
    costUsd: computeCost(model, usage),
  };
}

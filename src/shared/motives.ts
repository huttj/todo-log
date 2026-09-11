// Motives: why a todo or project is on the list. Shared by the worker (agent
// tools, briefing, search) and the app (chips, filters). Pure TS — no DOM, no
// worker types — so both tsconfigs can pull it in through a relative import.
//
// A motive is a kind + a weight (how much of the reason it is). Several can
// apply. Urgency lives once per entity (it's about timing, not reason). The
// derived score pre-sorts lists; it is never stored — the product promise is
// chips and words, not ranks.

export type MotiveKind = "obligation" | "consequence" | "goal" | "joy" | "upkeep" | "should";
export type MotiveWeight = 1 | 2 | 3;

export interface Motive {
  kind: MotiveKind;
  weight: MotiveWeight;
}

/** Canonical order — also the order chips render in. */
export const MOTIVE_KINDS: { kind: MotiveKind; label: string; gloss: string }[] = [
  { kind: "obligation", label: "obligation", gloss: "someone else is counting on me" },
  { kind: "consequence", label: "consequence", gloss: "it'll cost or hurt if I don't" },
  { kind: "goal", label: "goal", gloss: "moves a goal I chose" },
  { kind: "joy", label: "joy", gloss: "I want to — fun, curiosity" },
  { kind: "upkeep", label: "upkeep", gloss: "keeps life running" },
  { kind: "should", label: "should", gloss: "I feel I ought to, no clear reason" },
];

export const WEIGHT_WORDS: Record<MotiveWeight, string> = {
  1: "slight pull",
  2: "real",
  3: "strong",
};

/** Index = urgency value 0..3. */
export const URGENCY_WORDS = ["whenever", "soon-ish", "this week", "now"] as const;

const KIND_ORDER = new Map(MOTIVE_KINDS.map((k, i) => [k.kind, i]));

export function isMotiveKind(v: unknown): v is MotiveKind {
  return typeof v === "string" && KIND_ORDER.has(v as MotiveKind);
}

export function clampWeight(v: unknown): MotiveWeight | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  const w = Math.round(n);
  return w >= 1 && w <= 3 ? (w as MotiveWeight) : null;
}

/** 0 is a valid urgency ("whenever") — callers must test `!= null`, never truthiness. */
export function clampUrgency(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(3, Math.max(0, Math.round(n)));
}

/** Tolerant parser: accepts a JSON string or an already-parsed array. Drops
 * unknown kinds and unusable weights, dedupes kinds (max weight wins), and
 * returns [] for anything unparseable. Output is in canonical kind order. */
export function parseMotives(input: string | unknown[] | null | undefined): Motive[] {
  let arr: unknown[] = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === "string" && input.trim()) {
    try {
      const parsed: unknown = JSON.parse(input);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      return [];
    }
  }
  const best = new Map<MotiveKind, MotiveWeight>();
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const { kind, weight } = item as { kind?: unknown; weight?: unknown };
    if (!isMotiveKind(kind)) continue;
    const w = clampWeight(weight) ?? 2;
    const prev = best.get(kind);
    if (prev == null || w > prev) best.set(kind, w);
  }
  return [...best.entries()]
    .map(([kind, weight]) => ({ kind, weight }))
    .sort((a, b) => (KIND_ORDER.get(a.kind) ?? 0) - (KIND_ORDER.get(b.kind) ?? 0));
}

/** Deterministic JSON for storage (sorted, deduped); null when empty so the
 * agent's "same value → no event" comparison works on the string. */
export function canonicalMotives(motives: Motive[]): string | null {
  const clean = parseMotives(motives);
  return clean.length ? JSON.stringify(clean) : null;
}

/** Derived sort key: 2·urgency + Σ weights. Never stored. */
export function scoreOf(motives: Motive[], urgency: number | null | undefined): number {
  const u = urgency ?? 0;
  return 2 * u + motives.reduce((sum, m) => sum + m.weight, 0);
}

/** Compact prompt tag: "consequence3 joy1 u2". Empty string when nothing set. */
export function motiveTag(motivesJson: string | null | undefined, urgency: number | null | undefined): string {
  const parts = parseMotives(motivesJson).map((m) => `${m.kind}${m.weight}`);
  if (urgency != null) parts.push(`u${urgency}`);
  return parts.join(" ");
}

/** Kind words spelled out for embeddings and keyword search: "consequence, joy". */
export function motiveWords(motivesJson: string | null | undefined): string {
  return parseMotives(motivesJson)
    .map((m) => m.kind)
    .join(", ");
}

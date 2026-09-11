// Motive filter bar + URL-backed hook. Kinds OR together; "urgent" ANDs on
// top (urgency ≥ 2). State lives in the query string (?m=joy,goal&u=1) so a
// filtered view is linkable and survives navigation within a page.
import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import {
  MOTIVE_KINDS,
  isMotiveKind,
  parseMotives,
  scoreOf,
  type MotiveKind,
} from "../../shared/motives";

interface Motivated {
  motives_json?: string | null;
  urgency?: number | null;
}

export function useMotiveFilter() {
  const [params, setParams] = useSearchParams();
  const kinds = new Set(
    (params.get("m") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(isMotiveKind),
  );
  const urgent = params.get("u") === "1";

  const write = useCallback(
    (nextKinds: Set<MotiveKind>, nextUrgent: boolean) => {
      // Copy so sibling params (q, sort) survive.
      const next = new URLSearchParams(params);
      if (nextKinds.size) next.set("m", [...nextKinds].join(","));
      else next.delete("m");
      if (nextUrgent) next.set("u", "1");
      else next.delete("u");
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const matches = (e: Motivated) => {
    const motives = parseMotives(e.motives_json);
    const kindOk = kinds.size === 0 || motives.some((m) => kinds.has(m.kind));
    const urgentOk = !urgent || (e.urgency ?? 0) >= 2;
    return kindOk && urgentOk;
  };

  return {
    kinds,
    urgent,
    active: kinds.size > 0 || urgent,
    matches,
    toggleKind: (k: MotiveKind) => {
      const next = new Set(kinds);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      write(next, urgent);
    },
    toggleUrgent: () => write(kinds, !urgent),
    clear: () => write(new Set(), false),
  };
}

/** Stable sort by derived score, highest first; ties keep the incoming order. */
export function byScore<T extends Motivated>(list: T[]): T[] {
  return [...list].sort(
    (a, b) => scoreOf(parseMotives(b.motives_json), b.urgency) - scoreOf(parseMotives(a.motives_json), a.urgency),
  );
}

/** The bar. Hidden when nothing in `items` carries a motive or urgency — no
 * dead controls on an untagged list. */
export default function MotiveFilter(props: { items: Motivated[] }) {
  const f = useMotiveFilter();
  const anyTagged = props.items.some((i) => parseMotives(i.motives_json).length > 0 || (i.urgency ?? 0) >= 1);
  if (!anyTagged && !f.active) return null;
  return (
    <div className="motive-filter" role="group" aria-label="Filter by motive">
      {MOTIVE_KINDS.map((k) => (
        <button
          key={k.kind}
          type="button"
          className={`motive-chip toggle ${f.kinds.has(k.kind) ? "on" : ""}`}
          title={k.gloss}
          onClick={() => f.toggleKind(k.kind)}
        >
          {k.label}
        </button>
      ))}
      <button
        type="button"
        className={`motive-chip toggle urgent ${f.urgent ? "on" : ""}`}
        title="urgency: this week or now"
        onClick={f.toggleUrgent}
      >
        urgent
      </button>
      {f.active && (
        <button type="button" className="motive-chip toggle clear" onClick={f.clear}>
          clear
        </button>
      )}
    </div>
  );
}

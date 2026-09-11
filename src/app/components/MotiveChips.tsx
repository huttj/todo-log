// Motive chips: one per motive, weight shown by chip style (w1 outlined,
// w2 filled, w3 filled + bold), plus an urgency chip when urgency ≥ 1.
// Renders nothing when there's nothing to show — callers can drop it in
// unconditionally.
import { MOTIVE_KINDS, URGENCY_WORDS, WEIGHT_WORDS, parseMotives } from "../../shared/motives";

const LABEL = new Map(MOTIVE_KINDS.map((k) => [k.kind, k]));

export default function MotiveChips(props: { motives_json?: string | null; urgency?: number | null }) {
  const motives = parseMotives(props.motives_json);
  const urgency = props.urgency ?? null;
  if (motives.length === 0 && (urgency == null || urgency < 1)) return null;
  return (
    <span className="motive-chips">
      {motives.map((m) => {
        const k = LABEL.get(m.kind);
        return (
          <span key={m.kind} className={`motive-chip w${m.weight}`} title={`${k?.gloss ?? m.kind} (${WEIGHT_WORDS[m.weight]})`}>
            {k?.label ?? m.kind}
          </span>
        );
      })}
      {urgency != null && urgency >= 1 && (
        <span className={`motive-chip urgent u${urgency}`} title={`urgency: ${URGENCY_WORDS[urgency]}`}>
          {URGENCY_WORDS[urgency]}
        </span>
      )}
    </span>
  );
}

// "Why it's here" on a todo or project page: motive chips + the reasoning in
// the user's own words. Agent-written only — the empty state points at talk.
import MotiveChips from "./MotiveChips";
import { parseMotives } from "../../shared/motives";

export default function WhyBlock(props: {
  motives_json?: string | null;
  urgency?: number | null;
  why?: string | null;
}) {
  const hasChips = parseMotives(props.motives_json).length > 0 || (props.urgency ?? 0) >= 1;
  if (!hasChips && !props.why) {
    return <p className="why-empty">No reason recorded yet — talk about why it's on the list.</p>;
  }
  return (
    <div className="why-block">
      <MotiveChips motives_json={props.motives_json} urgency={props.urgency} />
      {props.why && <p className="why-text">{props.why}</p>}
    </div>
  );
}

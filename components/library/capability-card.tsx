import Link from "next/link";
import type { CapabilityRow } from "../../lib/library/queries";
import { typeLabel, usageLabel } from "../../lib/library/labels";
import { displaySerial } from "../../lib/library/serial";
import { getDict, type Locale } from "../../lib/i18n";
import { ScoreBadge } from "../capability/score-badge";
import { TagList } from "../capability/tag-list";
import { SharedTitle } from "./shared-title";

/** Tags shown on a card before the `+N` remainder (M3.8 decision 4, carried over from the list row). */
const CARD_TAGS = 3;
/** Points shown on a wide card. */
const CARD_POINTS = 3;

/** What the card can do for you: the public card's "you say X → it does Y" lines, else the summary points. */
function cardPoints(row: CapabilityRow): Array<{ label: string; text: string }> {
  const points = row.publicCard?.does.map((d) => ({ label: d.trigger, text: d.result })) ?? row.summaryPoints;
  return points.slice(0, CARD_POINTS);
}

/** A top-scored live card with points to show asks for two columns; `packWide` decides who gets them. */
export function wantsWide(row: CapabilityRow): boolean {
  return row.score === 5 && row.status === "active" && cardPoints(row).length > 0;
}

/**
 * One capability in the library grid, set like a catalogue card: the serial on a ruled head line,
 * then the title and one line on what it is for (owner rulings 2026-10-08: one card per
 * capability, no screenshot on it; 2026-11-14: what it can do for me comes first). A `wide` card
 * adds what it does. A search adds which parts of the card the query hit. The foot holds tags and
 * age. The whole card is one link.
 */
export function CapabilityCard({ row, locale, relativeTime, wide = false }: { row: CapabilityRow; locale: Locale; relativeTime: string; wide?: boolean }) {
  const dict = getDict(locale);
  const serial = displaySerial(row.verdict, row.type, row.serial);
  const muted = row.status !== "active";
  const reasons = row.matchedBy ?? [];
  const lead = row.publicCard?.hook ?? row.summary;
  const points = wide ? cardPoints(row) : [];
  return (
    <Link className="cap-card" href={`/library/${row.id}`} data-muted={muted ? "" : undefined}>
      <div className="cap-card__head">
        {serial && <span className="cap-card__serial">{serial}</span>}
        <span className="cap-card__kind">{typeLabel(row.type, locale)} · {usageLabel(row.usage, locale)}</span>
        <span className="cap-card__badges">
          {row.status === "deprecated" && <span className="badge badge--status-deprecated">{dict.statusBadge.deprecated}</span>}
          {row.status === "superseded" && <span className="badge badge--status-superseded">{dict.statusBadge.supersededGeneric}</span>}
          {row.hasDeepAnalysis && <span className="badge badge--deep" title={dict.deepAnalysis.badgeAria}>{dict.deepAnalysis.badge}</span>}
          <ScoreBadge score={row.score} reason={row.scoreReason} locale={locale} />
        </span>
      </div>
      <div className="cap-card__body">
        <div className="cap-card__lead">
          <SharedTitle id={row.id}>
            <h2 className="cap-card__title">{row.title}</h2>
          </SharedTitle>
          {lead.trim() !== "" && <p className="cap-card__summary">{lead}</p>}
        </div>
        {points.length > 0 && (
          <ul className="cap-card__points">
            {points.map((point) => (
              <li key={point.label}>
                <span className="cap-card__point-label">{point.label}</span>
                <span className="cap-card__point-text">{point.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {reasons.length > 0 && (
        <p className="cap-card__match">
          <span className="cap-card__match-label">{dict.library.matchedLabel}</span>
          {reasons.map((reason) => (
            <span key={reason} className="cap-card__reason">{dict.library.matchReason[reason]}</span>
          ))}
        </p>
      )}
      <div className="cap-card__foot">
        <TagList tags={row.tags} max={CARD_TAGS} quiet />
        <span className="cap-card__age">{relativeTime}</span>
      </div>
    </Link>
  );
}

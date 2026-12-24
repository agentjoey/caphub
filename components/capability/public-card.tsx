import type { StoredPublicCard } from "../../lib/analysis/card";
import { getDict, type Locale } from "../../lib/i18n";
import { joinClauses } from "../../lib/text/join-clauses";

function Bullets({ title, items }: { title: string; items: string[] }) {
  return (
    <div className="public-card__block">
      <h3 className="public-card__label">{title}</h3>
      <ul className="public-card__list">
        {items.map((item, i) => <li key={i}>{item}</li>)}
      </ul>
    </div>
  );
}

/** The structured public card (A1-4): shown first on the owner's detail pages. Renders nothing without a card. */
export function PublicCard({ card, locale = "zh" }: { card: StoredPublicCard | null | undefined; locale?: Locale }) {
  if (!card) return null;
  const t = getDict(locale).detail.publicCard;
  return (
    <section className="panel public-card">
      <p className="public-card__hook">{card.hook}</p>
      <div className="public-card__block">
        <h3 className="public-card__label">{t.does}</h3>
        <ul className="public-card__list">
          {card.does.map((d, i) => <li key={i}>{d.trigger} → {d.result}</li>)}
        </ul>
      </div>
      <Bullets title={t.verified} items={card.verified} />
      <div className="public-card__fit">
        <div><h3 className="public-card__label">{t.goodFor}</h3><p>{joinClauses(card.good_for, t.listSeparator)}</p></div>
        <div><h3 className="public-card__label">{t.notFor}</h3><p>{joinClauses(card.not_for, t.listSeparator)}</p></div>
      </div>
      <div className="public-card__block">
        <h3 className="public-card__label">{t.setup}</h3>
        <p><span className="badge">{card.setup === "ready" ? t.setupReady : t.setupConfig}</span></p>
      </div>
      {card.cautions.length > 0 && <Bullets title={t.cautions} items={card.cautions} />}
      {card.usage.length > 0 && (
        <div className="public-card__block">
          <h3 className="public-card__label">{t.usage}</h3>
          <ul className="public-card__usage">
            {card.usage.map((u, i) => (
              <li key={i}>
                <span className="public-card__basis" data-basis={u.basis}>{u.basis === "source" ? t.basisSource : t.basisInferred}</span>
                {u.kind === "step" ? <span>{u.text}</span> : <code>{u.text}</code>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

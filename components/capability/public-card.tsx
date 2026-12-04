import type { StoredPublicCard } from "../../lib/analysis/card";

// Section labels mirror the Telegram version (lib/telegram/public-card-format.ts, R8); the card
// text itself is Chinese-only, so the labels are not routed through the locale dictionary.
const SETUP_LABEL: Record<StoredPublicCard["setup"], string> = { ready: "装上即用", config: "要配置" };
const BASIS_LABEL: Record<StoredPublicCard["usage"][number]["basis"], string> = { source: "原文", inferred: "推断" };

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
export function PublicCard({ card }: { card: StoredPublicCard | null | undefined }) {
  if (!card) return null;
  return (
    <section className="panel public-card">
      <p className="public-card__hook">{card.hook}</p>
      <div className="public-card__block">
        <h3 className="public-card__label">能帮你干什么</h3>
        <ul className="public-card__list">
          {card.does.map((d, i) => <li key={i}>{d.trigger} → {d.result}</li>)}
        </ul>
      </div>
      <Bullets title="验证结论" items={card.verified} />
      <div className="public-card__fit">
        <div><h3 className="public-card__label">适合</h3><p>{card.good_for.join("、")}</p></div>
        <div><h3 className="public-card__label">不适合</h3><p>{card.not_for.join("、")}</p></div>
      </div>
      <div className="public-card__block">
        <h3 className="public-card__label">上手成本</h3>
        <p><span className="badge">{SETUP_LABEL[card.setup]}</span></p>
      </div>
      {card.cautions.length > 0 && <Bullets title="注意" items={card.cautions} />}
      {card.usage.length > 0 && (
        <div className="public-card__block">
          <h3 className="public-card__label">用法</h3>
          <ul className="public-card__usage">
            {card.usage.map((u, i) => (
              <li key={i}>
                <span className="public-card__basis" data-basis={u.basis}>{BASIS_LABEL[u.basis]}</span>
                {u.kind === "step" ? <span>{u.text}</span> : <code>{u.text}</code>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

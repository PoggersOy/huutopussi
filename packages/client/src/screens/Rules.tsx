/**
 * Rules ("Peliohjeet"): a standalone, always-accurate rules reference reachable
 * from the front page. Two halves:
 *   1. A friendly "how the game works" walkthrough (objective → cards → bidding
 *      → exchange → play → marriages → scoring) — the shared narrative common to
 *      both rulesets.
 *   2. A ruleset explorer: pick a preset (Illisoft 2002 / päämuoto) and a table
 *      size, and see the EXACT settings that will be played — rendered by the
 *      same <RuleSections> the lobby uses, from the real preset configs. So this
 *      page can never drift from what the engine actually does.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ConnectionPill } from '../components/ConnectionPill';
import { DEFAULT_CONFIG, RuleSections } from '../rules';

/** The A 10 K Q J 9 8 7 6 rank order (10 beats the King — a classic gotcha). */
const RANK_ORDER = ['A', '10', 'K', 'Q', 'J', '9', '8', '7', '6'] as const;

/** Marriage / trump-declaration values, hearts-high (the default order). */
const SUIT_VALUES: ReadonlyArray<{ symbol: string; color: string; value: number }> = [
  { symbol: '♥', color: 'var(--suit-red)', value: 100 },
  { symbol: '♦', color: 'var(--suit-blue)', value: 80 },
  { symbol: '♣', color: 'var(--suit-green)', value: 60 },
  { symbol: '♠', color: 'var(--suit-black)', value: 40 },
];

/**
 * How-to steps, in play order. Keys are written out in full (not built from a
 * slug) so the i18n completeness sweep sees them referenced. The `cards` step
 * renders the extra rank/suit visuals below its text.
 */
const STEPS: ReadonlyArray<{ icon: string; title: string; body: string; visual?: 'cards' }> = [
  { icon: '🎯', title: 'rulesPage.how.objective.title', body: 'rulesPage.how.objective.body' },
  {
    icon: '🃏',
    title: 'rulesPage.how.cards.title',
    body: 'rulesPage.how.cards.body',
    visual: 'cards',
  },
  { icon: '📣', title: 'rulesPage.how.bidding.title', body: 'rulesPage.how.bidding.body' },
  { icon: '🔄', title: 'rulesPage.how.exchange.title', body: 'rulesPage.how.exchange.body' },
  { icon: '🖐️', title: 'rulesPage.how.play.title', body: 'rulesPage.how.play.body' },
  { icon: '💍', title: 'rulesPage.how.marriage.title', body: 'rulesPage.how.marriage.body' },
  { icon: '🧮', title: 'rulesPage.how.scoring.title', body: 'rulesPage.how.scoring.body' },
];

const CARD_POINTS: ReadonlyArray<[string, number]> = [
  ['rulesPage.points.A', 11],
  ['rulesPage.points.ten', 10],
  ['rulesPage.points.K', 4],
  ['rulesPage.points.Q', 3],
  ['rulesPage.points.J', 2],
  ['rulesPage.points.low', 0],
  ['rulesPage.points.lastTrick', 20],
];

/** Players, hand size, how cards change hands. */
const MODES: ReadonlyArray<[number, number, string]> = [
  [2, 11, 'rulesPage.modes.two'],
  [3, 11, 'rulesPage.modes.three'],
  [4, 9, 'rulesPage.modes.four'],
];

const FAQ: ReadonlyArray<[string, string]> = [
  ['rulesPage.faq.minBidQ', 'rulesPage.faq.minBidA'],
  ['rulesPage.faq.tenQ', 'rulesPage.faq.tenA'],
  ['rulesPage.faq.allPassQ', 'rulesPage.faq.allPassA'],
  ['rulesPage.faq.noTricksQ', 'rulesPage.faq.noTricksA'],
];

/**
 * Reference tables, a worked example and common questions. The same content is
 * pre-rendered for search engines by scripts/prerender-seo.mjs.
 */
function RulesReference() {
  const { t } = useTranslation();
  return (
    <>
      <section className="panel stack">
        <h2 className="mode-card__title">{t('rulesPage.points.title')}</h2>
        <table className="rules-table">
          <thead>
            <tr>
              <th>{t('rulesPage.points.card')}</th>
              <th>{t('rulesPage.points.value')}</th>
            </tr>
          </thead>
          <tbody>
            {CARD_POINTS.map(([key, points]) => (
              <tr key={key}>
                <td>{t(key)}</td>
                <td>{points}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="dim">{t('rulesPage.points.note')}</p>
      </section>

      <section className="panel stack">
        <h2 className="mode-card__title">{t('rulesPage.example.title')}</h2>
        <p className="dim">{t('rulesPage.example.bid')}</p>
        <p className="dim">{t('rulesPage.example.made')}</p>
        <p className="dim">{t('rulesPage.example.missed')}</p>
      </section>

      <section className="panel stack">
        <h2 className="mode-card__title">{t('rulesPage.modes.title')}</h2>
        <table className="rules-table rules-table--text">
          <thead>
            <tr>
              <th>{t('rulesPage.modes.players')}</th>
              <th>{t('rulesPage.modes.hand')}</th>
              <th>{t('rulesPage.modes.extra')}</th>
            </tr>
          </thead>
          <tbody>
            {MODES.map(([n, hand, key]) => (
              <tr key={key}>
                <td>{n}</td>
                <td>{hand}</td>
                <td>{t(key)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel stack">
        <h2 className="mode-card__title">{t('rulesPage.faq.title')}</h2>
        {FAQ.map(([q, a]) => (
          <div key={q}>
            <h3 className="rules-faq__q">{t(q)}</h3>
            <p className="dim">{t(a)}</p>
          </div>
        ))}
      </section>
    </>
  );
}

export function Rules() {
  const { t } = useTranslation();
  const [players, setPlayers] = useState<2 | 3 | 4>(4);

  return (
    <div className="screen">
      <header className="screen__top">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h1>{t('rulesPage.title')}</h1>
          <ConnectionPill />
        </div>
        <p className="dim">{t('rulesPage.intro')}</p>
      </header>

      <main className="screen__main">
        {/* 1 — Friendly walkthrough, shared by both rulesets. */}
        <h2 className="home-heading">{t('rulesPage.howTitle')}</h2>
        {STEPS.map((step) => (
          <section key={step.title} className="mode-card">
            <div className="mode-card__head">
              <span className="mode-card__icon" aria-hidden="true">
                {step.icon}
              </span>
              <div className="mode-card__text">
                <h3 className="mode-card__title">{t(step.title)}</h3>
                <p className="dim mode-card__desc">{t(step.body)}</p>
              </div>
            </div>
            {step.visual === 'cards' && (
              <div className="stack" style={{ gap: 'var(--space-3)' }}>
                <div className="stack" style={{ gap: 'var(--space-1)' }}>
                  <span className="dim rules-cap">{t('rulesPage.rankOrder')}</span>
                  <div className="rank-strip">
                    <span className="rank-strip__end">{t('rulesPage.strongest')}</span>
                    {RANK_ORDER.map((r) => (
                      <span key={r} className="rank-pill">
                        {r}
                      </span>
                    ))}
                    <span className="rank-strip__end">{t('rulesPage.weakest')}</span>
                  </div>
                </div>
                <div className="stack" style={{ gap: 'var(--space-1)' }}>
                  <span className="dim rules-cap">{t('rulesPage.suitValues')}</span>
                  <div className="suit-values">
                    {SUIT_VALUES.map((s) => (
                      <span key={s.symbol} className="suit-chip">
                        <span className="suit-chip__symbol" style={{ color: s.color }}>
                          {s.symbol}
                        </span>
                        {s.value}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>
        ))}

        <RulesReference />

        {/* 2 — Ruleset explorer: exact default settings for the chosen size. */}
        <h2 className="home-heading">{t('rulesPage.settingsTitle')}</h2>
        <section className="panel stack">
          <p className="dim">{t('rulesPage.settingsIntro')}</p>

          <div className="stack">
            <span className="dim">{t('config.players')}</span>
            <div className="seg">
              {([2, 3, 4] as const).map((n) => (
                <button
                  type="button"
                  key={n}
                  className="seg__opt"
                  aria-pressed={players === n}
                  onClick={() => setPlayers(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>

          <RuleSections config={{ ...DEFAULT_CONFIG, players }} />

          <p className="dim rules-cap">{t('rulesPage.hostNote')}</p>
        </section>
      </main>

      <footer className="screen__bottom">
        <Link className="btn" style={{ width: '100%' }} to="/">
          {t('common.back')}
        </Link>
      </footer>
    </div>
  );
}

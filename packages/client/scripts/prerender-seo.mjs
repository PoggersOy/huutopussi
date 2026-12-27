import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const packageDir = resolve(scriptDir, '..');
const distDir = resolve(process.argv[2] ?? join(packageDir, 'dist'));
const pages = JSON.parse(readFileSync(join(packageDir, 'src', 'seo-pages.json'), 'utf8'));
const copy = Object.fromEntries(
  ['fi', 'en'].map((lang) => [
    lang,
    JSON.parse(readFileSync(join(packageDir, 'src', 'i18n', `${lang}.json`), 'utf8')),
  ]),
);
const fi = copy.fi;

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const rulesSteps = ['objective', 'cards', 'bidding', 'exchange', 'play', 'marriage', 'scoring'];

/** Same figures as RulesReference in src/screens/Rules.tsx. */
const cardPoints = [
  ['A', 11],
  ['ten', 10],
  ['K', 4],
  ['Q', 3],
  ['J', 2],
  ['low', 0],
  ['lastTrick', 20],
];
const modes = [
  [2, 11, 'two'],
  [3, 11, 'three'],
  [4, 9, 'four'],
];
const faq = ['minBid', 'ten', 'allPass', 'noTricks'];

const extra = {
  fi: {
    rank: 'Ässä, 10, kuningas, rouva, jätkä, 9, 8, 7, 6. Kymppi voittaa kuninkaan.',
    suits: 'Hertta 100, ruutu 80, risti 60 ja pata 40 pistettä.',
    rulesNav: 'Jatka Huutopussin pelaamiseen tai opetteluun',
    homeNav: 'Huutopussin ohjeet',
    links: [
      ['/opettele', 'Opettele Huutopussia ohjatusti'],
      ['/', 'Pelaa Huutopussia verkossa'],
      ['/en/rules', 'Huutopussi rules in English'],
    ],
    homeLinks: [
      ['/saannot', 'Huutopussin säännöt'],
      ['/opettele', 'Opettele pelaamaan Huutopussia'],
      ['/en', 'In English'],
    ],
  },
  en: {
    rank: 'Ace, 10, king, queen, jack, 9, 8, 7, 6. The ten beats the king.',
    suits: 'Hearts 100, diamonds 80, clubs 60 and spades 40 points.',
    rulesNav: 'Continue to the game',
    homeNav: 'Huutopussi guides',
    links: [
      ['/en', 'Play Huutopussi online'],
      ['/saannot', 'Säännöt suomeksi'],
    ],
    homeLinks: [
      ['/en/rules', 'Huutopussi rules'],
      ['/', 'Suomeksi'],
    ],
  },
};

const row = (tag, cells) =>
  `<tr>${cells.map((c) => `<${tag}>${escapeHtml(c)}</${tag}>`).join('')}</tr>`;
const nav = (label, links) => `
        <nav aria-label="${escapeHtml(label)}">
          ${links.map(([href, text]) => `<a href="${href}">${escapeHtml(text)}</a>`).join('\n          ')}
        </nav>`;

function homeBody(lang) {
  const { home } = copy[lang];
  const modesOf = ['bots', 'online', 'friends'];
  return `
    <div class="screen seo-prerender">
      <header class="screen__top">
        <h1>Huutopussi</h1>
        <p>${escapeHtml(home.tagline)}</p>
      </header>
      <main class="screen__main">
        <section>
          <h2>${escapeHtml(home.about.title)}</h2>
          <p>${escapeHtml(home.about.body)}</p>
        </section>
        ${modesOf
          .map(
            (key) => `<section>
          <h2>${escapeHtml(home[key].title)}</h2>
          <p>${escapeHtml(home[key].desc)}</p>
        </section>`,
          )
          .join('\n        ')}${nav(extra[lang].homeNav, extra[lang].homeLinks)}
      </main>
    </div>`;
}

function rulesBody(lang) {
  const { rulesPage } = copy[lang];
  const { points, example, modes: m, faq: f } = rulesPage;
  const sections = rulesSteps
    .map(
      (key) => `
        <section>
          <h2>${escapeHtml(rulesPage.how[key].title)}</h2>
          <p>${escapeHtml(rulesPage.how[key].body)}</p>
        </section>`,
    )
    .join('');
  return `
    <article class="screen seo-prerender">
      <header class="screen__top">
        <h1>${escapeHtml(rulesPage.title)}</h1>
        <p>${escapeHtml(rulesPage.intro)}</p>
      </header>
      <main class="screen__main">
        ${sections}
        <section>
          <h2>${escapeHtml(rulesPage.rankOrder)}</h2>
          <p>${escapeHtml(extra[lang].rank)}</p>
          <h2>${escapeHtml(rulesPage.suitValues)}</h2>
          <p>${escapeHtml(extra[lang].suits)}</p>
        </section>
        <section>
          <h2>${escapeHtml(points.title)}</h2>
          <table class="rules-table">
            <thead>${row('th', [points.card, points.value])}</thead>
            <tbody>${cardPoints.map(([key, n]) => row('td', [points[key], n])).join('')}</tbody>
          </table>
          <p>${escapeHtml(points.note)}</p>
        </section>
        <section>
          <h2>${escapeHtml(example.title)}</h2>
          <p>${escapeHtml(example.bid)}</p>
          <p>${escapeHtml(example.made)}</p>
          <p>${escapeHtml(example.missed)}</p>
        </section>
        <section>
          <h2>${escapeHtml(m.title)}</h2>
          <table class="rules-table rules-table--text">
            <thead>${row('th', [m.players, m.hand, m.extra])}</thead>
            <tbody>${modes.map(([n, hand, key]) => row('td', [n, hand, m[key]])).join('')}</tbody>
          </table>
        </section>
        <section>
          <h2>${escapeHtml(f.title)}</h2>
          ${faq
            .map((key) => `<h3>${escapeHtml(f[`${key}Q`])}</h3><p>${escapeHtml(f[`${key}A`])}</p>`)
            .join('\n          ')}
        </section>${nav(extra[lang].rulesNav, extra[lang].links)}
      </main>
    </article>`;
}

function learnBody() {
  const scenarioKeys = ['bidding', 'marriage', 'trick', 'endgame'];
  const scenarios = scenarioKeys
    .map(
      (key) => `
        <section>
          <h2>${escapeHtml(fi.learn.scenarioTitle[key])}</h2>
          <p>${escapeHtml(fi.learn.scenarioDesc[key])}</p>
        </section>`,
    )
    .join('');
  return `
    <article class="screen seo-prerender">
      <header class="screen__top">
        <h1>${escapeHtml(fi.learn.menuTitle)}</h1>
        <p>${escapeHtml(fi.learn.menuIntro)}</p>
      </header>
      <main class="screen__main">
        <section>
          <h2>${escapeHtml(fi.learn.tutorialTitle)}</h2>
          <p>${escapeHtml(fi.learn.tutorialDesc)}</p>
        </section>
        <h2>${escapeHtml(fi.learn.puzzlesTitle)}</h2>
        ${scenarios}
        <nav aria-label="Huutopussin ohjeet ja pelaaminen">
          <a href="/saannot">Lue Huutopussin säännöt</a>
          <a href="/">Pelaa Huutopussia verkossa</a>
        </nav>
      </main>
    </article>`;
}

function replaceMeta(html, page) {
  const description = escapeHtml(page.description);
  const canonical = escapeHtml(page.canonical);
  const ogTitle = escapeHtml(page.ogTitle);
  const ogDescription = escapeHtml(page.ogDescription);
  const [locale, otherLocale] = page.lang === 'en' ? ['en_US', 'fi_FI'] : ['fi_FI', 'en_US'];
  return html
    .replace(
      /<meta property="og:locale" content="[^"]*"\s*\/>/,
      `<meta property="og:locale" content="${locale}" />`,
    )
    .replace(
      /<meta property="og:locale:alternate" content="[^"]*"\s*\/>/,
      `<meta property="og:locale:alternate" content="${otherLocale}" />`,
    )
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(page.title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/>/,
      `<meta name="description" content="${description}" />`,
    )
    .replace(
      /<link rel="canonical" href="[^"]*"\s*\/>/,
      `<link rel="canonical" href="${canonical}" />`,
    )
    .replace(/<html lang="[^"]*">/, `<html lang="${page.lang}">`)
    .replace(/\s*<link rel="alternate" hreflang="[^"]+" href="[^"]*"\s*\/>/g, '')
    .replace(
      '</head>',
      `${Object.entries(page.alternates)
        .map(([lang, href]) => `  <link rel="alternate" hreflang="${lang}" href="${href}" />\n  `)
        .join('')}</head>`,
    )
    .replace(
      /<meta property="og:title" content="[^"]*"\s*\/>/,
      `<meta property="og:title" content="${ogTitle}" />`,
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/>/,
      `<meta property="og:description" content="${ogDescription}" />`,
    )
    .replace(
      /<meta property="og:url" content="[^"]*"\s*\/>/,
      `<meta property="og:url" content="${canonical}" />`,
    )
    .replace(
      /<meta name="twitter:title" content="[^"]*"\s*\/>/,
      `<meta name="twitter:title" content="${ogTitle}" />`,
    )
    .replace(
      /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/>/,
      `<meta name="twitter:description" content="${ogDescription}" />`,
    );
}

function renderPage(template, path, body) {
  const page = pages[path];
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${page.canonical}#webpage`,
    url: page.canonical,
    name: page.title,
    description: page.description,
    inLanguage: page.lang,
    isPartOf: { '@id': 'https://huutopussi.online/#website' },
    about: { '@id': 'https://huutopussi.online/#app' },
  };
  return replaceMeta(template, page)
    .replace(
      '</head>',
      `  <script type="application/ld+json">${JSON.stringify(schema)}</script>\n  </head>`,
    )
    .replace('<div id="root"></div>', `<div id="root">${body}</div>`);
}

const template = readFileSync(join(distDir, 'index.html'), 'utf8');
// The root page goes to home/ rather than over index.html: that file is also the
// shell for room links and offline use, which must not flash the home page copy.
for (const [path, dir, body] of [
  ['/', 'home', homeBody('fi')],
  ['/saannot', 'saannot', rulesBody('fi')],
  ['/opettele', 'opettele', learnBody()],
  ['/en', 'en', homeBody('en')],
  ['/en/rules', 'en/rules', rulesBody('en')],
]) {
  const targetDir = join(distDir, dir);
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'index.html'), renderPage(template, path, body));
}

#!/usr/bin/env node
/**
 * Foro de São Paulo — static site generator.
 *
 * Zero dependencies. Reads data/forum.json and compiles a self-contained
 * static website into docs/ (chosen so it can be served directly by GitHub
 * Pages from the `docs/` folder on the default branch).
 *
 * Usage: node build.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { write: writeCatalog } = require('./scripts/gen-catalog');
const I18N = require('./i18n');

// Locale being rendered. CUR = the chrome-string table for that locale; UP = the
// relative prefix from the page being rendered to the docs ROOT ('../' for a
// locale index page, '../../' for locale meetings/countries pages) — root-level
// assets (styles.css, app.js) and the locale-agnostic vault (archive/,
// declarations/) live at the docs root and are linked through it. Templates read
// these module-level variables at call time; main() sets them per locale/depth.
let CUR = I18N.UI.en;
let LANG = 'en';
let UP = '';
// T = the exact-English dictionary lookup for the locale being rendered
// (identity for 'en'); P translates an editorial paragraph authored as an
// English template with {slot} placeholders, then substitutes the build-time
// values — so counts and citations vary while the prose stays translatable.
let T = (s) => s;
const P = (tmpl, slots) => T(tmpl).replace(/\{(\w+)\}/g, (m, k) => (k in slots ? String(slots[k]) : m));

const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data', 'forum.json');
const ARCHIVES_FILE = path.join(ROOT, 'data', 'archives.json');
const COUNTRIES_DIR = path.join(ROOT, 'data', 'countries');
const ARCHIVE_SRC = path.join(ROOT, 'data', 'archive');
const SRC_DIR = path.join(ROOT, 'src');
const OUT_DIR = path.join(ROOT, 'docs');

// Cache-busting: a short content hash of styles.css / app.js is appended to
// their links (e.g. styles.css?v=ab12cd34) so a redeploy forces browsers to
// refetch. GitHub Pages serves these assets cacheable; without the query
// string, returning visitors keep a stale styles.css/app.js after any change.
// Populated at the start of main() from the source files; templates read it.
const ASSET_VER = { css: 'dev', js: 'dev' };
function assetHash(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 8);
}

// Google Analytics (gtag.js). Injected into the <head> of every generated page.
// The measurement ID is a public identifier, not a secret.
const ANALYTICS = `  <!-- Google tag (gtag.js) -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-R9LV1QZHVE"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', 'G-R9LV1QZHVE');
  </script>`;

/** Load per-country files (presidential succession + high court). */
function loadCountries() {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(COUNTRIES_DIR, 'index.json'), 'utf8'));
    return (index.countries || [])
      .map((c) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(COUNTRIES_DIR, `${c.code}.json`), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Format a 14-digit Wayback timestamp (YYYYMMDDhhmmss) as YYYY-MM-DD. */
function formatArchiveTs(ts) {
  if (!ts || ts.length < 8) return '';
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
}

/** Load the machine-generated Wayback snapshot cache (url -> snapshot). */
function loadArchives() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ARCHIVES_FILE, 'utf8'));
    return (parsed && parsed.snapshots) || {};
  } catch {
    return {};
  }
}

/** Load the preserved-document manifest (data/archive/index.json): id -> entry. */
function loadArchiveDocs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ARCHIVE_SRC, 'index.json'), 'utf8'));
    return (parsed && parsed.docs) || {};
  } catch {
    return {};
  }
}

/** Load the curated official-declaration-PDF index (hand-curated; ADR-0007). */
function loadOfficialPdfs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'declarations', 'official-pdfs.json'), 'utf8'));
    return (parsed && parsed.pdfs) || [];
  } catch {
    return [];
  }
}

/** Load the extracted-text index of the declaration corpus (GENERATED; ADR-0007). */
function loadDeclTextIndex() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'declarations', 'text', 'index.json'), 'utf8'));
    return (parsed && parsed.declarations) || {};
  } catch {
    return {};
  }
}

/** Recursively copy every file under src into dest, preserving structure. */
function copyTree(src, dest) {
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      n += copyTree(s, d);
    } else {
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(s, d);
      n++;
    }
  }
  return n;
}

/** Minimal HTML escaper for text interpolated into the page. */
function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The Documents section: the Forum's own numbered final declarations
 * ("atas"/declaraciones) 1990–2013 as locally published PDFs, with their
 * Wayback snapshots and extracted plain text. 2014–2024 declarations are
 * linked from each meeting's row/page; the per-meeting "Memoria" pages and
 * other primary captures live in the published vault (docs/archive/, ADR-0008).
 */
function renderDocumentsSection(pdfs, textIndex) {
  if (!pdfs || !pdfs.length) return '';
  const rows = pdfs
    .map((p) => {
      const file = `${p.officialNumber}-${p.year}.pdf`;
      const t = textIndex[p.officialNumber];
      const dateline = t && t.headerDateLine ? esc(t.headerDateLine) : '<span class="muted">—</span>';
      const links = [
        `<a href="${UP}declarations/pdf/${esc(file)}">📄 ${CUR.pdfLocalCopy}</a>`,
        p.snapshot ? `<a href="${esc(p.snapshot)}" rel="noopener noreferrer" target="_blank" title="${CUR.tWayback}">🗄 ${CUR.snapshotWord}</a>` : '',
        t ? `<a href="${UP}declarations/text/${esc(p.officialNumber)}-${esc(p.year)}.txt">txt</a>` : '',
      ].filter(Boolean).join(' · ');
      return `          <tr>
            <td class="edition">${esc(p.officialNumber)}</td>
            <td class="year">${esc(p.year)}</td>
            <td>${esc(String(p.city).replace(/-/g, ' '))}</td>
            <td>${dateline}</td>
            <td>${links}</td>
          </tr>`;
    })
    .join('\n');
  return `    <section id="documents">
      <h2>${CUR.hDocuments}</h2>
      <p class="section-intro">${P(`The Forum's own <strong>numbered final declarations 01–19 (1990–2013)</strong>, published here as preserved local PDFs — the chapters of the Forum's official compilation{citeBook}, recovered from Wayback captures of forodesaopaulo.org (ADR-0007). Each row links the local copy, its Internet Archive snapshot, and the extracted plain text used for date/edition verification. Declarations from 2014 on are linked from each meeting's page; the per-meeting <em>Memoria</em> pages and other primary captures are preserved in the <a href="{up}archive/">published document vault</a> (ADR-0008). The dateline column is each declaration's own opening dateline — the primary source for the dates in the meetings table.`, { citeBook: cite(['foro-declaraciones-libro']), up: UP })}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead>
            <tr><th>${CUR.thNo}</th><th>${CUR.thYear}</th><th>${CUR.thCity}</th><th>${CUR.thDeclDateline}</th><th>${CUR.thDocuments}</th></tr>
          </thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
`;
}

function renderMeetingPage(m, archives, codeByCountry, officialPdfByYear) {
  const isWb = !!m.declarationUrl && /web\.archive\.org/.test(m.declarationUrl);
  const snap = archives[m.declarationUrl];
  // Always surface a Wayback link: if the declaration link is a live/official
  // page, append its archived snapshot; if it is already a Wayback URL, it is
  // the archive.
  const archLink = snap && snap.archiveUrl && !isWb
    ? ` · <a href="${esc(snap.archiveUrl)}" rel="noopener noreferrer" target="_blank" title="${CUR.tWayback}">🗄 ${CUR.archivedWord}${snap.timestamp ? ` ${esc(formatArchiveTs(snap.timestamp))}` : ''}</a>`
    : '';
  const declLive = m.declarationUrl
    ? `<a href="${esc(m.declarationUrl)}" rel="noopener noreferrer" target="_blank">📄 ${CUR.tFinalDeclaration}${isWb ? ' (Internet Archive)' : ''}</a>${archLink}`
    : `<span class="muted">${CUR.notRecovered}</span>`;
  const code = codeByCountry && codeByCountry[m.country];
  const countryCell = code
    ? `<a href="../countries/${esc(code)}.html">${esc(m.country)}</a>`
    : esc(m.country);
  const unnumbered = m.numbered === false;
  const heading = unnumbered
    ? `Foro de São Paulo — ${esc(m.city)}, ${esc(m.year)}`
    : `${esc(m.edition)} Encontro — ${esc(m.city)}, ${esc(m.year)}`;
  const editionCell = unnumbered
    ? CUR.notNumbered
    : `${esc(m.edition)}${m.editionVerified ? '' : ` <span class="muted">(${CUR.toVerify})</span>`}`;
  const route = `meetings/${m.year}.html`;
  return `<!DOCTYPE html>
<html lang="${LANG}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${unnumbered ? esc(m.city) : esc(m.edition)} ${esc(m.year)} — Foro de São Paulo</title>
${I18N.hreflangHead(LANG, route)}
  <link rel="stylesheet" href="${UP}styles.css?v=${ASSET_VER.css}" />
${ANALYTICS}
</head>
<body>
  <header class="site-header">
    <div class="wrap">
      ${I18N.switcher(LANG, route, CUR)}
      <p class="updated"><a href="../index.html#meetings" style="color:#fff">${CUR.backToFspMeetings}</a></p>
      <h1>${heading}</h1>
      <p class="subtitle">${esc(m.country)}${m.dates ? ` · ${esc(m.dates)}` : ''}</p>
    </div>
  </header>${I18N.disclaimerHtml(CUR)}
  <main class="wrap">
    <section>
      <h2>${CUR.hMeeting}</h2>
      <dl class="facts">
        <dt>${CUR.thEdition}</dt><dd>${editionCell}</dd>
        <dt>${CUR.thYear}</dt><dd>${esc(m.year)}</dd>
        <dt>${CUR.thDates}</dt><dd>${m.dates ? esc(m.dates) + (m.datesVerified ? '' : ` (${CUR.toVerify})`) : `${CUR.yearOnly} — ${CUR.toVerify}`}</dd>
        <dt>${CUR.dtHostCity}</dt><dd>${esc(m.city)}</dd>
        <dt>${CUR.thCountry}</dt><dd>${countryCell}</dd>
        <dt>${CUR.tFinalDeclaration}</dt><dd>${declLive}</dd>
        ${officialPdfByYear && officialPdfByYear[m.year] ? `<dt>${CUR.dtOfficialPdf}</dt><dd><a href="${UP}declarations/pdf/${esc(officialPdfByYear[m.year].officialNumber)}-${esc(m.year)}.pdf">📄 ${CUR.localPreservedCopy} (Nº ${esc(officialPdfByYear[m.year].officialNumber)})</a>${officialPdfByYear[m.year].snapshot ? ` · <a href="${esc(officialPdfByYear[m.year].snapshot)}" rel="noopener noreferrer" target="_blank" title="${CUR.tWayback}">🗄 ${CUR.snapshotWord}</a>` : ''}</dd>` : ''}
        ${(m.officialDocs && m.officialDocs.length) ? `<dt>${CUR.dtForumPages}</dt><dd>${m.officialDocs.map((o) => `${esc(o.label || o.type)}: <a href="${esc(o.url)}" rel="noopener noreferrer" target="_blank">${CUR.official}</a>${o.archiveUrl ? ` · <a href="${esc(o.archiveUrl)}" rel="noopener noreferrer" target="_blank" title="${CUR.tSnapshot}">🗄 ${CUR.archivedWord}</a>` : ''}`).join(' · ')} <span class="muted">(${CUR.geoblockNote})</span></dd>` : ''}
        ${m.notes ? `<dt>${CUR.thNotes}</dt><dd>${esc(m.notes)}</dd>` : ''}
      </dl>
    </section>
  </main>
  <footer class="site-footer">
    <div class="wrap"><p>Generated from <code>data/forum.json</code>. <a href="../index.html#meetings">${CUR.backAllMeetings}</a>.</p></div>
  </footer>
</body>
</html>
`;
}

function renderMeetingsRows(meetings, archives = {}) {
  return meetings
    .map((m) => {
      const dates = m.dates
        ? `${esc(m.dates)}${m.datesVerified ? '' : ` <span class="flag" title="${CUR.tNotVerified}">?</span>`}`
        : `<span class="muted">${CUR.yearOnly}</span>`;
      const dsnap = archives[m.declarationUrl];
      const dIsWb = !!m.declarationUrl && /web\.archive\.org/.test(m.declarationUrl);
      const dArch = dsnap && dsnap.archiveUrl && !dIsWb
        ? ` <a class="archive-link" href="${esc(dsnap.archiveUrl)}" rel="noopener noreferrer" target="_blank" title="${CUR.tWaybackShort}">🗄</a>`
        : '';
      const decl = m.declarationUrl
        ? `<a class="decl-link" href="${esc(m.declarationUrl)}" rel="noopener noreferrer" target="_blank" title="${CUR.tFinalDeclaration}">📄 ${CUR.declarationWord}</a>${dArch}`
        : '<span class="muted">—</span>';
      const edLabel = m.numbered === false ? '—' : esc(m.edition);
      const edFlag = m.numbered === false || m.editionVerified
        ? ''
        : ` <span class="flag" title="${CUR.tEditionNotVerified}">?</span>`;
      return `        <tr data-country="${esc(m.country)}" data-year="${esc(m.year)}">
          <td class="edition"><a href="meetings/${esc(m.year)}.html">${edLabel}</a>${edFlag}</td>
          <td class="year">${esc(m.year)}</td>
          <td>${dates}</td>
          <td>${esc(m.city)}</td>
          <td>${esc(m.country)}</td>
          <td>${decl}</td>
          <td class="notes">${esc(m.notes)}</td>
        </tr>`;
    })
    .join('\n');
}

function renderMembershipRosters(rosters) {
  if (!rosters || !rosters.length) return '';
  const one = (r) => {
    const total = r.byCountry.reduce((n, c) => n + c.orgs.length, 0);
    const rows = r.byCountry
      .map((c) => `          <dt>${esc(c.country)} <span class="fo-n">${c.orgs.length}</span></dt><dd>${c.orgs.map(esc).join(' · ')}</dd>`)
      .join('\n');
    const heading = `${esc(r.title)} — ${total} ${CUR.wordOrganizations}, ${r.byCountry.length} ${CUR.wordCountries}${cite(r.sources)}`;
    const body = `${r.note ? `<p class="section-intro">${esc(r.note)}</p>` : ''}
        <dl class="facts founding-orgs">
${rows}
        </dl>`;
    // The founding roster is shown open; the larger later snapshots collapse.
    return r.open
      ? `      <h4 class="roster-h">${heading}</h4>
        ${body}`
      : `      <details class="roster">
        <summary><strong>${heading}</strong></summary>
        ${body}
      </details>`;
  };
  return `      <h3>${CUR.hMembership}</h3>
      <p class="section-intro">${T(`The Forum's membership at three documented points, per Regalado (2008). It grew from the 48 founding organizations (1990) across the Caribbean and Central America by 1993, then consolidated by 2007.`)}</p>
${rosters.map(one).join('\n')}`;
}

function renderParties(parties) {
  return parties
    .map((p) => {
      const founding =
        p.founding === true
          ? `<span class="badge badge-founding">${CUR.badgeFounding}</span>`
          : p.founding === false
          ? `<span class="badge badge-later">${CUR.badgeLater}</span>`
          : `<span class="badge badge-unknown">${CUR.badgeUnknown}</span>`;
      const figures = (p.figures && p.figures.length)
        ? `<p class="figures"><strong>${CUR.keyFigures}:</strong> ${esc(p.figures.join(', '))}</p>`
        : '';
      const notes = p.notes ? `<p class="party-notes">${esc(p.notes)}</p>` : '';
      return `      <article class="party-card">
        <h3>${esc(p.name)}${p.abbr ? ` <span class="abbr">(${esc(p.abbr)})</span>` : ''}</h3>
        <p class="country">${esc(p.country)} ${founding}</p>
        ${figures}
        ${notes}
      </article>`;
    })
    .join('\n');
}

function renderComparison(c) {
  if (!c || !c.rows || !c.rows.length) return '';
  const rows = c.rows
    .map(
      (r) => `        <tr>
          <td class="cmp-dim">${esc(r.dimension)}</td>
          <td>${esc(r.foro)}</td>
          <td>${esc(r.puebla)}</td>
        </tr>`
    )
    .join('\n');
  return `      <h3>${CUR.hVsPuebla}</h3>
      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th></th><th>${CUR.thFsp}</th><th>${CUR.thPuebla}</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>`;
}

function renderRelated(orgs) {
  if (!orgs || !orgs.length) return '';
  return orgs
    .map((o) => {
      const meta = [o.founded, o.place].filter(Boolean).map(esc).join(' · ');
      const link = o.url
        ? `<p class="related-link"><a href="${esc(o.url)}" rel="noopener noreferrer" target="_blank">${esc(o.url)}</a></p>`
        : '';
      return `      <article class="related-card">
        <h3>${esc(o.name)}</h3>
        ${meta ? `<p class="related-meta">${meta}</p>` : ''}
        ${o.composition ? `<p><strong>${CUR.rowComposition}:</strong> ${esc(o.composition)}</p>` : ''}
        ${o.relationToForum ? `<p><strong>${CUR.rowRelation}:</strong> ${esc(o.relationToForum)}</p>` : ''}
        ${link}
      </article>`;
    })
    .join('\n');
}

function renderMembersInGovernment(mg, codeByCountry) {
  if (!mg || !mg.entries || !mg.entries.length) return '';
  const rows = mg.entries
    .map((e) => {
      const code = codeByCountry && codeByCountry[e.country];
      const countryCell = code
        ? `<a href="countries/${esc(code)}.html">${esc(e.country)}</a>`
        : esc(e.country);
      return `        <tr>
          <td>${countryCell}</td>
          <td>${esc(e.party)}</td>
          <td>${esc(e.fspStatus)}</td>
          <td class="heads">${esc(e.heads)}</td>
        </tr>`;
    })
    .join('\n');
  return `    <section id="government">
      <h2>${CUR.hMembersGov}</h2>
      <p class="section-intro">${esc(mg.note)}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead>
            <tr><th>${CUR.thCountry}</th><th>${CUR.thParty}</th><th>${CUR.thFspStatus}</th><th>${CUR.thHeads}</th></tr>
          </thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
`;
}

function renderCriticalPerspectives(cp) {
  if (!cp || !cp.works || !cp.works.length) return '';
  const cards = cp.works
    .map((w) => {
      const meta = [w.author, w.year, w.publisher].filter(Boolean).map(esc).join(' · ');
      const link = w.url
        ? `<p class="cp-link"><a href="${esc(w.url)}" rel="noopener noreferrer" target="_blank">${esc(w.url)}</a></p>`
        : '';
      return `      <article class="cp-card">
        <h3>${esc(w.work)}</h3>
        ${meta ? `<p class="cp-meta">${meta}</p>` : ''}
        ${w.thesis ? `<p>${esc(w.thesis)}</p>` : ''}
        ${link}
      </article>`;
    })
    .join('\n');
  return `    <section id="perspectives">
      <h2>${CUR.hAnalyses}</h2>
      <div class="notice notice-attribution">${esc(cp.note)}</div>
      <div class="party-grid">
${cards}
      </div>
    </section>
`;
}

function renderArmedMovements(am) {
  if (!am || !am.movements || !am.movements.length) return '';
  const cards = am.movements
    .map((m) => {
      const flag = m.verified === false
        ? ` <span class="flag" title="${CUR.tParticipationNotVerified}">?</span>`
        : '';
      const row = (label, val) => (val ? `        <p class="am-row"><strong>${label}:</strong> ${esc(val)}</p>` : '');
      return `      <article class="am-card">
        <h3>${esc(m.name)}${m.abbr ? ` <span class="abbr">(${esc(m.abbr)})</span>` : ''}${flag}</h3>
        <p class="am-meta">${esc(m.country)}${m.period ? ` · ${esc(m.period)}` : ''}${cite(m.sources)}</p>
${row(CUR.rowNature, m.nature)}
${row(CUR.rowDesignation, m.designation)}
${row(CUR.rowFspRole, m.fspRole)}
${row(CUR.rowStatusToday, m.currentStatus)}
      </article>`;
    })
    .join('\n');
  return `    <section id="armed">
      <h2>${CUR.hArmed}</h2>
      <div class="notice notice-attribution">${esc(am.note)}</div>
      ${am.presidencyNote ? `<div class="notice">${esc(am.presidencyNote)}</div>` : ''}
      ${am.declarationCheck ? `<div class="notice notice-attribution">${esc(am.declarationCheck)}</div>` : ''}
      <div class="party-grid">
${cards}
      </div>
    </section>
`;
}

function renderRegionalBodies(rb) {
  if (!rb || !rb.items || !rb.items.length) return '';
  const cards = rb.items
    .map((b) => {
      const row = (label, val) => (val ? `        <p class="am-row"><strong>${label}:</strong> ${esc(val)}</p>` : '');
      return `      <article class="am-card">
        <h3>${esc(b.name)}${b.abbr ? ` <span class="abbr">(${esc(b.abbr)})</span>` : ''}</h3>
        <p class="am-meta">${b.founded ? esc(b.founded) : ''}${cite(b.sources)}</p>
${row(CUR.rowWhatItIs, b.whatItIs)}
${row(CUR.rowMembers, b.members)}
${row(CUR.rowFspLink, b.fspLink)}
      </article>`;
    })
    .join('\n');
  return `    <section id="regional">
      <h2>${CUR.hRegional}</h2>
      <div class="notice notice-attribution">${esc(rb.note)}</div>
      <div class="party-grid">
${cards}
      </div>
      ${rb.seeAlso ? `<p class="section-intro">${esc(rb.seeAlso)}</p>` : ''}
    </section>
`;
}

/**
 * Reference registry: id -> { ref, n } (n = 1-based citation number, which is
 * also the item's position in the rendered References list). Populated in
 * main() before any page is rendered.
 */
let REFS_BY_ID = new Map();

function buildRefIndex(refs) {
  REFS_BY_ID = new Map(refs.map((r, i) => [r.id, { ref: r, n: i + 1 }]));
}

/**
 * Render superscript citation markers for a sources[] array. Entries are
 * either a reference id (linked to the anchored References list as [n]) or a
 * raw URL (linked externally as [web] — the migration path for older data).
 * `prefix` points at index.html from subpages ('' on the homepage).
 */
function cite(sources, prefix = '') {
  if (!sources || !sources.length) return '';
  const marks = sources
    .map((s) => {
      const hit = REFS_BY_ID.get(s);
      if (hit) {
        return `<a href="${prefix}#ref-${esc(s)}" title="${esc(hit.ref.title)}">[${hit.n}]</a>`;
      }
      if (/^https?:\/\//.test(s)) {
        return `<a href="${esc(s)}" rel="noopener noreferrer" target="_blank" title="${CUR.tExternal}">[web]</a>`;
      }
      return `<span class="flag" title="${CUR.tUnknownSource}: ${esc(s)}">[?]</span>`;
    })
    .join('');
  return `<sup class="cite">${marks}</sup>`;
}

function renderReferences(refs, archives, archiveDocs = {}) {
  return refs
    .map((r) => {
      const snap = archives[r.url];
      const archiveLink = snap && snap.archiveUrl
        ? ` · <a class="archive-link" href="${esc(snap.archiveUrl)}" rel="noopener noreferrer" target="_blank" title="${CUR.tWayback}">${CUR.archivedWord}${
            snap.timestamp ? ` ${esc(formatArchiveTs(snap.timestamp))}` : ''
          }</a>`
        : '';
      const doc = archiveDocs[r.id];
      const savedLink = doc && doc.state === 'ok' && doc.path
        ? ` · <a class="archive-link" href="${UP}archive/${esc(doc.path)}" title="${CUR.tPreserved}">${CUR.savedCopy}</a>`
        : '';
      return `        <li id="ref-${esc(r.id)}">
          <a href="${esc(r.url)}" rel="noopener noreferrer" target="_blank">${esc(r.title)}</a>
          <span class="ref-meta">${esc(r.publisherNote ? `${r.publisher} (${r.publisherNote})` : r.publisher)} — ${esc(r.type)}${archiveLink}${savedLink}</span>
        </li>`;
    })
    .join('\n');
}

function renderTimeline(meetings) {
  return meetings
    .map(
      (m) => `        <li class="tl-item">
          <span class="tl-year">${esc(m.year)}</span>
          <span class="tl-edition">${esc(m.edition)}</span>
          <span class="tl-place">${esc(m.city)}, ${esc(m.country)}</span>
        </li>`
    )
    .join('\n');
}

function renderNav() {
  const items = [
    ['#atlas', CUR.navMap],
    ['#presidents-map', CUR.navPresidential],
    ['#legislative-map', CUR.navLegislative],
    ['#courts-map', CUR.navCourts],
    ['#origins', CUR.navOrigins],
    ['#timeline', CUR.navTimeline],
    ['#meetings', CUR.navMeetings],
    ['#documents', CUR.navDocuments],
    ['#parties', CUR.navParties],
    ['#armed', CUR.navArmed],
    ['#regional', CUR.navRegional],
    ['#government', CUR.navGovernment],
    ['#organization', CUR.navStructure],
    ['#countries', CUR.navCountries],
    ['#perspectives', CUR.navAnalyses],
    ['#references', CUR.navReferences],
  ];
  return `  <nav class="site-nav"><div class="wrap">${items
    .map(([href, label]) => `<a href="${href}">${esc(label)}</a>`)
    .join('')}</div></nav>`;
}

function renderOrganization(org) {
  if (!org || !org.bodies || !org.bodies.length) return '';
  const cards = org.bodies
    .map((b) => {
      const flag = b.verified === false ? ` <span class="flag" title="${CUR.tReportedForum}">?</span>` : '';
      let composition = '';
      if (b.composition && b.composition.length) {
        const rows = b.composition
          .map((c) => `            <dt>${esc(c.country)}</dt><dd>${esc(c.delegation)}</dd>`)
          .join('\n');
        const heading = `${b.compositionTitle ? esc(b.compositionTitle) : CUR.rowComposition} — ${b.composition.length} countries${cite(b.compositionSources)}`;
        composition = `
        <details class="roster wg-composition">
          <summary><strong>${heading}</strong></summary>
          ${b.compositionNote ? `<p class="section-intro">${esc(b.compositionNote)}</p>` : ''}
          <dl class="facts founding-orgs">
${rows}
          </dl>
        </details>`;
      }
      return `      <article class="related-card">
        <h3>${esc(b.name)}${flag}</h3>
        <p>${esc(b.detail)}</p>${composition}
      </article>`;
    })
    .join('\n');
  return `    <section id="organization">
      <h2>${CUR.hStructure}</h2>
      <p class="section-intro">${esc(org.note)}${cite(org.sources)}</p>
      <div class="party-grid">
${cards}
      </div>
      ${org.scale ? `<p class="org-scale"><strong>${CUR.rowScale}:</strong> ${esc(org.scale)}${org.scaleVerified === false ? ` <span class="flag" title="${CUR.tReportedFigures}">?</span>` : ''}${cite(org.sources)}</p>` : ''}
    </section>
`;
}

// Year-by-year map of FSP presidential coverage — the "pink tide" (issue #104).
// Drives entirely off data/countries/*.json presidentialSuccession[] (start/end/fsp);
// no new data. Affiliations still flagged "to verify" render as a distinct state,
// never asserted as confirmed FSP.
function ptlYear(s, now) {
  return s === 'present' ? now : parseInt(s, 10);
}
function ptlStateFor(country, year, now) {
  // The president in office in a given year = the one with the greatest start ≤ year
  // whose term also spans it. Handles "present", gaps, and handover years.
  let best = null;
  for (const p of country.presidentialSuccession || []) {
    const s = ptlYear(p.start, now);
    const e = ptlYear(p.end, now);
    if (s <= year && year <= e && (!best || s >= ptlYear(best.start, now))) best = p;
  }
  if (!best) return { st: 'nodata', p: null };
  if (best.fsp) {
    // A one-party socialist state (Cuba) is FSP-governed but not by electoral
    // alternation — its own state, kept out of the "pink tide" tally (ADR-0010).
    if (country.oneParty) return { st: 'fsp-op', p: best };
    return { st: /verify/i.test(country.fspStatus || '') ? 'fsp-unv' : 'fsp', p: best };
  }
  return { st: 'non', p: best };
}

// Wrap the three headline visualizations in a tab interface. Progressive
// enhancement: the tablist is hidden and all panels are shown until app.js
// activates the tabs, so with JS off the panels simply stack.
function renderVizTabs(countries) {
  // The bench-provenance grid is its own tab; it renders empty when no country
  // has a sourced benchControl record, in which case we omit the tab entirely.
  const benchPanel = renderCourtSeatsGrid(countries);
  const tabs = [
    ['tab-presidents', 'presidents-map', CUR.navPresidential],
    ['tab-legislative', 'legislative-map', CUR.navLegislative],
    ['tab-courts', 'courts-map', CUR.tabCourts],
  ];
  if (benchPanel) tabs.push(['tab-courtbench', 'courtbench-map', CUR.tabCourtBench]);
  const buttons = tabs
    .map(([id, ctl, lbl], i) =>
      `<button type="button" class="viz-tab" role="tab" id="${id}" aria-controls="${ctl}" aria-selected="${i === 0 ? 'true' : 'false'}">${esc(lbl)}</button>`)
    .join('');
  return `    <div class="viz">
      <h2 class="viz-h">${CUR.hGrids}</h2>
      <div class="viz-tabs" role="tablist" aria-label="${CUR.gridsAria}" hidden>${buttons}</div>
${renderPresidentialTimeline(countries)}
${renderLegislativeGrid(countries)}
${renderCourtsGrid(countries)}
${benchPanel}    </div>
`;
}

// Interactive tile-grid cartogram: the 16 tracked countries laid out in an
// approximate geographic arrangement, recoloured by a year slider (same FSP
// states as the timeline grid). A schematic tile map — not geographic outlines —
// so it stays zero-dependency and self-contained (ADR-0001/0010). Server-renders
// the current year so it works without JS; app.js adds the slider/animation.
const ATLAS_TILES = {
  MX: [1, 2], CU: [2, 3], DO: [2, 4],
  SV: [3, 1], HN: [3, 2],
  NI: [4, 2], VE: [4, 4],
  CO: [5, 3],
  EC: [6, 2], BR: [6, 5],
  PE: [7, 2], BO: [7, 4],
  PY: [8, 4],
  CL: [9, 3], AR: [9, 4], UY: [9, 5],
};
const ATLAS_ST = { fsp: 'f', 'fsp-unv': 'u', 'fsp-op': 'o', non: 'n', nodata: '.' };

// FSP legislative standing that counts as "control" for the map overlay: the
// FSP party/bloc holds a lower-house majority, single-party control, or a
// plurality (largest bloc) in the active legislativeControl band. Returns the
// bloc word (for the hover label), else null. Only meaningful in years the FSP
// party did NOT hold the presidency (the overlay is layered on the "non" fill).
function fspLegControl(country, year, now) {
  const l = legStateFor(country, year, now);
  return l && ['majority', 'single-party', 'plurality'].includes(l.fspBloc) ? l.fspBloc : null;
}
// True when the sitting high-court bench had an FSP-appointed MAJORITY that year
// (benchControl 'aligned'). This is appointment provenance, not a claim of
// control — courts so counted have ruled against the governments that named them.
function fspBenchMajority(country, year, now) {
  const b = benchStateFor(country, year, now);
  return !!(b && b.control === 'aligned');
}

function renderAtlas(countries) {
  if (!countries || !countries.length) return '';
  const now = new Date().getFullYear();
  const years = [];
  for (let y = 1990; y <= now; y++) years.push(y);
  const tracked = countries.filter((c) => ATLAS_TILES[c.code]);

  // Precompute, per country, a per-year state string + hover labels. A solid
  // fill marks the years the FSP party held the presidency; in years it did not
  // (base state "n"), we overlay red hatching where it still held a legislative
  // majority/plurality (L), an FSP-appointed high-court majority (C), or both
  // (B) — power in a branch without the presidency.
  const data = tracked.map((c) => {
    const states = [];
    const who = [];
    for (const y of years) {
      const r = ptlStateFor(c, y, now);
      let st = ATLAS_ST[r.st] || '.';
      const pres = r.p ? `${r.p.name} (${r.p.party})` : '—';
      let w = pres;
      if (st === 'n') {
        const leg = fspLegControl(c, y, now);
        const court = fspBenchMajority(c, y, now);
        if (leg && court) { st = 'B'; w = `${pres} · FSP legislative ${leg} + FSP-appointed high-court majority`; }
        else if (leg) { st = 'L'; w = `${pres} · FSP legislative ${leg}`; }
        else if (court) { st = 'C'; w = `${pres} · FSP-appointed high-court majority`; }
      }
      states.push(st);
      who.push(w);
    }
    return { code: c.code, name: c.country, states: states.join(''), who };
  });

  const stClass = {
    f: 'atlas-f', u: 'atlas-u', o: 'atlas-o', n: 'atlas-n', '.': 'atlas-nodata',
    L: 'atlas-leg', C: 'atlas-court', B: 'atlas-both',
  };
  const iNow = years.length - 1;

  // Inline the committed, public-domain Latin America SVG (real borders). Inject
  // hatch/cross-hatch patterns (to-verify / one-party), then server-render the
  // current year's colours + a11y attributes so the map works without JS.
  let svg = fs.readFileSync(path.join(SRC_DIR, 'latam.svg'), 'utf8');
  const defs = `<defs>
<pattern id="p-u" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)"><rect width="6" height="6" fill="#e79aa0"/><line x1="0" y1="0" x2="0" y2="6" stroke="#7a1418" stroke-width="2"/></pattern>
<pattern id="p-o" patternUnits="userSpaceOnUse" width="6" height="6"><rect width="6" height="6" fill="#b8252b"/><path d="M0,0L6,6M6,0L0,6" stroke="rgba(0,0,0,.45)" stroke-width="1.2"/></pattern>
<pattern id="p-leg" patternUnits="userSpaceOnUse" width="6" height="6"><rect width="6" height="6" fill="#dfe3ea"/><line x1="0" y1="3" x2="6" y2="3" stroke="#b8252b" stroke-width="1.6"/></pattern>
<pattern id="p-court" patternUnits="userSpaceOnUse" width="6" height="6"><rect width="6" height="6" fill="#dfe3ea"/><line x1="3" y1="0" x2="3" y2="6" stroke="#b8252b" stroke-width="1.6"/></pattern>
<pattern id="p-both" patternUnits="userSpaceOnUse" width="6" height="6"><rect width="6" height="6" fill="#dfe3ea"/><line x1="0" y1="3" x2="6" y2="3" stroke="#b8252b" stroke-width="1.4"/><line x1="3" y1="0" x2="3" y2="6" stroke="#b8252b" stroke-width="1.4"/></pattern>
</defs>`;
  svg = svg.replace(/(<svg\b[^>]*>)/, `$1\n${defs}`);
  const byCode = {};
  data.forEach((d) => { byCode[d.code] = d; });
  data.forEach((d) => {
    const cls = stClass[d.states[iNow]];
    const aria = `${d.name} ${now}: ${d.who[iNow]}`;
    svg = svg.replace(
      `<path id="ne-${d.code}" class="latam-c" data-code="${d.code}"`,
      `<path id="ne-${d.code}" class="latam-c ${cls}" data-code="${d.code}" tabindex="0" role="link" aria-label="${esc(aria)}"`
    );
  });

  // Legend only the states that occur in some year (the hatched "to verify"
  // state vanishes once every affiliation is confirmed).
  const seen = new Set(data.flatMap((d) => d.states.split('')));
  const legend = [
    ['f', 'atlas-f', 'FSP-party president'],
    ['u', 'atlas-u', 'FSP affiliation to verify'],
    ['o', 'atlas-o', 'One-party state (PCC)'],
    ['L', 'atlas-leg', 'FSP legislative majority/plurality, no presidency'],
    ['C', 'atlas-court', 'FSP-appointed high-court majority, no presidency'],
    ['B', 'atlas-both', 'Legislature + court, no presidency'],
    ['n', 'atlas-n', 'Non-FSP'],
    ['.', 'atlas-nodata', 'No data'],
  ]
    .filter(([s]) => seen.has(s))
    .map(([, k, l]) => `<span class="ptl-key"><span class="atlas-swatch ${k}"></span>${esc(l)}</span>`)
    .join('');

  const payload = JSON.stringify({ start: 1990, end: now, countries: data });
  return `    <section id="atlas">
      <h2>${CUR.hAtlas}</h2>
      <p class="section-intro">${T(`The tracked countries on the map, coloured by who held the presidency that year. Drag the slider or press play to watch the spread — often called the “pink tide” — rise and recede. A <strong>solid</strong> country held an FSP-party presidency; where the FSP party instead held a <strong>legislative</strong> majority or plurality, or an <strong>FSP-appointed high-court majority</strong>, <em>without</em> the presidency, the country is hatched with red lines — horizontal for the legislature, vertical for the court, crossed for both (a branch, not the presidency; the court line records who appointed the bench, not how it rules). One-party Cuba is marked distinctly and not part of the electoral counts. Neighbouring countries are shown greyed for context.`)}</p>
      <div class="atlas-controls">
        <button type="button" id="atlas-play" class="atlas-btn" aria-label="${CUR.playAria}" data-play="${CUR.play}" data-pause="${CUR.pause}">${CUR.play}</button>
        <input type="range" id="atlas-slider" min="1990" max="${now}" value="${now}" step="1" aria-label="${CUR.yearAria}" />
        <output id="atlas-year" class="atlas-year">${now}</output>
      </div>
      <p class="ptl-caption" id="atlas-caption" aria-live="polite" data-fmt="${CUR.atlasShowing}">${CUR.atlasCaptionStatic.replace('{year}', now)}</p>
      <div class="atlas-map" id="atlas-map">
${svg}
      </div>
      <div class="ptl-legend">${legend}</div>
      <p class="atlas-credit">Map: Natural Earth (public domain).</p>
      <script type="application/json" id="atlas-data">${payload}</script>
    </section>
`;
}
function renderPresidentialTimeline(countries) {
  if (!countries || !countries.length) return '';
  const now = new Date().getFullYear();
  const years = [];
  for (let y = 1990; y <= now; y++) years.push(y);
  const nCols = years.length;

  // Order rows by when each country first had an FSP-party president, so the wave
  // reads as a diagonal; countries that never did fall to the bottom, then A–Z.
  const firstFsp = (c) => {
    const ys = (c.presidentialSuccession || []).filter((p) => p.fsp).map((p) => ptlYear(p.start, now));
    return ys.length ? Math.min(...ys) : Infinity;
  };
  // Electoral countries first (ordered by the wave), one-party states (Cuba) last.
  const rows = [...countries].sort((a, b) =>
    (a.oneParty ? 1 : 0) - (b.oneParty ? 1 : 0) ||
    firstFsp(a) - firstFsp(b) ||
    a.country.localeCompare(b.country));
  const electoral = rows.filter((c) => !c.oneParty);

  const label = {
    fsp: 'FSP-party president',
    'fsp-unv': 'FSP affiliation to verify',
    'fsp-op': 'One-party socialist state (PCC)',
    non: 'Non-FSP president',
    nodata: 'No data',
  };

  // Per-year tally (confirmed FSP + to-verify) for the bar strip — over the
  // electoral countries only; one-party states are shown but not counted.
  const denom = electoral.length;
  const tally = years.map((y) => {
    let fsp = 0, unv = 0;
    for (const c of electoral) {
      const st = ptlStateFor(c, y, now).st;
      if (st === 'fsp') fsp++;
      else if (st === 'fsp-unv') unv++;
    }
    return { y, fsp, unv, total: fsp + unv };
  });
  const peak = tally.reduce((m, t) => (t.total > m.total ? t : m), tally[0]);
  const opCountries = rows.filter((c) => c.oneParty).map((c) => c.country);

  // One cell per column throughout (uniform auto-flow, no explicit placement) so
  // the year header, tally bars and country cells stay column-aligned.
  // A lustrum tick (every 5th year) gives a vertical gridline so a year is
  // readable without counting cells.
  const tick = (y) => (y % 5 === 0 ? ' ptl-tick' : '');
  const header = years
    .map((y) => `<span class="ptl-yr${tick(y)}">${y % 5 === 0 ? y : ''}</span>`)
    .join('');

  const anyUnv = tally.some((t) => t.unv > 0);
  const barRow = tally
    .map((t) => {
      const h = Math.round((t.total / denom) * 100);
      const d = `${t.y}: ${t.total} of ${denom} FSP-governed${anyUnv ? ` (${t.fsp} confirmed, ${t.unv} to verify)` : ''}`;
      return `<span class="ptl-bar${tick(t.y)}" data-d="${esc(d)}" title="${esc(d)}"><span style="height:${h}%"></span></span>`;
    })
    .join('');

  const bodyRows = rows
    .map((c) => {
      const op = c.oneParty ? ' ptl-op' : '';
      const cells = years
        .map((y) => {
          const r = ptlStateFor(c, y, now);
          const who = r.p ? ` — ${r.p.name} (${r.p.party})` : '';
          const d = `${c.country} ${y}: ${label[r.st]}${who}`;
          return `<span class="ptl-c ptl-${r.st}${op}${tick(y)}" data-d="${esc(d)}" title="${esc(d)}"></span>`;
        })
        .join('');
      return `          <a class="ptl-lbl ptl-row${op}" href="countries/${esc(c.code)}.html">${esc(c.country)}</a>${cells}`;
    })
    .join('\n');

  // Only legend the states that actually occur in the grid (e.g. the hatched
  // "to verify" state disappears once every affiliation is confirmed).
  const present = new Set();
  for (const c of rows) for (const y of years) present.add(ptlStateFor(c, y, now).st);
  const legend = ['fsp', 'fsp-unv', 'fsp-op', 'non', 'nodata']
    .filter((k) => present.has(k))
    .map((k) => `<span class="ptl-key"><span class="ptl-c ptl-${k}"></span>${esc(label[k])}</span>`)
    .join('');

  const gridCols = `grid-template-columns: var(--ptl-lbl) repeat(${nCols}, var(--ptl-cell))`;
  return `    <section id="presidents-map" class="tab-panel" role="tabpanel" aria-labelledby="tab-presidents" tabindex="0">
      <h2>${CUR.hFspCoverage}</h2>
      <p class="section-intro">${T(`For each tracked country, the party in the presidency each year since 1990 — the geographic and temporal spread often called the “pink tide”. Rows are ordered by when a country first elected an FSP-party president, so the wave reads top-to-bottom.`)} ${present.has('fsp-unv') ? `${T(`Affiliations still marked <em>to&nbsp;verify</em> (see the Countries dossiers and issue&nbsp;#4) are shown as a hatched state, not counted as confirmed.`)} ` : ''}${T(`The raw grid is fact; “peak”, “wave” and “majority” are interpretive readings of it.`)}</p>
      <p class="ptl-caption" id="ptl-caption" aria-live="polite">${CUR.capPtl}</p>
      <div class="table-scroll">
        <div class="ptl" id="ptl-grid" style="${gridCols}">
          <span class="ptl-corner">${CUR.thYear} →</span>${header}
          <span class="ptl-lbl ptl-tally-lbl" data-d="Electoral countries with an FSP-party president that year (confirmed + to-verify), out of ${denom}" title="Electoral countries with an FSP-party president that year (confirmed + to-verify), out of ${denom}">${CUR.lblFspGoverned}</span>${barRow}
${bodyRows}
        </div>
      </div>
      <p class="ptl-note">${P(`Peak coverage: <strong>{n} of {denom}</strong> electoral countries in <strong>{year}</strong>.`, { n: peak.total, denom, year: peak.y })} ${opCountries.length ? `${opCountries.length === 1 ? P(`{names} — a one-party socialist state governed continuously by the PCC — is shown separately (last row) and excluded from these counts.`, { names: esc(opCountries.join(', ')) }) : P(`{names} — one-party socialist states governed continuously by the PCC — are shown separately (last row) and excluded from these counts.`, { names: esc(opCountries.join(', ')) })} ` : ''}${P(`This maps {n} countries with a dossier here, not all of Latin America — read the per-year counts, not the absolute total. Companion to the sourced president count (issue&nbsp;#96).`, { n: rows.length })}</p>
      <div class="ptl-legend">${legend}</div>
    </section>
`;
}

// Year-by-year grid of high-court interventions (packing / purge / reform), from
// each country's supremeCourt.courtHistory[]. Marks the years courts were
// restructured; "composition"/continuity entries are context, not events, so
// they are not marked. Reuses the .ptl grid layout for column alignment.
function courtEventYears(period) {
  return (String(period).match(/\d{4}/g) || []).map(Number).filter((y) => y >= 1990);
}
function renderCourtsGrid(countries) {
  if (!countries || !countries.length) return '';
  const now = new Date().getFullYear();
  const years = [];
  for (let y = 1990; y <= now; y++) years.push(y);
  const nCols = years.length;

  const TYPES = {
    packing: { label: 'Court-packing (seats added / allies installed)', glyph: 'P' },
    purge: { label: 'Purge / removal of justices', glyph: '×' },
    reform: { label: 'Structural reform', glyph: 'R' },
  };
  const prio = { reform: 1, purge: 2, packing: 3 };

  const rows = countries
    .map((c) => {
      const events = {}; // year -> { type, event }
      const ch = (c.supremeCourt && c.supremeCourt.courtHistory) || [];
      for (const h of ch) {
        if (!TYPES[h.type]) continue;
        for (const y of courtEventYears(h.period)) {
          if (!events[y] || prio[h.type] > prio[events[y].type]) events[y] = { type: h.type, event: h.event };
        }
      }
      const yrs = Object.keys(events).map(Number);
      return { c, events, n: yrs.length, first: yrs.length ? Math.min(...yrs) : Infinity };
    })
    .sort((a, b) => (b.n > 0) - (a.n > 0) || a.first - b.first || a.c.country.localeCompare(b.c.country));

  const withData = rows.filter((r) => r.n > 0).length;
  const tick = (y) => (y % 5 === 0 ? ' ptl-tick' : '');
  const header = years.map((y) => `<span class="ptl-yr${tick(y)}">${y % 5 === 0 ? y : ''}</span>`).join('');

  // Per-year count of interventions, for the bar strip.
  const counts = years.map((y) => rows.reduce((n, r) => n + (r.events[y] ? 1 : 0), 0));
  const maxCount = Math.max(1, ...counts);
  const barRow = years
    .map((y, i) => {
      const n = counts[i];
      const h = Math.round((n / maxCount) * 100);
      const d = `${y}: ${n} court intervention${n === 1 ? '' : 's'}`;
      return `<span class="ptl-bar${tick(y)}" data-d="${esc(d)}" title="${esc(d)}"><span style="height:${n ? h : 0}%"></span></span>`;
    })
    .join('');

  const bodyRows = rows
    .map(({ c, events }) => {
      const cells = years
        .map((y) => {
          const e = events[y];
          if (!e) return `<span class="cm-c${tick(y)}" data-d="${esc(`${c.country} ${y}: no recorded court change`)}" title="${esc(`${c.country} ${y}`)}"></span>`;
          const t = TYPES[e.type];
          const d = `${c.country} ${y} — ${t.label}: ${e.event}`;
          return `<span class="cm-c cm-${e.type}${tick(y)}" data-d="${esc(d)}" title="${esc(d)}">${esc(t.glyph)}</span>`;
        })
        .join('');
      return `          <a class="ptl-lbl ptl-row" href="countries/${esc(c.code)}.html">${esc(c.country)}</a>${cells}`;
    })
    .join('\n');

  const legend = Object.entries(TYPES)
    .map(([k, t]) => `<span class="ptl-key"><span class="cm-c cm-${k}">${esc(t.glyph)}</span>${esc(t.label)}</span>`)
    .join('');

  const gridCols = `grid-template-columns: var(--ptl-lbl) repeat(${nCols}, var(--ptl-cell))`;
  return `    <section id="courts-map" class="tab-panel" role="tabpanel" aria-labelledby="tab-courts" tabindex="0">
      <h2>${CUR.hInterventions}</h2>
      <p class="section-intro">${P(`When each tracked country's <strong>high court was restructured</strong> — court-packing, purges, and structural reforms — from the court histories in the country dossiers. Continuity (normal turnover) is left blank; only documented interventions are marked, colour and glyph both. Interventions happen under governments of every stripe — the grid is a record, not a verdict. {n} countries have a compiled court history so far; the rest show blank (see the country epics).`, { n: withData })}</p>
      <p class="ptl-caption" id="cm-caption" aria-live="polite">${CUR.capCm}</p>
      <div class="table-scroll">
        <div class="ptl" id="cm-grid" style="${gridCols}">
          <span class="ptl-corner">${CUR.thYear} →</span>${header}
          <span class="ptl-lbl ptl-tally-lbl" data-d="${CUR.dInterventions}" title="${CUR.tInterventionsPerYear}">${CUR.lblInterventions}</span>${barRow}
${bodyRows}
        </div>
      </div>
      <div class="ptl-legend">${legend}</div>
    </section>
`;
}

// The legislative bloc in force in a given year = the legislativeControl[] entry
// with the greatest start ≤ year that spans it. Mirrors ptlStateFor.
function legStateFor(country, year, now) {
  let best = null;
  for (const l of country.legislativeControl || []) {
    const s = ptlYear(l.start, now);
    const e = ptlYear(l.end, now);
    if (s <= year && year <= e && (!best || s >= ptlYear(best.start, now))) best = l;
  }
  return best;
}
// Year-by-year grid of the FSP-member party's standing in the lower house
// (issue #106/#107), from each country's legislativeControl[].
function renderLegislativeGrid(countries) {
  if (!countries || !countries.length) return '';
  const now = new Date().getFullYear();
  const years = [];
  for (let y = 1990; y <= now; y++) years.push(y);
  const nCols = years.length;

  const BLOCS = {
    majority: { label: 'FSP majority (party or its governing coalition)', glyph: 'M' },
    plurality: { label: 'FSP plurality (largest, no majority)', glyph: 'P' },
    minority: { label: 'FSP minority government', glyph: 'm' },
    opposition: { label: 'FSP in opposition', glyph: '' },
    'single-party': { label: 'One-party state', glyph: '1' },
  };

  const rows = countries
    .map((c) => {
      const lc = c.legislativeControl || [];
      const first = lc.length ? Math.min(...lc.map((l) => ptlYear(l.start, now))) : Infinity;
      return { c, has: lc.length > 0, first };
    })
    .sort((a, b) => (b.has ? 1 : 0) - (a.has ? 1 : 0) || a.first - b.first || a.c.country.localeCompare(b.c.country));

  const withNames = rows.filter((r) => r.has).map((r) => r.c.country);
  const withData = withNames.length;
  const tick = (y) => (y % 5 === 0 ? ' ptl-tick' : '');
  const header = years.map((y) => `<span class="ptl-yr${tick(y)}">${y % 5 === 0 ? y : ''}</span>`).join('');

  // Per-year count of countries where the FSP party/coalition holds a majority.
  const counts = years.map((y) => rows.reduce((n, r) => {
    const l = legStateFor(r.c, y, now);
    return n + (l && l.fspBloc === 'majority' ? 1 : 0);
  }, 0));
  const maxCount = Math.max(1, ...counts);
  const barRow = years
    .map((y, i) => {
      const n = counts[i];
      const h = Math.round((n / maxCount) * 100);
      const d = `${y}: ${n} ${n === 1 ? 'country' : 'countries'} with an FSP legislative majority`;
      return `<span class="ptl-bar${tick(y)}" data-d="${esc(d)}" title="${esc(d)}"><span style="height:${n ? h : 0}%"></span></span>`;
    })
    .join('');

  const bodyRows = rows
    .map(({ c }) => {
      const cells = years
        .map((y) => {
          const l = legStateFor(c, y, now);
          if (!l) return `<span class="lg-c${tick(y)}" data-d="${esc(`${c.country} ${y}: no data`)}" title="${esc(`${c.country} ${y}`)}"></span>`;
          const b = BLOCS[l.fspBloc] || { label: l.fspBloc, glyph: '' };
          const d = `${c.country} ${y} — ${b.label}${l.seats ? ` (${l.seats})` : ''}`;
          return `<span class="lg-c lg-${l.fspBloc}${tick(y)}" data-d="${esc(d)}" title="${esc(d)}">${esc(b.glyph)}</span>`;
        })
        .join('');
      return `          <a class="ptl-lbl ptl-row" href="countries/${esc(c.code)}.html">${esc(c.country)}</a>${cells}`;
    })
    .join('\n');

  const legend = Object.entries(BLOCS)
    .map(([k, b]) => `<span class="ptl-key"><span class="lg-c lg-${k}">${esc(b.glyph)}</span>${esc(b.label)}</span>`)
    .join('');

  const gridCols = `grid-template-columns: var(--ptl-lbl) repeat(${nCols}, var(--ptl-cell))`;
  return `    <section id="legislative-map" class="tab-panel" role="tabpanel" aria-labelledby="tab-legislative" tabindex="0">
      <h2>${CUR.hLegControl}</h2>
      <p class="section-intro">${T(`The FSP-member party's standing in the <strong>lower house</strong> each year — whether it (or its governing coalition) held a <strong>majority</strong>, a <strong>plurality</strong>, a <strong>minority</strong> government, or sat in <strong>opposition</strong>. A coalition majority is not a single-party majority (see each cell's detail).`)} ${withData === 1 ? P(`<strong>{n}</strong> country compiled so far ({names}); the rest are blank pending the country epics (#107).`, { n: withData, names: esc(withNames.join(', ')) }) : P(`<strong>{n}</strong> countries compiled so far ({names}); the rest are blank pending the country epics (#107).`, { n: withData, names: esc(withNames.join(', ')) })}</p>
      <p class="ptl-caption" id="lg-caption" aria-live="polite">${CUR.capLg}</p>
      <div class="table-scroll">
        <div class="ptl" id="lg-grid" style="${gridCols}">
          <span class="ptl-corner">${CUR.thYear} →</span>${header}
          <span class="ptl-lbl ptl-tally-lbl" data-d="${CUR.dLegMajority}" title="${CUR.tLegMajorities}">${CUR.lblFspMajority}</span>${barRow}
${bodyRows}
        </div>
      </div>
      <div class="ptl-legend">${legend}</div>
    </section>
`;
}

// The bench-control band in force in a given year = the supremeCourt.benchControl[]
// entry with the greatest start ≤ year that spans it. Mirrors legStateFor. Returns
// null for years no sourced band covers (rendered as "no data", never guessed).
function benchStateFor(country, year, now) {
  let best = null;
  for (const b of (country.supremeCourt && country.supremeCourt.benchControl) || []) {
    const s = ptlYear(b.start, now);
    const e = ptlYear(b.end, now);
    if (s <= year && year <= e && (!best || s >= ptlYear(best.start, now))) best = b;
  }
  return best;
}

// Hover/label text for one bench-control band: state plus the sourced seat count
// when both numbers are present — counts are never derived or invented here.
function benchCellText(country, year, band) {
  const CTRL_LABEL = {
    aligned: 'aligned',
    partial: 'partial',
    independent: 'independent',
  };
  const counts = band.fspAppointed != null && band.size != null
    ? ` — ${band.fspAppointed} of ${band.size} justices appointed under FSP-era governments`
    : '';
  return `${country} ${year}: ${CTRL_LABEL[band.control] || band.control}${counts}`;
}

// Year-by-year grid of high-court bench control by APPOINTMENT PROVENANCE
// (issue #129), from each country's supremeCourt.benchControl[]. Rendered inside
// the "Court interventions" tab panel, below the interventions grid — provenance
// is the weaker claim; interventions (packing/purges) are the stronger one.
function renderCourtSeatsGrid(countries) {
  const now = new Date().getFullYear();
  const years = [];
  for (let y = 1990; y <= now; y++) years.push(y);
  const nCols = years.length;

  const STATES = {
    aligned: { label: 'FSP-era appointees a majority of the bench', glyph: 'M' },
    partial: { label: 'Some FSP-era appointees, not a majority', glyph: 'p' },
    independent: { label: 'No FSP-era-appointed presence', glyph: '' },
  };

  // Rows: only countries with a sourced benchControl record — no padding rows.
  const rows = countries
    .map((c) => {
      const bc = (c.supremeCourt && c.supremeCourt.benchControl) || [];
      const firstAligned = bc.filter((b) => b.control === 'aligned').map((b) => ptlYear(b.start, now));
      return { c, has: bc.length > 0, first: firstAligned.length ? Math.min(...firstAligned) : Infinity };
    })
    .filter((r) => r.has)
    .sort((a, b) => a.first - b.first || a.c.country.localeCompare(b.c.country));
  if (!rows.length) return '';

  const tick = (y) => (y % 5 === 0 ? ' ptl-tick' : '');
  const header = years.map((y) => `<span class="ptl-yr${tick(y)}">${y % 5 === 0 ? y : ''}</span>`).join('');

  // Per-year count of countries whose bench is majority-FSP-appointed, for the bar strip.
  const counts = years.map((y) => rows.reduce((n, r) => {
    const b = benchStateFor(r.c, y, now);
    return n + (b && b.control === 'aligned' ? 1 : 0);
  }, 0));
  const maxCount = Math.max(1, ...counts);
  const barRow = years
    .map((y, i) => {
      const n = counts[i];
      const h = Math.round((n / maxCount) * 100);
      const d = `${y}: ${n} ${n === 1 ? 'country' : 'countries'} where FSP-era appointees were a majority of the bench`;
      return `<span class="ptl-bar${tick(y)}" data-d="${esc(d)}" title="${esc(d)}"><span style="height:${n ? h : 0}%"></span></span>`;
    })
    .join('');

  const bodyRows = rows
    .map(({ c }) => {
      const cells = years
        .map((y) => {
          const b = benchStateFor(c, y, now);
          if (!b) return `<span class="cs-c${tick(y)}" data-d="${esc(`${c.country} ${y}: no sourced data`)}" title="${esc(`${c.country} ${y}: no sourced data`)}"></span>`;
          const st = STATES[b.control] || { label: b.control, glyph: '' };
          const d = benchCellText(c.country, y, b);
          return `<span class="cs-c cs-${esc(b.control)}${tick(y)}" data-d="${esc(d)}" title="${esc(d)}">${esc(st.glyph)}</span>`;
        })
        .join('');
      return `          <a class="ptl-lbl ptl-row" href="countries/${esc(c.code)}.html">${esc(c.country)}</a>${cells}`;
    })
    .join('\n');

  // Legend only the states that occur, plus "no data" if any year is uncovered.
  const present = new Set();
  let anyGap = false;
  for (const { c } of rows) for (const y of years) {
    const b = benchStateFor(c, y, now);
    if (b) present.add(b.control); else anyGap = true;
  }
  const legend = Object.entries(STATES)
    .filter(([k]) => present.has(k))
    .map(([k, s]) => `<span class="ptl-key"><span class="cs-c cs-${k}">${esc(s.glyph)}</span>${esc(s.label)}</span>`)
    .concat(anyGap ? [`<span class="ptl-key"><span class="cs-c"></span>No sourced data</span>`] : [])
    .join('');

  const gridCols = `grid-template-columns: var(--ptl-lbl) repeat(${nCols}, var(--ptl-cell))`;
  return `    <section id="courtbench-map" class="tab-panel" role="tabpanel" aria-labelledby="tab-courtbench" tabindex="0">
      <h2>${CUR.hSeatsByGov}</h2>
      <p class="section-intro">${P(`For each country with a sourced record, <strong>who appointed the sitting high-court bench</strong> each year — whether justices appointed under FSP-member governments were a <strong>majority</strong> (the years marked here, and the vertical red hatch on the map), a <strong>minority</strong>, or absent. This grid records <strong>appointment provenance only</strong>: appointment by a government does not by itself demonstrate that a court serves it — courts counted here have ruled against the governments that appointed them (Brazil's mensalão convictions, Uruguay's 2013 rulings). The stronger claim — documented packing, purges and structural reforms — is the <strong>Court interventions</strong> tab. {n} countries have a sourced bench record; the rest are omitted rather than estimated. Each cell's detail cites the counts only where sources give them.`, { n: rows.length })}</p>
      <p class="ptl-caption" id="cs-caption" aria-live="polite">${CUR.capCs}</p>
      <div class="table-scroll">
        <div class="ptl" id="cs-grid" style="${gridCols}">
          <span class="ptl-corner">${CUR.thYear} →</span>${header}
          <span class="ptl-lbl ptl-tally-lbl" data-d="${CUR.dBenchMajority}" title="${CUR.tMajorityBenches}">${CUR.lblMajorityBenches}</span>${barRow}
${bodyRows}
        </div>
      </div>
      <div class="ptl-legend">${legend}</div>
    </section>
`;
}

function renderCountryIndex(countries) {
  if (!countries || !countries.length) return '';
  const cards = countries
    .map((c) => {
      const n = (c.fspPresidents || []).length;
      return `      <a class="country-card" href="countries/${esc(c.code)}.html">
        <span class="cc-name">${esc(c.country)}</span>
        <span class="cc-party">${esc(c.fspParty)}</span>
        <span class="cc-count">${esc(n)} ${n === 1 ? CUR.fspPresidentOne : CUR.fspPresidentMany}</span>
      </a>`;
    })
    .join('\n');
  return `    <section id="countries">
      <h2>${CUR.hCountries}</h2>
      <p class="section-intro">${T(`Per-country dossiers: presidential succession since 1990 (FSP presidents highlighted) and the Supreme Court history.`)}</p>
      <div class="country-index">
${cards}
      </div>
    </section>
`;
}

function renderFormation(f) {
  if (!f || !f.items || !f.items.length) return '';
  const cards = f.items
    .map((it) => {
      const flag = it.verified === false ? ` <span class="flag" title="${CUR.tReported}">?</span>` : '';
      return `      <article class="related-card">
        <h3>${esc(it.title)}${flag}</h3>
        <p>${esc(it.text)}${cite(it.sources)}</p>
      </article>`;
    })
    .join('\n');
  return `    <section id="origins">
      <h2>${esc(f.title || 'Origins & formative networks')}</h2>
      <p class="section-intro">${esc(f.note || '')}</p>
      <div class="party-grid">
${cards}
      </div>
    </section>
`;
}

function renderCourtHistory(sc) {
  if (!sc || !sc.courtHistory || !sc.courtHistory.length) return '';
  const rows = sc.courtHistory
    .map((h) => {
      const cls = h.fspRelated ? ' class="fsp-row"' : '';
      const flag = h.verified === false ? ` <span class="flag" title="${CUR.tBroad}">?</span>` : '';
      const sizeCell = h.size != null ? `${esc(h.size)}` : '<span class="muted">—</span>';
      return `        <tr${cls}>
          <td>${esc(h.period)}</td>
          <td><span class="ch-type ch-${esc(h.type)}">${esc(h.type)}</span></td>
          <td>${esc(h.event)}${flag}</td>
          <td>${sizeCell}</td>
          <td class="notes">${esc(h.appointingGovernment || '')}</td>
        </tr>`;
    })
    .join('\n');
  const src = (sc.courtHistorySources || [])
    .map((u) => `<a href="${esc(u)}" rel="noopener noreferrer" target="_blank">${CUR.sourceWord}</a>`)
    .join(' · ');
  return `    <section>
      <h2>${CUR.hCourtHistory}</h2>
      <p class="section-intro">${T(`Structural changes to the court during the Foro de São Paulo era — size changes, court-packings, purges and reforms. <span class="ch-type ch-packing">packing</span>/<span class="ch-type ch-purge">purge</span> mark expansions and forced removals.`)} ${src ? `${CUR.sourcesWord}: ${src}.` : ''}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th>${CUR.thPeriod}</th><th>${CUR.thType}</th><th>${CUR.thChange}</th><th>${CUR.thSeats}</th><th>${CUR.thGovernment}</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
`;
}

// Country-page table of the sourced bench-control bands (issue #129) — the same
// data behind the "seats by appointing government" grid on the front page.
// Provenance framing only; every band cites its sources inline.
function renderBenchControl(sc) {
  if (!sc || !sc.benchControl || !sc.benchControl.length) return '';
  const rows = sc.benchControl
    .map((b) => {
      const period = `${b.start}–${b.end}`;
      const bench = b.fspAppointed != null && b.size != null
        ? `${b.fspAppointed} of ${b.size}`
        : b.fspAppointed != null
          ? `${b.fspAppointed}`
          : b.size != null
            ? `bench of ${b.size}`
            : '<span class="muted">—</span>';
      return `        <tr${b.control === 'aligned' ? ' class="fsp-row"' : ''}>
          <td>${esc(period)}</td>
          <td><span class="ch-type cs-t-${esc(b.control)}">${esc(b.control)}</span></td>
          <td>${bench}</td>
          <td class="notes">${esc(b.note || '')}${srcLinks(b.sources)}</td>
        </tr>`;
    })
    .join('\n');
  return `    <section>
      <h2>${CUR.hBench}</h2>
      <p class="section-intro">${T(`Sourced period bands: how much of the sitting high-court bench was appointed (or, where sources say so, effectively controlled) under FSP-member governments. <strong>Appointment provenance is not a claim about how judges rule</strong> — see each band's notes; documented interventions are in the court history above. Seat counts appear only where sources give them; years outside these bands are uncovered, not asserted.`)}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th>${CUR.thPeriod}</th><th>${CUR.thControl}</th><th>${CUR.thFspAppointees}</th><th>${CUR.thNotesSources}</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
`;
}

function renderJustices(sc) {
  if (!sc || !sc.justices || !sc.justices.length) return '';
  const rows = sc.justices
    .map((j) => {
      const cls = j.fspAppointed ? ' class="fsp-row"' : '';
      const flag = j.fspAppointed ? ' <span class="fsp-badge">FSP</span>' : '';
      return `        <tr${cls}>
          <td>${esc(j.year)}</td>
          <td>${esc(j.name)}${flag}</td>
          <td>${esc(j.appointedBy)}${j.appointedParty ? ` <span class="muted">(${esc(j.appointedParty)})</span>` : ''}</td>
          <td>${esc(j.status || '')}</td>
          <td class="notes">${esc(j.background || '')}</td>
        </tr>`;
    })
    .join('\n');
  return `    <section>
      <h2>${CUR.hCourtComposition}</h2>
      <p class="section-intro">${T(`Each justice with the president (and party) who appointed them; rows marked <span class="fsp-badge">FSP</span> were appointed by a Foro de São Paulo member/affiliated president. "Background" notes prior political/professional roles where notable — justices are not formal party members.`)}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th>${CUR.thApptYear}</th><th>${CUR.thJustice}</th><th>${CUR.thAppointedBy}</th><th>${CUR.thStatus}</th><th>${CUR.thBackground}</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
`;
}

// Small inline source-link list for country pages (sources are raw URLs).
function srcLinks(arr) {
  if (!arr || !arr.length) return '';
  return ' <span class="src-links">(' + arr
    .map((u, i) => `<a href="${esc(u)}" rel="noopener noreferrer" target="_blank">${CUR.sourceWord} ${i + 1}</a>`)
    .join(', ') + ')</span>';
}

// FSP-bloc arithmetic for one legislativeComposition entry. In-government FSP
// strength is what any majority claim is about: FSP-listed parties sitting with
// the opposition (e.g. Mexico's PRD in 2024) must not inflate the governing bloc.
function fspBlocStats(e) {
  const g = e.government || {};
  const fspAll = e.parties.filter((p) => p.fsp);
  const total = fspAll.reduce((n, p) => n + (p.seats || 0), 0);
  const gov = fspAll.filter((p) => p.align === 'government').reduce((n, p) => n + (p.seats || 0), 0);
  const opp = total - gov;
  const bloc = g.fspInGovernment ? gov : total;
  const thr = e.majorityThreshold;
  let tail;
  if (!g.fspInGovernment) tail = T('The FSP parties sat in opposition.');
  else if (thr && bloc >= thr) tail = T('The FSP bloc holds a majority in this chamber in its own right.');
  else if (g.hasMajority) tail = T('A working majority is assembled with non-FSP coalition partners.');
  else tail = T('The FSP party held the presidency but not a majority in this chamber.');
  return { bloc, opp, tail, label: g.fspInGovernment && opp ? T('FSP member parties in government') : T('FSP member parties together') };
}

// Detailed per-election legislative composition on the country page (seats by
// party, and whether the governing coalition held a majority). Issue #106 detail.
function renderLegislativeComposition(c) {
  const comps = c.legislativeComposition || [];
  if (!comps.length) return '';
  const ALIGN = { government: CUR.alignGovernment, opposition: CUR.alignOpposition, mixed: CUR.alignMixed, independent: CUR.alignIndependent };
  const blocks = comps
    .map((e) => {
      const prows = e.parties
        .map((pt) => {
          const fsp = pt.fsp ? ' <span class="fsp-badge">FSP</span>' : '';
          return `        <tr${pt.fsp ? ' class="fsp-row"' : ''}>
          <td><strong>${esc(pt.abbr || pt.name)}</strong>${fsp}</td>
          <td class="notes">${esc(pt.abbr ? pt.name || '' : '')}</td>
          <td>${esc(pt.seats)}</td>
          <td>${esc(ALIGN[pt.align] || pt.align || '')}</td>
        </tr>`;
        })
        .join('\n');
      const g = e.government || {};
      const maj = g.hasMajority ? T('commanded a working majority') : T('lacked a majority');
      // Contrast the governing FSP bloc with the majority threshold — to make
      // explicit whether the FSP bloc alone is a majority or the governing
      // majority is built with non-FSP coalition partners. FSP-listed parties
      // sitting in opposition are reported separately, never folded in.
      const st = fspBlocStats(e);
      const thr = e.majorityThreshold;
      const pct = e.totalSeats ? Math.round((st.bloc / e.totalSeats) * 100) : 0;
      const gap = thr ? thr - st.bloc : 0;
      const oppNote = g.fspInGovernment && st.opp
        ? ` ${st.opp === 1 ? P('A further {n} FSP-listed seat sat with the opposition.', { n: st.opp }) : P('A further {n} FSP-listed seats sat with the opposition.', { n: st.opp })}`
        : '';
      const gapPhrase = gap === 1
        ? P('{gap} seat short of the {thr}-seat majority', { gap, thr: esc(thr) })
        : P('{gap} seats short of the {thr}-seat majority', { gap, thr: esc(thr) });
      const fspLine = st.bloc
        ? `      <p class="notice"><strong>${st.label}: ${st.bloc} ${CUR.wordOf} ${esc(e.totalSeats)}</strong> (${pct}%)${thr ? ` — ${st.bloc >= thr ? T('a majority on their own') : gapPhrase}` : ''}. ${st.tail}${oppNote}</p>\n`
        : '';
      // Visual seat-share bar: parties ordered government → mixed → independent →
      // opposition (FSP parties first within their own alignment group, keeping
      // FSP colour), with a marker at the majority threshold — so it's obvious at
      // a glance whether (and with whom) the governing bloc crosses the line.
      const rank = { government: 0, mixed: 1, independent: 2, opposition: 3 };
      const seg = (p) => (p.fsp ? 'fsp' : (p.align || 'independent'));
      const segs = e.totalSeats
        ? [...e.parties].sort((a, b) =>
              ((rank[a.align] ?? 2) - (rank[b.align] ?? 2)) || ((b.fsp ? 1 : 0) - (a.fsp ? 1 : 0)) || (b.seats - a.seats))
            .map((p) => `<span class="seatseg seatseg-${seg(p)}" style="width:${(p.seats / e.totalSeats * 100).toFixed(2)}%" title="${esc(`${p.abbr || p.name}: ${p.seats} — ${ALIGN[p.align] || p.align || ''}`)}"></span>`).join('')
        : '';
      const majMark = e.majorityThreshold && e.totalSeats
        ? `<span class="seatbar-maj" style="left:${(e.majorityThreshold / e.totalSeats * 100).toFixed(2)}%" title="Majority = ${esc(e.majorityThreshold)} of ${esc(e.totalSeats)}"></span>`
        : '';
      const seatbar = segs
        ? `      <div class="seatbar" role="img" aria-label="Seats by bloc for ${esc(e.year)}; majority line at ${esc(e.majorityThreshold || '')} of ${esc(e.totalSeats)}">${segs}${majMark}</div>\n`
        : '';
      return `      <h3>${esc(e.year)} — ${esc(e.chamber)} (${esc(e.totalSeats)} ${CUR.wordSeats}${e.majorityThreshold ? `; ${CUR.wordMajority} = ${esc(e.majorityThreshold)}` : ''})</h3>
${seatbar}      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th>${CUR.thParty}</th><th>${CUR.thFullName}</th><th>${CUR.thSeats}</th><th>${CUR.thAlignment}</th></tr></thead>
          <tbody>
${prows}
          </tbody>
        </table>
      </div>
${fspLine}      <p class="section-intro">${P(`<strong>Government:</strong> {led} — {maj}. FSP party in government: <strong>{yesno}</strong>.`, { led: esc(g.led || ''), maj, yesno: g.fspInGovernment ? CUR.wordYes : CUR.wordNo })}${g.note ? ` ${esc(g.note)}` : ''}${srcLinks(e.sources)}</p>`;
    })
    .join('\n');
  const fp = c.fspParties;
  const fspNote = fp
    ? `      <p class="notice">${P(`FSP member parties (highlighted <span class="fsp-badge">FSP</span>): <strong>{names}</strong>.`, { names: (fp.current || []).map(esc).join(', ') })}${fp.foundingOnly && fp.foundingOnly.length ? ` ${P(`Also 1990 founding members: {names}.`, { names: fp.foundingOnly.map(esc).join(', ') })}` : ''}${fp.note ? ` ${esc(fp.note)}` : ''}</p>\n`
    : '';
  return `    <section>
      <h2>${CUR.hLegComposition}</h2>
      <p class="section-intro">${T(`Seats by party for recent elections, and whether the governing coalition held a majority. In a fragmented system a governing majority is assembled across several parties — no party governs alone; a coalition majority is not a single-party majority. Each bar orders blocs left→right with a marker at the majority line.`)}</p>
      <div class="seatbar-legend"><span class="ptl-key"><span class="seatseg-key seatseg-fsp"></span>${CUR.legFspParty}</span><span class="ptl-key"><span class="seatseg-key seatseg-government"></span>${CUR.legGovAlly}</span><span class="ptl-key"><span class="seatseg-key seatseg-mixed"></span>${CUR.alignMixed}</span><span class="ptl-key"><span class="seatseg-key seatseg-opposition"></span>${CUR.alignOpposition}</span><span class="ptl-key"><span class="seatbar-maj-key"></span>${CUR.legMajLine}</span></div>
${fspNote}${blocks}
    </section>
`;
}

function renderCountryPage(c) {
  const rows = c.presidentialSuccession
    .map((p) => {
      const cls = p.fsp ? ' class="fsp-row"' : '';
      const flag = p.fsp ? '<span class="fsp-badge">FSP</span>' : '';
      return `        <tr${cls}>
          <td>${esc(p.start)}–${esc(p.end)}</td>
          <td>${esc(p.name)} ${flag}</td>
          <td>${esc(p.party)}</td>
          <td class="notes">${esc(p.notes || '')}</td>
        </tr>`;
    })
    .join('\n');
  const sc = c.supremeCourt || {};
  const js = sc.justices || [];
  const fspApp = js.filter((j) => j.fspAppointed).length;
  const benchTally = js.length
    ? `        <dt>${CUR.dtFspAppointed}</dt><dd><strong>${fspApp} of ${js.length}</strong> sitting justices${fspApp * 2 > js.length ? ' — a majority of the current bench' : fspApp * 2 === js.length ? ' — half the current bench' : ' — a minority of the current bench'}. <span class="muted">This is appointment provenance (who nominated each justice), <strong>not</strong> a claim about how they rule — justices serve independently.</span></dd>\n`
    : '';
  const sources = (c.sources || [])
    .map((u) => `        <li><a href="${esc(u)}" rel="noopener noreferrer" target="_blank">${esc(u)}</a></li>`)
    .join('\n');
  const route = `countries/${c.code}.html`;
  return `<!DOCTYPE html>
<html lang="${LANG}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(c.country)} — ${CUR.countryTitleSuffix}</title>
${I18N.hreflangHead(LANG, route)}
  <link rel="stylesheet" href="${UP}styles.css?v=${ASSET_VER.css}" />
${ANALYTICS}
</head>
<body>
  <header class="site-header">
    <div class="wrap">
      ${I18N.switcher(LANG, route, CUR)}
      <p class="updated"><a href="../index.html" style="color:#fff">${CUR.backToIndex}</a></p>
      <h1>${esc(c.country)}</h1>
      <p class="subtitle">${CUR.countrySubtitle}</p>
      <p class="lead">${CUR.fspPartyLabel}: <strong>${esc(c.fspParty)}</strong> (${esc(c.fspStatus)}). ${CUR.fspPresidentsLabel}: ${esc((c.fspPresidents || []).join(', ') || '—')}.</p>
    </div>
  </header>${I18N.disclaimerHtml(CUR)}
  <main class="wrap">
    <section>
      <h2>${CUR.hPresidential}</h2>
      <p class="section-intro">${T(`Rows highlighted <span class="fsp-badge">FSP</span> mark presidents from a Foro de São Paulo member/affiliated party.`)}</p>
      <div class="table-scroll">
        <table class="meetings">
          <thead><tr><th>${CUR.thPeriod}</th><th>${CUR.thPresident}</th><th>${CUR.thParty}</th><th>${CUR.thNotes}</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </div>
    </section>
${renderLegislativeComposition(c)}
    <section>
      <h2>${CUR.hHighCourt} — ${esc(sc.name || '')}</h2>
      <dl class="facts">
        ${sc.size ? `<dt>${CUR.thSeats}</dt><dd>${esc(sc.size)}</dd>` : ''}
        <dt>${CUR.dtAppointment}</dt><dd>${esc(sc.appointmentMethod || '')}</dd>
${benchTally}        <dt>${CUR.dtFspChanges}</dt><dd>${esc(sc.fspEraChanges || '')}</dd>
        <dt>${CUR.dtRemains}</dt><dd>${esc(sc.stillServing || '')}</dd>
        <dt>${CUR.dtVerified}</dt><dd>${sc.verified ? CUR.verifiedYes : CUR.verifiedNo}</dd>
      </dl>
    </section>
${renderCourtHistory(sc)}
${renderBenchControl(sc)}
${renderJustices(sc)}
    <section>
      <h2>${CUR.sourcesWord}</h2>
      <ol class="references">
${sources}
      </ol>
    </section>
  </main>
  <footer class="site-footer">
    <div class="wrap"><p>Generated from <code>data/countries/${esc(c.code)}.json</code>. <a href="../index.html">${CUR.backToChronology}</a>.</p></div>
  </footer>
</body>
</html>
`;
}

function buildHtml(data, archives, codeByCountry, countries, archiveDocs) {
  const { meta, founding } = data;
  const officialPdfs = loadOfficialPdfs();
  const declTextIndex = loadDeclTextIndex();
  return `<!DOCTYPE html>
<html lang="${LANG}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(meta.title)}</title>
  <meta name="description" content="${esc(meta.description)}" />
${I18N.hreflangHead(LANG, '')}
  <link rel="stylesheet" href="${UP}styles.css?v=${ASSET_VER.css}" />
${ANALYTICS}
</head>
<body>
  <header class="site-header">
    <div class="wrap">
      ${I18N.switcher(LANG, '', CUR)}
      <h1>${esc(meta.title)}</h1>
      <p class="subtitle">${esc(meta.subtitle)}</p>
      <p class="lead">${esc(meta.description)}</p>
      <p class="updated">${CUR.lastUpdatedLabel}: ${esc(meta.lastUpdated)}</p>
      <div class="viz-chips">
        <a href="#atlas">🗺 ${CUR.chipMap}</a>
        <a href="#presidents-map">🏛 ${CUR.chipPresidencies}</a>
        <a href="#legislative-map">📊 ${CUR.chipLegislatures}</a>
        <a href="#courts-map">⚖ ${CUR.navCourts}</a>
        <a href="#documents">📄 ${CUR.chipDeclarations}</a>
      </div>
    </div>
  </header>${I18N.disclaimerHtml(CUR)}
${renderNav()}

  <main class="wrap">
    <div class="notice">
      <strong>${CUR.dataQualityLabel}:</strong> ${esc(meta.dataQualityNote)}
    </div>

${renderAtlas(countries)}
${renderVizTabs(countries)}
    <section id="founding">
      <h2>${CUR.hFounding}</h2>
      <dl class="facts">
        <dt>${CUR.dtFirstMeeting}</dt><dd>${esc(founding.date.replace('/', ' – '))}</dd>
        <dt>${CUR.dtPlace}</dt><dd>${esc(founding.city)}, ${esc(founding.country)}</dd>
        <dt>${CUR.dtVenue}</dt><dd>${esc(founding.venue)}</dd>
        <dt>${CUR.dtConvenedBy}</dt><dd>${esc(founding.convenedBy)}</dd>
        <dt>${CUR.dtOriginalName}</dt><dd>${esc(founding.originalName)}</dd>
        <dt>${CUR.dtRenamed}</dt><dd>${esc(founding.renamed)}</dd>
        <dt>${CUR.dtContext}</dt><dd>${esc(founding.context)}</dd>
        <dt>${CUR.dtAttendance}</dt><dd>${esc(founding.attendance)}</dd>
      </dl>
    </section>

${renderFormation(data.formation)}
    <section id="timeline">
      <h2>${CUR.hTimeline}</h2>
      <ol class="timeline">
${renderTimeline(data.meetings)}
      </ol>
    </section>

    <section id="meetings">
      <h2>${CUR.hMeetings}</h2>
      <p class="section-intro">${T(`All recorded editions of the Forum. A <span class="flag">?</span> marks dates or edition numbers not yet verified against a primary source. Years with no meeting (1994, 1999, 2003, 2004, 2006, 2020–2022) are omitted.`)}</p>
      <p class="notice">${P(`Edition numbers follow the Forum’s own numbered declarations{citeBook}, which run <strong>XI = Antigua 2002 → XII = São Paulo 2005</strong> — the encuentro planned for <strong>Quito in 2003 never took place</strong>. Every edition number is confirmed against a primary source — the PDF book through 2013, and each meeting’s own final declaration for 2014–2024. The dates and edition sequence draw on the Forum’s official numbered declarations{citeBook}, its per-meeting “Memoria” pages, and the chronology in Graça Salgueiro’s book{citeSalgueiro}. Where a declaration links to a live page, its Wayback snapshot is kept alongside it.`, { citeBook: cite(['foro-declaraciones-libro']), citeSalgueiro: cite(['salgueiro-foro']) })}</p>
      <div class="m-controls">
        <input type="search" id="m-search" placeholder="${CUR.searchPlaceholder}" aria-label="${CUR.searchMeetings}" />
        <select id="m-country" aria-label="${CUR.filterCountry}">
          <option value="">${CUR.allCountries}</option>
${[...new Set(data.meetings.map((m) => m.country))].sort().map((c) => `          <option value="${esc(c)}">${esc(c)}</option>`).join('\n')}
        </select>
        <select id="m-sort" aria-label="${CUR.sortYear}">
          <option value="asc">${CUR.thYear} ↑</option>
          <option value="desc">${CUR.thYear} ↓</option>
        </select>
        <span id="m-count" class="m-count" data-fmt="${CUR.meetingsCount}"></span>
      </div>
      <div class="table-scroll">
        <table class="meetings" id="meetings-table">
          <thead>
            <tr><th>${CUR.thEdition}</th><th>${CUR.thYear}</th><th>${CUR.thDates}</th><th>${CUR.thCity}</th><th>${CUR.thCountry}</th><th>${CUR.thDeclaration}</th><th>${CUR.thNotes}</th></tr>
          </thead>
          <tbody>
${renderMeetingsRows(data.meetings, archives)}
          </tbody>
        </table>
      </div>
    </section>

${renderDocumentsSection(officialPdfs, declTextIndex)}
    <section id="parties">
      <h2>${CUR.hParties}</h2>
      <p class="section-intro">${T(`A curated, non-exhaustive list of notable member parties. The Forum reports more than 100 participating parties and organizations today; the full <strong>membership rosters for 1990, 1993 and 2007 are listed below</strong> (from Regalado), and the current membership is still being compiled.`)}</p>
      <div class="party-grid">
${renderParties(data.parties)}
      </div>
${renderMembershipRosters(data.membershipRosters)}
      <h3>${CUR.hParticipating}</h3>
      <p class="countries">${data.participatingCountries.map(esc).join(' · ')}</p>
    </section>

${renderArmedMovements(data.armedMovements)}
${renderMembersInGovernment(data.membersInGovernment, codeByCountry)}
${renderCountryIndex(countries)}
${renderOrganization(data.organization)}
    <section id="related">
      <h2>${CUR.hRelated}</h2>
      <p class="section-intro">${T(`The Foro de São Paulo is often confused with newer left/progressive networks. It has <strong>not</strong> been renamed — these are distinct, coexisting organizations that sometimes coordinate or meet alongside it.`)}</p>
      <div class="party-grid">
${renderRelated(data.relatedOrganizations)}
      </div>
${renderComparison(data.foroVsPuebla)}
    </section>

${renderRegionalBodies(data.regionalBodies)}
${renderCriticalPerspectives(data.criticalPerspectives)}
    <section id="references">
      <h2>${CUR.hReferences}</h2>
      <p class="section-intro">${T(`Each reference links to the live source; where available, an <em>archived</em> link points to an Internet Archive snapshot as a permanent fallback (generated by <code>scripts/archive-refs.js</code>).`)}</p>
      <ol class="references">
${renderReferences(data.references, archives, archiveDocs)}
      </ol>
    </section>
  </main>

  <footer class="site-footer">
    <div class="wrap">
      <p>Compiled static site generated from <code>data/forum.json</code> by <code>build.js</code>. Open data — corrections welcome via pull request.</p>
    </div>
  </footer>
  <script src="${UP}app.js?v=${ASSET_VER.js}" defer></script>
</body>
</html>
`;
}

function main() {
  ASSET_VER.css = assetHash(path.join(SRC_DIR, 'styles.css'));
  ASSET_VER.js = assetHash(path.join(SRC_DIR, 'app.js'));
  const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  const archives = loadArchives();
  const countries = loadCountries();
  const codeByCountry = Object.fromEntries(countries.map((c) => [c.country, c.code]));
  buildRefIndex(data.references);
  const archiveDocs = loadArchiveDocs();
  const officialPdfByYear = Object.fromEntries(loadOfficialPdfs().map((p) => [p.year, p]));

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  // One full page tree per locale under docs/<lang>/ (core#9). The English
  // objects stay authoritative; localizeDeep with the committed dict is an
  // identity copy for 'en'. References are NEVER localized (buildRefIndex above
  // ran once on the English references and is shared by every locale).
  for (const lang of I18N.LOCALES) {
    LANG = lang;
    CUR = I18N.UI[lang];
    const dict = I18N.loadDict(lang);
    T = I18N.translator(dict);
    const ldata = I18N.localizeDeep(data, dict);
    const lcountries = I18N.localizeDeep(countries, dict);
    const ldir = path.join(OUT_DIR, lang);
    fs.mkdirSync(ldir, { recursive: true });

    UP = '../'; // locale index page → docs root
    const html = buildHtml(ldata, archives, codeByCountry, lcountries, archiveDocs);
    fs.writeFileSync(path.join(ldir, 'index.html'), html);

    UP = '../../'; // locale subpages → docs root

    // Per-country pages (presidential succession + high court).
    if (lcountries.length) {
      const cdir = path.join(ldir, 'countries');
      if (!fs.existsSync(cdir)) fs.mkdirSync(cdir, { recursive: true });
      for (const c of lcountries) {
        fs.writeFileSync(path.join(cdir, `${c.code}.html`), renderCountryPage(c));
      }
    }

    // Per-meeting detail pages.
    const mdir = path.join(ldir, 'meetings');
    if (!fs.existsSync(mdir)) fs.mkdirSync(mdir, { recursive: true });
    for (const m of ldata.meetings) {
      fs.writeFileSync(path.join(mdir, `${m.year}.html`), renderMeetingPage(m, archives, codeByCountry, officialPdfByYear));
    }
  }
  LANG = 'en'; CUR = I18N.UI.en; UP = ''; T = (s) => s;

  // Every pre-i18n URL stays alive as a redirect stub into the locale trees.
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), I18N.redirectStub('', 'Foro de São Paulo — Cronologia'));
  const stubMdir = path.join(OUT_DIR, 'meetings');
  if (!fs.existsSync(stubMdir)) fs.mkdirSync(stubMdir, { recursive: true });
  for (const m of data.meetings) {
    fs.writeFileSync(path.join(stubMdir, `${m.year}.html`), I18N.redirectStub(`meetings/${m.year}.html`, `Encontro ${m.year} — Foro de São Paulo`));
  }
  const stubCdir = path.join(OUT_DIR, 'countries');
  if (!fs.existsSync(stubCdir)) fs.mkdirSync(stubCdir, { recursive: true });
  for (const c of countries) {
    fs.writeFileSync(path.join(stubCdir, `${c.code}.html`), I18N.redirectStub(`countries/${c.code}.html`, `${c.country} — Foro de São Paulo`));
  }

  // Search-engine plumbing for the locale trees.
  const routes = [''].concat(
    data.meetings.map((m) => `meetings/${m.year}.html`),
    countries.map((c) => `countries/${c.code}.html`)
  );
  fs.writeFileSync(path.join(OUT_DIR, 'sitemap.xml'), I18N.sitemap(routes));
  fs.writeFileSync(path.join(OUT_DIR, 'robots.txt'), 'User-agent: *\nAllow: /\nSitemap: https://cronologia.github.io/fsp/sitemap.xml\n');

  // Copy static assets (currently just the stylesheet).
  fs.copyFileSync(path.join(SRC_DIR, 'styles.css'), path.join(OUT_DIR, 'styles.css'));
  fs.copyFileSync(path.join(SRC_DIR, 'app.js'), path.join(OUT_DIR, 'app.js'));

  // Publish the preserved-document vault (data/archive/) under docs/archive/ so
  // the "saved copy" links resolve on the live site. Git dedupes the identical
  // blobs, so committing both paths costs no extra storage.
  const archivedDocs = copyTree(ARCHIVE_SRC, path.join(OUT_DIR, 'archive'));

  // Publish the official-declaration corpus (ADR-0007): the numbered final
  // declarations 1990–2013 as local PDFs plus the extracted plain text, so
  // the Documents section and meeting pages can link preserved copies.
  const declPdfCount = copyTree(path.join(ROOT, 'data', 'declarations', 'pdf'), path.join(OUT_DIR, 'declarations', 'pdf'));
  copyTree(path.join(ROOT, 'data', 'declarations', 'text'), path.join(OUT_DIR, 'declarations', 'text'));

  // Disable Jekyll processing on GitHub Pages.
  fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '');

  // Regenerate the human-readable reference catalog from the same data, so it
  // never drifts (ADR-0002, ADR-0011).
  writeCatalog();

  const count = data.meetings.length;
  const archivedRefs = data.references.filter((r) => archives[r.url] && archives[r.url].archiveUrl).length;
  console.log(`Built docs/{${I18N.LOCALES.join(',')}}/index.html — ${I18N.LOCALES.length} locales (${count} meetings, ${data.parties.length} parties, ${data.references.length} references, ${archivedRefs} with archive fallback) + ${countries.length} country pages per locale + ${1 + count + countries.length} redirect stubs + sitemap.xml/robots.txt + ${archivedDocs} preserved documents + ${declPdfCount} declaration PDFs.`);
}

// Run the build only when invoked directly; when required (tests) just expose the
// pure helpers so they can be unit-tested without generating docs/.
if (require.main === module) main();

module.exports = { esc, ptlYear, ptlStateFor, legStateFor, benchStateFor, benchCellText, courtEventYears, fspBlocStats, fspLegControl, fspBenchMajority };

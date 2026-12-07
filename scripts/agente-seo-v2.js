#!/usr/bin/env node
'use strict';

// AhorraFuel SEO Agent 2.0
// Solo lectura: analiza HTML/sitemap y consulta Search Console.
// No modifica páginas, precios, APIs, workflows existentes ni realiza commits.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.cwd();
const BASE_URL = process.env.SEO_BASE_URL || 'https://ahorrafuel.es';
const PROPERTY = process.env.GSC_PROPERTY || 'sc-domain:ahorrafuel.es';
const TOKEN = process.env.GOOGLE_ACCESS_TOKEN || '';
const HTML_ROOT = path.join(ROOT, 'gasolineras-baratas');
const REPORT_DIR = path.join(ROOT, 'auditoria-seo-v2-report');
const MAX_ROWS = 25000;

function walkHtml(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walkHtml(full) : (entry.isFile() && entry.name.toLowerCase().endsWith('.html') ? [full] : []);
  });
}
function clean(value) {
  return String(value || '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function firstMatch(html, regex) { const m = html.match(regex); return m ? clean(m[1]) : ''; }
function allMatches(html, regex) { return [...html.matchAll(regex)].map((m) => clean(m[1])); }
function normalPath(urlOrPath) {
  try { return new URL(urlOrPath, BASE_URL).pathname.replace(/\/$/, '') || '/'; }
  catch { return String(urlOrPath || '').split(/[?#]/)[0].replace(/\/$/, '') || '/'; }
}
function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) { const key = keyFn(item); if (!key) continue; if (!map.has(key)) map.set(key, []); map.get(key).push(item); }
  return [...map.entries()].filter(([, values]) => values.length > 1);
}
function pct(n) { return `${(Number(n || 0) * 100).toFixed(2)}%`; }
function num(n, digits = 1) { return Number(n || 0).toLocaleString('es-ES', { maximumFractionDigits: digits }); }
function md(value) { return String(value ?? '').replace(/[|\r\n]/g, ' ').replace(/`/g, "'"); }
function dateUTC(date) { return date.toISOString().slice(0, 10); }
function shiftDays(dateString, days) { const d = new Date(`${dateString}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return dateUTC(d); }

async function gscQuery(startDate, endDate, dimensions) {
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(PROPERTY)}/searchAnalytics/query`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ startDate, endDate, dimensions, rowLimit: MAX_ROWS, dataState: 'final' })
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Search Console HTTP ${response.status}: ${body.slice(0, 900)}`);
  }
  const data = await response.json();
  return Array.isArray(data.rows) ? data.rows : [];
}

function pageMetrics(rows) {
  const map = new Map();
  for (const row of rows) {
    const url = row.keys?.[0];
    if (!url) continue;
    map.set(normalPath(url), {
      url,
      clicks: Number(row.clicks || 0),
      impressions: Number(row.impressions || 0),
      ctr: Number(row.ctr || 0),
      position: Number(row.position || 0)
    });
  }
  return map;
}
function expectedCtr(position) {
  // Heurística interna para priorizar revisiones; no es una curva oficial de Google.
  if (position <= 3) return 0.10;
  if (position <= 5) return 0.05;
  if (position <= 10) return 0.025;
  if (position <= 20) return 0.012;
  if (position <= 50) return 0.004;
  return 0.001;
}
function opportunityScore(m, previous, page) {
  const pos = m?.position || 100;
  const impressions = m?.impressions || 0;
  let score = 0;
  if (pos >= 5 && pos <= 20) score += 35;
  else if (pos > 20 && pos <= 50) score += 18;
  else if (pos <= 4 && impressions >= 30) score += 12;
  score += Math.min(25, Math.round(Math.log10(impressions + 1) * 8));
  if (m && m.impressions >= 20 && m.ctr < expectedCtr(pos)) score += 20;
  if (previous && previous.clicks > m.clicks && previous.clicks - m.clicks >= 2) score += 12;
  if (page && page.incomingLinks === 0) score += 8;
  if (page && (!page.title || !page.description || !page.canonical || !page.h1.length)) score += 10;
  return Math.max(0, Math.min(100, score));
}
function recommendations(m, previous, page) {
  const out = [];
  if (!m || m.impressions < 10) out.push('Revisar si la página responde a una búsqueda local real y si Google la está descubriendo; no crear contenido automáticamente.');
  if (m && m.position >= 5 && m.position <= 20) out.push('Prioridad: estudiar las consultas que activan esta URL y mejorar la respuesta visible para esas búsquedas.');
  if (m && m.impressions >= 20 && m.ctr < expectedCtr(m.position)) out.push('Revisar título y meta description frente a las consultas reales; proponer variantes, sin publicarlas automáticamente.');
  if (m && m.position > 20) out.push('Analizar intención de búsqueda, utilidad/diferenciación del contenido y enlaces internos contextuales.');
  if (previous && previous.clicks > m.clicks && previous.clicks - m.clicks >= 2) out.push(`Investigar caída de clics frente al periodo anterior (${previous.clicks} → ${m.clicks}).`);
  if (page?.incomingLinks === 0) out.push('Página sin enlaces internos entrantes detectados: revisar si debe enlazarse desde su provincia o índice correspondiente.');
  if (page?.duplicateTitle) out.push('Título duplicado: diferenciar solo si la página representa una intención y contenido realmente distintos.');
  if (page?.missingFromSitemap) out.push('Canonical no encontrado en sitemap: comprobar indexabilidad y decidir si incluirlo; no cambiar canonical automáticamente.');
  if (!out.length) out.push('Mantener seguimiento y revisar cambios de clics, impresiones y posición en la siguiente ejecución.');
  return [...new Set(out)];
}

async function main() {
  const files = walkHtml(HTML_ROOT);
  if (!files.length) throw new Error(`No se encontraron páginas HTML en ${HTML_ROOT}`);
  const pages = files.map((file) => {
    const html = fs.readFileSync(file, 'utf8');
    const title = firstMatch(html, /<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const description = firstMatch(html, /<meta\b(?=[^>]*\bname=["']description["'])[^>]*\bcontent=["']([^"']*)["'][^>]*>/i)
      || firstMatch(html, /<meta\b(?=[^>]*\bcontent=["']([^"']*)["'])[^>]*\bname=["']description["'][^>]*>/i);
    const canonical = firstMatch(html, /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*\bhref=["']([^"']+)["'][^>]*>/i)
      || firstMatch(html, /<link\b(?=[^>]*\bhref=["']([^"']+)["'])[^>]*\brel=["']canonical["'][^>]*>/i);
    const h1 = allMatches(html, /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi);
    const hrefs = [...html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)].map(m => m[1]);
    const jsonLd = [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    let badJsonLd = 0;
    for (const block of jsonLd) { try { JSON.parse(block[1].trim()); } catch { badJsonLd++; } }
    return { file, relative: path.relative(ROOT, file).split(path.sep).join('/'), path: `/${path.relative(ROOT, file).split(path.sep).join('/')}`, title, description, canonical, h1, hrefs, badJsonLd };
  });

  const sitemapFile = path.join(ROOT, 'sitemap.xml');
  const sitemap = fs.existsSync(sitemapFile) ? fs.readFileSync(sitemapFile, 'utf8') : '';
  const sitemapUrls = [...sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map(m => m[1].trim());
  const sitemapSet = new Set(sitemapUrls.map(normalPath));
  const byCanonical = new Map(pages.filter(p => p.canonical).map(p => [normalPath(p.canonical), p]));
  const incoming = new Map(pages.map(p => [normalPath(p.canonical || p.path), 0]));
  for (const page of pages) {
    for (const href of page.hrefs) {
      try {
        const u = new URL(href, BASE_URL);
        if (u.origin !== new URL(BASE_URL).origin) continue;
        const target = normalPath(u.href);
        if (incoming.has(target)) incoming.set(target, incoming.get(target) + 1);
      } catch { /* enlace no resoluble: se ignora */ }
    }
  }
  const titleGroups = groupBy(pages, p => p.title.toLocaleLowerCase('es'));
  const duplicateTitlePaths = new Set(titleGroups.flatMap(([, group]) => group.map(p => p.relative)));
  for (const p of pages) {
    p.incomingLinks = incoming.get(normalPath(p.canonical || p.path)) || 0;
    p.duplicateTitle = duplicateTitlePaths.has(p.relative);
    p.missingFromSitemap = Boolean(p.canonical && !sitemapSet.has(normalPath(p.canonical)));
  }

  const today = new Date();
  const end = new Date(today);
  end.setUTCDate(end.getUTCDate() - 3); // Search Console suele tener retraso de publicación.
  const currentEnd = dateUTC(end);
  const currentStart = shiftDays(currentEnd, -27);
  const previousEnd = shiftDays(currentStart, -1);
  const previousStart = shiftDays(previousEnd, -27);

  let currentPages = new Map();
  let previousPages = new Map();
  let queries = [];
  let daily = [];
  let gscAvailable = false;
  let gscError = '';
  if (TOKEN) {
    try {
      const [currentRows, previousRows, pageQueryRows, dailyRows] = await Promise.all([
        gscQuery(currentStart, currentEnd, ['page']),
        gscQuery(previousStart, previousEnd, ['page']),
        gscQuery(currentStart, currentEnd, ['page', 'query']),
        gscQuery(currentStart, currentEnd, ['date'])
      ]);
      currentPages = pageMetrics(currentRows);
      previousPages = pageMetrics(previousRows);
      queries = pageQueryRows.map(r => ({ page: normalPath(r.keys?.[0] || ''), query: r.keys?.[1] || '', clicks: Number(r.clicks || 0), impressions: Number(r.impressions || 0), ctr: Number(r.ctr || 0), position: Number(r.position || 0) }));
      daily = dailyRows.map(r => ({ date: r.keys?.[0] || '', clicks: Number(r.clicks || 0), impressions: Number(r.impressions || 0), ctr: Number(r.ctr || 0), position: Number(r.position || 0) }));
      gscAvailable = true;
    } catch (error) { gscError = error.message; }
  } else {
    gscError = 'No se recibió GOOGLE_ACCESS_TOKEN; se ejecutó únicamente el análisis local.';
  }

  const pageByPath = new Map(pages.map(p => [normalPath(p.canonical || p.path), p]));
  const queryOpportunities = queries.filter(q => q.impressions >= 5 && q.position <= 20 && q.ctr < expectedCtr(q.position))
    .sort((a, b) => b.impressions - a.impressions).slice(0, 100);
  const queriesByPage = new Map();
  for (const q of queries) {
    if (!queriesByPage.has(q.page)) queriesByPage.set(q.page, []);
    queriesByPage.get(q.page).push(q);
  }
  const opportunities = [...currentPages.entries()].map(([pathname, metric]) => {
    const previous = previousPages.get(pathname);
    const page = pageByPath.get(pathname) || null;
    const pageQueries = (queriesByPage.get(pathname) || []).sort((a, b) => b.impressions - a.impressions).slice(0, 5);
    return { pathname, metric, previous, page, pageQueries, score: opportunityScore(metric, previous, page), recommendations: recommendations(metric, previous, page) };
  }).sort((a, b) => b.score - a.score || b.metric.impressions - a.metric.impressions);
  const techIssues = {
    noTitle: pages.filter(p => !p.title), noDescription: pages.filter(p => !p.description),
    noCanonical: pages.filter(p => !p.canonical), noH1: pages.filter(p => !p.h1.length),
    multipleH1: pages.filter(p => p.h1.length > 1), badJsonLd: pages.filter(p => p.badJsonLd),
    duplicateTitles: titleGroups, outsideSitemap: pages.filter(p => p.missingFromSitemap),
    orphanPages: pages.filter(p => p.incomingLinks === 0)
  };

  const lines = [
    '# AhorraFuel SEO Agent 2.0 — Informe de oportunidades', '',
    `- Fecha UTC: ${new Date().toISOString()}`,
    `- Páginas HTML analizadas: ${pages.length}`,
    `- URLs en sitemap: ${sitemapUrls.length}`,
    `- Propiedad Search Console: \`${PROPERTY}\``,
    `- Periodo actual: ${currentStart} a ${currentEnd}`,
    `- Periodo anterior: ${previousStart} a ${previousEnd}`,
    '- Modo: solo lectura. No se modifican archivos del sitio, precios, APIs ni workflows existentes.',
    '- Las puntuaciones y umbrales de CTR son heurísticas internas de priorización, no métricas ni criterios oficiales de Google.', ''
  ];
  if (!gscAvailable) lines.push('> **Search Console no disponible en esta ejecución.**', `> ${md(gscError)}`, '> Se incluyen únicamente resultados del análisis local.', '');
  else {
    const totals = daily.reduce((a, r) => ({ clicks: a.clicks + r.clicks, impressions: a.impressions + r.impressions }), { clicks: 0, impressions: 0 });
    const prevTotals = [...previousPages.values()].reduce((a, r) => ({ clicks: a.clicks + r.clicks, impressions: a.impressions + r.impressions }), { clicks: 0, impressions: 0 });
    lines.push('## Resumen Search Console', '', '| Métrica | Periodo actual | Periodo anterior |', '|---|---:|---:|',
      `| Clics | ${totals.clicks} | ${prevTotals.clicks} |`,
      `| Impresiones | ${totals.impressions} | ${prevTotals.impressions} |`,
      `| CTR diario agregado | ${pct(totals.impressions ? totals.clicks / totals.impressions : 0)} | ${pct(prevTotals.impressions ? prevTotals.clicks / prevTotals.impressions : 0)} |`, '');
    lines.push('## Consultas con oportunidad (heurística)', '', '| Consulta | Impresiones | Clics | CTR | Posición |', '|---|---:|---:|---:|---:|');
    for (const q of queryOpportunities) lines.push(`| ${md(q.query)} | ${q.impressions} | ${q.clicks} | ${pct(q.ctr)} | ${num(q.position, 2)} |`);
    if (!queryOpportunities.length) lines.push('| No hay consultas que cumplan los umbrales actuales | — | — | — | — |');
    lines.push('', '## Páginas priorizadas para mejorar', '', '| Prioridad | Página | Clics | Impresiones | CTR | Posición | Puntuación |', '|---:|---|---:|---:|---:|---:|---:|');
    for (const o of opportunities.slice(0, 100)) lines.push(`| ${o.score} | [${md(o.pathname)}](${BASE_URL}${o.pathname}) | ${o.metric.clicks} | ${o.metric.impressions} | ${pct(o.metric.ctr)} | ${num(o.metric.position, 2)} | ${o.score}/100 |`);
    lines.push('', '## Evolución diaria', '', '| Fecha | Clics | Impresiones | CTR | Posición |', '|---|---:|---:|---:|---:|');
    for (const d of daily) lines.push(`| ${d.date} | ${d.clicks} | ${d.impressions} | ${pct(d.ctr)} | ${num(d.position, 2)} |`);
  }

  lines.push('', '## Auditoría técnica y enlazado interno', '', '| Comprobación | Casos |', '|---|---:|',
    `| Sin título | ${techIssues.noTitle.length} |`, `| Sin meta description | ${techIssues.noDescription.length} |`,
    `| Sin canonical | ${techIssues.noCanonical.length} |`, `| Sin H1 | ${techIssues.noH1.length} |`,
    `| Más de un H1 | ${techIssues.multipleH1.length} |`, `| Títulos duplicados (grupos) | ${techIssues.duplicateTitles.length} |`,
    `| Canonical fuera del sitemap | ${techIssues.outsideSitemap.length} |`, `| JSON-LD inválido | ${techIssues.badJsonLd.length} |`,
    `| Páginas sin enlaces internos entrantes detectados | ${techIssues.orphanPages.length} |`);

  lines.push('', '## Recomendaciones por página', '');
  const selected = gscAvailable ? opportunities.slice(0, 50) : [];
  for (const o of selected) {
    lines.push(`### ${o.pathname}`, `- Puntuación de oportunidad: **${o.score}/100**`, `- Datos GSC: ${o.metric.clicks} clics, ${o.metric.impressions} impresiones, CTR ${pct(o.metric.ctr)}, posición ${num(o.metric.position, 2)}`);
    if (o.previous) lines.push(`- Periodo anterior: ${o.previous.clicks} clics, ${o.previous.impressions} impresiones, posición ${num(o.previous.position, 2)}`);
    for (const rec of o.recommendations) lines.push(`- ${rec}`);
    if (o.pageQueries.length) {
      lines.push('- Consultas principales asociadas a esta URL:');
      for (const q of o.pageQueries) lines.push(`  - ${md(q.query)} (${q.impressions} impresiones, ${q.clicks} clics, posición ${num(q.position, 2)})`);
    }
    lines.push('');
  }
  if (!gscAvailable) lines.push('La priorización por página requiere una ejecución con acceso a Search Console.');
  lines.push('', '## Limitaciones y seguridad', '',
    '- Search Console puede anonimizar consultas y limitar filas; los datos de páginas y consultas pueden no sumar los totales de propiedad.',
    '- La posición media es agregada y no representa una posición fija para todas las búsquedas.',
    '- El rastreo de enlaces internos se basa en los enlaces HTML presentes en el repositorio y no sustituye un rastreo renderizado del sitio publicado.',
    '- No se realizan cambios automáticos. Cada propuesta debe revisarse antes de crear una rama o publicar cambios.',
    '- Este agente no garantiza posiciones concretas ni primeras posiciones en Google.', '');

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, 'informe-seo-v2.md'), lines.join('\n'), 'utf8');
  fs.writeFileSync(path.join(REPORT_DIR, 'oportunidades-paginas.json'), JSON.stringify(opportunities.map(o => ({ pathname: o.pathname, clicks: o.metric.clicks, impressions: o.metric.impressions, ctr: o.metric.ctr, position: o.metric.position, score: o.score, recommendations: o.recommendations, queries: o.pageQueries })), null, 2), 'utf8');
  fs.writeFileSync(path.join(REPORT_DIR, 'consultas-oportunidad.json'), JSON.stringify(queryOpportunities.map(({ page, ...q }) => ({ page, ...q })), null, 2), 'utf8');
  console.log(`SEO Agent 2.0 terminado. Páginas locales: ${pages.length}; páginas con datos GSC: ${currentPages.size}; oportunidades de consulta: ${queryOpportunities.length}.`);
  console.log(`Informe: ${path.join(REPORT_DIR, 'informe-seo-v2.md')}`);
  if (gscError) console.warn(`Aviso Search Console: ${gscError}`);
}

main().catch((error) => { console.error(error.stack || error.message || error); process.exitCode = 1; });

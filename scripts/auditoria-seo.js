!/usr/bin/env node
'use strict';

// Auditor SEO estático de AhorraFuel. Solo lee archivos y genera un informe.
// No modifica HTML, sitemap, API, precios ni configuración de despliegue.
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const BASE_URL = 'https://ahorrafuel.es';
const REPORT_DIR = path.join(ROOT, 'auditoria-seo-report');
const HTML_ROOT = path.join(ROOT, 'gasolineras-baratas');

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : (entry.isFile() && entry.name.toLowerCase().endsWith('.html') ? [full] : []);
  });
}
function clean(value) {
  return String(value || '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function firstMatch(html, regex) { const m = html.match(regex); return m ? clean(m[1]) : ''; }
function allMatches(html, regex) { return [...html.matchAll(regex)].map((m) => clean(m[1])); }
function rel(file) { return path.relative(ROOT, file).split(path.sep).join('/'); }
function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) { const key = keyFn(item); if (!key) continue; if (!map.has(key)) map.set(key, []); map.get(key).push(item); }
  return [...map.entries()].filter(([, values]) => values.length > 1);
}
function esc(s) { return String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }

const files = walk(HTML_ROOT);
const pages = files.map((file) => {
  const html = fs.readFileSync(file, 'utf8');
  const title = firstMatch(html, /<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const description = firstMatch(html, /<meta\b(?=[^>]*\bname=["']description["'])[^>]*\bcontent=["']([^"']*)["'][^>]*>/i)
    || firstMatch(html, /<meta\b(?=[^>]*\bcontent=["']([^"']*)["'])[^>]*\bname=["']description["'][^>]*>/i);
  const canonical = firstMatch(html, /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*\bhref=["']([^"']+)["'][^>]*>/i)
    || firstMatch(html, /<link\b(?=[^>]*\bhref=["']([^"']+)["'])[^>]*\brel=["']canonical["'][^>]*>/i);
  const h1 = allMatches(html, /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi);
  const jsonLd = [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  let badJsonLd = 0;
  for (const block of jsonLd) { try { JSON.parse(block[1].trim()); } catch { badJsonLd++; } }
  return { file, path: rel(file), title, description, canonical, h1, jsonLdCount: jsonLd.length, badJsonLd };
});

const sitemapPath = path.join(ROOT, 'sitemap.xml');
const sitemap = fs.existsSync(sitemapPath) ? fs.readFileSync(sitemapPath, 'utf8') : '';
const sitemapUrls = [...sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map(m => m[1].trim());
const sitemapSet = new Set(sitemapUrls.map((u) => { try { return new URL(u).pathname.replace(/\/$/, '') || '/'; } catch { return u; } }));
const missingFromSitemap = pages.filter(p => {
  if (!p.canonical) return false;
  try { const pathname = new URL(p.canonical, BASE_URL).pathname.replace(/\/$/, ''); return !sitemapSet.has(pathname); } catch { return false; }
});
const noTitle = pages.filter(p => !p.title);
const noDescription = pages.filter(p => !p.description);
const noCanonical = pages.filter(p => !p.canonical);
const noH1 = pages.filter(p => p.h1.length === 0);
const multipleH1 = pages.filter(p => p.h1.length > 1);
const badJsonLd = pages.filter(p => p.badJsonLd > 0);
const duplicateTitles = groupBy(pages, p => p.title.toLocaleLowerCase('es'));
const duplicateDescriptions = groupBy(pages, p => p.description.toLocaleLowerCase('es'));
const titleLength = pages.filter(p => p.title && (p.title.length < 25 || p.title.length > 65));
const descLength = pages.filter(p => p.description && (p.description.length < 70 || p.description.length > 170));

const lines = [];
lines.push('# Auditoría SEO automática — AhorraFuel');
lines.push('');
lines.push(`- Fecha UTC: ${new Date().toISOString()}`);
lines.push(`- Páginas HTML analizadas: ${pages.length}`);
lines.push(`- URLs declaradas en sitemap.xml: ${sitemapUrls.length}`);
lines.push('- Alcance: análisis estático de archivos locales; no consulta Google, Search Console ni Vercel.');
lines.push('- Seguridad: solo lectura; el informe se genera como artefacto de GitHub Actions y no se publica en la web.');
lines.push('');
lines.push('## Resumen');
lines.push('| Comprobación | Casos detectados |');
lines.push('|---|---:|');
for (const [label, arr] of [
  ['Sin título', noTitle], ['Sin meta description', noDescription], ['Sin canonical', noCanonical],
  ['Sin H1', noH1], ['Más de un H1', multipleH1], ['Títulos duplicados (grupos)', duplicateTitles],
  ['Descripciones duplicadas (grupos)', duplicateDescriptions], ['Canonical fuera del sitemap', missingFromSitemap],
  ['JSON-LD inválido', badJsonLd], ['Títulos fuera de rango orientativo (25–65 caracteres)', titleLength],
  ['Descripciones fuera de rango orientativo (70–170 caracteres)', descLength]
]) lines.push(`| ${label} | ${arr.length} |`);

function section(title, groups, render) {
  lines.push('', `## ${title}`);
  if (!groups.length) { lines.push('Sin incidencias detectadas.'); return; }
  for (const item of groups) lines.push(render(item));
}
section('Títulos duplicados', duplicateTitles, ([value, list]) => `- **${esc(value)}**\n${list.map(p => `  - \`${p.path}\``).join('\n')}`);
section('Descripciones duplicadas', duplicateDescriptions, ([value, list]) => `- **${esc(value)}**\n${list.map(p => `  - \`${p.path}\``).join('\n')}`);
section('Canonicals que no aparecen en sitemap.xml', missingFromSitemap, p => `- \`${p.path}\` → ${p.canonical}`);
section('Páginas sin título', noTitle, p => `- \`${p.path}\``);
section('Páginas sin meta description', noDescription, p => `- \`${p.path}\``);
section('Páginas sin canonical', noCanonical, p => `- \`${p.path}\``);
section('Páginas sin H1', noH1, p => `- \`${p.path}\``);
section('Páginas con más de un H1', multipleH1, p => `- \`${p.path}\` (${p.h1.length} H1)`);
section('JSON-LD con errores de sintaxis', badJsonLd, p => `- \`${p.path}\` (${p.badJsonLd} bloque(s) inválido(s))`);
section('Títulos fuera del rango orientativo', titleLength, p => `- \`${p.path}\` (${p.title.length} caracteres): ${esc(p.title)}`);
section('Descripciones fuera del rango orientativo', descLength, p => `- \`${p.path}\` (${p.description.length} caracteres): ${esc(p.description)}`);
lines.push('', '## Limitaciones y siguiente paso', '', 'Este informe no evalúa posiciones, clics, impresiones, CTR, indexación real, Core Web Vitals ni respuestas HTTP. Para ello será necesaria una conexión de solo lectura con Google Search Console y, en otra revisión, datos de rendimiento de Vercel.');

fs.mkdirSync(REPORT_DIR, { recursive: true });
const output = path.join(REPORT_DIR, 'informe-seo.md');
fs.writeFileSync(output, lines.join('\n') + '\n', 'utf8');
console.log(`Auditoría terminada: ${pages.length} páginas analizadas.`);
console.log(`Informe: ${path.relative(ROOT, output)}`);
console.log(`Duplicados de título: ${duplicateTitles.length}; descripciones: ${duplicateDescriptions.length}; fuera del sitemap: ${missingFromSitemap.length}.`);

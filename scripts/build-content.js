'use strict';
/**
 * Build content.enc: AES-256-GCM encrypted archive of the paid files
 * (excel/*.xlsx, lettres/*.html, lettres-usa/*.html, cours/module-*.html,
 * cours-usa/module-*.html, excel-usa/*.xlsx, ebooks/*.epub + *.pdf premium,
 * usa/*.pdf premium guides from ../produits-digitaux/pdf) from
 * ../digital-pro-content/. Safe to commit to the public repo — unreadable
 * without PRO_SECRET (Railway env var only). Secret source: env PRO_SECRET
 * or local file .pro-secret.local (NEVER commit that file).
 *
 * Videos (videos/module-N-fr|en.mp4) are NOT included here: they live in
 * videos.enc (854x480, chunked AES-256-GCM) built by
 * scripts/build-videos.js and range-streamed decrypted by the server.
 *
 * Missing expected files get clearly-labelled PLACEHOLDERS so the site
 * works end-to-end before all content exists; the script lists them and
 * the manifest records them (health: content_placeholder). Re-run this
 * script once real content is ready, then redeploy.
 *
 * Usage: node scripts/build-content.js [contentDir]
 *        (default ../digital-pro-content relative to this repo)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
let secret = String(process.env.PRO_SECRET || '').trim();
if (!secret) {
  try { secret = fs.readFileSync(path.join(root, '.pro-secret.local'), 'utf8').trim(); } catch {}
}
if (secret.length < 32) {
  console.error('PRO_SECRET manquant (32+ caractères) : env PRO_SECRET ou fichier .pro-secret.local');
  process.exit(1);
}
const contentDir = process.argv[2] || path.join(root, '..', 'digital-pro-content');

// --- Minimal XLSX writer (stored ZIP, zero deps) for placeholders only ---
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xff];
  return (c ^ -1) >>> 0;
}
function zipStore(entries) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
function placeholderXlsx(title) {
  const esc = title.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>' + esc + '</t></is></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>PLACEHOLDER — contenu en préparation. ' +
    'Rebuild content.enc (node scripts/build-content.js) quand le vrai fichier est prêt.</t></is></c></row>' +
    '</sheetData></worksheet>';
  return zipStore([
    ['[Content_Types].xml', Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')],
    ['_rels/.rels', Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')],
    ['xl/workbook.xml', Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Placeholder" sheetId="1" r:id="rId1"/></sheets></workbook>')],
    ['xl/_rels/workbook.xml.rels', Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')],
    ['xl/worksheets/sheet1.xml', Buffer.from(sheet)],
  ]);
}
function placeholderHtml(title) {
  return Buffer.from('<!doctype html><html lang="fr"><meta charset="utf-8">' +
    '<title>' + title + ' — LIGNE 15000 PRO</title>' +
    '<body style="font-family:Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#1a2733">' +
    '<h1>' + title + '</h1><p><strong>Contenu en préparation (placeholder).</strong> ' +
    'Ce fichier sera remplacé par le contenu final. Écrivez à ligne15000@outlook.com avec votre ' +
    'référence de commande si vous voyez encore ce message après votre achat.</p></body></html>');
}

// Expected paid files: canonical key -> how to recognise the real file.
const EXPECTED = [
  { key: 'excel/excel-autonome.xlsx', dir: 'excel', ext: '.xlsx', match: /autonom/, title: 'Template Excel — Travailleur autonome' },
  { key: 'excel/excel-locatif.xlsx', dir: 'excel', ext: '.xlsx', match: /locat/, title: 'Template Excel — Revenus locatifs' },
  { key: 'excel/excel-budget.xlsx', dir: 'excel', ext: '.xlsx', match: /budget/, title: 'Template Excel — Budget' },
  { key: 'excel/excel-acomptes.xlsx', dir: 'excel', ext: '.xlsx', match: /acompte/, title: 'Template Excel — Acomptes provisionnels' },
  { key: 'lettres/lettres-arc.html', dir: 'lettres', ext: '.html', match: /(^|[^a-z])arc([^a-z]|$)|agence|canada/, title: 'Modèles de lettres — ARC' },
  { key: 'lettres/lettres-rq.html', dir: 'lettres', ext: '.html', match: /(^|[^a-z])rq([^a-z]|$)|revenu.?quebec/, title: 'Modèles de lettres — Revenu Québec' },
  { key: 'lettres/lettres-employeur.html', dir: 'lettres', ext: '.html', match: /employeur|employer/, title: 'Modèles de lettres — Employeur' },
  { key: 'lettres/lettres-proprio.html', dir: 'lettres', ext: '.html', match: /proprio|proprietaire|locataire|landlord|tenant/, title: 'Modèles de lettres — Propriétaire / locataire' },
  { key: 'excel-usa/template-usa-self-employed.xlsx', dir: 'excel-usa', ext: '.xlsx', match: /self-employed/, title: 'USA Excel — Self-Employed' },
  { key: 'excel-usa/template-usa-rental.xlsx', dir: 'excel-usa', ext: '.xlsx', match: /rental/, title: 'USA Excel — Rental' },
  { key: 'excel-usa/template-usa-budget.xlsx', dir: 'excel-usa', ext: '.xlsx', match: /budget/, title: 'USA Excel — Budget' },
  { key: 'excel-usa/template-usa-estimates.xlsx', dir: 'excel-usa', ext: '.xlsx', match: /estimates/, title: 'USA Excel — Estimated Taxes' },
  // USA premium guide PDFs live in the REMBOURSÉ guides folder (reused).
  { key: 'usa/usa-maximize-refund-w2.pdf', dir: 'usa', ext: '.pdf', match: /maximize-refund-w2/, title: 'USA Guide W-2', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'usa/usa-1099-self-employed.pdf', dir: 'usa', ext: '.pdf', match: /1099-self-employed/, title: 'USA Guide 1099', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'usa/usa-deductions-credits.pdf', dir: 'usa', ext: '.pdf', match: /deductions-credits/, title: 'USA Guide Deductions', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'usa/usa-small-business-llc.pdf', dir: 'usa', ext: '.pdf', match: /small-business-llc/, title: 'USA Guide LLC', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'usa/usa-irs-audit-notices.pdf', dir: 'usa', ext: '.pdf', match: /irs-audit-notices/, title: 'USA Guide IRS Audit', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'usa/usa-audit-protection-filing.pdf', dir: 'usa', ext: '.pdf', match: /audit-protection-filing/, title: 'USA Guide Audit Protection', srcDir: path.join(root, '..', 'produits-digitaux', 'pdf') },
  { key: 'lettres-usa/modeles-usa-irs.html', dir: 'lettres-usa', ext: '.html', match: /usa-irs/, title: 'USA Letters — IRS' },
  { key: 'lettres-usa/modeles-usa-employer.html', dir: 'lettres-usa', ext: '.html', match: /usa-employer/, title: 'USA Letters — Employer' },
  { key: 'lettres-usa/modeles-usa-proprio.html', dir: 'lettres-usa', ext: '.html', match: /usa-proprio/, title: 'USA Letters — Landlord/Tenant' },
  { key: 'lettres-usa/modeles-usa-etat.html', dir: 'lettres-usa', ext: '.html', match: /usa-etat/, title: 'USA Letters — State Tax Agency' },
  ...[1, 2, 3, 4, 5, 6].map((n) => ({
    key: 'cours/module-' + n + '.html', dir: 'cours', ext: '.html',
    match: new RegExp('module[-_ ]?' + n + '(?![0-9])'), title: 'Formation impôts — Module ' + n,
  })),
  ...[1, 2, 3, 4].map((n) => ({
    key: 'cours-usa/module-' + n + '.html', dir: 'cours-usa', ext: '.html',
    match: new RegExp('module[-_ ]?' + n + '(?![0-9])'), title: 'USA Training — Module ' + n,
  })),
  // Premium eBooks (EPUB+PDF): CAD FR/EN x8 + USA EN x4 = 40 files.
  // NO placeholders for eBooks: a missing/invalid file fails the build.
  ...[
    ['ebook-pro-entreprise', ['fr', 'en']], ['ebook-pro-marketing', ['fr', 'en']],
    ['ebook-pro-immobilier', ['fr', 'en']], ['ebook-pro-investir', ['fr', 'en']],
    ['ebook-pro-vente-en-ligne', ['fr', 'en']], ['ebook-pro-tiktok', ['fr', 'en']],
    ['ebook-pro-comptabilite', ['fr', 'en']], ['ebook-pro-paie', ['fr', 'en']],
    ['ebook-usa-tax-business', ['en']], ['ebook-usa-make-money', ['en']],
    ['ebook-usa-marketing', ['en']], ['ebook-usa-immobilier', ['en']],
  ].flatMap(([slug, langs]) => langs.flatMap((lang) => ['.epub', '.pdf'].map((ext) => ({
    key: 'ebooks/' + slug + '-' + lang + ext, dir: 'ebooks', ext,
    match: new RegExp(slug + '-' + lang + '\\' + ext + '$'),
    title: 'eBook ' + slug + ' ' + lang.toUpperCase() + ' ' + ext.slice(1).toUpperCase(),
    noPlaceholder: true,
  })))),
];
function listDir(dir, srcDir) {
  try {
    return fs.readdirSync(srcDir || path.join(contentDir, dir), { withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => e.name);
  } catch { return []; }
}
const files = {}, placeholders = [], included = [];
const used = new Set();
for (const spec of EXPECTED) {
  const candidates = listDir(spec.dir, spec.srcDir)
    .filter((name) => name.toLowerCase().endsWith(spec.ext) && !used.has(spec.dir + '/' + name))
    .filter((name) => spec.match.test(
      name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
  // Prefer an exact canonical name, else the first tolerant match.
  const chosen = candidates.find((n) => spec.dir + '/' + n === spec.key) || candidates[0];
  if (chosen) {
    const buf = fs.readFileSync(spec.srcDir ? path.join(spec.srcDir, chosen)
      : path.join(contentDir, spec.dir, chosen));
    if (spec.ext === '.xlsx' && buf.subarray(0, 2).toString() !== 'PK') {
      console.error('Pas un xlsx (magic PK absent) : ' + spec.dir + '/' + chosen);
      process.exit(1);
    }
    if (spec.ext === '.pdf' && buf.subarray(0, 4).toString() !== '%PDF') {
      console.error('Pas un PDF : ' + spec.dir + '/' + chosen);
      process.exit(1);
    }
    if (spec.ext === '.epub' && (buf.subarray(0, 2).toString() !== 'PK' ||
        !buf.includes(Buffer.from('application/epub+zip')))) {
      console.error('Pas un EPUB valide (PK/mimetype absent) : ' + spec.dir + '/' + chosen);
      process.exit(1);
    }
    if (spec.noPlaceholder && buf.length < 10000) {
      console.error('Fichier eBook trop petit (placeholder suspect) : ' + spec.dir + '/' + chosen);
      process.exit(1);
    }
    if (spec.ext === '.html' && !buf.toString('utf8').includes('<')) {
      console.error('Pas du HTML : ' + spec.dir + '/' + chosen);
      process.exit(1);
    }
    files[spec.key] = buf.toString('base64');
    used.add(spec.dir + '/' + chosen);
    included.push(spec.key + '  <-  ' + spec.dir + '/' + chosen + ' (' + buf.length + ' o)');
  } else {
    if (spec.ext === '.pdf' || spec.noPlaceholder) {
      console.error('Fichier manquant (pas de placeholder) : ' + spec.key);
      process.exit(1);
    }
    const buf = spec.ext === '.xlsx' ? placeholderXlsx(spec.title) : placeholderHtml(spec.title);
    files[spec.key] = buf.toString('base64');
    placeholders.push(spec.key);
  }
}
const key = Buffer.from(crypto.hkdfSync('sha256', secret, 'ligne15000-pro', 'content', 32));
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const manifest = JSON.stringify({ files, placeholders, builtAt: new Date().toISOString() });
const data = Buffer.concat([cipher.update(zlib.gzipSync(manifest)), cipher.final()]);
const out = Buffer.concat([Buffer.from('PRO1'), iv, cipher.getAuthTag(), data]);
fs.writeFileSync(path.join(root, 'content.enc'), out);
console.log('content.enc écrit : ' + out.length + ' octets chiffrés (AES-256-GCM)');
console.log('Fichiers réels inclus (' + included.length + ') :');
included.forEach((l) => console.log('  ' + l));
if (placeholders.length) {
  console.log('⚠️  PLACEHOLDERS (' + placeholders.length + ') — contenu pas encore prêt :');
  placeholders.forEach((l) => console.log('  ' + l));
  console.log('⚠️  REBUILD NÉCESSAIRE : relancer `node scripts/build-content.js` quand le contenu réel est dans ' +
    contentDir + ', puis redéployer. Ne pas vendre ces items avant le rebuild.');
} else {
  console.log('Aucun placeholder : tout le contenu attendu est réel.');
}
console.log('Vidéos : NON incluses ici — voir videos.enc (node scripts/build-videos.js).');

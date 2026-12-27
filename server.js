'use strict';
/**
 * TEMPRO — outils fiscaux numériques (Québec / fédéral + USA premium USD)
 * Plain Node.js http server, zero external dependencies.
 *
 * Order model: email-only. NO IP logging. Admin-only database (King): anonymous visit counter +
 * payment/subscription records (reference, email, items, amount, status).
 * POST /api/order validates, computes the total server-side, generates a
 * TEMPRO-XXXXXX reference, emails the order to the owner via EmailJS when
 * configured (failure never fails the order) and always returns Interac
 * e-Transfer instructions plus a prefilled mailto: fallback link.
 *
 * Delivery is manual: the owner email ONLY carries a signed "Release docs"
 * link (HMAC, 30 days, no password). King clicks it after seeing the
 * Interac payment; the client then receives signed links (downloads 14 d,
 * calculator 30 d / bundle 365 d, course 365 d, subscription member page
 * 30 d tier-scoped). Paid files live ONLY inside content.enc
 * (AES-256-GCM, key derived from env PRO_SECRET) built by
 * scripts/build-content.js from ../digital-pro-content/.
 *
 * Honest copy: formation = narrated slide video lessons FR/EN + written modules;
 * USA training = 4 narrated EN video modules + written; REER/CELI and
 * mortgage calculators are projections/estimates only; all prices (CAD and
 * USD) are taxes included;
 * (no human presenter/avatar claimed); the 104 videos (854x480) live inside
 * videos.enc.part1..N (chunked AES-256-GCM, range-streamed decrypted in
 * memory; the parts are read as one concatenated archive),
 * subscriptions are manual monthly Interac (no auto-renewal), delivery
 * happens after King confirms payment, no refund/audit guarantee, and the
 * calculator is an estimate only — not CRA-certified, not tax filing.
 * eBooks PRO (EPUB+PDF, CAD FR/EN + USA EN) and 7 online courses
 * (marketing/immobilier/investir 4 modules; vente-en-ligne/tiktok/
 * comptabilite/paie 8 modules; EVERY video module of every course
 * (formation 6, USA 4 included) runs 30+ minutes, narrated video FR/EN only —
 * eBooks are separate products,
 * 365-day player) follow the same Release-docs-only delivery. eBooks also
 * read online (no download needed) at /lire?token=&item=<ebook-id>&lang=
 * fr|en: the EPUB inside content.enc is decrypted in memory, unzipped
 * (stored/deflate only) and its XHTML chapters are sanitized to clean
 * readable HTML. Same auth as downloads: the ebook id must be in the
 * download token items or the access/member-cookie token scopes, so
 * bundle/Premium inclusions work and Essentiel/PRO are denied.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const adminDb = require('./admin-db').createAdminDb({ site: 'TEMPRO', dbUrl: process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL || '' });
adminDb.init();
const { Readable } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const INTERAC_EMAIL = process.env.INTERAC_EMAIL || 'ligne15000@outlook.com';
const OWNER_EMAIL = 'ligne15000@outlook.com'; // order + security-alert recipient

// Stripe Checkout (optional card payment; Interac always stays available).
// Keys come from the environment ONLY — never hard-code a key here.
//   STRIPE_SECRET_KEY=sk_live_... (or rk_live_... / sk_test_... for tests)
//   STRIPE_BUSINESS_NAME=TEMPRO   (optional; default TEMPRO)
// The business name is sent per Checkout Session
// (branding_settings[display_name] + statement_descriptor_suffix), so each
// site shows its own business name, never King's personal name. Buttons
// appear in the order result only when configured; delivery still happens
// only after King confirms payment (Interac OR Stripe) and clicks
// Release docs. A Stripe failure never fails the order (Interac remains).
const STRIPE_DEFAULT_BUSINESS_NAME = 'TEMPRO';
function stripeBusinessName() {
  const name = String(process.env.STRIPE_BUSINESS_NAME || '').trim();
  return (name || STRIPE_DEFAULT_BUSINESS_NAME).slice(0, 80);
}
function stripeConfigured() {
  return /^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(String(process.env.STRIPE_SECRET_KEY || '').trim());
}
function stripePayment(order, reference) {
  if (!stripeConfigured()) return { enabled: false, url: null, businessName: stripeBusinessName() };
  return {
    enabled: true,
    url: null, // filled by createStripeCheckoutSession() in handleOrder
    businessName: stripeBusinessName(),
    instructions:
      'Ou payez par carte via Stripe (bouton ci-dessous) — le paiement s’affiche sous le nom « ' +
      stripeBusinessName() + ' ». Gardez votre référence ' + reference +
      ' et utilisez le même courriel (' + order.email + '). ' +
      'Livraison après confirmation du paiement, comme pour Interac.',
    instructionsEn:
      'Or pay by card via Stripe (button below) — the payment shows under the name “' +
      stripeBusinessName() + '”. Keep your reference ' + reference +
      ' and use the same email (' + order.email + '). ' +
      'Delivery after payment is confirmed, same as Interac.',
  };
}
function stripeCheckoutParams(response) {
  const business = stripeBusinessName();
  const descriptor = business.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 22) || 'TEMPRO';
  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', PUBLIC_BASE_URL + '/?paiement=stripe-ok&ref=' + encodeURIComponent(response.reference));
  params.set('cancel_url', PUBLIC_BASE_URL + '/?paiement=stripe-annule&ref=' + encodeURIComponent(response.reference));
  params.set('customer_email', response.email);
  params.set('client_reference_id', response.reference);
  params.set('branding_settings[display_name]', business);
  params.set('payment_intent_data[statement_descriptor_suffix]', descriptor);
  params.set('payment_intent_data[description]', business + ' — commande ' + response.reference);
  params.set('metadata[reference]', response.reference);
  params.set('metadata[site]', business);
  params.set('metadata[email]', response.email);
  response.items.forEach((line, i) => {
    const unitCents = Math.round((line.lineTotal * 100) / line.qty);
    params.set('line_items[' + i + '][quantity]', String(line.qty));
    params.set('line_items[' + i + '][price_data][currency]', String(response.currency || 'CAD').toLowerCase());
    params.set('line_items[' + i + '][price_data][unit_amount]', String(unitCents));
    params.set('line_items[' + i + '][price_data][product_data][name]', business + ' — ' + line.name);
  });
  return params;
}
async function createStripeCheckoutSession(response) {
  if (!stripeConfigured() || !response.payment || !response.payment.stripe) return null;
  const apiBase = String(process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
  const res = await fetch(apiBase + '/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + String(process.env.STRIPE_SECRET_KEY).trim(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': String(process.env.STRIPE_API_VERSION || '2025-09-30.clover'),
      'Idempotency-Key': 'TEMPRO-' + response.reference,
    },
    body: stripeCheckoutParams(response).toString(),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data || typeof data.url !== 'string') {
    throw new Error('Stripe Checkout session failed (HTTP ' + res.status + ')');
  }
  const url = new URL(data.url);
  const apiOverridden = Boolean(process.env.STRIPE_API_BASE);
  if (url.protocol !== 'https:' && !apiOverridden) throw new Error('Stripe Checkout URL invalide');
  if (!apiOverridden && url.hostname !== 'checkout.stripe.com') throw new Error('Stripe Checkout URL invalide');
  response.payment.stripe.url = data.url;
  response.payment.stripe.sessionId = typeof data.id === 'string' ? data.id : null;
  return data.url;
}
const MAX_BODY_BYTES = 16 * 1024; // 16 KB
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ||
  'https://tempro-production.up.railway.app').replace(/\/+$/, '');
const CONTENT_ENC_PATH = path.join(__dirname, 'content.enc');
const VIDEOS_ENC_PATH = path.join(__dirname, 'videos.enc');
// Deployed form: the archive is split into parts (< 20 MB each for
// upload limits; currently 5) and read as one concatenated file. A single
// videos.enc (local rebuild before splitting) is still accepted as fallback.
function videosPartPaths() {
  const paths = [];
  for (let n = 1; n <= 128; n++) {
    const partPath = path.join(__dirname, 'videos.enc.part' + n);
    if (!fs.existsSync(partPath)) break;
    paths.push(partPath);
  }
  return paths;
}
const DAY = 24 * 3600 * 1000;

// Authoritative catalogue. Prices in CAD, taxes included.
// The client never sets prices — totals are always computed here.
const PRODUCTS = {
  'calculateur': { id: 'calculateur', name: 'Calculateur remboursement PRO (accès 30 jours)', nameEn: 'PRO Refund Calculator (30-day access)', priceCents: 4999, kind: 'calculateur' },
  'calculateur-reer-celi': { id: 'calculateur-reer-celi', name: 'Calculateur REER / CELI PRO (accès 30 jours)', nameEn: 'RRSP / TFSA Calculator PRO (30-day access)', priceCents: 3999, kind: 'calculateur-finance' },
  'calculateur-hypotheque': { id: 'calculateur-hypotheque', name: 'Calculateur hypothécaire PRO (accès 30 jours)', nameEn: 'Mortgage Calculator PRO (30-day access)', priceCents: 3999, kind: 'calculateur-finance' },
  'pack-calculateurs-finance': { id: 'pack-calculateurs-finance', name: 'Pack calculateurs finance — REER/CELI + hypothèque (accès 30 jours)', nameEn: 'Finance Calculator Pack — RRSP/TFSA + Mortgage (30-day access)', priceCents: 6499, kind: 'pack' },
  'excel-autonome': { id: 'excel-autonome', name: 'Template Excel — Travailleur autonome', nameEn: 'Excel Template — Self-Employed', priceCents: 5999, kind: 'excel' },
  'excel-locatif': { id: 'excel-locatif', name: 'Template Excel — Revenus locatifs', nameEn: 'Excel Template — Rental Income', priceCents: 5999, kind: 'excel' },
  'excel-budget': { id: 'excel-budget', name: 'Template Excel — Budget et suivi des dépenses', nameEn: 'Excel Template — Budget & Expense Tracker', priceCents: 4499, kind: 'excel' },
  'excel-acomptes': { id: 'excel-acomptes', name: 'Template Excel — Acomptes provisionnels', nameEn: 'Excel Template — Tax Instalments', priceCents: 4499, kind: 'excel' },
  'pack-excel': { id: 'pack-excel', name: 'Pack Excel — Les 4 templates', nameEn: 'Excel Pack — All 4 Templates', priceCents: 14999, kind: 'pack' },
  'formation': { id: 'formation', name: 'Formation impôts complète (6 modules vidéo narrés FR/EN de 30+ min + modules écrits)', nameEn: 'Complete Tax Training (6 narrated video modules FR/EN, 30+ min each + written modules)', priceCents: 34999, kind: 'formation' },
  'lettres-arc': { id: 'lettres-arc', name: 'Modèles de lettres — ARC (Agence du revenu du Canada)', nameEn: 'Letter Templates — CRA', priceCents: 2999, kind: 'lettres' },
  'lettres-rq': { id: 'lettres-rq', name: 'Modèles de lettres — Revenu Québec', nameEn: 'Letter Templates — Revenu Québec', priceCents: 2999, kind: 'lettres' },
  'lettres-employeur': { id: 'lettres-employeur', name: 'Modèles de lettres — Employeur', nameEn: 'Letter Templates — Employer', priceCents: 2999, kind: 'lettres' },
  'lettres-proprio': { id: 'lettres-proprio', name: 'Modèles de lettres — Propriétaire / locataire', nameEn: 'Letter Templates — Landlord / Tenant', priceCents: 2999, kind: 'lettres' },
  'pack-lettres': { id: 'pack-lettres', name: 'Pack lettres — Les 4 ensembles de modèles', nameEn: 'Letter Pack — All 4 Template Sets', priceCents: 7999, kind: 'pack' },
  'abo-essentiel': { id: 'abo-essentiel', name: 'Abonnement Essentiel (calculateur + lettres) — 1 mois', nameEn: 'Essential Subscription (calculator + letters) — 1 month', priceCents: 2999, kind: 'abonnement', tier: 'essentiel', recurring: 'mois' },
  'abo-pro': { id: 'abo-pro', name: 'Abonnement PRO (calculateurs + lettres + Excel) — 1 mois', nameEn: 'PRO Subscription (calculators + letters + Excel) — 1 month', priceCents: 5999, kind: 'abonnement', tier: 'pro', recurring: 'mois' },
  'abo-premium': { id: 'abo-premium', name: 'Abonnement Premium (tout + formation + cours PRO + eBooks PRO) — 1 mois', nameEn: 'Premium Subscription (everything + training + PRO courses + PRO eBooks) — 1 month', priceCents: 12999, kind: 'abonnement', tier: 'premium', recurring: 'mois' },
  'bundle-pro': { id: 'bundle-pro', name: 'Tout-en-un PRO (calculateurs 1 an + Excel + formation + lettres + cours PRO + eBooks PRO)', nameEn: 'PRO All-in-One (calculators 1 year + Excel + training + letters + PRO courses + PRO eBooks)', priceCents: 99999, kind: 'bundle' },
  // --- eBooks PRO (EPUB + PDF, FR/EN, taxes incluses) + cours en ligne ---
  'ebook-pro-entreprise': { id: 'ebook-pro-entreprise', name: 'eBook PRO — Entreprise : comptabilité, impôts et taxes (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Business: Bookkeeping, Taxes & Sales Tax (EPUB + PDF FR/EN)', priceCents: 8999, kind: 'ebook' },
  'ebook-pro-marketing': { id: 'ebook-pro-marketing', name: 'eBook PRO — Vendre en ligne : marketing digital et argent (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Selling Online: Digital Marketing & Money (EPUB + PDF FR/EN)', priceCents: 7999, kind: 'ebook' },
  'ebook-pro-immobilier': { id: 'ebook-pro-immobilier', name: 'eBook PRO — Immobilier pro : locatif, flip, financement (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Real Estate Pro: Rentals, Flips & Financing (EPUB + PDF FR/EN)', priceCents: 8999, kind: 'ebook' },
  'ebook-pro-investir': { id: 'ebook-pro-investir', name: 'eBook PRO — Investir : REER, CELI et bourse (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Investing: RRSP, TFSA & Stocks (EPUB + PDF FR/EN)', priceCents: 7999, kind: 'ebook' },
  'ebook-pro-vente-en-ligne': { id: 'ebook-pro-vente-en-ligne', name: 'eBook PRO — Boutique en ligne : e-commerce rentable (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Online Store: Profitable E-Commerce (EPUB + PDF FR/EN)', priceCents: 7999, kind: 'ebook' },
  'ebook-pro-tiktok': { id: 'ebook-pro-tiktok', name: 'eBook PRO — TikTok : audience, live et revenus (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — TikTok: Audience, Lives & Income (EPUB + PDF FR/EN)', priceCents: 7999, kind: 'ebook' },
  'ebook-pro-comptabilite': { id: 'ebook-pro-comptabilite', name: 'eBook PRO — Comptabilité d’entreprise sans chaos (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Business Bookkeeping Without the Chaos (EPUB + PDF FR/EN)', priceCents: 8999, kind: 'ebook' },
  'ebook-pro-paie': { id: 'ebook-pro-paie', name: 'eBook PRO — Paie au Québec sans erreurs (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Québec Payroll Without the Errors (EPUB + PDF FR/EN)', priceCents: 8999, kind: 'ebook' },
  'bundle-ebooks-pro': { id: 'bundle-ebooks-pro', name: 'Bundle eBooks PRO — Les 8 eBooks (EPUB + PDF FR/EN)', nameEn: 'PRO eBook Bundle — All 8 eBooks (EPUB + PDF FR/EN)', priceCents: 39999, kind: 'pack-ebooks' },
  'cours-marketing': { id: 'cours-marketing', name: 'Cours — Vendre en ligne & marketing digital (4 vidéos FR/EN de 30+ min)', nameEn: 'Course — Selling Online & Digital Marketing (4 videos FR/EN, 30+ min each)', priceCents: 29999, kind: 'cours-pro' },
  'cours-immobilier': { id: 'cours-immobilier', name: 'Cours — Immobilier pro : locatif & flip (4 vidéos FR/EN de 30+ min)', nameEn: 'Course — Real Estate Pro: Rentals & Flips (4 videos FR/EN, 30+ min each)', priceCents: 29999, kind: 'cours-pro' },
  'cours-investir': { id: 'cours-investir', name: 'Cours — Investir & argent : REER/CELI/bourse (4 vidéos FR/EN de 30+ min)', nameEn: 'Course — Investing & Money: RRSP/TFSA/Stocks (4 videos FR/EN, 30+ min each)', priceCents: 29999, kind: 'cours-pro' },
  'cours-vente-en-ligne': { id: 'cours-vente-en-ligne', name: 'Cours — Boutique en ligne : e-commerce rentable (8 vidéos FR/EN de 30+ min)', nameEn: 'Course — Online Store: Profitable E-Commerce (8 videos FR/EN, 30+ min each)', priceCents: 39999, kind: 'cours-pro' },
  'cours-tiktok': { id: 'cours-tiktok', name: 'Cours — TikTok : audience, live et revenus (8 vidéos FR/EN de 30+ min)', nameEn: 'Course — TikTok: Audience, Lives & Income (8 videos FR/EN, 30+ min each)', priceCents: 39999, kind: 'cours-pro' },
  'cours-comptabilite': { id: 'cours-comptabilite', name: 'Cours — Comptabilité d’entreprise sans chaos (8 vidéos FR/EN de 30+ min)', nameEn: 'Course — Business Bookkeeping Without the Chaos (8 videos FR/EN, 30+ min each)', priceCents: 44999, kind: 'cours-pro' },
  'cours-paie': { id: 'cours-paie', name: 'Cours — Paie au Québec sans erreurs (8 vidéos FR/EN de 30+ min)', nameEn: 'Course — Québec Payroll Without the Errors (8 videos FR/EN, 30+ min each)', priceCents: 44999, kind: 'cours-pro' },
  'bundle-cours-pro': { id: 'bundle-cours-pro', name: 'Bundle cours PRO — Les 7 cours (vidéos FR/EN)', nameEn: 'PRO Course Bundle — All 7 Courses (videos FR/EN)', priceCents: 179999, kind: 'pack-cours' },
  // --- USA premium (English, prices in USD, one currency per order) ---
  'usa-guide-w2': { id: 'usa-guide-w2', name: 'USA Guide — Maximize Your U.S. Refund: W-2 Edition (PDF)', nameEn: 'USA Guide — Maximize Your U.S. Refund: W-2 Edition (PDF)', priceCents: 4999, kind: 'guide-usa', currency: 'USD' },
  'usa-guide-1099': { id: 'usa-guide-1099', name: 'USA Guide — 1099 & Self-Employed Taxes (PDF)', nameEn: 'USA Guide — 1099 & Self-Employed Taxes (PDF)', priceCents: 6999, kind: 'guide-usa', currency: 'USD' },
  'usa-guide-deductions': { id: 'usa-guide-deductions', name: 'USA Guide — Deductions & Credits Premium (PDF)', nameEn: 'USA Guide — Deductions & Credits Premium (PDF)', priceCents: 5999, kind: 'guide-usa', currency: 'USD' },
  'usa-guide-llc': { id: 'usa-guide-llc', name: 'USA Guide — Small Business & LLC Taxes (PDF)', nameEn: 'USA Guide — Small Business & LLC Taxes (PDF)', priceCents: 7999, kind: 'guide-usa', currency: 'USD' },
  'usa-guide-irs-audit': { id: 'usa-guide-irs-audit', name: 'USA Guide — IRS Audit & Notices (PDF)', nameEn: 'USA Guide — IRS Audit & Notices (PDF)', priceCents: 9999, kind: 'guide-usa', currency: 'USD' },
  'usa-guide-audit-protection': { id: 'usa-guide-audit-protection', name: 'USA Guide — Audit Protection When Filing (PDF, no guarantee)', nameEn: 'USA Guide — Audit Protection When Filing (PDF, no guarantee)', priceCents: 12999, kind: 'guide-usa', currency: 'USD' },
  'usa-bundle-guides': { id: 'usa-bundle-guides', name: 'USA Premium Bundle — All 6 U.S. Guides (PDF)', nameEn: 'USA Premium Bundle — All 6 U.S. Guides (PDF)', priceCents: 29999, kind: 'pack-usa', currency: 'USD' },
  'calculateur-usa': { id: 'calculateur-usa', name: 'USA Refund Calculator PRO (30-day access, USD estimate)', nameEn: 'USA Refund Calculator PRO (30-day access, USD estimate)', priceCents: 4999, kind: 'calculateur-usa', currency: 'USD' },
  'excel-usa-autonome': { id: 'excel-usa-autonome', name: 'USA Excel Template — Self-Employed / Schedule C', nameEn: 'USA Excel Template — Self-Employed / Schedule C', priceCents: 5999, kind: 'excel-usa', currency: 'USD' },
  'excel-usa-locatif': { id: 'excel-usa-locatif', name: 'USA Excel Template — Rental Income / Schedule E', nameEn: 'USA Excel Template — Rental Income / Schedule E', priceCents: 5999, kind: 'excel-usa', currency: 'USD' },
  'excel-usa-budget': { id: 'excel-usa-budget', name: 'USA Excel Template — Budget & Bills Tracker', nameEn: 'USA Excel Template — Budget & Bills Tracker', priceCents: 4499, kind: 'excel-usa', currency: 'USD' },
  'excel-usa-estimates': { id: 'excel-usa-estimates', name: 'USA Excel Template — Quarterly Estimated Taxes', nameEn: 'USA Excel Template — Quarterly Estimated Taxes', priceCents: 4499, kind: 'excel-usa', currency: 'USD' },
  'pack-excel-usa': { id: 'pack-excel-usa', name: 'USA Excel Pack — All 4 Templates', nameEn: 'USA Excel Pack — All 4 Templates', priceCents: 14999, kind: 'pack-usa', currency: 'USD' },
  'lettres-usa-irs': { id: 'lettres-usa-irs', name: 'USA Letter Templates — IRS (6 letters)', nameEn: 'USA Letter Templates — IRS (6 letters)', priceCents: 3499, kind: 'lettres-usa', currency: 'USD' },
  'lettres-usa-employeur': { id: 'lettres-usa-employeur', name: 'USA Letter Templates — Employer & Payroll (6 letters)', nameEn: 'USA Letter Templates — Employer & Payroll (6 letters)', priceCents: 3499, kind: 'lettres-usa', currency: 'USD' },
  'lettres-usa-proprio': { id: 'lettres-usa-proprio', name: 'USA Letter Templates — Landlord / Tenant (6 letters)', nameEn: 'USA Letter Templates — Landlord / Tenant (6 letters)', priceCents: 3499, kind: 'lettres-usa', currency: 'USD' },
  'lettres-usa-etat': { id: 'lettres-usa-etat', name: 'USA Letter Templates — State Tax Agency (6 letters)', nameEn: 'USA Letter Templates — State Tax Agency (6 letters)', priceCents: 3499, kind: 'lettres-usa', currency: 'USD' },
  'pack-lettres-usa': { id: 'pack-lettres-usa', name: 'USA Letter Pack — All 4 Template Sets (24 letters)', nameEn: 'USA Letter Pack — All 4 Template Sets (24 letters)', priceCents: 8999, kind: 'pack-usa', currency: 'USD' },
  'formation-usa': { id: 'formation-usa', name: 'USA Tax Training (4 narrated video modules EN, 30+ min each + written modules)', nameEn: 'USA Tax Training (4 narrated video modules EN, 30+ min each + written modules)', priceCents: 29999, kind: 'formation-usa', currency: 'USD' },
  'abo-usa-essentiel': { id: 'abo-usa-essentiel', name: 'USA Essential Subscription (USA calculator + 6 guides + USA letters) — 1 month', nameEn: 'USA Essential Subscription (USA calculator + 6 guides + USA letters) — 1 month', priceCents: 2999, kind: 'abonnement', tier: 'usa-essentiel', recurring: 'mois', currency: 'USD' },
  'abo-usa-pro': { id: 'abo-usa-pro', name: 'USA PRO Subscription (USA calculator + guides + letters + USA Excel) — 1 month', nameEn: 'USA PRO Subscription (USA calculator + guides + letters + USA Excel) — 1 month', priceCents: 5999, kind: 'abonnement', tier: 'usa-pro', recurring: 'mois', currency: 'USD' },
  'abo-usa-premium': { id: 'abo-usa-premium', name: 'USA Premium Subscription (everything USA + USA training + USA eBooks) — 1 month', nameEn: 'USA Premium Subscription (everything USA + USA training + USA eBooks) — 1 month', priceCents: 11999, kind: 'abonnement', tier: 'usa-premium', recurring: 'mois', currency: 'USD' },
  'bundle-usa-pro': { id: 'bundle-usa-pro', name: 'USA All-in-One PRO (USA calculator 1 year + 6 guides + 4 USA Excel + USA letters + USA training + USA eBooks)', nameEn: 'USA All-in-One PRO (USA calculator 1 year + 6 guides + 4 USA Excel + USA letters + USA training + USA eBooks)', priceCents: 54999, kind: 'bundle-usa', currency: 'USD' },
  'ebook-usa-tax-business': { id: 'ebook-usa-tax-business', name: 'USA eBook — Tax & Business Playbook (EPUB + PDF)', nameEn: 'USA eBook — Tax & Business Playbook (EPUB + PDF)', priceCents: 8999, kind: 'ebook-usa', currency: 'USD' },
  'ebook-usa-make-money': { id: 'ebook-usa-make-money', name: 'USA eBook — Make Money Online: Digital Business (EPUB + PDF)', nameEn: 'USA eBook — Make Money Online: Digital Business (EPUB + PDF)', priceCents: 7999, kind: 'ebook-usa', currency: 'USD' },
  'ebook-usa-marketing': { id: 'ebook-usa-marketing', name: 'USA eBook — Marketing That Sells: U.S. Playbook (EPUB + PDF)', nameEn: 'USA eBook — Marketing That Sells: U.S. Playbook (EPUB + PDF)', priceCents: 7999, kind: 'ebook-usa', currency: 'USD' },
  'ebook-usa-immobilier': { id: 'ebook-usa-immobilier', name: 'USA eBook — Real Estate Investing in the U.S. (EPUB + PDF)', nameEn: 'USA eBook — Real Estate Investing in the U.S. (EPUB + PDF)', priceCents: 8999, kind: 'ebook-usa', currency: 'USD' },
  'bundle-ebooks-usa': { id: 'bundle-ebooks-usa', name: 'USA eBook Bundle — All 4 eBooks (EPUB + PDF)', nameEn: 'USA eBook Bundle — All 4 eBooks (EPUB + PDF)', priceCents: 21999, kind: 'pack-ebooks-usa', currency: 'USD' },
};
const productCurrency = (prod) => (prod && prod.currency) || 'CAD';
const EXCEL_IDS = ['excel-autonome', 'excel-locatif', 'excel-budget', 'excel-acomptes'];
const LETTRES_IDS = ['lettres-arc', 'lettres-rq', 'lettres-employeur', 'lettres-proprio'];
const USA_GUIDE_IDS = ['usa-guide-w2', 'usa-guide-1099', 'usa-guide-deductions', 'usa-guide-llc', 'usa-guide-irs-audit', 'usa-guide-audit-protection'];
const EXCEL_USA_IDS = ['excel-usa-autonome', 'excel-usa-locatif', 'excel-usa-budget', 'excel-usa-estimates'];
const LETTRES_USA_IDS = ['lettres-usa-irs', 'lettres-usa-employeur', 'lettres-usa-proprio', 'lettres-usa-etat'];
const EBOOK_CAD_IDS = ['ebook-pro-entreprise', 'ebook-pro-marketing', 'ebook-pro-immobilier', 'ebook-pro-investir', 'ebook-pro-vente-en-ligne', 'ebook-pro-tiktok', 'ebook-pro-comptabilite', 'ebook-pro-paie'];
const EBOOK_USA_IDS = ['ebook-usa-tax-business', 'ebook-usa-make-money', 'ebook-usa-marketing', 'ebook-usa-immobilier'];
const EBOOK_IDS = [...EBOOK_CAD_IDS, ...EBOOK_USA_IDS];
// New online courses: 4 narrated video modules FR/EN ONLY (eBooks separate), player 365 d.
const COURS_PRO = {
  'cours-marketing': { slug: 'marketing', ebook: 'ebook-pro-marketing',
    titleFr: 'Vendre en ligne & marketing digital', titleEn: 'Selling Online & Digital Marketing',
    modules: [
      { fr: 'Offre et page de vente', en: 'Offer and sales page' },
      { fr: 'Contenu et vidéo courte', en: 'Content and short video' },
      { fr: 'Courriel, publicité et prix', en: 'Email, advertising and pricing' },
      { fr: 'Paiement, mesure et plan 30 jours', en: 'Payment, measuring and 30-day plan' }] },
  'cours-immobilier': { slug: 'immobilier', ebook: 'ebook-pro-immobilier',
    titleFr: 'Immobilier pro : locatif & flip', titleEn: 'Real Estate Pro: Rentals & Flips',
    modules: [
      { fr: 'Stratégie et analyse d’immeuble', en: 'Strategy and property analysis' },
      { fr: 'Financement et achat', en: 'Financing and buying' },
      { fr: 'Locataires, gestion et fiscalité locative', en: 'Tenants, management and rental taxes' },
      { fr: 'Flip, risques et plan 90 jours', en: 'Flip, risks and 90-day plan' }] },
  'cours-investir': { slug: 'investir', ebook: 'ebook-pro-investir',
    titleFr: 'Investir & argent : REER/CELI/bourse',
    titleEn: 'Investing & Money: RRSP/TFSA/Stocks',
    modules: [
      { fr: 'Fondations et CELI', en: 'Foundations and the TFSA' },
      { fr: 'REER et ordre de priorité', en: 'RRSP and priority order' },
      { fr: 'Bourse, intérêts composés et frais', en: 'Stocks, compound interest and fees' },
      { fr: 'Psychologie, retraite et plan d’action', en: 'Psychology, retirement and action plan' }] },
  'cours-vente-en-ligne': { slug: 'vente-en-ligne', ebook: 'ebook-pro-vente-en-ligne',
    titleFr: 'Boutique en ligne : e-commerce rentable', titleEn: 'Online Store: Profitable E-Commerce',
    modules: [
      { fr: "Choisir un produit qui se vend + Plateforme et boutique qui inspire confiance", en: "Pick a product that sells + A platform and store that build trust" },
      { fr: "Fiches produits qui convertissent + Prix, marges et offres", en: "Product pages that convert + Pricing, margins and offers" },
      { fr: "Paiement, fraude et confiance + Livraison, retours et service client", en: "Payment, fraud and trust + Shipping, returns and customer service" },
      { fr: "Taxes, douanes et obligations + Trafic : amener des acheteurs, pas des curieux", en: "Taxes, customs and obligations + Traffic: buyers, not the curious" },
      { fr: "Chiffres de boutique : les cinq qui comptent + Grandir sans casser la boutique", en: "Store numbers: the five that matter + Growing without breaking the store" },
      { fr: "Vendre sur les marketplaces sans y laisser sa marge + Dropshipping et impression à la demande : les vraies règles", en: "Selling on marketplaces without losing your margin + Dropshipping and print-on-demand: the real rules" },
      { fr: "Abonnements, fidélité et deuxième achat + Vendre aux États-Unis depuis le Canada", en: "Subscriptions, loyalty and the second purchase + Selling to the United States from Canada" },
      { fr: "Automatisation et outils d’IA au service de la boutique + Plan de 90 jours pour une boutique rentable", en: "Automation and AI tools serving the store + A 90-day plan for a profitable store" } ] },
  'cours-tiktok': { slug: 'tiktok', ebook: 'ebook-pro-tiktok',
    titleFr: 'TikTok : audience, live et revenus', titleEn: 'TikTok: Audience, Lives & Income',
    modules: [
      { fr: "Choisir un positionnement clair + Profil qui convertit les visiteurs", en: "Choose a clear positioning + A profile that converts visitors" },
      { fr: "L’accroche des trois premières secondes + Scripts courts qui enseignent et vendent", en: "The first-three-seconds hook + Short scripts that teach and sell" },
      { fr: "Filmer simplement, publier régulièrement + Commentaires, communauté et confiance", en: "Film simply, publish consistently + Comments, community and trust" },
      { fr: "Lives qui vendent sans forcer + Monétiser : produits, affiliation, services", en: "Lives that sell without forcing + Monetize: products, affiliation, services" },
      { fr: "Statistiques : lire ce qui compte + Règles, impôts et durabilité", en: "Statistics: read what matters + Rules, taxes and durability" },
      { fr: "L’algorithme sans mythes + Storytelling et séries qui fidélisent", en: "The algorithm without myths + Storytelling and series that build loyalty" },
      { fr: "Contenu pilier et recyclage intelligent + Collaborations, UGC et preuve sociale", en: "Pillar content and smart recycling + Collaborations, UGC and social proof" },
      { fr: "Publicité TikTok sans brûler son budget + Plan de 90 jours pour un compte qui rapporte", en: "TikTok advertising without burning budget + A 90-day plan for an account that earns" } ] },
  'cours-comptabilite': { slug: 'comptabilite', ebook: 'ebook-pro-comptabilite',
    titleFr: 'Comptabilité d’entreprise sans chaos', titleEn: 'Business Bookkeeping Without the Chaos',
    modules: [
      { fr: "Le plan comptable : la carte de vos livres + Écritures et pièces justificatives", en: "The chart of accounts: the map of your books + Entries and supporting documents" },
      { fr: "Rapprochement bancaire mensuel + Comptes clients : facturer et encaisser", en: "Monthly bank reconciliation + Accounts receivable: invoice and collect" },
      { fr: "Comptes fournisseurs et dépenses + Inventaire et coût des marchandises", en: "Accounts payable and expenses + Inventory and cost of goods sold" },
      { fr: "Immobilisations et amortissement + TPS/TVQ dans les livres", en: "Capital assets and depreciation + GST/QST in the books" },
      { fr: "États financiers : lire votre entreprise + Clôture, contrôles et logiciel", en: "Financial statements: reading your business + Closing, controls and software" },
      { fr: "Écritures de paie et charges sociales + Budget et prévisions de trésorerie", en: "Payroll entries and employer charges + Budget and cash-flow forecasting" },
      { fr: "Ratios et indicateurs de santé + Préparer une vérification sans panique", en: "Ratios and health indicators + Preparing for an audit without panic" },
      { fr: "Livres d’une société : T2, CO-17 et dividendes + Clôture d’année et calendrier comptable", en: "Corporation books: T2, CO-17 and dividends + Year-end closing and the accounting calendar" } ] },
  'cours-paie': { slug: 'paie', ebook: 'ebook-pro-paie',
    titleFr: 'Paie au Québec sans erreurs', titleEn: 'Québec Payroll Without the Errors',
    modules: [
      { fr: "Embaucher et ouvrir un dossier de paie + Salaire, heures et périodes de paie", en: "Hiring and opening a payroll file + Salary, hours and pay periods" },
      { fr: "Retenues fédérales : impôt, RPC/RRQ, AE + Retenues Québec : impôt, RQAP, FSS et autres", en: "Federal deductions: tax, CPP/QPP, EI + Québec deductions: tax, QPIP, HSF and more" },
      { fr: "Remises DAS : dates et discipline + Vacances, jours fériés et congés", en: "Source-deduction remittances: dates and discipline + Vacation, statutory holidays and leave" },
      { fr: "Feuillets T4 et RL-1 de fin d’année + Fin d’emploi : paie finale et relevé", en: "Year-end T4 and RL-1 slips + Termination: final pay and record of employment" },
      { fr: "Logiciel de paie et contrôles + Calendrier annuel de l’employeur", en: "Payroll software and controls + The employer's annual calendar" },
      { fr: "Avantages sociaux et épargne collective + Embaucher hors Québec et télétravail", en: "Benefits and group savings + Hiring outside Québec and remote work" },
      { fr: "Équité salariale et affichage des salaires + Inspections, plaintes et normes du travail", en: "Pay equity and salary transparency + Inspections, complaints and labour standards" },
      { fr: "Paie des dirigeants et actionnaires + Audit interne de paie : le contrôle annuel", en: "Executive and shareholder pay + Internal payroll audit: the annual control" } ] },
};
const COURS_PRO_IDS = Object.keys(COURS_PRO);
const TIER_RANK = { essentiel: 1, pro: 2, premium: 3, 'usa-essentiel': 1, 'usa-pro': 2, 'usa-premium': 3 };
// Subscription scope per tier (member page, 30 days, manual monthly Interac).
function tierScope(tier) {
  if (String(tier).startsWith('usa-')) {
    const scope = ['calc-usa', ...USA_GUIDE_IDS, ...LETTRES_USA_IDS];
    if (TIER_RANK[tier] >= 2) scope.push(...EXCEL_USA_IDS);
    if (TIER_RANK[tier] >= 3) scope.push('cours-usa', ...EBOOK_USA_IDS);
    return scope;
  }
  const scope = ['calc', ...LETTRES_IDS];
  if (TIER_RANK[tier] >= 2) scope.push(...EXCEL_IDS, 'calc-reer', 'calc-hypo');
  if (TIER_RANK[tier] >= 3) scope.push('cours', ...COURS_PRO_IDS, ...EBOOK_CAD_IDS);
  return scope;
}
/**
 * What a set of purchased product ids entitles the client to.
 * downloads: file item ids (excel/lettres) delivered with 14-day links.
 * calcDays / coursDays: standalone access durations (0 = none).
 * tier: highest subscription tier bought (member page 30 d), or null.
 */
function entitlementsFor(ids) {
  const downloads = new Set();
  let calcDays = 0, calcUsaDays = 0, coursDays = 0, coursUsaDays = 0;
  let calcReerDays = 0, calcHypoDays = 0, tier = null;
  const coursProScopes = new Set();
  for (const id of ids || []) {
    if (id === 'calculateur') calcDays = Math.max(calcDays, 30);
    else if (id === 'calculateur-usa') calcUsaDays = Math.max(calcUsaDays, 30);
    else if (id === 'calculateur-reer-celi') calcReerDays = Math.max(calcReerDays, 30);
    else if (id === 'calculateur-hypotheque') calcHypoDays = Math.max(calcHypoDays, 30);
    else if (id === 'pack-calculateurs-finance') {
      calcReerDays = Math.max(calcReerDays, 30);
      calcHypoDays = Math.max(calcHypoDays, 30);
    }
    else if (EXCEL_IDS.includes(id) || LETTRES_IDS.includes(id) ||
             USA_GUIDE_IDS.includes(id) || EXCEL_USA_IDS.includes(id) ||
             LETTRES_USA_IDS.includes(id) || EBOOK_CAD_IDS.includes(id) ||
             EBOOK_USA_IDS.includes(id)) downloads.add(id);
    else if (id === 'bundle-ebooks-pro') EBOOK_CAD_IDS.forEach((x) => downloads.add(x));
    else if (id === 'bundle-ebooks-usa') EBOOK_USA_IDS.forEach((x) => downloads.add(x));
    else if (COURS_PRO[id]) { coursProScopes.add(id); } // cours = vidéos seulement, eBook séparé
    else if (id === 'bundle-cours-pro') {
      COURS_PRO_IDS.forEach((x) => coursProScopes.add(x)); // vidéos seulement
    }
    else if (id === 'pack-excel') EXCEL_IDS.forEach((x) => downloads.add(x));
    else if (id === 'pack-lettres') LETTRES_IDS.forEach((x) => downloads.add(x));
    else if (id === 'pack-lettres-usa') LETTRES_USA_IDS.forEach((x) => downloads.add(x));
    else if (id === 'usa-bundle-guides') USA_GUIDE_IDS.forEach((x) => downloads.add(x));
    else if (id === 'pack-excel-usa') EXCEL_USA_IDS.forEach((x) => downloads.add(x));
    else if (id === 'formation-usa') coursUsaDays = Math.max(coursUsaDays, 365);
    else if (id === 'bundle-usa-pro') {
      calcUsaDays = Math.max(calcUsaDays, 365);
      coursUsaDays = Math.max(coursUsaDays, 365);
      [...USA_GUIDE_IDS, ...EXCEL_USA_IDS, ...LETTRES_USA_IDS, ...EBOOK_USA_IDS].forEach((x) => downloads.add(x));
    }
    else if (id === 'formation') coursDays = Math.max(coursDays, 365);
    else if (id === 'bundle-pro') {
      calcDays = Math.max(calcDays, 365);
      calcReerDays = Math.max(calcReerDays, 365);
      calcHypoDays = Math.max(calcHypoDays, 365);
      coursDays = Math.max(coursDays, 365);
      COURS_PRO_IDS.forEach((x) => coursProScopes.add(x));
      [...EXCEL_IDS, ...LETTRES_IDS, ...EBOOK_CAD_IDS].forEach((x) => downloads.add(x));
    } else if (PRODUCTS[id] && PRODUCTS[id].tier) {
      const t = PRODUCTS[id].tier;
      if (!tier || TIER_RANK[t] > TIER_RANK[tier]) tier = t;
    }
  }
  return { downloads: [...downloads], calcDays, calcUsaDays, coursDays, coursUsaDays, calcReerDays, calcHypoDays, tier, coursProScopes: [...coursProScopes] };
}

// Downloadable item -> file inside content.enc. Canonical names first,
// then a tolerant match so real content filenames (excel/*.xlsx,
// lettres/*.html) work whatever the exact naming is.
const ITEM_FILES = {
  'excel-autonome': { canonical: 'excel/excel-autonome.xlsx', dir: 'excel/', ext: '.xlsx', match: /autonom/ },
  'excel-locatif': { canonical: 'excel/excel-locatif.xlsx', dir: 'excel/', ext: '.xlsx', match: /locat/ },
  'excel-budget': { canonical: 'excel/excel-budget.xlsx', dir: 'excel/', ext: '.xlsx', match: /budget/ },
  'excel-acomptes': { canonical: 'excel/excel-acomptes.xlsx', dir: '.xlsx', ext: '.xlsx', match: /acompte/ },
  'lettres-arc': { canonical: 'lettres/lettres-arc.html', dir: 'lettres/', ext: '.html', match: /(^|[^a-z])arc([^a-z]|$)|agence|canada/ },
  'lettres-rq': { canonical: 'lettres/lettres-rq.html', dir: 'lettres/', ext: '.html', match: /(^|[^a-z])rq([^a-z]|$)|revenu.?quebec/ },
  'lettres-employeur': { canonical: 'lettres/lettres-employeur.html', dir: 'lettres/', ext: '.html', match: /employeur|employer/ },
  'lettres-proprio': { canonical: 'lettres/lettres-proprio.html', dir: 'lettres/', ext: '.html', match: /proprio|proprietaire|locataire|landlord|tenant/ },
};
ITEM_FILES['excel-acomptes'].dir = 'excel/';
Object.assign(ITEM_FILES, {
  'usa-guide-w2': { canonical: 'usa/usa-maximize-refund-w2.pdf', dir: 'usa/', ext: '.pdf', match: /maximize-refund-w2/ },
  'usa-guide-1099': { canonical: 'usa/usa-1099-self-employed.pdf', dir: 'usa/', ext: '.pdf', match: /1099-self-employed/ },
  'usa-guide-deductions': { canonical: 'usa/usa-deductions-credits.pdf', dir: 'usa/', ext: '.pdf', match: /deductions-credits/ },
  'usa-guide-llc': { canonical: 'usa/usa-small-business-llc.pdf', dir: 'usa/', ext: '.pdf', match: /small-business-llc/ },
  'usa-guide-irs-audit': { canonical: 'usa/usa-irs-audit-notices.pdf', dir: 'usa/', ext: '.pdf', match: /irs-audit-notices/ },
  'usa-guide-audit-protection': { canonical: 'usa/usa-audit-protection-filing.pdf', dir: 'usa/', ext: '.pdf', match: /audit-protection-filing/ },
  'excel-usa-autonome': { canonical: 'excel-usa/template-usa-self-employed.xlsx', dir: 'excel-usa/', ext: '.xlsx', match: /self-employed/ },
  'excel-usa-locatif': { canonical: 'excel-usa/template-usa-rental.xlsx', dir: 'excel-usa/', ext: '.xlsx', match: /rental/ },
  'excel-usa-budget': { canonical: 'excel-usa/template-usa-budget.xlsx', dir: 'excel-usa/', ext: '.xlsx', match: /budget/ },
  'excel-usa-estimates': { canonical: 'excel-usa/template-usa-estimates.xlsx', dir: 'excel-usa/', ext: '.xlsx', match: /estimates/ },
  'lettres-usa-irs': { canonical: 'lettres-usa/modeles-usa-irs.html', dir: 'lettres-usa/', ext: '.html', match: /usa-irs/ },
  'lettres-usa-employeur': { canonical: 'lettres-usa/modeles-usa-employer.html', dir: 'lettres-usa/', ext: '.html', match: /usa-employer/ },
  'lettres-usa-proprio': { canonical: 'lettres-usa/modeles-usa-proprio.html', dir: 'lettres-usa/', ext: '.html', match: /usa-proprio/ },
  'lettres-usa-etat': { canonical: 'lettres-usa/modeles-usa-etat.html', dir: 'lettres-usa/', ext: '.html', match: /usa-etat/ },
});

// eBooks: several files per item (EPUB+PDF, FR/EN for CAD). Download links
// carry &file=<id> so each format/language is a separate premium link.
function ebookItemFiles(slug, langs) {
  const files = [];
  for (const lang of langs) {
    files.push({ id: lang + '-epub', label: 'EPUB ' + lang.toUpperCase(), canonical: 'ebooks/' + slug + '-' + lang + '.epub' });
    files.push({ id: lang + '-pdf', label: 'PDF ' + lang.toUpperCase(), canonical: 'ebooks/' + slug + '-' + lang + '.pdf' });
  }
  return { canonical: files[0].canonical, dir: 'ebooks/', ext: '.epub',
           match: new RegExp(slug.replace(/-/g, '[-_]')), files };
}
Object.assign(ITEM_FILES, {
  'ebook-pro-entreprise': ebookItemFiles('ebook-pro-entreprise', ['fr', 'en']),
  'ebook-pro-marketing': ebookItemFiles('ebook-pro-marketing', ['fr', 'en']),
  'ebook-pro-immobilier': ebookItemFiles('ebook-pro-immobilier', ['fr', 'en']),
  'ebook-pro-investir': ebookItemFiles('ebook-pro-investir', ['fr', 'en']),
  'ebook-pro-vente-en-ligne': ebookItemFiles('ebook-pro-vente-en-ligne', ['fr', 'en']),
  'ebook-pro-tiktok': ebookItemFiles('ebook-pro-tiktok', ['fr', 'en']),
  'ebook-pro-comptabilite': ebookItemFiles('ebook-pro-comptabilite', ['fr', 'en']),
  'ebook-pro-paie': ebookItemFiles('ebook-pro-paie', ['fr', 'en']),
  'ebook-usa-tax-business': ebookItemFiles('ebook-usa-tax-business', ['en']),
  'ebook-usa-make-money': ebookItemFiles('ebook-usa-make-money', ['en']),
  'ebook-usa-marketing': ebookItemFiles('ebook-usa-marketing', ['en']),
  'ebook-usa-immobilier': ebookItemFiles('ebook-usa-immobilier', ['en']),
});
/** All downloadable files of an item: [{id,label,canonical}] (1 for legacy). */
function filesForItem(itemId) {
  const spec = ITEM_FILES[itemId];
  if (!spec) return [];
  if (Array.isArray(spec.files) && spec.files.length) return spec.files;
  return [{ id: 'file', label: '', canonical: spec.canonical }];
}
/** Languages an ebook exists in: CAD FR/EN, USA EN only ([] = not an ebook). */
function ebookLangs(itemId) {
  if (!EBOOK_IDS.includes(itemId)) return [];
  return [...new Set(filesForItem(itemId).map((f) => f.id.split('-')[0]))]
    .filter((l) => l === 'fr' || l === 'en');
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "font-src 'self'; connect-src 'self'; form-action 'self' mailto:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Permitted-Cross-Domain-Policies': 'none',
  };
}
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
function escapeHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function formatCAD(cents) { return (cents / 100).toFixed(2).replace('.', ',') + ' $'; }
function formatMoneyCents(cents, currency) {
  return currency === 'USD' ? '$' + (cents / 100).toFixed(2) : formatCAD(cents);
}
function formatMoney(n) {
  return Number(n || 0).toLocaleString('fr-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' $';
}

// --- EmailJS (server-side, same pattern as LIGNE 15000 / REMBOURSÉ) -------
// Env only: EMAILJS_PUBLIC_KEY / EMAILJS_SERVICE_ID / EMAILJS_TEMPLATE_ID
// (EMAILJS_PRIVATE_KEY optional, sent as accessToken). EMAILJS_API_URL
// overrides the endpoint (local mock tests). Template must use {{subject}},
// body {{{html_message}}} (plain fallback {{message}}), To = {{to_email}},
// Reply-To = {{reply_to}}.
function emailjsConfigured() {
  return !!(process.env.EMAILJS_PUBLIC_KEY && process.env.EMAILJS_SERVICE_ID && process.env.EMAILJS_TEMPLATE_ID);
}
function buildHtmlEmail(subject, sections) {
  const renderRows = (rows) => rows.map((row, i) => {
    const label = row[0], value = row[1], hot = !!row[2];
    const bg = hot ? '#fdf3d7' : (i % 2 ? '#f4f7fb' : '#ffffff');
    const valueStyle = hot ? 'color:#7a5b00;font-weight:bold;font-size:16px;' : 'color:#1a2733;';
    const safeValue = escapeHtml(value || '—').replace(/\n/g, '<br>');
    if (!label) {
      return '<tr><td colspan="2" style="padding:10px 14px;background:' + bg + ';border-bottom:1px solid #dde5ee;font-size:14px;line-height:1.5;' + valueStyle + '">' + safeValue + '</td></tr>';
    }
    return '<tr><td style="padding:9px 14px;background:' + bg + ';border-bottom:1px solid #dde5ee;width:38%;vertical-align:top;font-size:13px;font-weight:bold;color:#14365e;">' + escapeHtml(label) + '</td>' +
      '<td style="padding:9px 14px;background:' + bg + ';border-bottom:1px solid #dde5ee;vertical-align:top;font-size:14px;line-height:1.5;word-break:break-word;' + valueStyle + '">' + safeValue + '</td></tr>';
  }).join('');
  const body = (sections || []).filter((s) => (s.rows && s.rows.length) || s.raw).map((s) =>
    '<h2 style="margin:22px 0 0;padding:9px 14px;background:#0a2342;color:#e8c766;font-size:14px;letter-spacing:.4px;text-transform:uppercase;border-radius:8px 8px 0 0;">' + escapeHtml(s.title) + '</h2>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border:1px solid #dde5ee;border-top:none;">' + renderRows(s.rows || []) + '</table>' + (s.raw || '')
  ).join('');
  const when = new Date().toLocaleString('fr-CA', { timeZone: 'America/Toronto', dateStyle: 'full', timeStyle: 'short' });
  return '<div style="margin:0;padding:24px 12px;background:#eef2f7;font-family:Arial,Helvetica,sans-serif;">' +
    '<div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #d7e1ec;">' +
    '<div style="background:#06281d;padding:22px 24px;border-bottom:5px solid #b7f04a;">' +
    '<div style="color:#ffffff;font-size:26px;font-weight:bold;letter-spacing:1px;">TEM<span style="color:#b7f04a;">PRO</span></div>' +
    '<div style="color:#cfe2f2;font-size:14px;margin-top:6px;line-height:1.5;">' + escapeHtml(subject) + '</div>' +
    '<div style="color:#8fb4d4;font-size:12px;margin-top:4px;">Reçu le ' + escapeHtml(when) + ' (heure de Toronto)</div></div>' +
    '<div style="padding:4px 20px 22px;">' + body + '</div>' +
    '<div style="padding:14px 24px;background:#f4f7fb;border-top:1px solid #dde5ee;color:#5b7186;font-size:12px;line-height:1.6;">' +
    'Commande transmise par courriel seulement — rien n\'est conservé sur le site. Répondez à ce courriel pour écrire directement au client.' +
    '</div></div></div>';
}
async function sendEmailJS({ name, email, replyTo, subject, message, htmlMessage, toEmail }) {
  const validReply = replyTo && EMAIL_RE.test(replyTo) ? replyTo : OWNER_EMAIL;
  const payload = {
    service_id: process.env.EMAILJS_SERVICE_ID,
    template_id: process.env.EMAILJS_TEMPLATE_ID,
    user_id: process.env.EMAILJS_PUBLIC_KEY,
    template_params: {
      name: name || 'TEMPRO', from_name: 'TEMPRO', brand: 'TEMPRO',
      email: email && EMAIL_RE.test(email) ? email : validReply,
      reply_to: validReply,
      to_email: toEmail && EMAIL_RE.test(toEmail) ? toEmail : OWNER_EMAIL,
      time: new Date().toISOString(),
      subject, message, html_message: htmlMessage,
    },
  };
  if (process.env.EMAILJS_PRIVATE_KEY) payload.accessToken = process.env.EMAILJS_PRIVATE_KEY;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(process.env.EMAILJS_API_URL || 'https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error('EmailJS HTTP ' + r.status);
  } finally { clearTimeout(timer); }
}

// --- Security hardening (same model as LIGNE 15000 / REMBOURSÉ) -----------
// Raw client IPs are NEVER stored, logged or emailed. For rate limiting /
// intrusion detection only, the address is immediately turned into an HMAC
// hash with a random per-process salt; only that hash is kept, in memory,
// for a few minutes, then it expires. Restarting the server wipes it all.
// Intrusion alerts go by EmailJS to the owner when configured, else log
// only (event type + count, no IP, no client data, max 1/hour either way).
const RATE_SALT = crypto.randomBytes(32);
function clientKey(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((v) => v.trim()).filter(Boolean);
  const raw = xff.length ? xff[xff.length - 1] : (req.socket && req.socket.remoteAddress) || 'unknown';
  return crypto.createHmac('sha256', RATE_SALT).update(raw).digest('hex');
}
const rateBuckets = new Map(), suspiciousByKey = new Map(), blockedUntil = new Map();
let lastSecurityAlertAt = 0;
const SECURITY_GENERIC = { ok: false, error: 'Requête refusée pour des raisons de sécurité.' };
function pruneSecurityMaps() {
  const now = Date.now();
  for (const [k, v] of rateBuckets) if (now > v.resetAt) rateBuckets.delete(k);
  for (const [k, arr] of suspiciousByKey) {
    const kept = arr.filter((t) => now - t < 10 * 60 * 1000);
    if (kept.length) suspiciousByKey.set(k, kept); else suspiciousByKey.delete(k);
  }
  for (const [k, until] of blockedUntil) if (now > until) blockedUntil.delete(k);
}
setInterval(pruneSecurityMaps, 60 * 1000).unref();
function alertSecurity(type, count) {
  const now = Date.now();
  if (now - lastSecurityAlertAt < 60 * 60 * 1000) return; // max 1/hour
  lastSecurityAlertAt = now;
  const safeType = String(type || 'unknown').replace(/[^a-z_]/gi, '').slice(0, 40) || 'unknown';
  const safeCount = Number.isInteger(count) ? count : 0;
  const logFallback = () => console.warn('TEMPRO security alert (log-only): type=' + safeType +
    ' count=' + safeCount + ' at=' + new Date(now).toISOString() + ' block=30min');
  if (!emailjsConfigured()) return logFallback();
  const subject = 'Alerte sécurité TEMPRO — ' + safeType;
  const message = ['Alerte de sécurité TEMPRO', '',
    'Type d\'événement : ' + safeType,
    'Nombre d\'événements suspects : ' + safeCount,
    'Blocage : 30 minutes', '',
    'Aucune adresse IP ni donnée client n\'est conservée ou transmise.'].join('\n');
  sendEmailJS({
    name: 'TEMPRO', email: OWNER_EMAIL, replyTo: OWNER_EMAIL, subject, message,
    htmlMessage: buildHtmlEmail(subject, [{
      title: 'Alerte de sécurité',
      rows: [['Type d\'événement', safeType], ['Nombre d\'événements suspects', String(safeCount)],
        ['Blocage', '30 minutes'], ['', 'Aucune adresse IP ni donnée client n\'est conservée ou transmise.']],
    }]),
  }).catch(logFallback);
}
function recordSuspicious(req, type) {
  const key = clientKey(req), now = Date.now();
  const arr = (suspiciousByKey.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now); suspiciousByKey.set(key, arr);
  if (arr.length >= 5) { blockedUntil.set(key, now + 30 * 60 * 1000); alertSecurity(type, arr.length); }
  return arr.length;
}
function isBlocked(req) {
  const until = blockedUntil.get(clientKey(req));
  return !!(until && Date.now() < until);
}
function rateLimited(req, res, bucket, max, windowMs) {
  const key = bucket + ':' + clientKey(req), now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + windowMs }; rateBuckets.set(key, b); }
  b.count++;
  if (b.count > max) {
    recordSuspicious(req, 'rate_limit');
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((b.resetAt - now) / 1000))));
    sendJson(res, 429, { ok: false, error: 'Trop de requêtes. Attendez un moment puis réessayez.' });
    return true;
  }
  return false;
}
const ATTACK_PATTERNS = [
  /<\s*(script|iframe|object|embed|svg|math|form|base|meta|link)\b/i,
  /<[^>]+\bon\w+\s*=/i, /\b(javascript|vbscript)\s*:/i, /data\s*:\s*text\/html/i,
  /\bunion\s+(all\s+)?select\b/i, /\bselect\b[^;]{0,200}\bfrom\b/i,
  /\b(insert\s+into|drop\s+table|delete\s+from|truncate\s+table|alter\s+table)\b/i,
  /\bupdate\b[^;]{0,120}\bset\b/i,
  /('\s*or\s*'?\d+'?\s*=\s*'?\d+|'\s*or\s*'[^']*'\s*=\s*')/i,
  /;\s*(drop|delete|insert|update|select)\b/i,
  /\b(xp_cmdshell|information_schema|pg_sleep|benchmark\s*\(|sleep\s*\(\s*\d)/i,
  /(\.\.[\/\\]|%2e%2e|\/etc\/passwd|boot\.ini)/i,
  /;\s*(rm|curl|wget|bash|sh|powershell|cmd)\b/i, /\|\s*(bash|sh|powershell)\b/i, /<\?php/i,
];
function containsAttack(value, depth) {
  if (depth > 8) return true;
  if (typeof value === 'string') {
    if (value.includes('\0')) return true;
    let decoded = value; try { decoded = decodeURIComponent(value); } catch {}
    return ATTACK_PATTERNS.some((re) => re.test(value) || re.test(decoded));
  }
  if (Array.isArray(value)) return value.some((v) => containsAttack(v, depth + 1));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
      if (containsAttack(k, depth + 1) || containsAttack(v, depth + 1)) return true;
    }
  }
  return false;
}
function honeypotTripped(payload) {
  const v = payload && (payload.website_url || payload.website || payload.company_website);
  return !!(v && String(v).trim());
}
function isProbePath(pathname) {
  let p = pathname; try { p = decodeURIComponent(p); } catch {}
  return /(^|\/)(\.env|\.git|\.aws|wp-admin|wp-login|phpmyadmin|xmlrpc\.php|config\.php|etc\/passwd)/i.test(p) ||
    /\.(php|asp|aspx|jsp|cgi|sh)$/i.test(p) || /(^|\/)\.[^/]+/.test(p);
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...securityHeaders(), 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
  });
  res.end(body);
}
function makeReference() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (const b of bytes) code += alphabet[b % alphabet.length];
  return 'TEMPRO-' + code;
}
function cleanText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > maxLen) return null;
  return cleaned;
}

// --- Secret, signed tokens, encrypted content archive ---------------------
// PRO_SECRET exists only as a Railway env var in production (locally:
// .pro-secret.local, gitignored, chmod 600 — server falls back to it only
// when the env var is absent, so local tests work; it is never deployed).
// content.enc is safe to commit: AES-256-GCM, unreadable without the secret.
let cachedSecret;
function masterSecret() {
  if (cachedSecret !== undefined) return cachedSecret;
  let v = String(process.env.PRO_SECRET || '').trim();
  if (v.length < 32) {
    try { v = fs.readFileSync(path.join(__dirname, '.pro-secret.local'), 'utf8').trim(); } catch { v = ''; }
  }
  cachedSecret = v.length >= 32 ? v : null;
  return cachedSecret;
}
function deriveKey(label) {
  return Buffer.from(crypto.hkdfSync('sha256', masterSecret(), 'ligne15000-pro', label, 32));
}
function releaseConfigured() { return !!masterSecret() && fs.existsSync(CONTENT_ENC_PATH); }
function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function signToken(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', deriveKey('token')).update(body).digest();
  return body + '.' + b64url(sig);
}
/**
 * Token types: release (owner confirms payment), download (14 d file links),
 * access (scope array: 'calc' | 'cours' | downloadable item ids; optional
 * tier for the subscription member page). Any tampering/expiry -> null.
 */
function verifyToken(token, type) {
  if (!masterSecret() || typeof token !== 'string' || token.length > 8000) return null;
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra) return null;
  const expected = crypto.createHmac('sha256', deriveKey('token')).update(body).digest();
  let given; try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload; try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || payload.t !== type) return null;
  if (!Number.isFinite(payload.exp) || Date.now() > payload.exp) return null;
  if (!EMAIL_RE.test(String(payload.e || ''))) return null;
  if (typeof payload.r !== 'string' || !/^(TEMPRO|PRO)-[A-Z0-9]{6}$/.test(payload.r)) return null;
  if (type === 'release') {
    if (!Array.isArray(payload.i) || !payload.i.length || payload.i.length > 40) return null;
    if (!payload.i.every((id) => PRODUCTS[id])) return null;
  } else if (type === 'download') {
    if (!Array.isArray(payload.i) || !payload.i.length || payload.i.length > 40) return null;
    if (!payload.i.every((id) => ITEM_FILES[id])) return null;
  } else if (type === 'access') {
    if (!Array.isArray(payload.s) || !payload.s.length || payload.s.length > 40) return null;
    if (!payload.s.every((x) => x === 'calc' || x === 'calc-usa' || x === 'calc-reer' || x === 'calc-hypo' ||
        x === 'cours' || x === 'cours-usa' || COURS_PRO[x] || ITEM_FILES[x])) return null;
    if (payload.tier !== undefined && !TIER_RANK[payload.tier]) return null;
  }
  return payload;
}
let contentCache = null;
function loadContent() {
  if (contentCache) return contentCache;
  const raw = fs.readFileSync(CONTENT_ENC_PATH);
  if (raw.subarray(0, 4).toString() !== 'PRO1') throw new Error('archive invalide');
  const iv = raw.subarray(4, 16), tag = raw.subarray(16, 32), data = raw.subarray(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey('content'), iv);
  decipher.setAuthTag(tag);
  const plain = zlib.gunzipSync(Buffer.concat([decipher.update(data), decipher.final()]));
  const parsed = JSON.parse(plain.toString('utf8'));
  contentCache = { files: parsed.files || {}, placeholders: parsed.placeholders || [] };
  return contentCache;
}
function contentFileFor(itemId, fileId) {
  const spec = ITEM_FILES[itemId];
  if (!spec) return null;
  const { files } = loadContent();
  if (Array.isArray(spec.files) && spec.files.length) {
    const chosen = fileId ? spec.files.find((f) => f.id === fileId) : spec.files[0];
    if (!chosen || !files[chosen.canonical]) return null;
    return { name: path.basename(chosen.canonical), buf: Buffer.from(files[chosen.canonical], 'base64') };
  }
  if (files[spec.canonical]) return { name: path.basename(spec.canonical), buf: Buffer.from(files[spec.canonical], 'base64') };
  const key = Object.keys(files).find((k) =>
    k.toLowerCase().startsWith(spec.dir) && k.toLowerCase().endsWith(spec.ext) &&
    spec.match.test(k.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
  if (!key) return null;
  return { name: path.basename(key), buf: Buffer.from(files[key], 'base64') };
}
function courseModules() {
  const { files } = loadContent();
  return Object.keys(files)
    .filter((k) => /^cours\/module-\d+\.html$/i.test(k))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((k) => ({ n: Number(k.match(/\d+/)[0]), key: k }));
}

// --- Encrypted video archive (videos.enc.part1..5) -------------------------
// Built by scripts/build-videos.js: "PROV1" | uint32BE header length |
// header JSON | chunk data. Each 256 KiB plaintext chunk is AES-256-GCM
// encrypted separately (16-byte tag appended), so a Range request decrypts
// only the chunks it covers — no plaintext video ever touches disk.
// Nonce = per-file IV with last 4 bytes XORed with the chunk index;
// AAD = "<name>:<index>"; key = HKDF(PRO_SECRET, info "videos").
let videosLayoutCache; // undefined = not tried, null = unavailable
/** Part layout of the concatenated archive: [{ path, size, start }]. */
function videosLayout() {
  if (videosLayoutCache !== undefined) return videosLayoutCache;
  try {
    const paths = fs.existsSync(VIDEOS_ENC_PATH) ? [VIDEOS_ENC_PATH] : videosPartPaths();
    if (!paths.length) throw new Error('archive vidéo absente');
    let start = 0;
    const parts = paths.map((partPath) => {
      const size = fs.statSync(partPath).size;
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error('partie vidéo invalide');
      const part = { path: partPath, size, start };
      start += size;
      return part;
    });
    videosLayoutCache = { parts, total: start };
  } catch { videosLayoutCache = null; }
  return videosLayoutCache;
}
/** Read [position, position+length) of the concatenated archive (sync). */
function readVideosSync(buffer, offset, length, position) {
  const layout = videosLayout();
  if (!layout || position < 0 || position + length > layout.total) return 0;
  let done = 0;
  while (done < length) {
    const pos = position + done;
    const part = layout.parts.find((pt) => pos >= pt.start && pos < pt.start + pt.size);
    if (!part) break;
    const want = Math.min(length - done, part.start + part.size - pos);
    const fd = fs.openSync(part.path, 'r');
    let got;
    try { got = fs.readSync(fd, buffer, offset + done, want, pos - part.start); }
    finally { fs.closeSync(fd); }
    if (got <= 0) break;
    done += got;
  }
  return done;
}
/** Read [position, position+length) of the concatenated archive (async).
 * Remote modes, in priority order:
 *  1. VIDEOS_ARCHIVE_URLS: comma-separated chunk URLs (each <= 20 MB),
 *     in archive order; a read is stitched across chunk boundaries with
 *     one Range fetch per touched chunk. Chunk sizes are discovered once
 *     (HEAD Content-Length, falling back to a 1-byte Range probe reading
 *     Content-Range) and cached for the process lifetime.
 *  2. VIDEOS_ARCHIVE_URL: one whole-archive URL (Range fetch).
 *  3. Local videos.enc / videos.enc.partN files. */
const VIDEOS_ARCHIVE_URL = (process.env.VIDEOS_ARCHIVE_URL || '').trim();
const VIDEOS_ARCHIVE_URLS = (process.env.VIDEOS_ARCHIVE_URLS || '')
  .split(',').map((u) => u.trim()).filter(Boolean);
let videosChunkLayoutPromise = null;
function videosChunkLayout() {
  if (!videosChunkLayoutPromise) {
    videosChunkLayoutPromise = (async () => {
      const chunks = [];
      let start = 0;
      for (const url of VIDEOS_ARCHIVE_URLS) {
        let size = 0;
        try {
          const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
          size = Number(head.headers.get('content-length')) || 0;
          if (head.body) await head.body.cancel().catch(() => {});
        } catch { size = 0; }
        if (!Number.isSafeInteger(size) || size <= 0) {
          const probe = await fetch(url, {
            headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30000),
          });
          const cr = probe.headers.get('content-range') || '';
          const m = /\/(\d+)\s*$/.exec(cr);
          if (probe.status === 206 && m) size = Number(m[1]);
          else if (probe.status === 200) size = Number(probe.headers.get('content-length')) || 0;
          if (probe.body) await probe.body.cancel().catch(() => {});
        }
        if (!Number.isSafeInteger(size) || size <= 0) throw new Error('taille de chunk vidéo inconnue');
        chunks.push({ url, size, start });
        start += size;
      }
      return { chunks, total: start };
    })().catch((err) => { videosChunkLayoutPromise = null; throw err; });
  }
  return videosChunkLayoutPromise;
}
async function fetchArchiveRange(url, position, length) {
  const res = await fetch(url, {
    headers: { Range: 'bytes=' + position + '-' + (position + length - 1) },
    signal: AbortSignal.timeout(60000),
  });
  if (res.status !== 206 && res.status !== 200) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === length) return buf;
  // Host ignored Range and sent the whole file/chunk: slice locally.
  if (buf.length > position + length) return buf.subarray(position, position + length);
  if (res.status === 206 && buf.length > length) return buf.subarray(0, length);
  return null;
}
async function readVideos(buffer, offset, length, position) {
  if (VIDEOS_ARCHIVE_URLS.length) {
    let layout;
    try { layout = await videosChunkLayout(); } catch { return 0; }
    if (position < 0 || position + length > layout.total) return 0;
    let done = 0;
    while (done < length) {
      const pos = position + done;
      const chunk = layout.chunks.find((c) => pos >= c.start && pos < c.start + c.size);
      if (!chunk) return 0;
      const want = Math.min(length - done, chunk.start + chunk.size - pos);
      const src = await fetchArchiveRange(chunk.url, pos - chunk.start, want);
      if (!src || src.length !== want) return 0;
      src.copy(buffer, offset + done);
      done += want;
    }
    return length;
  }
  if (VIDEOS_ARCHIVE_URL) {
    const src = await fetchArchiveRange(VIDEOS_ARCHIVE_URL, position, length);
    if (!src) return 0;
    src.copy(buffer, offset);
    return length;
  }
  const layout = videosLayout();
  if (!layout || position < 0 || position + length > layout.total) return 0;
  let done = 0;
  while (done < length) {
    const pos = position + done;
    const part = layout.parts.find((pt) => pos >= pt.start && pos < pt.start + pt.size);
    if (!part) break;
    const want = Math.min(length - done, part.start + part.size - pos);
    const fh = await fs.promises.open(part.path, 'r');
    let bytesRead;
    try {
      ({ bytesRead } = await fh.read(buffer, offset + done, want, pos - part.start));
    } finally { await fh.close().catch(() => {}); }
    if (bytesRead <= 0) break;
    done += bytesRead;
  }
  return done;
}
let videosCache; // undefined = not tried, null = unavailable
function loadVideos() {
  if (videosCache !== undefined) return videosCache;
  try {
    if (!masterSecret()) throw new Error('secret absent');
    if (VIDEOS_ARCHIVE_URLS.length || VIDEOS_ARCHIVE_URL) {
      const header = JSON.parse(fs.readFileSync(path.join(__dirname, 'videos-header.json'), 'utf8'));
      if (header.version !== 1 || !header.files || typeof header.files !== 'object' ||
          !Number.isSafeInteger(header.chunkSize) || header.chunkSize <= 0 ||
          !Number.isSafeInteger(header.tagBytes) || header.tagBytes <= 0) {
        throw new Error('en-tête vidéo invalide');
      }
      videosCache = header;
      return videosCache;
    }
    const layout = videosLayout();
    if (!layout) throw new Error('archive vidéo absente');
    const head = Buffer.alloc(9);
    if (readVideosSync(head, 0, 9, 0) !== 9 || head.subarray(0, 5).toString() !== 'PROV1') {
      throw new Error('archive vidéo invalide');
    }
    const headerLen = head.readUInt32BE(5);
    if (headerLen < 2 || headerLen > 1024 * 1024) throw new Error('en-tête vidéo invalide');
    const headerBuf = Buffer.alloc(headerLen);
    if (readVideosSync(headerBuf, 0, headerLen, 9) !== headerLen) throw new Error('en-tête vidéo tronqué');
    const header = JSON.parse(headerBuf.toString('utf8'));
    if (header.version !== 1 || !header.files || typeof header.files !== 'object' ||
        !Number.isSafeInteger(header.chunkSize) || header.chunkSize <= 0 ||
        !Number.isSafeInteger(header.tagBytes) || header.tagBytes <= 0) {
      throw new Error('en-tête vidéo invalide');
    }
    // Every entry's stored bytes must fit inside the concatenated parts,
    // so a missing/truncated part fails closed instead of mid-stream.
    for (const entry of Object.values(header.files)) {
      if (!entry || !Number.isSafeInteger(entry.size) || entry.size <= 0 ||
          !Number.isSafeInteger(entry.offset) || entry.offset < 9 + headerLen ||
          !Number.isSafeInteger(entry.chunks) || entry.chunks <= 0 ||
          entry.offset + entry.size + entry.chunks * header.tagBytes > layout.total) {
        throw new Error('archive vidéo tronquée');
      }
    }
    videosCache = header;
  } catch { videosCache = null; }
  return videosCache;
}
function videoEntryByName(name) {
  if (!/^(module-[1-6]-(fr|en)|usa-module-[1-4]-en|(marketing|immobilier|investir|vente-en-ligne|tiktok|comptabilite|paie)-module-[1-8]-(fr|en))\.mp4$/.test(String(name || ''))) return null;
  const header = loadVideos();
  if (!header) return null;
  const entry = header.files[name];
  if (!entry || !Number.isSafeInteger(entry.size) || entry.size <= 0 ||
      !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.chunks)) return null;
  return { name, ...entry, chunkSize: header.chunkSize, tagBytes: header.tagBytes };
}
function videoEntry(n, lang) {
  if (!Number.isInteger(n) || n < 1 || n > 6 || (lang !== 'fr' && lang !== 'en')) return null;
  return videoEntryByName('module-' + n + '-' + lang + '.mp4');
}
function videosConfigured() {
  const header = loadVideos();
  return !!header && Object.keys(header.files).length >= 40;
}
/** Async generator yielding decrypted plaintext bytes [start, end]. */
async function* decryptedVideoRange(entry, start, end) {
  const key = deriveKey('videos');
  const iv = Buffer.from(entry.iv, 'base64');
  const firstChunk = Math.floor(start / entry.chunkSize);
  const lastChunk = Math.floor(end / entry.chunkSize);
  {
    for (let i = firstChunk; i <= lastChunk; i++) {
      const plainLen = Math.min(entry.chunkSize, entry.size - i * entry.chunkSize);
      const stored = Buffer.alloc(plainLen + entry.tagBytes);
      const pos = entry.offset + i * (entry.chunkSize + entry.tagBytes);
      // A stored chunk may straddle a part boundary: readVideos stitches it.
      const bytesRead = await readVideos(stored, 0, stored.length, pos);
      if (bytesRead !== stored.length) throw new Error('chunk vidéo tronqué');
      const nonce = Buffer.from(iv);
      nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ i) >>> 0, 8);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(Buffer.from(entry.name + ':' + i));
      decipher.setAuthTag(stored.subarray(plainLen));
      const plain = Buffer.concat([decipher.update(stored.subarray(0, plainLen)), decipher.final()]);
      const from = i === firstChunk ? start - i * entry.chunkSize : 0;
      const to = i === lastChunk ? end - i * entry.chunkSize + 1 : plainLen;
      yield plain.subarray(from, to);
    }
  }
}

// --- Order -----------------------------------------------------------------
function validateOrder(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'Requête invalide.' };
  const name = cleanText(payload.name, 100);
  if (!name || name.length < 2) return { error: 'Veuillez indiquer votre nom (2 caractères minimum).' };
  const email = cleanText(payload.email, 254);
  if (!email || !EMAIL_RE.test(email)) return { error: 'Veuillez indiquer une adresse courriel valide.' };
  let rawItems = payload.items;
  if (!rawItems && typeof payload.productId === 'string') rawItems = [{ id: payload.productId, qty: 1 }];
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 20) {
    return { error: 'Veuillez choisir au moins un produit.' };
  }
  const merged = new Map();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') return { error: 'Produit invalide.' };
    const product = PRODUCTS[item.id];
    if (!product) return { error: 'Produit inconnu.' };
    const qty = item.qty === undefined ? 1 : item.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > 5) return { error: 'Quantité invalide (1 à 5 par produit).' };
    merged.set(product.id, (merged.get(product.id) || 0) + qty);
    if (merged.get(product.id) > 5) return { error: 'Quantité invalide (1 à 5 par produit).' };
  }
  const currencies = new Set([...merged.keys()].map((id) => productCurrency(PRODUCTS[id])));
  if (currencies.size > 1) {
    return { error: 'Commande en une seule devise : séparez les produits CAD et les produits USA (USD) en deux commandes. / One currency per order: please place CAD and USA (USD) products in separate orders.' };
  }
  const currency = [...currencies][0] || 'CAD';
  const lines = [...merged.entries()].map(([id, qty]) => {
    const p = PRODUCTS[id];
    return { id, name: p.name, qty, currency, unitPrice: p.priceCents / 100, lineTotal: (p.priceCents * qty) / 100 };
  });
  const totalCents = lines.reduce((sum, l) => sum + PRODUCTS[l.id].priceCents * l.qty, 0);
  return { name, email, lines, totalCents, currency };
}
function buildOrderResponse(order) {
  const reference = makeReference();
  const currency = order.currency || 'CAD';
  const usd = currency === 'USD';
  const fmt = (c) => formatMoneyCents(c, currency);
  const total = order.totalCents / 100;
  const interacMessage = reference + ' — ' + order.email;
  const stripe = stripePayment(order, reference);
  const hasAbo = order.lines.some((l) => PRODUCTS[l.id].tier);
  const payNote = usd
    ? 'Prices are in USD, taxes included. Payment is by Interac e-Transfer (Canada) to ' + INTERAC_EMAIL +
      ': send the CAD equivalent of ' + fmt(order.totalCents) + ' USD and write the reference in the transfer message. ' +
      'If you cannot send Interac from a Canadian account, write to ' + INTERAC_EMAIL + ' before paying.'
    : 'Paiement : virement Interac de ' + fmt(order.totalCents) + ' à ' + INTERAC_EMAIL;
  const mailLines = [
    'Bonjour,', '', 'Je passe une commande sur TEMPRO.', '',
    'Référence de commande : ' + reference,
    'Nom : ' + order.name,
    'Courriel de livraison : ' + order.email, '',
    'Produits commandés :',
    ...order.lines.map((l) => '- ' + l.name + ' x' + l.qty + ' — ' + fmt(Math.round(l.lineTotal * 100)) + ' ' + currency),
    '', (usd ? 'Total (taxes included): ' : 'Total (taxes incluses) : ') + fmt(order.totalCents) + ' ' + currency, '',
    payNote,
    'Message du virement : ' + interacMessage,
    ...(stripe.enabled ? ['Ou paiement par carte via Stripe (bouton affiché après la commande sur le site, nom affiché : ' + stripeBusinessName() + '), même courriel, référence ' + reference + '.'] : []), '',
    'Merci de m’envoyer mes accès/liens par courriel après réception du paiement.',
    ...(hasAbo ? ['Abonnement : je comprends que c’est un paiement Interac manuel chaque mois, sans renouvellement automatique.'] : []),
  ];
  const mailto = 'mailto:' + INTERAC_EMAIL +
    '?subject=' + encodeURIComponent('Commande ' + reference + ' — TEMPRO') +
    '&body=' + encodeURIComponent(mailLines.join('\n'));
  const delivery = 'Livraison par courriel à ' + order.email +
    ' après confirmation du paiement par King (bouton « Release docs ») : liens de téléchargement ' +
    'et/ou d’accès envoyés par courriel. Aucune livraison automatique avant réception du paiement.';
  return {
    ok: true, emailed: false, reference, name: order.name, email: order.email,
    items: order.lines, total, totalFormatted: fmt(order.totalCents),
    currency, taxesIncluded: true,
    payment: {
      method: 'Interac e-Transfer', to: INTERAC_EMAIL, amount: total,
      amountFormatted: fmt(order.totalCents), autodeposit: true, message: interacMessage, stripe,
      instructions: usd ? payNote
        : 'Envoyez un virement Interac de ' + fmt(order.totalCents) + ' CAD à ' + INTERAC_EMAIL +
          ' (dépôt automatique activé, aucune question de sécurité). Dans le message du virement, ' +
          'indiquez obligatoirement : ' + interacMessage,
    },
    delivery, mailto,
    nextSteps: [
      '1. Cliquez sur le bouton pour envoyer votre commande par courriel (ou écrivez à ' + INTERAC_EMAIL + ' avec la référence ' + reference + ').',
      '2. ' + (usd ? payNote + ' Message: ' + interacMessage
                   : 'Envoyez le virement Interac de ' + fmt(order.totalCents) + ' à ' + INTERAC_EMAIL + ' avec le message : ' + interacMessage),
      '3. Après confirmation du paiement par King, vous recevrez vos liens d’accès/téléchargement par courriel.',
    ],
  };
}
function readJsonBody(req, res, onPayload) {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.includes('application/json')) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type application/json requis.' });
  }
  let size = 0; const chunks = []; let tooLarge = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) return sendJson(res, 413, { ok: false, error: 'Requête trop volumineuse.' });
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return sendJson(res, 400, { ok: false, error: 'JSON invalide.' }); }
    return onPayload(payload);
  });
  req.on('error', () => { if (!res.headersSent) sendJson(res, 400, { ok: false, error: 'Requête invalide.' }); });
}
async function sendOrderEmail(response) {
  const subject = 'Commande ' + response.reference + ' — TEMPRO';
  const cur = response.currency || 'CAD';
  const fmt = (c) => formatMoneyCents(c, cur);
  const itemLines = response.items.map(
    (l) => '- ' + l.name + ' x' + l.qty + ' — ' + fmt(Math.round(l.lineTotal * 100)) + ' ' + cur);
  let releaseSection = null, releaseLines = [];
  if (releaseConfigured()) {
    // Release link exists ONLY in this owner email — never in the API reply.
    const token = signToken({
      t: 'release', r: response.reference, e: response.email, n: response.name,
      i: response.items.map((l) => l.id),
      tot: Math.round(response.total * 100), cur, exp: Date.now() + 30 * DAY,
    });
    const url = PUBLIC_BASE_URL + '/release?token=' + encodeURIComponent(token);
    releaseLines = ['', 'RELEASE DOCS (après réception du paiement Interac ou Stripe seulement) :', url];
    releaseSection = {
      title: '🚀 Release docs',
      rows: [['', 'Quand le paiement (Interac ou Stripe) est reçu/confirmé, cliquez le bouton : le client recevra ses liens (téléchargements eBooks/Excel/lettres, calculateur, formation, cours en ligne, abonnement) par courriel automatiquement. Lien valide 30 jours, ne le partagez pas.']],
      raw: '<div style="padding:16px 14px;"><a href="' + escapeHtml(url) + '" style="display:inline-block;background:#0a2342;color:#e8c766;' +
        'padding:15px 22px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:16px;">✅ Paiement reçu — Release docs</a></div>',
    };
  }
  const message = [
    'Nouvelle commande TEMPRO', '',
    'Référence de commande : ' + response.reference,
    'Nom : ' + response.name,
    'Courriel de livraison : ' + response.email, '',
    'Produits commandés :', ...itemLines, '',
    'Total : ' + response.totalFormatted + ' ' + cur + ' (taxes incluses' + (cur === 'USD' ? ' — recevoir l’équivalent CAD par Interac)' : ')'),
    'Paiement : virement Interac de ' + response.totalFormatted + ' ' + cur + ' à ' + INTERAC_EMAIL + ' (dépôt automatique)',
    'Message du virement : ' + response.payment.message, '',
    'Après réception du paiement : cliquez Release docs, le client reçoit ses liens par courriel.',
    ...releaseLines,
    'Répondez à ce courriel pour écrire directement au client.',
  ].join('\n');
  const htmlMessage = buildHtmlEmail(subject, [
    { title: '👤 Client', rows: [['Nom', response.name], ['Courriel de livraison', response.email], ['Référence de commande', response.reference]] },
    { title: '🧾 Commande', rows: [...response.items.map((l) => [l.name + ' x' + l.qty, fmt(Math.round(l.lineTotal * 100)) + ' ' + cur]), ['Total', response.totalFormatted + ' ' + cur + ' taxes incluses' + (cur === 'USD' ? ' (équivalent CAD par Interac)' : ''), true]] },
    { title: '💳 Paiement Interac', rows: [['Montant à recevoir', response.totalFormatted + ' ' + cur, true], ['Envoyé à', INTERAC_EMAIL + ' (dépôt automatique)'], ['Message du virement', response.payment.message]] },
    { title: '📧 Livraison', rows: [['Après paiement', 'Cliquez Release docs ci-dessous : le client reçoit ses liens par courriel automatiquement.']] },
    ...(releaseSection ? [releaseSection] : []),
  ]);
  await sendEmailJS({ name: response.name, email: response.email, replyTo: response.email, subject, message, htmlMessage });
}
function handleOrder(req, res) {
  return readJsonBody(req, res, async (payload) => {
    if (honeypotTripped(payload)) { recordSuspicious(req, 'honeypot'); return sendJson(res, 400, SECURITY_GENERIC); }
    if (containsAttack(payload, 0)) { recordSuspicious(req, 'attack_pattern'); return sendJson(res, 400, SECURITY_GENERIC); }
    const result = validateOrder(payload);
    if (result.error) return sendJson(res, 400, { ok: false, error: result.error });
    const response = buildOrderResponse(result);
    await adminDb.recordPayment({ reference: response.reference, email: response.email, name: response.name, items: response.items.map((l) => l.name + ' x' + l.qty), totalCents: Math.round(response.total * 100), currency: response.currency || 'CAD', status: 'pending' });
    try { await createStripeCheckoutSession(response); }
    catch { if (response.payment && response.payment.stripe) { response.payment.stripe.enabled = false; response.payment.stripe.url = null; } }
    if (emailjsConfigured()) {
      try {
        await sendOrderEmail(response);
        response.emailed = true;
        response.nextSteps[0] = '1. Votre commande a été envoyée par courriel à ' + OWNER_EMAIL +
          ' (référence ' + response.reference + '). Le lien courriel reste disponible en secours si besoin.';
      } catch { response.emailed = false; }
    }
    return sendJson(res, 200, response);
  });
}

// --- Server-rendered pages (release / member / calculator / course) -------
const VIDEO_DIR = process.env.VIDEO_DIR || path.join(__dirname, 'videos-private');
function videoFileByName(name) {
  // Plain-file fallback only (videos.enc.part1..5 is the primary source).
  // Whitelist only — never user-controlled paths.
  if (!/^(module-[1-6]-(fr|en)|usa-module-[1-4]-en|(marketing|immobilier|investir|vente-en-ligne|tiktok|comptabilite|paie)-module-[1-8]-(fr|en))\.mp4$/.test(String(name || ''))) return null;
  const p = path.join(VIDEO_DIR, name);
  try { return fs.statSync(p).isFile() ? p : null; } catch { return null; }
}
function videoFile(n, lang) {
  if (!Number.isInteger(n) || n < 1 || n > 6 || (lang !== 'fr' && lang !== 'en')) return null;
  return videoFileByName('module-' + n + '-' + lang + '.mp4');
}
function videoAvailable(n, lang) {
  return !!videoEntry(n, lang) || !!videoFile(n, lang);
}
function videoUsaAvailable(n) {
  const name = 'usa-module-' + n + '-en.mp4';
  return !!videoEntryByName(name) || !!videoFileByName(name);
}
function simplePage(title, inner, status, opts) {
  const o = opts || {};
  return {
    status: status || 200,
    imgData: !!o.imgData,
    html: '<!doctype html><html lang="' + (o.lang === 'en' ? 'en' : 'fr') + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + escapeHtml(title) + ' — TEMPRO</title>' +
      '<style>body{font-family:Arial,sans-serif;background:#eef2f7;margin:0;padding:24px 12px;color:#1a2733}' +
      '.card{max-width:760px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;border:1px solid #d7e1ec}' +
      '.card.wide{max-width:880px}' +
      'h1{color:#0a2342;font-size:24px}h2{color:#0a2342;font-size:18px;margin-top:26px}' +
      '.warn{background:#fdf3d7;border:1px solid #c9a227;padding:14px;border-radius:8px;line-height:1.5}' +
      '.ok{background:#e6f6ec;border:1px solid #2e9e5b;padding:14px;border-radius:8px;line-height:1.5}' +
      'button,.btn{background:#0a2342;color:#e8c766;border:0;padding:14px 20px;font-size:16px;font-weight:bold;border-radius:10px;cursor:pointer;display:inline-block;text-decoration:none}' +
      'li{margin:8px 0;line-height:1.5}label{display:block;font-weight:bold;margin:14px 0 4px;color:#14365e}' +
      'input,select{width:100%;padding:11px;border:1px solid #b9c9da;border-radius:8px;font-size:16px;box-sizing:border-box}' +
      'table{width:100%;border-collapse:collapse;margin:12px 0}td{padding:8px 10px;border-bottom:1px solid #dde5ee}' +
      'td:last-child{text-align:right;font-weight:bold}.muted{color:#5b7186;font-size:13px;line-height:1.6}' +
      'video{width:100%;border-radius:10px;background:#000}.lang a{margin-right:10px;font-weight:bold}' +
      'a{color:#14365e}.btn-secondary{background:#fff;color:#0a2342;border:1px solid #b9c9da;padding:9px 14px;font-size:14px;font-weight:bold;border-radius:9px;display:inline-block;text-decoration:none}' +
      '.reader{font-size:18px;line-height:1.75}.reader h1{font-size:27px;line-height:1.3}.reader h2{font-size:21px}' +
      '.reader p{margin:14px 0}.reader li{margin:6px 0}.reader img{max-width:100%;height:auto;border-radius:10px}' +
      '.reader .box{background:#fdf3d7;border:1px solid #c9a227;padding:14px 16px;border-radius:8px;margin:18px 0}' +
      '.reader .chapter{border-top:2px solid #d7e1ec;margin-top:34px;padding-top:8px}' +
      '.reader .toc{background:#f4f7fb;border:1px solid #dde5ee;border-radius:10px;padding:6px 20px 14px}' +
      '.reader .cover{text-align:center}.reader .cover img{max-width:min(340px,100%)}' +
      '@media print{body{background:#fff;padding:0}.card{border:0;max-width:none}.noprint{display:none!important}}' +
      '</style><div class="card' + (o.wide ? ' wide' : '') + '">' + inner + '</div></html>',
  };
}
function sendSimplePage(res, page) {
  const headers = { ...securityHeaders(), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  headers['Content-Security-Policy'] =
    "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; " +
    (page.imgData ? "img-src data:; " : '') +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
  res.writeHead(page.status, headers);
  res.end(page.html);
}
function invalidLinkPage(res, what) {
  return sendSimplePage(res, simplePage('Lien invalide',
    '<h1>Lien invalide ou expiré</h1><p>Ce lien ' + escapeHtml(what) + ' n\'est plus valide. ' +
    'Écrivez à ' + OWNER_EMAIL + ' avec votre référence de commande.</p>', 403));
}

function cookieToken(req){const m=/(?:^|;\s*)tempro_member=([^;]+)/.exec(req.headers.cookie||'');try{return m?decodeURIComponent(m[1]):''}catch{return ''}}
function accessToken(req,url){return url.searchParams.get('token')||cookieToken(req)}
function handleLoginGet(req,res,url){
 const err=url.searchParams.get('err')?'<p class="warn">Courriel ou code membre invalide / expiré.</p>':'';
 return sendSimplePage(res,simplePage('Connexion membre','<h1>🔐 Connexion membre TEMPRO</h1><p>Entrez le courriel de votre commande et votre <strong>code membre</strong> reçu par courriel après le paiement (Release).</p>'+err+'<form method="POST" action="/connexion"><label>Courriel</label><input name="email" type="email" required autocomplete="email"><label>Code membre</label><input name="code" required autocomplete="off" placeholder="Collez votre code membre"><p><button type="submit">Sign in / Se connecter</button></p></form><p class="muted">Pas encore abonné? <a href="/#cat-abo">Voir les abonnements</a>. Code perdu? Écrivez à '+OWNER_EMAIL+'.</p>'));
}
function handleLoginPost(req,res){
 let size=0;const chunks=[];req.on('data',c=>{size+=c.length;if(size<=MAX_BODY_BYTES)chunks.push(c)});
 req.on('end',()=>{const f=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const email=String(f.get('email')||'').trim().toLowerCase();
  let code=String(f.get('code')||'').trim();
  const tm=/[?&]token=([^&\s]+)/.exec(code); if(tm)code=decodeURIComponent(tm[1]);
  const payload=verifyToken(code,'access');
  if(!payload||!payload.tier||payload.e.toLowerCase()!==email){res.writeHead(303,{...securityHeaders(),Location:'/connexion?err=1','Cache-Control':'no-store'});return res.end();}
  const maxAge=Math.max(0,Math.floor((payload.exp-Date.now())/1000));
  res.writeHead(303,{...securityHeaders(),Location:'/membre','Cache-Control':'no-store','Set-Cookie':'tempro_member='+encodeURIComponent(code)+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age='+maxAge});res.end();});
}
// --- Release flow -----------------------------------------------------------
// Released refs remembered in memory only (double-click protection; reset on
// redeploy — re-release simply re-emails the same client).
const releasedRefs = new Set();
function handleReleaseGet(req, res, url) {
  const payload = verifyToken(url.searchParams.get('token') || '', 'release');
  if (!payload) return invalidLinkPage(res, 'de libération (30 jours)');
  const items = payload.i.map((id) => '<li>' + escapeHtml(PRODUCTS[id].name) + '</li>').join('');
  const already = releasedRefs.has(payload.r);
  return sendSimplePage(res, simplePage('Release docs',
    '<h1>Release docs — ' + escapeHtml(payload.r) + '</h1>' +
    '<p><strong>Client :</strong> ' + escapeHtml(payload.n || '') + ' (' + escapeHtml(payload.e) + ')<br>' +
    '<strong>Total commandé :</strong> ' + formatMoneyCents(payload.tot || 0, payload.cur || 'CAD') + ' ' + escapeHtml(payload.cur || 'CAD') + (' taxes incluses' + ((payload.cur || 'CAD') === 'USD' ? ' (équivalent CAD par Interac)' : '')) + '</p><ul>' + items + '</ul>' +
    (already
      ? '<p class="ok">✅ Déjà libéré : le client a reçu ses liens par courriel.</p>'
      : '<p class="warn">⚠️ Cliquez seulement si vous avez <strong>reçu le virement Interac</strong> de ' + formatMoneyCents(payload.tot || 0, payload.cur || 'CAD') + ' ' + escapeHtml(payload.cur || 'CAD') +
        ' avec la référence ' + escapeHtml(payload.r) + '. Le client recevra immédiatement ses liens par courriel.</p>' +
        '<form method="POST" action="/release/confirm"><input type="hidden" name="token" value="' +
        escapeHtml(url.searchParams.get('token')) + '"><button type="submit">✅ Paiement reçu — Release docs</button></form>')));
}
function buildClientLinks(payload) {
  // Returns [{label, url, note}] for everything this purchase entitles.
  const ent = entitlementsFor(payload.i);
  const base = { r: payload.r, e: payload.e, n: payload.n };
  const links = [];
  if (ent.downloads.length) {
    const tok = signToken({ t: 'download', ...base, i: ent.downloads, exp: Date.now() + 14 * DAY });
    for (const id of ent.downloads) {
      const langs = ebookLangs(id);
      if (langs.length) {
        // Primary: read online, no download needed. Same download token,
        // so the reader link lives exactly as long as the file links.
        const usa = EBOOK_USA_IDS.includes(id);
        links.push({
          label: '📖 Lire en ligne' + (usa ? ' / Read online' : '') + ' : ' + PRODUCTS[id].name,
          url: PUBLIC_BASE_URL + '/lire?token=' + encodeURIComponent(tok) +
            '&item=' + encodeURIComponent(id) + '&lang=' + langs[0],
          note: usa
            ? 'Read online, no download needed (English). Link valid 14 days, same as the optional EPUB/PDF downloads below. / Lecture en ligne en anglais, sans télécharger.'
            : 'Lecture en ligne sans télécharger, en français ou en anglais (bascule FR/EN dans le lecteur). Lien valide 14 jours, comme les téléchargements optionnels EPUB/PDF ci-dessous.',
          primary: true,
        });
      }
      for (const file of filesForItem(id)) {
        links.push({
          label: '⬇ Télécharger : ' + PRODUCTS[id].name + (file.label ? ' — ' + file.label : ''),
          url: PUBLIC_BASE_URL + '/download?token=' + encodeURIComponent(tok) +
            '&item=' + encodeURIComponent(id) +
            (file.id !== 'file' ? '&file=' + encodeURIComponent(file.id) : ''),
          note: langs.length
            ? 'Téléchargement optionnel — lien valide 14 jours, gardez le fichier.'
            : 'Lien valide 14 jours — téléchargez et gardez le fichier.',
          secondary: langs.length > 0,
        });
      }
    }
  }
  if (ent.calcDays) {
    const tok = signToken({ t: 'access', ...base, s: ['calc'], exp: Date.now() + ent.calcDays * DAY });
    links.push({
      label: '🧮 Ouvrir le Calculateur remboursement PRO',
      url: PUBLIC_BASE_URL + '/calculateur?token=' + encodeURIComponent(tok),
      note: 'Accès valide ' + ent.calcDays + ' jours. Estimation seulement, pas une déclaration certifiée ARC.',
    });
  }
  if (ent.calcUsaDays) {
    const tok = signToken({ t: 'access', ...base, s: ['calc-usa'], exp: Date.now() + ent.calcUsaDays * DAY });
    links.push({
      label: '🧮 Open the USA Refund Calculator PRO',
      url: PUBLIC_BASE_URL + '/calculateur-usa?token=' + encodeURIComponent(tok),
      note: 'Access valid ' + ent.calcUsaDays + ' days. Estimate only (USD), not tax filing, not IRS-certified. Verify at irs.gov.',
    });
  }
  if (ent.coursDays) {
    const tok = signToken({ t: 'access', ...base, s: ['cours'], exp: Date.now() + ent.coursDays * DAY });
    links.push({
      label: '🎓 Ouvrir la Formation impôts complète (vidéos narrées FR/EN + modules écrits)',
      url: PUBLIC_BASE_URL + '/cours?token=' + encodeURIComponent(tok),
      note: 'Accès valide ' + ent.coursDays + ' jours : 6 leçons vidéo narrées (diapositives commentées, FR et EN) + modules écrits détaillés.',
    });
  }
  if (ent.calcReerDays) {
    const tok = signToken({ t: 'access', ...base, s: ['calc-reer'], exp: Date.now() + ent.calcReerDays * DAY });
    links.push({
      label: '📈 Ouvrir le Calculateur REER / CELI PRO',
      url: PUBLIC_BASE_URL + '/calculateur-reer-celi?token=' + encodeURIComponent(tok),
      note: 'Accès valide ' + ent.calcReerDays + ' jours. Projection seulement, pas un avis financier personnalisé.',
    });
  }
  if (ent.calcHypoDays) {
    const tok = signToken({ t: 'access', ...base, s: ['calc-hypo'], exp: Date.now() + ent.calcHypoDays * DAY });
    links.push({
      label: '🏠 Ouvrir le Calculateur hypothécaire PRO',
      url: PUBLIC_BASE_URL + '/calculateur-hypotheque?token=' + encodeURIComponent(tok),
      note: 'Accès valide ' + ent.calcHypoDays + ' jours. Estimation seulement, pas une approbation de prêt.',
    });
  }
  if (ent.coursUsaDays) {
    const tok = signToken({ t: 'access', ...base, s: ['cours-usa'], exp: Date.now() + ent.coursUsaDays * DAY });
    links.push({
      label: '🎓 Open the USA Tax Training (4 narrated video modules EN + written modules)',
      url: PUBLIC_BASE_URL + '/cours-usa?token=' + encodeURIComponent(tok),
      note: 'Access valid ' + ent.coursUsaDays + ' days: 4 narrated video lessons (commented slides, English) + detailed written modules.',
    });
  }
  if (ent.coursProScopes && ent.coursProScopes.length) {
    const scope = [...ent.coursProScopes]; // vidéos seulement — aucun eBook
    const tok = signToken({ t: 'access', ...base, s: scope, exp: Date.now() + 365 * DAY });
    for (const id of ent.coursProScopes) {
      links.push({
        label: '🎓 Ouvrir le cours : ' + COURS_PRO[id].titleFr + ' (' + COURS_PRO[id].modules.length + ' vidéos FR/EN)',
        url: PUBLIC_BASE_URL + '/cours-' + COURS_PRO[id].slug + '?token=' + encodeURIComponent(tok),
        note: 'Accès valide 365 jours : modules vidéo narrés de plus de 30 minutes chacun (diapositives commentées, FR et EN, sous-titres; tous les cours, formation incluse). Cours vidéo seulement — les eBooks PRO sont des produits séparés. Information générale seulement, aucune garantie.',
      });
    }
  }
  if (ent.tier) {
    const tok = signToken({ t: 'access', ...base, s: tierScope(ent.tier), tier: ent.tier, exp: Date.now() + 30 * DAY });
    links.push({
      label: '⭐ Sign in — Ouvrir mon dashboard membre (abonnement ' + ent.tier + ')',
      url: PUBLIC_BASE_URL + '/membre?token=' + encodeURIComponent(tok),
      note: 'Accès membre valide 30 jours. Connexion : '+PUBLIC_BASE_URL+'/connexion avec votre courriel + code membre : '+tok+' — gardez ce code secret. Renouvellement manuel Interac chaque mois.',
    });
  }
  return links;
}
function handleReleaseConfirm(req, res) {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size <= MAX_BODY_BYTES) chunks.push(c); });
  req.on('end', async () => {
    const token = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('token') || '';
    const payload = verifyToken(token, 'release');
    if (!payload) return invalidLinkPage(res, 'de libération (30 jours)');
    if (releasedRefs.has(payload.r)) {
      return sendSimplePage(res, simplePage('Déjà libéré', '<h1>✅ Déjà libéré</h1><p>Le client a déjà reçu ses liens.</p>'));
    }
    if (!emailjsConfigured() || !releaseConfigured()) {
      return sendSimplePage(res, simplePage('Non configuré',
        '<h1>Envoi non configuré</h1><p>Le courriel automatique n\'est pas configuré sur le serveur. Contactez le client manuellement à ' + escapeHtml(payload.e) + '.</p>', 503));
    }
    const links = buildClientLinks(payload);
    const subject = 'Vos accès TEMPRO — ' + payload.r;
    const message = [
      'Bonjour ' + (payload.n || '') + ',', '',
      'Merci pour votre commande ' + payload.r + '. Voici vos accès (gardez ce courriel) :', '',
      ...links.flatMap((l) => ['- ' + l.label, '  ' + l.url, '  ' + l.note, '']),
      'Information générale seulement, pas un avis fiscal personnalisé. Aucune garantie de remboursement ni d\'absence d\'audit.',
      'Une question? Répondez à ce courriel ou écrivez à ' + OWNER_EMAIL + '.',
    ].join('\n');
    const raw = '<div style="padding:16px 14px;">' + links.map((l) =>
      '<p style="margin:0 0 6px;"><a href="' + escapeHtml(l.url) + '" style="display:inline-block;text-decoration:none;font-weight:bold;border-radius:9px;' +
      (l.primary
        ? 'background:#c9a227;color:#0a2342;padding:16px 20px;font-size:17px;'
        : l.secondary
          ? 'background:#ffffff;color:#0a2342;border:1px solid #b9c9da;padding:9px 13px;font-size:14px;'
          : 'background:#0a2342;color:#e8c766;padding:13px 18px;') +
      '">' + escapeHtml(l.label) + '</a></p>' +
      '<p style="color:#5b7186;font-size:13px;margin:0 0 16px;line-height:1.6;">' + escapeHtml(l.note) + '</p>').join('') +
      '<p style="color:#5b7186;font-size:13px;line-height:1.6;">Information générale seulement, pas un avis fiscal personnalisé. ' +
      'Aucune garantie de remboursement ni d\'absence d\'audit.</p></div>';
    try {
      await sendEmailJS({
        name: 'TEMPRO', email: OWNER_EMAIL, replyTo: OWNER_EMAIL, toEmail: payload.e,
        subject, message,
        htmlMessage: buildHtmlEmail(subject, [{ title: '🚀 Vos accès', rows: [['Commande', payload.r]], raw }]),
      });
    } catch {
      return sendSimplePage(res, simplePage('Échec d\'envoi',
        '<h1>Échec d\'envoi</h1><p>Le courriel n\'a pas pu être envoyé. Réessayez, ou contactez le client manuellement à ' + escapeHtml(payload.e) + '.</p>', 502));
    }
    releasedRefs.add(payload.r);
    await adminDb.recordPayment({ reference: payload.r, email: payload.e, name: payload.n, items: (payload.i || []).join(', '), totalCents: payload.tot || 0, currency: payload.cur || 'CAD', status: 'released' });
    return sendSimplePage(res, simplePage('Docs libérés',
      '<h1>✅ Docs libérés</h1><p class="ok">Les liens ont été envoyés à <strong>' + escapeHtml(payload.e) +
      '</strong> pour la commande ' + escapeHtml(payload.r) + '. Rien d\'autre à faire.</p>'));
  });
}
function handleDownload(req, res, url) {
  const item = url.searchParams.get('item') || url.searchParams.get('p') || '';
  const fileId = url.searchParams.get('file') || '';
  const token = accessToken(req, url);
  const dl = verifyToken(token, 'download');
  const acc = dl ? null : verifyToken(token, 'access');
  const allowed = (dl && dl.i.includes(item)) || (acc && acc.s.includes(item));
  if (!allowed || !ITEM_FILES[item]) return invalidLinkPage(res, 'de téléchargement');
  let file;
  try { file = contentFileFor(item, fileId || undefined); } catch { file = null; }
  if (!file) {
    return sendSimplePage(res, simplePage('Indisponible',
      '<h1>Fichier indisponible</h1><p>Écrivez à ' + OWNER_EMAIL + ' avec votre référence de commande.</p>', 503));
  }
  const isXlsx = file.name.toLowerCase().endsWith('.xlsx');
  const isPdf = file.name.toLowerCase().endsWith('.pdf');
  const isEpub = file.name.toLowerCase().endsWith('.epub');
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': isXlsx
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : isPdf ? 'application/pdf' : isEpub ? 'application/epub+zip' : 'text/html; charset=utf-8',
    'Content-Length': file.buf.length,
    'Content-Disposition': 'attachment; filename="' + file.name.replace(/"/g, '') + '"',
    'Cache-Control': 'no-store',
  });
  return res.end(req.method === 'HEAD' ? undefined : file.buf);
}
function handleMember(req, res, url) {
  const token = accessToken(req, url);
  const payload = verifyToken(token, 'access');
  if (!payload || !payload.tier) { res.writeHead(303, {...securityHeaders(), Location: '/connexion', 'Cache-Control': 'no-store'}); return res.end(); }
  const t = encodeURIComponent(token);
  const rows = [];
  if (payload.s.includes('calc')) rows.push('<li><a class="btn" href="/calculateur?token=' + t + '">🧮 Calculateur remboursement PRO</a></li>');
  if (payload.s.includes('calc-usa')) rows.push('<li><a class="btn" href="/calculateur-usa?token=' + t + '">🧮 USA Refund Calculator PRO (USD)</a></li>');
  if (payload.s.includes('calc-reer')) rows.push('<li><a class="btn" href="/calculateur-reer-celi?token=' + t + '">📈 Calculateur REER / CELI PRO</a></li>');
  if (payload.s.includes('calc-hypo')) rows.push('<li><a class="btn" href="/calculateur-hypotheque?token=' + t + '">🏠 Calculateur hypothécaire PRO</a></li>');
  // eBooks first: 📖 Lire en ligne is the primary action, downloads secondary.
  for (const id of EBOOK_IDS) {
    if (!payload.s.includes(id)) continue;
    const langs = ebookLangs(id);
    rows.push('<li><a class="btn" href="/lire?token=' + t + '&item=' + id + '&lang=' + langs[0] + '">📖 Lire en ligne' +
      (EBOOK_USA_IDS.includes(id) ? ' / Read online' : '') + ' : ' + escapeHtml(PRODUCTS[id].name) + '</a></li>');
    for (const file of filesForItem(id)) {
      rows.push('<li><a class="btn-secondary" href="/download?token=' + t + '&item=' + id +
        '&file=' + file.id + '">⬇ ' +
        escapeHtml(PRODUCTS[id].name + (file.label ? ' — ' + file.label : '')) + '</a></li>');
    }
  }
  for (const id of [...EXCEL_IDS, ...LETTRES_IDS, ...USA_GUIDE_IDS, ...EXCEL_USA_IDS, ...LETTRES_USA_IDS]) {
    if (!payload.s.includes(id)) continue;
    for (const file of filesForItem(id)) {
      rows.push('<li><a href="/download?token=' + t + '&item=' + id +
        (file.id !== 'file' ? '&file=' + file.id : '') + '">⬇ ' +
        escapeHtml(PRODUCTS[id].name + (file.label ? ' — ' + file.label : '')) + '</a></li>');
    }
  }
  for (const id of COURS_PRO_IDS) {
    if (payload.s.includes(id)) rows.push('<li><a class="btn" href="/cours-' + COURS_PRO[id].slug + '?token=' + t + '">🎓 Cours — ' + escapeHtml(COURS_PRO[id].titleFr) + ' (' + COURS_PRO[id].modules.length + ' vidéos FR/EN)</a></li>');
  }
  if (payload.s.includes('cours')) rows.push('<li><a class="btn" href="/cours?token=' + t + '">🎓 Formation impôts complète</a></li>');
  if (payload.s.includes('cours-usa')) rows.push('<li><a class="btn" href="/cours-usa?token=' + t + '">🎓 USA Tax Training (4 video modules EN)</a></li>');
  const exp = new Date(payload.exp).toLocaleDateString('fr-CA', { timeZone: 'America/Toronto', dateStyle: 'long' });
  const daysLeft = Math.max(0, Math.ceil((payload.exp - Date.now()) / DAY));
  const planName = { essentiel: 'Essentiel — calculateur + lettres', pro: 'PRO — calculateurs + lettres + Excel', premium: 'Premium — tout + formation + 7 cours PRO + 8 eBooks PRO', 'usa-essentiel': 'USA Essential — USA calculator + 6 guides + USA letters', 'usa-pro': 'USA PRO — USA calculator + guides + letters + USA Excel', 'usa-premium': 'USA Premium — everything USA + USA training + 4 USA eBooks' }[payload.tier];
  return sendSimplePage(res, simplePage('Dashboard membre',
    '<h1>⭐ Dashboard membre TEMPRO</h1>' +
    '<p>Bonjour ' + escapeHtml(payload.n || '') + ' (' + escapeHtml(payload.e) + ')<br>Commande ' + escapeHtml(payload.r) + '</p>' +
    '<p class="ok"><strong>Plan choisi : ' + escapeHtml(planName) + '</strong><br>⏳ Il reste <strong>' + daysLeft + ' jour(s)</strong> — accès valide jusqu\'au <strong>' + escapeHtml(exp) + '</strong> (30 jours).</p>' +
    '<h2>✅ Vos services inclus</h2><ul>' + rows.join('') + '</ul>' +
    '<p class="warn">Renouvellement <strong>manuel</strong> : envoyez un nouveau virement Interac à ' + INTERAC_EMAIL +
    ' chaque mois pour prolonger. Aucun renouvellement automatique, aucun prélèvement sur une carte.</p>' +
    '<p><a href="/deconnexion">Se déconnecter</a> · <a href="/">Retour au site</a></p>' +
    '<p class="muted">Information générale seulement. Le calculateur donne une estimation, pas une déclaration certifiée ARC. Aucune garantie de remboursement ni d\'absence d\'audit.</p>'));
}

// --- eBook reader: /lire?token=&item=<ebook-id>&lang=fr|en ----------------
// Read online, no download needed (like the course player). Auth is the
// existing model only: the ebook id must be in the download token items
// (payload.i, 14 d, bundle inclusions expanded by entitlementsFor) or in
// the access/member-cookie token scopes (payload.s, Premium/USA Premium
// tierScope) — Essentiel/PRO scopes never contain ebooks, so they are
// denied, as are unpaid (release token), tampered, expired and
// other-item tokens. The EPUB is decrypted from content.enc in memory,
// unzipped with a minimal ZIP reader (stored + deflate via
// zlib.inflateRawSync, central directory, size/entry caps) and its XHTML
// chapters are sanitized to an allowlist of clean readable HTML.
function ebookAccess(token, itemId) {
  if (!ebookLangs(itemId).length) return null;
  const dl = verifyToken(token || '', 'download');
  if (dl) return dl.i.includes(itemId) ? dl : null;
  const acc = verifyToken(token || '', 'access');
  return acc && acc.s.includes(itemId) ? acc : null;
}
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function xmlAttrs(tagInner) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tagInner || ''))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? '');
  return attrs;
}
function normalizeZipPath(p) {
  let s = String(p || '');
  try { s = decodeURIComponent(s); } catch { /* keep raw */ }
  const parts = [];
  for (const part of s.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join('/');
}
function zipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.length > 32 * 1024 * 1024) {
    throw new Error('epub invalide');
  }
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('epub invalide');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count > 256 || cdOff + cdSize > buf.length) throw new Error('epub invalide');
  const entries = new Map();
  let off = cdOff, totalUncomp = 0;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('epub invalide');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    if (uncompSize > 8 * 1024 * 1024) throw new Error('epub trop gros');
    totalUncomp += uncompSize;
    if (totalUncomp > 32 * 1024 * 1024) throw new Error('epub trop gros');
    const name = normalizeZipPath(buf.subarray(off + 46, off + 46 + nameLen).toString('utf8'));
    if (name) entries.set(name, { name, method, compSize, uncompSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function zipExtract(buf, entry) {
  const off = entry.localOff;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) throw new Error('epub invalide');
  const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
  const data = buf.subarray(start, start + entry.compSize);
  if (data.length !== entry.compSize) throw new Error('epub invalide');
  let out;
  if (entry.method === 0) out = Buffer.from(data);
  else if (entry.method === 8) {
    out = zlib.inflateRawSync(data, { maxOutputLength: entry.uncompSize + 1 });
  } else throw new Error('epub: compression non supportée');
  if (entry.uncompSize && out.length !== entry.uncompSize) throw new Error('epub invalide');
  return out;
}
function zipResolve(entries, baseDir, href) {
  const clean = String(href || '').split('#')[0].split('?')[0];
  if (!clean) return null;
  for (const cand of [normalizeZipPath((baseDir ? baseDir + '/' : '') + clean),
                      normalizeZipPath(clean)]) {
    if (entries.has(cand)) return entries.get(cand);
  }
  // Tolerant fallback (our OPF hrefs carry the OEBPS/ prefix already):
  // unique basename match inside the archive.
  const base = normalizeZipPath(clean).split('/').pop();
  const hits = [...entries.values()].filter((e) => e.name.split('/').pop() === base);
  return hits.length === 1 ? hits[0] : null;
}
const EPUB_IMG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp' };
function epubImageDataUri(buf, entries, baseDir, href) {
  const entry = zipResolve(entries, baseDir, href);
  if (!entry || entry.uncompSize > 512 * 1024) return null;
  const mime = EPUB_IMG_MIME[path.extname(entry.name).toLowerCase()];
  if (!mime) return null;
  try { return 'data:' + mime + ';base64,' + zipExtract(buf, entry).toString('base64'); }
  catch { return null; }
}
const READER_ALLOWED_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
  'strong', 'b', 'em', 'i', 'u', 's', 'blockquote', 'div', 'span', 'section', 'article',
  'header', 'footer', 'br', 'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'pre', 'code', 'sup', 'sub', 'small', 'a', 'figure', 'figcaption', 'dl', 'dt', 'dd']);
function sanitizeEpubXhtml(xhtml, ctx) {
  let html = String(xhtml || '');
  const body = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html);
  if (body) html = body[1];
  html = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<(script|style|iframe|object|form|svg|math|video|audio|canvas|template|noscript|head|title|nav|select|textarea|button)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  return html.replace(/<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g,
    (whole, slash, rawTag, rawAttrs) => {
      const tag = rawTag.toLowerCase();
      if (tag === 'img') {
        if (slash) return '';
        const attrs = xmlAttrs(rawAttrs);
        const uri = ctx ? epubImageDataUri(ctx.buf, ctx.entries, ctx.baseDir, attrs.src) : null;
        if (uri) return '<img src="' + uri + '" alt="' + escapeHtml(attrs.alt || '') + '">';
        return attrs.alt ? '<span>' + escapeHtml(attrs.alt) + '</span>' : '';
      }
      if (!READER_ALLOWED_TAGS.has(tag)) return ''; // drop tag, keep its text
      if (slash) return (tag === 'br' || tag === 'hr') ? '' : '</' + tag + '>';
      if (tag === 'br' || tag === 'hr') return '<' + tag + '>';
      const attrs = xmlAttrs(rawAttrs);
      if (tag === 'a') {
        const href = String(attrs.href || '').trim();
        const file = href.split('#')[0];
        const anchor = ctx && file ? ctx.chapterAnchors.get(normalizeZipPath(file).split('/').pop()) : null;
        if (anchor) return '<a href="#' + anchor + '">';
        if (/^https?:\/\//i.test(href)) {
          return '<a href="' + escapeHtml(href) + '" rel="noopener noreferrer">';
        }
        if (/^mailto:/i.test(href)) return '<a href="' + escapeHtml(href) + '">';
        return '<a>';
      }
      if ((tag === 'td' || tag === 'th')) {
        const span = ['colspan', 'rowspan']
          .filter((k) => /^[1-9]\d?$/.test(attrs[k] || ''))
          .map((k) => ' ' + k + '="' + attrs[k] + '"').join('');
        return '<' + tag + span + '>';
      }
      if ((tag === 'div' || tag === 'span' || tag === 'section') &&
          /^(box|note|checklist)$/.test(String(attrs.class || '').trim())) {
        return '<' + tag + ' class="box">';
      }
      return '<' + tag + '>';
    });
}
function epubChapterTitle(xhtml, fallback) {
  const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(xhtml) ||
            /<h1[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(xhtml);
  const text = m ? decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
  return text || fallback;
}
/** Parse an EPUB buffer -> {title, language, cover (data URI|null),
 *  chapters: [{title, html}]} in spine order (cover/nav pages excluded). */
function parseEpub(buf) {
  const entries = zipEntries(buf);
  let opfEntry = null;
  const container = entries.get('META-INF/container.xml');
  if (container) {
    const rootfile = /full-path\s*=\s*"([^"]+)"/.exec(zipExtract(buf, container).toString('utf8'));
    if (rootfile) opfEntry = zipResolve(entries, '', rootfile[1]);
  }
  if (!opfEntry) opfEntry = [...entries.values()].find((e) => e.name.toLowerCase().endsWith('.opf')) || null;
  if (!opfEntry) throw new Error('epub sans OPF');
  const opf = zipExtract(buf, opfEntry).toString('utf8');
  const opfDir = opfEntry.name.includes('/') ? opfEntry.name.slice(0, opfEntry.name.lastIndexOf('/')) : '';
  const titleM = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf);
  const langM = /<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opf);
  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b([^>]*?)\/?>/g)) {
    const a = xmlAttrs(m[1]);
    if (a.id && a.href) manifest.set(a.id, a);
  }
  let cover = null;
  for (const item of manifest.values()) {
    if (String(item.properties || '').includes('cover-image') || item.id === 'cover_img') {
      cover = epubImageDataUri(buf, entries, opfDir, item.href);
      if (cover) break;
    }
  }
  const spineIds = [...opf.matchAll(/<itemref\b([^>]*?)\/?>/g)]
    .map((m) => xmlAttrs(m[1]).idref).filter(Boolean);
  let chapterEntries = spineIds
    .map((id) => manifest.get(id)).filter(Boolean)
    .filter((item) => !String(item.properties || '').includes('nav'))
    .filter((item) => /x?html/i.test(item['media-type'] || '') || /\.x?html?$/i.test(item.href))
    .map((item) => zipResolve(entries, opfDir, item.href)).filter(Boolean)
    .filter((e) => !/(^|\/)(nav|cover)\.x?html?$/i.test(e.name));
  if (!chapterEntries.length) {
    chapterEntries = [...entries.values()]
      .filter((e) => /\.x?html?$/i.test(e.name) && !/(^|\/)(nav|cover)\.x?html?$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const chapterAnchors = new Map(chapterEntries.map((e, i) =>
    [e.name.split('/').pop(), 'chapitre-' + (i + 1)]));
  const chapters = chapterEntries.map((entry, i) => {
    const xhtml = zipExtract(buf, entry).toString('utf8');
    const baseDir = entry.name.includes('/') ? entry.name.slice(0, entry.name.lastIndexOf('/')) : '';
    return {
      title: epubChapterTitle(xhtml, 'Chapitre ' + (i + 1)),
      html: sanitizeEpubXhtml(xhtml, { buf, entries, baseDir, chapterAnchors }),
    };
  }).filter((c) => c.html.replace(/<[^>]+>/g, '').trim().length > 0);
  if (!chapters.length) throw new Error('epub sans chapitres');
  return {
    title: titleM ? decodeEntities(titleM[1].replace(/<[^>]+>/g, ' ')).trim() : '',
    language: langM ? decodeEntities(langM[1]).trim().toLowerCase() : '',
    cover, chapters,
  };
}
const ebookReaderCache = new Map(); // item:lang -> parsed book (archive is static per process)
function handleLire(req, res, url) {
  const item = url.searchParams.get('item') || url.searchParams.get('p') || '';
  const token = accessToken(req, url);
  const payload = ebookAccess(token, item);
  if (!payload) return invalidLinkPage(res, 'de lecture en ligne');
  const langs = ebookLangs(item);
  const requested = String(url.searchParams.get('lang') || '').toLowerCase();
  const lang = langs.includes(requested) ? requested : langs[0]; // USA: EN only
  const en = lang === 'en';
  const cacheKey = item + ':' + lang;
  let book = ebookReaderCache.get(cacheKey);
  if (!book) {
    let file = null;
    try { file = contentFileFor(item, lang + '-epub'); } catch { file = null; }
    if (!file) {
      return sendSimplePage(res, simplePage('Indisponible',
        '<h1>' + (en ? 'eBook unavailable' : 'eBook indisponible') + '</h1><p>' +
        (en ? 'Write to ' : 'Écrivez à ') + OWNER_EMAIL +
        (en ? ' with your order reference.' : ' avec votre référence de commande.') + '</p>', 503));
    }
    try { book = parseEpub(file.buf); } catch { book = null; }
    if (!book) {
      return sendSimplePage(res, simplePage('Indisponible',
        '<h1>' + (en ? 'eBook unavailable' : 'eBook indisponible') + '</h1><p>' +
        (en ? 'Write to ' : 'Écrivez à ') + OWNER_EMAIL +
        (en ? ' with your order reference.' : ' avec votre référence de commande.') + '</p>', 503));
    }
    if (ebookReaderCache.size >= 12) ebookReaderCache.clear();
    ebookReaderCache.set(cacheKey, book);
  }
  const t = encodeURIComponent(token);
  const title = book.title || (en ? PRODUCTS[item].nameEn : PRODUCTS[item].name);
  const toggle = langs.length > 1
    ? '<p class="lang noprint">' + (en ? 'Language' : 'Langue') + ' : ' +
      '<a href="/lire?token=' + t + '&item=' + item + '&lang=fr">🇫🇷 Français</a>' +
      '<a href="/lire?token=' + t + '&item=' + item + '&lang=en">🇬🇧 English</a></p>'
    : '';
  const toc = '<div class="toc noprint"><h2>' + (en ? 'Contents' : 'Table des matières') + '</h2><ol>' +
    book.chapters.map((c, i) =>
      '<li><a href="#chapitre-' + (i + 1) + '">' + escapeHtml(c.title) + '</a></li>').join('') +
    '</ol></div>';
  const downloads = '<h2 class="noprint">' + (en ? 'Optional downloads' : 'Téléchargements optionnels') + '</h2>' +
    '<p class="noprint">' + filesForItem(item).map((f) =>
      '<a class="btn-secondary" href="/download?token=' + t + '&item=' + item + '&file=' + f.id +
      '">⬇ ' + escapeHtml(f.label) + '</a>').join(' ') + '</p>';
  const back = payload.tier
    ? '<p class="noprint"><a href="/membre?token=' + t + '">⭐ ' +
      (en ? 'Back to my member dashboard' : 'Retour à mon dashboard membre') + '</a></p>'
    : '<p class="noprint"><a href="/">' + (en ? 'Back to TEMPRO' : 'Retour à TEMPRO') + '</a></p>';
  return sendSimplePage(res, simplePage(title,
    '<div class="reader"><h1>📖 ' + escapeHtml(title) + '</h1>' +
    '<p class="muted">' + (en
      ? 'Online reading — no download needed. Order ' + escapeHtml(payload.r) + '.'
      : 'Lecture en ligne — aucun téléchargement nécessaire. Commande ' + escapeHtml(payload.r) + '.') + '</p>' +
    toggle +
    (book.cover ? '<p class="cover"><img src="' + book.cover + '" alt="' + escapeHtml(title) + '"></p>' : '') +
    toc +
    book.chapters.map((c, i) =>
      '<section class="chapter" id="chapitre-' + (i + 1) + '">' + c.html + '</section>').join('') +
    downloads + back +
    '<p class="muted">' + (en
      ? 'General information only, not personalized advice. No guarantee of income, returns, a refund or no audit.'
      : 'Information générale seulement, pas un avis personnalisé. Aucune garantie de revenu, de rendement, de remboursement ni d\'absence de vérification.') +
    '</p></div>', 200, { lang, wide: true, imgData: true }));
}

// --- Calculator (estimate only, NOT CRA-certified, NOT tax filing) ---------
// Approximate 2025 parameters. Federal first-bracket rate 14.5% is the 2025
// blended rate (15% Jan–Jun, 14% Jul–Dec). Quebec abatement 16.5% of basic
// federal tax. "Autre province" uses Ontario-like brackets as a rough proxy
// and is labelled as such. Child benefits (ACE/allocation famille) are NOT
// included: they depend on family income, which this form does not collect.
const FED = {
  brackets: [[57375, 0.145], [114750, 0.205], [177882, 0.26], [253414, 0.29], [Infinity, 0.33]],
  basic: 16129, creditRate: 0.145,
};
const QC = {
  brackets: [[53255, 0.14], [106495, 0.19], [129590, 0.24], [Infinity, 0.2575]],
  basic: 18571, creditRate: 0.14,
};
const OTHER_PROV = { // Ontario-like approximation, labelled in the report
  brackets: [[52886, 0.0505], [105775, 0.0915], [150000, 0.1116], [220000, 0.1216], [Infinity, 0.1316]],
  basic: 12747, creditRate: 0.0505,
};
function bracketTax(income, brackets) {
  let tax = 0, prev = 0;
  for (const [cap, rate] of brackets) {
    if (income > prev) tax += (Math.min(income, cap) - prev) * rate;
    prev = cap;
    if (income <= cap) break;
  }
  return tax;
}
function marginalRate(income, brackets) {
  for (const [cap, rate] of brackets) if (income <= cap) return rate;
  return brackets[brackets.length - 1][1];
}
function num(v, max) {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, max || 10000000);
}
function estimateTax(input) {
  const emploi = num(input.revenuEmploi), autonome = num(input.revenuAutonome);
  const locatif = num(input.revenuLocatif), autres = num(input.autresRevenus);
  const reer = num(input.reer), dons = num(input.dons), medical = num(input.fraisMedicaux);
  const retenues = num(input.retenues);
  const enfants = Math.min(20, Math.floor(num(input.enfants, 20)));
  const qc = input.province !== 'autre';
  const gross = emploi + autonome + locatif + autres;

  // QPP/CPP + EI (+QPIP in QC), approximate 2025. Self-employed pay both
  // pension portions; roughly half is deductible.
  const pensionable = Math.max(0, Math.min(emploi + autonome, 71300) - 3500);
  const pensionRate = qc ? 0.064 : 0.0595;
  const pensionEmployee = Math.min(emploi, 71300) > 3500
    ? Math.max(0, Math.min(emploi, 71300) - 3500) * pensionRate : 0;
  const pensionSelf = autonome > 0 ? pensionable * pensionRate * 2 -
    (emploi > 0 ? pensionEmployee : 0) : 0;
  const pension = Math.max(0, pensionEmployee + Math.max(0, pensionSelf));
  const ei = Math.min(emploi, 65700) * (qc ? 0.0131 : 0.0164);
  const qpip = qc ? Math.min(emploi + autonome, 98000) * 0.00494 : 0;
  const cotisations = pension + ei + qpip;
  const deductiblePension = Math.max(0, pensionSelf) / 2;

  const netIncome = Math.max(0, gross - reer - deductiblePension);
  const taxable = netIncome;

  // Federal
  let fedTax = bracketTax(taxable, FED.brackets);
  const fedCredits = FED.basic * FED.creditRate +
    pensionEmployee * FED.creditRate + ei * FED.creditRate + (qc ? qpip * FED.creditRate : 0) +
    (Math.min(dons, 200) * 0.15 + Math.max(0, dons - 200) * 0.29) +
    Math.max(0, medical - Math.min(0.03 * netIncome, 2759)) * 0.15;
  fedTax = Math.max(0, fedTax - fedCredits);
  const abatement = qc ? fedTax * 0.165 : 0;
  fedTax -= abatement;

  // Provincial
  const prov = qc ? QC : OTHER_PROV;
  let provTax = bracketTax(taxable, prov.brackets);
  const provCredits = prov.basic * prov.creditRate +
    (qc
      ? pension * 0.14 + ei * 0.14 + qpip * 0.14 +
        (Math.min(dons, 200) * 0.20 + Math.max(0, dons - 200) * 0.24) +
        Math.max(0, medical - 0.03 * netIncome) * 0.20
      : pensionEmployee * prov.creditRate + ei * prov.creditRate +
        (Math.min(dons, 200) * 0.0505 + Math.max(0, dons - 200) * 0.1116) +
        Math.max(0, medical - Math.min(0.03 * netIncome, 2759)) * 0.0505);
  provTax = Math.max(0, provTax - provCredits);

  const totalTax = fedTax + provTax;
  const balance = retenues - totalTax; // >0 refund estimate, <0 amount owing
  return {
    province: qc ? 'QC' : 'autre', enfants,
    revenus: { emploi, autonome, locatif, autres, total: gross },
    deductions: { reer, pensionDeductible: deductiblePension },
    revenuNet: netIncome, revenuImposable: taxable,
    cotisations: { pension, ei, qpip, total: cotisations },
    impotFederal: fedTax, abattementQuebec: abatement,
    impotProvincial: provTax, impotTotal: totalTax,
    tauxMoyen: gross > 0 ? totalTax / gross : 0,
    tauxMarginalApprox: marginalRate(taxable, FED.brackets) * (qc ? 0.835 : 1) +
      marginalRate(taxable, prov.brackets),
    retenues, solde: balance,
    remboursementEstime: Math.max(0, balance), soldeAPayerEstime: Math.max(0, -balance),
    notes: [
      'Estimation approximative 2025 seulement — pas une déclaration, pas certifié ARC, aucun envoi à l\'ARC/Revenu Québec.',
      qc ? 'Québec : impôt fédéral (avec abattement de 16,5 %) + impôt du Québec, RRQ, AE et RQAP approximatifs.'
         : 'Autre province : impôt fédéral + estimation provinciale approximative de type Ontario (varie selon la province).',
      'Allocations pour enfants (ACE / allocation famille) non incluses : elles dépendent du revenu familial.',
      'Aucune garantie de remboursement ni d\'absence d\'audit. Vérifiez avec vos feuillets officiels.',
    ],
  };
}
function calcReportRows(r) {
  return [
    ['Revenu d\'emploi', formatMoney(r.revenus.emploi)],
    ['Revenu autonome (net)', formatMoney(r.revenus.autonome)],
    ['Revenu locatif (net)', formatMoney(r.revenus.locatif)],
    ['Autres revenus', formatMoney(r.revenus.autres)],
    ['Revenu total', formatMoney(r.revenus.total)],
    ['Déduction REER', '− ' + formatMoney(r.deductions.reer)],
    ['Revenu net / imposable estimé', formatMoney(r.revenuImposable)],
    ['Cotisations estimées (RRQ/RPC, AE' + (r.province === 'QC' ? ', RQAP' : '') + ')', formatMoney(r.cotisations.total)],
    ['Impôt fédéral estimé' + (r.province === 'QC' ? ' (après abattement Québec)' : ''), formatMoney(r.impotFederal)],
    ['Impôt ' + (r.province === 'QC' ? 'du Québec' : 'provincial (approx.)') + ' estimé', formatMoney(r.impotProvincial)],
    ['IMPÔT TOTAL ESTIMÉ', formatMoney(r.impotTotal), true],
    ['Taux moyen estimé', (r.tauxMoyen * 100).toFixed(1).replace('.', ',') + ' %'],
    ['Taux marginal approximatif', (r.tauxMarginalApprox * 100).toFixed(1).replace('.', ',') + ' %'],
    ['Retenues à la source déclarées', formatMoney(r.retenues)],
    [r.solde >= 0 ? 'REMBOURSEMENT ESTIMÉ' : 'SOLDE À PAYER ESTIMÉ',
      formatMoney(Math.abs(r.solde)), true],
  ];
}
function calcFormHtml(token, values, result, emailedNote) {
  const v = values || {};
  const field = (name, label, step) =>
    '<label for="' + name + '">' + label + '</label>' +
    '<input id="' + name + '" name="' + name + '" type="number" min="0" step="' + (step || '0.01') +
    '" inputmode="decimal" value="' + escapeHtml(v[name] ?? '') + '">';
  let report = '';
  if (result) {
    report = '<h2>📄 Rapport d\'estimation (imprimable)</h2>' +
      '<p class="muted">Pour enregistrer en PDF : Ctrl+P (ou Cmd+P) → « Enregistrer au format PDF ».</p>' +
      '<table>' + calcReportRows(result).map((row) =>
        '<tr><td>' + escapeHtml(row[0]) + '</td><td>' + escapeHtml(row[1]) + '</td></tr>').join('') + '</table>' +
      result.notes.map((n) => '<p class="muted">• ' + escapeHtml(n) + '</p>').join('') +
      (emailedNote ? '<p class="ok">' + escapeHtml(emailedNote) + '</p>' : '');
  }
  return '<h1>🧮 Calculateur remboursement PRO</h1>' +
    '<p class="warn">Estimation approximative 2025 (fédéral + ' +
    'Québec ou autre province) à partir des chiffres que vous entrez. Ce n\'est <strong>pas</strong> une ' +
    'déclaration d\'impôt, ce calculateur n\'est <strong>pas certifié ARC</strong> et rien n\'est envoyé ' +
    'à l\'ARC ni à Revenu Québec. Aucune garantie de remboursement.</p>' +
    '<form method="POST" action="/calculateur?token=' + escapeHtml(encodeURIComponent(token)) + '">' +
    field('revenuEmploi', 'Revenu d\'emploi ($)') +
    field('revenuAutonome', 'Revenu autonome net ($)') +
    field('revenuLocatif', 'Revenu locatif net ($)') +
    field('autresRevenus', 'Autres revenus ($)') +
    field('reer', 'Cotisation REER déduite ($)') +
    field('dons', 'Dons de bienfaisance ($)') +
    field('fraisMedicaux', 'Frais médicaux ($)') +
    field('enfants', 'Nombre d\'enfants', '1') +
    '<label for="province">Province de résidence (31 décembre)</label>' +
    '<select id="province" name="province">' +
    '<option value="QC"' + (v.province !== 'autre' ? ' selected' : '') + '>Québec</option>' +
    '<option value="autre"' + (v.province === 'autre' ? ' selected' : '') + '>Autre province</option></select>' +
    field('retenues', 'Retenues à la source déjà payées ($) — optionnel, pour estimer le remboursement') +
    '<label for="reportEmail">Envoyer le rapport par courriel à (optionnel)</label>' +
    '<input id="reportEmail" name="reportEmail" type="email" maxlength="254" value="' + escapeHtml(v.reportEmail ?? '') + '">' +
    '<p style="margin-top:18px"><button type="submit">Calculer mon estimation</button></p></form>' + report;
}
function calcAccess(token) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes('calc') ? payload : null;
}
async function maybeEmailCalcReport(result, reportEmail) {
  if (!reportEmail || !EMAIL_RE.test(reportEmail) || !emailjsConfigured()) return false;
  const subject = 'Votre rapport — Calculateur remboursement PRO (estimation)';
  const rows = calcReportRows(result);
  const message = ['Rapport d\'estimation — Calculateur remboursement PRO', '',
    ...rows.map((r) => r[0] + ' : ' + r[1]), '', ...result.notes].join('\n');
  await sendEmailJS({
    name: 'TEMPRO', email: OWNER_EMAIL, replyTo: OWNER_EMAIL, toEmail: reportEmail,
    subject, message,
    htmlMessage: buildHtmlEmail(subject, [{ title: '🧮 Estimation 2025', rows }]),
  });
  return true;
}
function handleCalcGet(req, res, url) {
  const token = accessToken(req, url);
  const payload = calcAccess(token);
  if (!payload) return invalidLinkPage(res, 'du calculateur');
  return sendSimplePage(res, simplePage('Calculateur remboursement PRO',
    calcFormHtml(token, { reportEmail: payload.e }, null, '')));
}
function handleCalcPost(req, res, url) {
  const token = accessToken(req, url);
  if (!calcAccess(token)) return invalidLinkPage(res, 'du calculateur');
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size <= MAX_BODY_BYTES) chunks.push(c); });
  req.on('end', async () => {
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const input = Object.fromEntries(params.entries());
    if (containsAttack(input, 0)) { recordSuspicious(req, 'attack_pattern'); return invalidLinkPage(res, 'du calculateur'); }
    const result = estimateTax(input);
    let note = '';
    if (input.reportEmail) {
      try {
        note = await maybeEmailCalcReport(result, String(input.reportEmail).trim())
          ? '📧 Rapport envoyé par courriel à ' + String(input.reportEmail).trim() + '.'
          : '📧 Envoi courriel non configuré : imprimez le rapport en PDF (Ctrl+P).';
      } catch { note = '📧 Échec de l\'envoi courriel : imprimez le rapport en PDF (Ctrl+P).'; }
    }
    return sendSimplePage(res, simplePage('Calculateur remboursement PRO',
      calcFormHtml(token, input, result, note)));
  });
}
function handleCalcApi(req, res) {
  return readJsonBody(req, res, async (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'Requête invalide.' });
    }
    if (honeypotTripped(payload)) { recordSuspicious(req, 'honeypot'); return sendJson(res, 400, SECURITY_GENERIC); }
    if (!calcAccess(payload.token)) return sendJson(res, 403, { ok: false, error: 'Lien du calculateur invalide ou expiré.' });
    if (containsAttack(payload, 0)) { recordSuspicious(req, 'attack_pattern'); return sendJson(res, 400, SECURITY_GENERIC); }
    const result = estimateTax(payload);
    let emailed = false;
    if (payload.sendEmail || payload.reportEmail) {
      try { emailed = await maybeEmailCalcReport(result, String(payload.reportEmail || '').trim()); }
      catch { emailed = false; }
    }
    return sendJson(res, 200, { ok: true, estimation: true, emailed, result });
  });
}


// --- Finance calculators: REER/CELI (RRSP/TFSA) + hypothèque (mortgage) --
// Projections/estimates only, general information, NOT personalized
// financial advice and NOT a loan approval. REER: deduction at today's
// marginal rate, taxed on withdrawal; CELI: no deduction, tax-free growth
// and withdrawals (contribution room must be checked with the CRA).
// Mortgage: Canadian semi-annual compounding; CMHC-type insurance premium
// estimated when down payment < 20% (4.00% / 3.10% / 2.80% tiers); stress
// test at max(contract + 2%, 5.25%); GDS/TDS ratios are indicative only.
function pct(v, max) { return Math.min(max || 30, num(v, max || 30)) / 100; }
function futureValue(pv, annualPmt, rate, years) {
  const growth = Math.pow(1 + rate, years);
  const annuity = rate > 0 ? annualPmt * ((growth - 1) / rate) : annualPmt * years;
  return pv * growth + annuity;
}
function estimateReerCeli(input) {
  const age = Math.min(100, Math.floor(num(input.age, 100)));
  const retirementAge = Math.min(110, Math.floor(num(input.ageRetraite, 110)));
  const years = Math.max(0, retirementAge - age);
  const reerNow = num(input.reerActuel), celiNow = num(input.celiActuel);
  const reerYear = num(input.reerAnnuel), celiYear = num(input.celiAnnuel);
  const rate = pct(input.rendement, 20);
  const taxNow = pct(input.tauxImpotActuel, 60);
  const taxRet = pct(input.tauxImpotRetraite, 60);
  const reerFV = futureValue(reerNow, reerYear, rate, years);
  const celiFV = futureValue(celiNow, celiYear, rate, years);
  const refundPerYear = reerYear * taxNow;
  const refundFV = futureValue(0, refundPerYear, rate, years);
  const reerAfterTax = reerFV * (1 - taxRet);
  const totalAfterTax = reerAfterTax + celiFV;
  const totalWithRefundReinvested = totalAfterTax + refundFV;
  const contribTotal = (reerYear + celiYear) * years;
  return {
    age, retirementAge, years, rate,
    reer: { current: reerNow, annual: reerYear, futureValue: reerFV, afterTax: reerAfterTax },
    celi: { current: celiNow, annual: celiYear, futureValue: celiFV, afterTax: celiFV },
    refundPerYear, refundFutureValue: refundFV,
    contributionsTotal: contribTotal,
    totalFutureValue: reerFV + celiFV,
    totalAfterTax, totalWithRefundReinvested,
    growth: reerFV + celiFV - reerNow - celiNow - contribTotal,
    notes: [
      'Projection seulement, à rendement constant — les marchés varient et rien n\'est garanti. Pas un avis financier personnalisé.',
      'REER : déduction au taux marginal actuel, retraits imposables à la retraite (taux estimé entré). CELI : aucune déduction, croissance et retraits non imposables; vérifiez vos droits de cotisation CELI/REER auprès de l\'ARC avant de cotiser (pénalités en cas d\'excédent).',
      'Le remboursement d\'impôt REER n\'augmente votre patrimoine que s\'il est réinvesti — la ligne « remboursement réinvesti » montre cet effet.',
      'Frais, inflation, régimes d\'employeur, RPC/RRQ, SV et règles de retrait minimum FERR ne sont pas inclus.',
    ],
  };
}
function reerCeliRows(r) {
  const pc = (x) => (x * 100).toFixed(1).replace('.', ',') + ' %';
  return [
    ['Horizon', r.years + ' an(s) (de ' + r.age + ' à ' + r.retirementAge + ' ans)'],
    ['Rendement annuel supposé', pc(r.rate)],
    ['REER aujourd\'hui', formatMoney(r.reer.current)],
    ['Cotisation REER annuelle', formatMoney(r.reer.annual)],
    ['REER projeté à la retraite (avant impôt)', formatMoney(r.reer.futureValue)],
    ['REER après impôt estimé à la retraite', formatMoney(r.reer.afterTax)],
    ['CELI aujourd\'hui', formatMoney(r.celi.current)],
    ['Cotisation CELI annuelle', formatMoney(r.celi.annual)],
    ['CELI projeté à la retraite (non imposable)', formatMoney(r.celi.futureValue)],
    ['Cotisations totales sur l\'horizon', formatMoney(r.contributionsTotal)],
    ['Croissance projetée (intérêts/composée)', formatMoney(r.growth)],
    ['Remboursement d\'impôt REER estimé / an', formatMoney(r.refundPerYear)],
    ['TOTAL APRÈS IMPÔT ESTIMÉ', formatMoney(r.totalAfterTax), true],
    ['Total si le remboursement REER est réinvesti chaque année', formatMoney(r.totalWithRefundReinvested), true],
  ];
}
function estimateHypotheque(input) {
  const price = num(input.prix), down = Math.min(price, num(input.miseDeFonds));
  const annualRate = pct(input.taux, 25);
  const amortYears = Math.max(1, Math.min(35, num(input.amortissement, 35) || 25));
  const taxAnnual = num(input.taxesAnnuelles), heating = num(input.chauffage);
  const condo = num(input.fraisCondo), otherDebts = num(input.autresDettes);
  const grossIncome = num(input.revenuAnnuel);
  const loanBase = Math.max(0, price - down);
  const downPct = price > 0 ? down / price : 0;
  const insuranceRate = downPct >= 0.20 ? 0 : downPct >= 0.15 ? 0.028 : downPct >= 0.10 ? 0.031 : 0.04;
  const insurance = loanBase * insuranceRate;
  const loan = loanBase + insurance;
  const monthlyRate = (r) => Math.pow(1 + r / 2, 2 / 12) - 1;
  const payment = (principal, r, years) => {
    const i = monthlyRate(r), n = Math.round(years * 12);
    return i > 0 ? principal * i / (1 - Math.pow(1 + i, -n)) : principal / n;
  };
  const monthly = payment(loan, annualRate, amortYears);
  const acceleratedBiweekly = monthly / 2;
  const n = Math.round(amortYears * 12);
  const totalPaid = monthly * n;
  const totalInterest = Math.max(0, totalPaid - loan);
  const balanceAfter = (months) => {
    const i = monthlyRate(annualRate);
    if (i <= 0) return Math.max(0, loan - monthly * months);
    return Math.max(0, loan * Math.pow(1 + i, months) -
      monthly * ((Math.pow(1 + i, months) - 1) / i));
  };
  const stressRate = Math.max(annualRate + 0.02, 0.0525);
  const stressPayment = payment(loan, stressRate, amortYears);
  const housingMonthly = monthly + taxAnnual / 12 + heating + condo / 2;
  const gds = grossIncome > 0 ? (housingMonthly * 12) / grossIncome : 0;
  const tds = grossIncome > 0 ? ((housingMonthly + otherDebts) * 12) / grossIncome : 0;
  return {
    price, down, downPct, loanBase, insuranceRate, insurance, loan,
    annualRate, amortYears, monthlyPayment: monthly,
    acceleratedBiweekly, totalInterest, totalPaid,
    balanceAfter5Years: balanceAfter(60),
    stressRate, stressPayment, housingMonthly, gds, tds,
    notes: [
      'Estimation seulement — pas une approbation de prêt ni un avis financier personnalisé. Les taux, règles d\'assurance prêt hypothécaire et test de résistance (stress test) changent : confirmez avec votre prêteur/courtier.',
      'Composition canadienne semi-annuelle. Assurance prêt estimée si mise de fonds < 20 % (prime ajoutée au prêt, taux selon la mise de fonds).',
      'Ratios ABD/ATD (GDS/TDS) indicatifs : logement = capital+intérêts + taxes/12 + chauffage + 50 % des frais de condo. Les prêteurs appliquent leurs propres limites et le taux du stress test.',
      'Frais de notaire, droits de mutation (taxe de bienvenue), inspection et déménagement ne sont pas inclus.',
    ],
  };
}
function hypothequeRows(r) {
  const pc = (x, d) => (x * 100).toFixed(d === undefined ? 2 : d).replace('.', ',') + ' %';
  return [
    ['Prix d\'achat', formatMoney(r.price)],
    ['Mise de fonds', formatMoney(r.down) + ' (' + pc(r.downPct, 1) + ')'],
    ['Prêt avant assurance', formatMoney(r.loanBase)],
    ['Assurance prêt hypothécaire estimée' + (r.insuranceRate ? ' (' + pc(r.insuranceRate) + ')' : ' (aucune, mise ≥ 20 %)'), formatMoney(r.insurance)],
    ['Montant total du prêt', formatMoney(r.loan)],
    ['Taux d\'intérêt annuel', pc(r.annualRate)],
    ['Amortissement', r.amortYears + ' an(s)'],
    ['PAIEMENT MENSUEL ESTIMÉ (capital + intérêts)', formatMoney(r.monthlyPayment), true],
    ['Paiement bimensuel accéléré estimé (mensuel ÷ 2, aux 2 semaines)', formatMoney(r.acceleratedBiweekly)],
    ['Solde estimé après 5 ans', formatMoney(r.balanceAfter5Years)],
    ['Intérêts totaux estimés sur l\'amortissement', formatMoney(r.totalInterest)],
    ['Taux du stress test', pc(r.stressRate)],
    ['Paiement au taux du stress test', formatMoney(r.stressPayment)],
    ['Coût de logement mensuel estimé (avec taxes/chauffage/condo)', formatMoney(r.housingMonthly)],
    ['Ratio ABD / GDS estimé', r.gds ? pc(r.gds, 1) : '— (entrez le revenu)'],
    ['Ratio ATD / TDS estimé', r.tds ? pc(r.tds, 1) : '— (entrez le revenu)'],
  ];
}
const FINANCE_CALCS = {
  'calc-reer': {
    title: 'Calculateur REER / CELI PRO', icon: '📈', path: '/calculateur-reer-celi',
    estimate: estimateReerCeli, rows: reerCeliRows,
    intro: 'Projetez votre REER et votre CELI jusqu\'à la retraite : cotisations, croissance composée, remboursement d\'impôt REER et valeur après impôt. <strong>Projection seulement</strong>, pas un avis financier personnalisé, rien n\'est garanti. Vérifiez vos droits de cotisation auprès de l\'ARC.',
    fields: [
      ['age', 'Votre âge', '1'], ['ageRetraite', 'Âge de retraite visé', '1'],
      ['reerActuel', 'REER actuel ($)'], ['celiActuel', 'CELI actuel ($)'],
      ['reerAnnuel', 'Cotisation REER par année ($)'], ['celiAnnuel', 'Cotisation CELI par année ($)'],
      ['rendement', 'Rendement annuel espéré (%)', '0.1'],
      ['tauxImpotActuel', 'Taux marginal d\'impôt actuel (%)', '0.1'],
      ['tauxImpotRetraite', 'Taux marginal estimé à la retraite (%)', '0.1'],
    ],
  },
  'calc-hypo': {
    title: 'Calculateur hypothécaire PRO', icon: '🏠', path: '/calculateur-hypotheque',
    estimate: estimateHypotheque, rows: hypothequeRows,
    intro: 'Estimez votre paiement hypothécaire canadien : mise de fonds, assurance prêt si moins de 20 %, stress test, ratios ABD/ATD et intérêts totaux. <strong>Estimation seulement</strong>, pas une approbation de prêt. Confirmez taux et règles avec votre prêteur.',
    fields: [
      ['prix', 'Prix d\'achat ($)'], ['miseDeFonds', 'Mise de fonds ($)'],
      ['taux', 'Taux d\'intérêt annuel (%)', '0.01'],
      ['amortissement', 'Amortissement (années)', '1'],
      ['taxesAnnuelles', 'Taxes municipales/scolaires par année ($)'],
      ['chauffage', 'Chauffage par mois ($)'], ['fraisCondo', 'Frais de condo par mois ($)'],
      ['autresDettes', 'Autres dettes par mois (auto, cartes…) ($)'],
      ['revenuAnnuel', 'Revenu annuel brut du ménage ($) — pour les ratios'],
    ],
  },
};
function financeAccess(token, scope) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes(scope) ? payload : null;
}
function financeFormHtml(scope, token, values, result, emailedNote) {
  const cfg = FINANCE_CALCS[scope];
  const v = values || {};
  const field = ([name, label, step]) =>
    '<label for="' + name + '">' + label + '</label>' +
    '<input id="' + name + '" name="' + name + '" type="number" min="0" step="' + (step || '0.01') +
    '" inputmode="decimal" value="' + escapeHtml(v[name] ?? '') + '">';
  let report = '';
  if (result) {
    report = '<h2>📄 Rapport (imprimable)</h2>' +
      '<p class="muted">Pour enregistrer en PDF : Ctrl+P (ou Cmd+P) → « Enregistrer au format PDF ».</p>' +
      '<table>' + cfg.rows(result).map((row) =>
        '<tr><td>' + escapeHtml(row[0]) + '</td><td>' + escapeHtml(row[1]) + '</td></tr>').join('') + '</table>' +
      result.notes.map((n) => '<p class="muted">• ' + escapeHtml(n) + '</p>').join('') +
      (emailedNote ? '<p class="ok">' + escapeHtml(emailedNote) + '</p>' : '');
  }
  return '<h1>' + cfg.icon + ' ' + cfg.title + '</h1>' +
    '<p class="warn">' + cfg.intro + '</p>' +
    '<form method="POST" action="' + cfg.path + '?token=' + escapeHtml(encodeURIComponent(token)) + '">' +
    cfg.fields.map(field).join('') +
    '<label for="reportEmail">Envoyer le rapport par courriel à (optionnel)</label>' +
    '<input id="reportEmail" name="reportEmail" type="email" maxlength="254" value="' + escapeHtml(v.reportEmail ?? '') + '">' +
    '<p style="margin-top:18px"><button type="submit">Calculer</button></p></form>' + report;
}
async function maybeEmailFinanceReport(scope, result, reportEmail) {
  if (!reportEmail || !EMAIL_RE.test(reportEmail) || !emailjsConfigured()) return false;
  const cfg = FINANCE_CALCS[scope];
  const subject = 'Votre rapport — ' + cfg.title + ' (estimation)';
  const rows = cfg.rows(result);
  const message = ['Rapport — ' + cfg.title, '',
    ...rows.map((r) => r[0] + ' : ' + r[1]), '', ...result.notes].join('\n');
  await sendEmailJS({
    name: 'TEMPRO', email: OWNER_EMAIL, replyTo: OWNER_EMAIL, toEmail: reportEmail,
    subject, message,
    htmlMessage: buildHtmlEmail(subject, [{ title: cfg.icon + ' ' + cfg.title, rows }]),
  });
  return true;
}
function handleFinanceGet(scope, req, res, url) {
  const token = accessToken(req, url);
  const payload = financeAccess(token, scope);
  if (!payload) return invalidLinkPage(res, 'du calculateur');
  return sendSimplePage(res, simplePage(FINANCE_CALCS[scope].title,
    financeFormHtml(scope, token, { reportEmail: payload.e }, null, '')));
}
function handleFinancePost(scope, req, res, url) {
  const token = accessToken(req, url);
  if (!financeAccess(token, scope)) return invalidLinkPage(res, 'du calculateur');
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size <= MAX_BODY_BYTES) chunks.push(c); });
  req.on('end', async () => {
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const input = Object.fromEntries(params.entries());
    if (containsAttack(input, 0)) { recordSuspicious(req, 'attack_pattern'); return invalidLinkPage(res, 'du calculateur'); }
    const result = FINANCE_CALCS[scope].estimate(input);
    let note = '';
    if (input.reportEmail) {
      try {
        note = await maybeEmailFinanceReport(scope, result, String(input.reportEmail).trim())
          ? '📧 Rapport envoyé par courriel à ' + String(input.reportEmail).trim() + '.'
          : '📧 Envoi courriel non configuré : imprimez le rapport en PDF (Ctrl+P).';
      } catch { note = '📧 Échec de l\'envoi courriel : imprimez le rapport en PDF (Ctrl+P).'; }
    }
    return sendSimplePage(res, simplePage(FINANCE_CALCS[scope].title,
      financeFormHtml(scope, token, input, result, note)));
  });
}
function handleFinanceApi(scope, req, res) {
  return readJsonBody(req, res, async (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'Requête invalide.' });
    }
    if (honeypotTripped(payload)) { recordSuspicious(req, 'honeypot'); return sendJson(res, 400, SECURITY_GENERIC); }
    if (!financeAccess(payload.token, scope)) return sendJson(res, 403, { ok: false, error: 'Lien du calculateur invalide ou expiré.' });
    if (containsAttack(payload, 0)) { recordSuspicious(req, 'attack_pattern'); return sendJson(res, 400, SECURITY_GENERIC); }
    const result = FINANCE_CALCS[scope].estimate(payload);
    let emailed = false;
    if (payload.sendEmail || payload.reportEmail) {
      try { emailed = await maybeEmailFinanceReport(scope, result, String(payload.reportEmail || '').trim()); }
      catch { emailed = false; }
    }
    return sendJson(res, 200, { ok: true, estimation: true, emailed, result });
  });
}

// --- USA calculator (estimate only, NOT tax filing, NOT IRS-certified) ----
// Approximate 2025 federal parameters (verify at irs.gov): standard
// deduction single $15,750 / MFJ $31,500 / HOH $23,625; brackets below;
// child tax credit approx $2,200/child (phaseouts not modelled); SE tax
// 15.3% on 92.35% of net SE income (Social Security wage base approx
// $176,100, half of SE tax deductible). State tax = user-entered approx %
// of taxable income. QBI, AMT, NIIT, credits beyond CTC not modelled.
const USA_TAX = {
  single: { std: 15750, brackets: [[11925,0.10],[48475,0.12],[103350,0.22],[197300,0.24],[250525,0.32],[626350,0.35],[Infinity,0.37]] },
  mfj: { std: 31500, brackets: [[23850,0.10],[96950,0.12],[206700,0.22],[394600,0.24],[501050,0.32],[751600,0.35],[Infinity,0.37]] },
  hoh: { std: 23625, brackets: [[17000,0.10],[64850,0.12],[103350,0.22],[197300,0.24],[250500,0.32],[626350,0.35],[Infinity,0.37]] },
};
function formatUSD(n) {
  return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function estimateTaxUSA(input) {
  const status = ['single', 'mfj', 'hoh'].includes(input.filingStatus) ? input.filingStatus : 'single';
  const cfg = USA_TAX[status];
  const wages = num(input.wages), selfEmp = num(input.selfEmployed), rental = num(input.rental);
  const other = num(input.otherIncome), adjustments = num(input.adjustments);
  const itemized = num(input.itemized), withholding = num(input.withholding);
  const children = Math.min(20, Math.floor(num(input.children, 20)));
  const stateRate = Math.min(20, num(input.stateRate, 20)) / 100;
  const gross = wages + selfEmp + rental + other;
  const seBase = selfEmp * 0.9235;
  const ssPart = Math.min(seBase, Math.max(0, 176100 - wages)) * 0.124;
  const seTax = selfEmp > 0 ? ssPart + seBase * 0.029 : 0;
  const agi = Math.max(0, gross - adjustments - seTax / 2);
  const deduction = Math.max(cfg.std, itemized);
  const taxable = Math.max(0, agi - deduction);
  let fedTax = bracketTax(taxable, cfg.brackets);
  const ctc = children * 2200;
  fedTax = Math.max(0, fedTax - ctc);
  const stateTax = taxable * stateRate;
  const totalTax = fedTax + seTax + stateTax;
  const balance = withholding - totalTax;
  return {
    filingStatus: status, children, currency: 'USD',
    income: { wages, selfEmployed: selfEmp, rental, other, total: gross },
    adjustments, agi, deduction, deductionType: itemized > cfg.std ? 'itemized' : 'standard',
    taxableIncome: taxable, federalTax: fedTax, childTaxCredit: ctc,
    selfEmploymentTax: seTax, stateTax, totalTax,
    effectiveRate: gross > 0 ? totalTax / gross : 0,
    marginalRate: marginalRate(taxable, cfg.brackets),
    withholding, balance,
    refundEstimate: Math.max(0, balance), amountOwedEstimate: Math.max(0, -balance),
    notes: [
      'Approximate 2025 federal estimate only (USD) — not tax filing, not IRS-certified, nothing is sent to the IRS. Verify amounts, thresholds and deadlines at irs.gov and your state revenue site.',
      'Standard deduction vs itemized: the larger is used. Child tax credit approx $2,200/child; phaseouts, QBI, AMT, NIIT and other credits are not modelled.',
      'Self-employment tax approx 15.3% on 92.35% of net SE income (Social Security wage base approx $176,100); half is deductible. State tax uses your approx % only.',
      'General information only, not tax advice. No guarantee of a refund or of no IRS audit/notice.',
    ],
  };
}
function calcUsaRows(r) {
  return [
    ['W-2 wages', formatUSD(r.income.wages)],
    ['Self-employed / 1099 net income', formatUSD(r.income.selfEmployed)],
    ['Rental income (net)', formatUSD(r.income.rental)],
    ['Other income', formatUSD(r.income.other)],
    ['Total income', formatUSD(r.income.total)],
    ['Adjustments (IRA/HSA/etc.)', '− ' + formatUSD(r.adjustments)],
    ['Adjusted gross income (AGI) est.', formatUSD(r.agi)],
    [(r.deductionType === 'itemized' ? 'Itemized deduction' : 'Standard deduction') + ' (' + r.filingStatus.toUpperCase() + ')', '− ' + formatUSD(r.deduction)],
    ['Taxable income est.', formatUSD(r.taxableIncome)],
    ['Federal income tax est. (after child tax credit ' + formatUSD(r.childTaxCredit) + ')', formatUSD(r.federalTax)],
    ['Self-employment tax est.', formatUSD(r.selfEmploymentTax)],
    ['State tax est. (your approx %)', formatUSD(r.stateTax)],
    ['TOTAL TAX ESTIMATE (USD)', formatUSD(r.totalTax), true],
    ['Effective rate est.', (r.effectiveRate * 100).toFixed(1) + ' %'],
    ['Marginal federal rate approx', (r.marginalRate * 100).toFixed(0) + ' %'],
    ['Withholding / payments entered', formatUSD(r.withholding)],
    [r.balance >= 0 ? 'REFUND ESTIMATE (USD)' : 'AMOUNT OWED ESTIMATE (USD)', formatUSD(Math.abs(r.balance)), true],
  ];
}
function calcUsaFormHtml(token, values, result, emailedNote) {
  const v = values || {};
  const field = (name, label, step) =>
    '<label for="' + name + '">' + label + '</label>' +
    '<input id="' + name + '" name="' + name + '" type="number" min="0" step="' + (step || '0.01') +
    '" inputmode="decimal" value="' + escapeHtml(v[name] ?? '') + '">';
  let report = '';
  if (result) {
    report = '<h2>📄 Estimate report (printable)</h2>' +
      '<p class="muted">Save as PDF: Ctrl+P (or Cmd+P) → “Save as PDF”.</p>' +
      '<table>' + calcUsaRows(result).map((row) =>
        '<tr><td>' + escapeHtml(row[0]) + '</td><td>' + escapeHtml(row[1]) + '</td></tr>').join('') + '</table>' +
      result.notes.map((n) => '<p class="muted">• ' + escapeHtml(n) + '</p>').join('') +
      (emailedNote ? '<p class="ok">' + escapeHtml(emailedNote) + '</p>' : '');
  }
  const sel = (val, label) => '<option value="' + val + '"' + (v.filingStatus === val ? ' selected' : '') + '>' + label + '</option>';
  return '<h1>🧮 USA Refund Calculator PRO</h1>' +
    '<p class="warn">Approximate <strong>2025 federal estimate in USD</strong> from the numbers you enter. This is <strong>not</strong> tax filing, ' +
    'it is <strong>not IRS-certified</strong> and nothing is sent to the IRS. General information only, not tax advice. No refund guarantee. Verify at irs.gov.</p>' +
    '<form method="POST" action="/calculateur-usa?token=' + escapeHtml(encodeURIComponent(token)) + '">' +
    '<label for="filingStatus">Filing status</label><select id="filingStatus" name="filingStatus">' +
    sel('single', 'Single') + sel('mfj', 'Married filing jointly') + sel('hoh', 'Head of household') + '</select>' +
    field('wages', 'W-2 wages ($)') +
    field('selfEmployed', 'Self-employed / 1099 net income ($)') +
    field('rental', 'Rental income, net ($)') +
    field('otherIncome', 'Other income ($)') +
    field('adjustments', 'Adjustments: traditional IRA / HSA / student loan interest ($)') +
    field('itemized', 'Itemized deductions if higher than standard ($) — optional') +
    field('children', 'Qualifying children (child tax credit)', '1') +
    field('stateRate', 'Approx state tax rate (% of taxable income) — optional, e.g. 5', '0.1') +
    field('withholding', 'Federal withholding / payments already made ($) — optional, for refund estimate') +
    '<label for="reportEmail">Email the report to (optional)</label>' +
    '<input id="reportEmail" name="reportEmail" type="email" maxlength="254" value="' + escapeHtml(v.reportEmail ?? '') + '">' +
    '<p style="margin-top:18px"><button type="submit">Calculate my estimate</button></p></form>' + report;
}
function calcUsaAccess(token) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes('calc-usa') ? payload : null;
}
async function maybeEmailCalcUsaReport(result, reportEmail) {
  if (!reportEmail || !EMAIL_RE.test(reportEmail) || !emailjsConfigured()) return false;
  const subject = 'Your report — USA Refund Calculator PRO (estimate, USD)';
  const rows = calcUsaRows(result);
  const message = ['Estimate report — USA Refund Calculator PRO (USD)', '',
    ...rows.map((r) => r[0] + ' : ' + r[1]), '', ...result.notes].join('\n');
  await sendEmailJS({
    name: 'TEMPRO', email: OWNER_EMAIL, replyTo: OWNER_EMAIL, toEmail: reportEmail,
    subject, message,
    htmlMessage: buildHtmlEmail(subject, [{ title: '🧮 USA estimate 2025 (USD)', rows }]),
  });
  return true;
}
function handleCalcUsaGet(req, res, url) {
  const token = accessToken(req, url);
  const payload = calcUsaAccess(token);
  if (!payload) return invalidLinkPage(res, 'du calculateur USA');
  return sendSimplePage(res, simplePage('USA Refund Calculator PRO',
    calcUsaFormHtml(token, { reportEmail: payload.e }, null, '')));
}
function handleCalcUsaPost(req, res, url) {
  const token = accessToken(req, url);
  if (!calcUsaAccess(token)) return invalidLinkPage(res, 'du calculateur USA');
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size <= MAX_BODY_BYTES) chunks.push(c); });
  req.on('end', async () => {
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const input = Object.fromEntries(params.entries());
    if (containsAttack(input, 0)) { recordSuspicious(req, 'attack_pattern'); return invalidLinkPage(res, 'du calculateur USA'); }
    const result = estimateTaxUSA(input);
    let note = '';
    if (input.reportEmail) {
      try {
        note = await maybeEmailCalcUsaReport(result, String(input.reportEmail).trim())
          ? '📧 Report emailed to ' + String(input.reportEmail).trim() + '.'
          : '📧 Email sending not configured: print the report to PDF (Ctrl+P).';
      } catch { note = '📧 Email failed: print the report to PDF (Ctrl+P).'; }
    }
    return sendSimplePage(res, simplePage('USA Refund Calculator PRO',
      calcUsaFormHtml(token, input, result, note)));
  });
}
function handleCalcUsaApi(req, res) {
  return readJsonBody(req, res, async (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'Requête invalide.' });
    }
    if (honeypotTripped(payload)) { recordSuspicious(req, 'honeypot'); return sendJson(res, 400, SECURITY_GENERIC); }
    if (!calcUsaAccess(payload.token)) return sendJson(res, 403, { ok: false, error: 'USA calculator link invalid or expired.' });
    if (containsAttack(payload, 0)) { recordSuspicious(req, 'attack_pattern'); return sendJson(res, 400, SECURITY_GENERIC); }
    const result = estimateTaxUSA(payload);
    let emailed = false;
    if (payload.sendEmail || payload.reportEmail) {
      try { emailed = await maybeEmailCalcUsaReport(result, String(payload.reportEmail || '').trim()); }
      catch { emailed = false; }
    }
    return sendJson(res, 200, { ok: true, estimation: true, currency: 'USD', emailed, result });
  });
}

// --- Course: narrated video lessons FR/EN + written modules ----------------
// Videos (854x480) live inside videos.enc.part1..5 (chunked AES-256-GCM,
// safe to commit): served token-protected with Range support, decrypting only the
// chunks each request covers. Plain files in VIDEO_DIR / videos-private/
// remain a fallback. Written modules come from content.enc. Honest copy:
// narrated slide lessons — no human presenter/avatar is claimed.
function coursAccess(token) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes('cours') ? payload : null;
}
function handleCoursIndex(req, res, url) {
  const token = accessToken(req, url);
  const payload = coursAccess(token);
  if (!payload) return invalidLinkPage(res, 'de la formation');
  const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'fr';
  const t = encodeURIComponent(token);
  let modules = [];
  try { modules = courseModules(); } catch { modules = []; }
  const byN = new Map(modules.map((m) => [m.n, m]));
  const blocks = [];
  for (let n = 1; n <= 6; n++) {
    const hasVideo = videoAvailable(n, lang);
    const hasWritten = byN.has(n);
    blocks.push('<h2>Module ' + n + '</h2>' +
      (hasVideo
        ? '<video controls preload="metadata" src="/video/module-' + n + '-' + lang + '.mp4?token=' + t + '"></video><p><a href="/video/module-' + n + '-' + lang + '.mp4?token=' + t + '&download=1" download>⬇ Télécharger MP4 (tous lecteurs)</a></p>'
        : '<p class="warn">🎬 Vidéo en préparation / Video coming soon — le module écrit ci-dessous est déjà disponible.</p>') +
      (hasWritten
        ? '<p><a class="btn" href="/cours/module-' + n + '?token=' + t + '">📖 ' +
          (lang === 'en' ? 'Read written module ' : 'Lire le module écrit ') + n + '</a></p>'
        : '<p class="muted">Module écrit en préparation.</p>'));
  }
  return sendSimplePage(res, simplePage('Formation impôts complète',
    '<h1>🎓 Formation impôts complète</h1>' +
    '<p>6 modules de plus de 30 minutes chacun : leçons <strong>vidéo narrées</strong> (diapositives commentées en voix off, en français et en anglais) ' +
    '+ modules écrits détaillés. Commande ' + escapeHtml(payload.r) + '.</p>' +
    '<p class="lang">Langue des vidéos / Video language : ' +
    '<a href="/cours?token=' + t + '&lang=fr">🇫🇷 Français</a>' +
    '<a href="/cours?token=' + t + '&lang=en">🇬🇧 English</a></p>' +
    blocks.join('') +
    '<p class="muted">Information générale seulement, pas un avis fiscal personnalisé. Aucune garantie de remboursement ni d\'absence d\'audit.</p>'));
}
function handleCoursModule(req, res, url, n) {
  const token = accessToken(req, url);
  if (!coursAccess(token)) return invalidLinkPage(res, 'de la formation');
  let html = null;
  try {
    const { files } = loadContent();
    const key = Object.keys(files).find((k) => k.toLowerCase() === 'cours/module-' + n + '.html');
    if (key) html = Buffer.from(files[key], 'base64').toString('utf8');
  } catch { html = null; }
  if (!html) {
    return sendSimplePage(res, simplePage('Module indisponible',
      '<h1>Module en préparation</h1><p>Ce module écrit n\'est pas encore disponible. Écrivez à ' + OWNER_EMAIL + ' avec votre référence de commande.</p>', 503));
  }
  // Own trusted content from the encrypted archive, served as-is.
  const headers = { ...securityHeaders(), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  headers['Content-Security-Policy'] =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";
  res.writeHead(200, headers);
  return res.end(req.method === 'HEAD' ? undefined : html);
}
function coursUsaAccess(token) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes('cours-usa') ? payload : null;
}
function courseUsaModules() {
  const { files } = loadContent();
  return Object.keys(files)
    .filter((k) => /^cours-usa\/module-\d+\.html$/i.test(k))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((k) => ({ n: Number(k.match(/\d+/)[0]), key: k }));
}
function handleCoursUsaIndex(req, res, url) {
  const token = accessToken(req, url);
  const payload = coursUsaAccess(token);
  if (!payload) return invalidLinkPage(res, 'de la formation USA');
  const t = encodeURIComponent(token);
  let modules = [];
  try { modules = courseUsaModules(); } catch { modules = []; }
  const byN = new Map(modules.map((m) => [m.n, m]));
  const titles = ['U.S. Tax Filing Foundations', 'Deductions & Credits That Matter',
    'Self-Employed & Small Business Taxes', 'IRS Notices, Audits & Filing Protection'];
  const blocks = [];
  for (let n = 1; n <= 4; n++) {
    const hasVideo = videoUsaAvailable(n);
    const hasWritten = byN.has(n);
    blocks.push('<h2>Module ' + n + ' — ' + escapeHtml(titles[n - 1]) + '</h2>' +
      (hasVideo
        ? '<video controls preload="metadata" src="/video/usa-module-' + n + '-en.mp4?token=' + t + '"></video><p><a href="/video/usa-module-' + n + '-en.mp4?token=' + t + '&download=1" download>⬇ Download MP4 (any player)</a></p>'
        : '<p class="warn">🎬 Video coming soon — the written module below is already available.</p>') +
      (hasWritten
        ? '<p><a class="btn" href="/cours-usa/module-' + n + '?token=' + t + '">📖 Read written module ' + n + '</a></p>'
        : '<p class="muted">Written module coming soon.</p>'));
  }
  return sendSimplePage(res, simplePage('USA Tax Training',
    '<h1>🎓 USA Tax Training</h1>' +
    '<p>4 modules of over 30 minutes each: <strong>narrated video lessons</strong> (commented slides with English voice-over) ' +
    '+ detailed written modules. Order ' + escapeHtml(payload.r) + '.</p>' +
    blocks.join('') +
    '<p class="muted">General information only, not tax advice. No guarantee of a refund or of no IRS audit/notice. Verify at irs.gov.</p>'));
}
function handleCoursUsaModule(req, res, url, n) {
  const token = accessToken(req, url);
  if (!coursUsaAccess(token)) return invalidLinkPage(res, 'de la formation USA');
  let html = null;
  try {
    const { files } = loadContent();
    const key = Object.keys(files).find((k) => k.toLowerCase() === 'cours-usa/module-' + n + '.html');
    if (key) html = Buffer.from(files[key], 'base64').toString('utf8');
  } catch { html = null; }
  if (!html) {
    return sendSimplePage(res, simplePage('Module unavailable',
      '<h1>Module coming soon</h1><p>This written module is not available yet. Write to ' + OWNER_EMAIL + ' with your order reference.</p>', 503));
  }
  const headers = { ...securityHeaders(), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  headers['Content-Security-Policy'] =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";
  res.writeHead(200, headers);
  return res.end(req.method === 'HEAD' ? undefined : html);
}
function coursProAccess(token, courseId) {
  const payload = verifyToken(token || '', 'access');
  return payload && payload.s.includes(courseId) ? payload : null;
}
function handleCoursProIndex(req, res, url, courseId) {
  const token = accessToken(req, url);
  const payload = coursProAccess(token, courseId);
  if (!payload) return invalidLinkPage(res, 'du cours');
  const course = COURS_PRO[courseId];
  const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'fr';
  const t = encodeURIComponent(token);
  const blocks = [];
  for (let n = 1; n <= course.modules.length; n++) {
    const name = course.slug + '-module-' + n + '-' + lang + '.mp4';
    const hasVideo = !!videoEntryByName(name) || !!videoFileByName(name);
    blocks.push('<h2>Module ' + n + ' — ' + escapeHtml(course.modules[n - 1][lang]) + '</h2>' +
      (hasVideo
        ? '<video controls preload="metadata" src="/video/' + name + '?token=' + t + '"></video><p><a href="/video/' + name + '?token=' + t + '&download=1" download>⬇ Télécharger MP4 (tous lecteurs) / Download MP4</a></p>'
        : '<p class="warn">🎬 Vidéo en préparation / Video coming soon.</p>'));
  }
  const ebookLinks = ''; // cours = vidéos seulement; eBooks = produits séparés
  const title = lang === 'en' ? course.titleEn : course.titleFr;
  return sendSimplePage(res, simplePage(title,
    '<h1>🎓 ' + escapeHtml(title) + '</h1>' +
    '<p>' + course.modules.length + ' modules : leçons <strong>vidéo narrées</strong> (diapositives commentées en voix off, sous-titres, en français et en anglais — pas de présentateur humain) ' +
    '. Cours vidéo seulement (les eBooks PRO sont vendus séparément). Commande ' + escapeHtml(payload.r) + '.</p>' +
    '<p class="lang">Langue des vidéos / Video language : ' +
    '<a href="/cours-' + course.slug + '?token=' + t + '&lang=fr">🇫🇷 Français</a>' +
    '<a href="/cours-' + course.slug + '?token=' + t + '&lang=en">🇬🇧 English</a></p>' +
    blocks.join('') + ebookLinks +
    '<p class="muted">Information générale seulement, pas un avis personnalisé. Aucune garantie de revenu, de rendement ni de résultat.</p>'));
}
function handleVideoCoursPro(req, res, url, courseId, n, lang) {
  const token = accessToken(req, url);
  if (!coursProAccess(token, courseId)) return invalidLinkPage(res, 'vidéo du cours');
  const name = COURS_PRO[courseId].slug + '-module-' + n + '-' + lang + '.mp4';
  const entry = videoEntryByName(name);
  const file = entry ? null : videoFileByName(name);
  return streamVideo(req, res, entry, file);
}
function handleVideo(req, res, url, n, lang) {
  const token = accessToken(req, url);
  if (!coursAccess(token)) return invalidLinkPage(res, 'vidéo de la formation');
  const entry = videoEntry(n, lang);
  const file = entry ? null : videoFile(n, lang);
  return streamVideo(req, res, entry, file);
}
function handleVideoUsa(req, res, url, n) {
  const token = accessToken(req, url);
  if (!coursUsaAccess(token)) return invalidLinkPage(res, 'vidéo de la formation USA');
  const name = 'usa-module-' + n + '-en.mp4';
  const entry = videoEntryByName(name);
  const file = entry ? null : videoFileByName(name);
  return streamVideo(req, res, entry, file);
}
function streamVideo(req, res, entry, file) {
  if (!entry && !file) {
    return sendSimplePage(res, simplePage('Vidéo en préparation',
      '<h1>🎬 Vidéo en préparation</h1><p>Cette leçon vidéo arrive bientôt. Le module écrit est disponible sur la page de la formation.</p>', 404));
  }
  const size = entry ? entry.size : fs.statSync(file).size;
  const dl = /[?&]download=1(?:&|$)/.test(req.url || '');
  const fname = (entry && entry.name) || (file ? require('path').basename(file) : 'video.mp4');
  const headers = {
    ...securityHeaders(), 'Content-Type': 'video/mp4',
    ...(dl ? { 'Content-Disposition': 'attachment; filename="' + fname + '"' } : {}),
    'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
  };
  let start = 0, end = size - 1, partial = false;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Number(range[2]) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    end = Math.min(end, size - 1);
    partial = true;
  }
  res.writeHead(partial ? 206 : 200, {
    ...headers,
    ...(partial ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
    'Content-Length': end - start + 1,
  });
  if (req.method === 'HEAD') return res.end();
  const stream = entry
    ? Readable.from(decryptedVideoRange(entry, start, end))
    : fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  return stream.pipe(res);
}

// --- Chat robot (stateless, TEMPRO context ONLY) -------------------
const CHAT_KEYWORDS = [
  ['bundle-cours-pro', ['bundle cours', 'cours bundle', '7 cours', 'les sept cours', 'course bundle', 'all 7 courses']],
  ['bundle-ebooks-pro', ['bundle ebook', 'bundle ebooks', 'ebooks pro bundle', '8 ebooks', 'les 8 ebooks', 'all 8 ebooks']],
  ['bundle-ebooks-usa', ['usa ebook bundle', 'bundle ebooks usa', 'all 4 usa ebooks', '4 usa ebooks']],
  ['cours-marketing', ['cours marketing', 'cours vendre en ligne', 'marketing course', 'cours digital']],
  ['cours-immobilier', ['cours immobilier', 'real estate course', 'cours locatif', 'cours flip']],
  ['cours-investir', ['cours investir', 'cours investissement', 'investing course', 'cours reer', 'cours celi', 'cours bourse']],
  ['cours-vente-en-ligne', ['cours boutique', 'cours e-commerce', 'cours ecommerce', 'e-commerce course', 'online store course', 'cours vente en ligne']],
  ['cours-tiktok', ['cours tiktok', 'tiktok course', 'formation tiktok']],
  ['cours-comptabilite', ['cours comptabilite', 'bookkeeping course', 'cours livres', 'formation comptabilite']],
  ['cours-paie', ['cours paie', 'payroll course', 'formation paie', 'cours retenues']],
  ['ebook-usa-marketing', ['usa marketing ebook', 'marketing that sells', 'ebook usa marketing']],
  ['ebook-usa-immobilier', ['usa real estate ebook', 'ebook usa immobilier', 'real estate investing ebook']],
  ['ebook-usa-tax-business', ['usa tax ebook', 'tax & business playbook', 'ebook usa tax', 'usa business ebook']],
  ['ebook-usa-make-money', ['make money online ebook', 'usa make money', 'ebook make money', 'digital business ebook']],
  ['ebook-pro-entreprise', ['ebook entreprise', 'business ebook', 'ebook business']],
  ['ebook-pro-marketing', ['ebook marketing', 'ebook vendre en ligne', 'marketing ebook']],
  ['ebook-pro-immobilier', ['ebook immobilier', 'real estate ebook', 'ebook locatif', 'ebook flip']],
  ['ebook-pro-investir', ['ebook investir', 'ebook investissement', 'investing ebook', 'ebook reer', 'ebook celi', 'ebook bourse']],
  ['ebook-pro-vente-en-ligne', ['ebook boutique', 'ebook e-commerce', 'ebook ecommerce', 'online store ebook', 'e-commerce ebook']],
  ['ebook-pro-tiktok', ['ebook tiktok', 'tiktok ebook', 'livre tiktok']],
  ['ebook-pro-comptabilite', ['ebook comptabilite', 'bookkeeping ebook', 'livre comptabilite']],
  ['ebook-pro-paie', ['ebook paie', 'payroll ebook', 'livre paie']],
  ['bundle-usa-pro', ['usa all-in-one', 'usa tout-en-un', 'bundle usa pro']],
  ['usa-bundle-guides', ['usa bundle', 'bundle usa', '6 usa guides', '6 guides usa', 'usa premium bundle']],
  ['pack-excel-usa', ['usa excel pack', 'pack excel usa', '4 usa templates']],
  ['abo-usa-premium', ['usa premium subscription', 'abonnement usa premium']],
  ['abo-usa-essentiel', ['usa essential', 'abonnement usa essentiel']],
  ['abo-usa-pro', ['usa pro subscription', 'abonnement usa pro']],
  ['calculateur-usa', ['usa calculator', 'calculateur usa', 'us calculator', 'irs calculator']],
  ['usa-guide-w2', ['w-2 guide', 'w2 guide', 'guide w-2', 'maximize your u.s. refund']],
  ['usa-guide-1099', ['1099 guide', 'guide 1099']],
  ['usa-guide-deductions', ['usa deductions guide', 'deductions & credits premium']],
  ['usa-guide-llc', ['llc guide', 'guide llc', 'small business guide']],
  ['usa-guide-audit-protection', ['audit protection when filing', 'usa audit protection']],
  ['usa-guide-irs-audit', ['irs audit guide', 'irs notices', 'guide irs']],
  ['excel-usa-autonome', ['schedule c template', 'usa self-employed excel', 'excel usa autonome']],
  ['excel-usa-locatif', ['schedule e template', 'usa rental excel', 'excel usa locatif']],
  ['excel-usa-budget', ['usa budget excel', 'excel usa budget']],
  ['excel-usa-estimates', ['estimated taxes template', 'quarterly estimates excel', 'excel usa estimates']],
  ['pack-lettres-usa', ['usa letter pack', 'pack lettres usa', '24 usa letters', 'usa letters pack']],
  ['lettres-usa-irs', ['irs letter', 'lettres irs', 'usa irs letters']],
  ['lettres-usa-employeur', ['usa employer letter', 'payroll letter', 'w-2 correction letter']],
  ['lettres-usa-proprio', ['usa landlord letter', 'usa tenant letter', 'security deposit letter']],
  ['lettres-usa-etat', ['state tax letter', 'lettres etat usa', 'state agency letter']],
  ['formation-usa', ['usa training', 'formation usa', 'usa course', 'usa video training', 'cours usa']],
  ['pack-calculateurs-finance', ['pack calculateurs finance', 'finance calculator pack', 'reer celi hypotheque pack']],
  ['calculateur-reer-celi', ['reer', 'celi', 'rrsp', 'tfsa']],
  ['calculateur-hypotheque', ['hypotheque', 'hypothécaire', 'mortgage', 'pret immobilier']],
  ['bundle-pro', ['tout-en-un', 'tout en un', 'bundle pro', 'all-in-one', 'all in one']],
  ['abo-premium', ['premium']],
  ['abo-essentiel', ['essentiel', 'essential']],
  ['abo-pro', ['abonnement pro', 'pro subscription']],
  ['pack-excel', ['pack excel', '4 templates', 'les 4 excel', 'all 4 excel']],
  ['pack-lettres', ['pack lettres', 'pack lettre', 'letter pack', '4 ensembles']],
  ['calculateur', ['calculateur', 'calculator', 'estimer mon remboursement', 'estimate my refund']],
  ['formation', ['formation', 'cours', 'course', 'training', 'module', 'video', 'lecon']],
  ['excel-autonome', ['excel autonome', 'template autonome', 'self-employed template', 'self employed template']],
  ['excel-locatif', ['excel locatif', 'template locatif', 'rental template']],
  ['excel-budget', ['budget', 'depenses', 'expense tracker']],
  ['excel-acomptes', ['acompte', 'instalment', 'installment']],
  ['lettres-arc', ['lettre arc', 'lettres arc', 'cra letter', 'agence du revenu']],
  ['lettres-rq', ['lettre rq', 'lettres rq', 'revenu quebec letter', 'lettre revenu']],
  ['lettres-employeur', ['employeur', 'employer letter']],
  ['lettres-proprio', ['proprietaire', 'proprio', 'locataire', 'landlord', 'tenant letter']],
];
function normalizeChatText(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
function chatPrice(id) {
  const p = PRODUCTS[id];
  return formatMoneyCents(p.priceCents, productCurrency(p)) + (p.recurring ? '/mois' : '');
}
function chatCurrencyNote(id, en) {
  const p = PRODUCTS[id];
  if (productCurrency(p) === 'USD') {
    return en ? ' USD, taxes included (English product; pay the CAD equivalent by Interac, or write before paying if you cannot send Interac).'
              : ' USD, taxes incluses (produit en anglais; payer l’équivalent CAD par Interac, ou écrire avant de payer si vous ne pouvez pas envoyer d’Interac).';
  }
  return en ? ' CAD, taxes included.' : ' CAD, taxes incluses.';
}
function chatReply(rawMessage, lang) {
  const en = lang === 'en';
  const t = normalizeChatText(rawMessage);
  const has = (...words) => words.some((w) => t.includes(w));
  const disclaimer = en
    ? 'Everything here is general information only, not personalized advice, with no guarantee of a refund or of not being audited. The calculator gives an estimate only and is not CRA-certified.'
    : 'Tout ici est de l\'information générale seulement, pas un conseil personnalisé, sans garantie de remboursement ni d\'absence d\'audit. Le calculateur donne une estimation seulement et n\'est pas certifié ARC.';
  const paymentLineBase = en
    ? 'Payment: Interac e-Transfer to ' + INTERAC_EMAIL + ' (autodeposit, no security question). In the transfer message, always write your order reference + your email (e.g. TEMPRO-XXXXXX — you@example.com). Delivery by email after King confirms payment (Release docs button) — no automatic delivery before payment.'
    : 'Paiement : virement Interac à ' + INTERAC_EMAIL + ' (dépôt automatique, aucune question de sécurité). Dans le message du virement, indiquez toujours votre référence de commande + votre courriel (ex. TEMPRO-XXXXXX — vous@exemple.com). Livraison par courriel après confirmation du paiement par King (bouton Release docs) — aucune livraison automatique avant le paiement.';
  const paymentLine = paymentLineBase + (stripeConfigured() ? (en ? ' Or pay by card via Stripe: the Stripe button appears after you submit your order on this site (same email, keep your reference).' : ' Ou payez par carte via Stripe : le bouton Stripe apparaît après l’envoi de votre commande sur ce site (même courriel, gardez votre référence).') : '');
  const contactLine = en ? 'For anything else, write to ' + OWNER_EMAIL + '.'
    : 'Pour toute autre question, écrivez à ' + OWNER_EMAIL + '.';
  const aboLine = en
    ? 'Subscriptions are manual: one Interac payment per month (Essential $29.99, PRO $59.99, Premium $129.99, taxes included), 30-day member access each time, no automatic renewal and no card charge. Premium includes the 8 PRO eBooks and the 7 online courses (marketing, real estate, investing, online store, TikTok, bookkeeping, payroll); USA Premium includes the 4 USA eBooks.'
    : 'Les abonnements sont manuels : un virement Interac par mois (Essentiel 29,99 $, PRO 59,99 $, Premium 129,99 $, taxes incluses), accès membre de 30 jours chaque fois, aucun renouvellement automatique ni prélèvement sur une carte. Premium inclut les 8 eBooks PRO et les 7 cours en ligne (marketing, immobilier, investir, boutique en ligne, TikTok, comptabilité, paie); USA Premium inclut les 4 eBooks USA.';
  const formationLine = en
    ? 'The Complete Tax Training (' + chatPrice('formation') + ' CAD, taxes included) is 6 modules of over 30 minutes each: narrated video lessons (commented slides, in French and English) plus detailed written modules, 365-day access.'
    : 'La Formation impôts complète (' + chatPrice('formation') + ' CAD, taxes incluses) comprend 6 modules de plus de 30 minutes chacun : leçons vidéo narrées (diapositives commentées, en français et en anglais) + modules écrits détaillés, accès 365 jours.';

  if (/\b\d{3}[- ]?\d{3}[- ]?\d{3}\b/.test(rawMessage)) {
    return en
      ? 'Please do not send your SIN (***-***-***) or other sensitive numbers in this chat — they are not needed here. ' + contactLine
      : 'Ne transmettez pas votre NAS (***-***-***) ni d\'autres numéros sensibles dans ce clavardage — ils ne sont pas nécessaires ici. ' + contactLine;
  }
  if (has('politique de remboursement', 'refund policy', 'annuler', 'annulation', 'cancel', 'rembourser mon achat', 'refund my purchase', 'refund my order')) {
    return en
      ? 'For a refund or cancellation request about an order, please write to ' + OWNER_EMAIL + ' with your order reference and we will reply by email. No refund is guaranteed.'
      : 'Pour une demande de remboursement ou d\'annulation d\'une commande, écrivez à ' + OWNER_EMAIL + ' avec votre référence de commande et nous répondrons par courriel. Aucun remboursement n\'est garanti.';
  }
  if (has('garanti', 'guarantee', 'conseil personnalise', 'personalized advice', 'personal advice',
    'ma situation', 'my situation', 'combien je vais recevoir', 'how much will i get',
    'how much will i receive', 'devrais-je', 'should i', 'mon cas', 'my case', 'fais mes impots', 'do my taxes', 'produire ma declaration')) {
    return disclaimer + ' ' + (en
      ? 'I can only help with TEMPRO products, prices, Interac payment and delivery. '
      : 'Je peux seulement aider avec les produits TEMPRO, les prix, le paiement Interac et la livraison. ') + contactLine;
  }
  if (has('abonnement', 'subscription', 'mensuel', 'monthly', 'renouvel', 'renew')) {
    return aboLine + '\n' + paymentLine;
  }
  const specificEbookCourse = has('entreprise','marketing','immobilier','investir','investissement','reer','celi','bourse','locatif','flip','bundle','usa','tax & business','make money','vendre en ligne','real estate','investing','impot','formation','tax training','tiktok','boutique','e-commerce','ecommerce','comptabilite','bookkeeping','paie','payroll');
  if (!specificEbookCourse && has('ebook', 'e-book', 'livre numerique', 'livre electronique')) {
    return (en
      ? 'TEMPRO premium eBooks (read online with no download needed, plus optional EPUB + PDF downloads, by email after payment is confirmed): Canada FR/EN, taxes included — Business ' + chatPrice('ebook-pro-entreprise') + ', Selling Online/Marketing ' + chatPrice('ebook-pro-marketing') + ', Real Estate Pro ' + chatPrice('ebook-pro-immobilier') + ', Investing RRSP/TFSA ' + chatPrice('ebook-pro-investir') + ', Online Store/E-Commerce ' + chatPrice('ebook-pro-vente-en-ligne') + ', TikTok ' + chatPrice('ebook-pro-tiktok') + ', Bookkeeping ' + chatPrice('ebook-pro-comptabilite') + ', Québec Payroll ' + chatPrice('ebook-pro-paie') + ', all-8 bundle ' + chatPrice('bundle-ebooks-pro') + ' CAD (value $679.92). USA English, USD taxes included — Tax & Business Playbook ' + chatPrice('ebook-usa-tax-business') + ', Make Money Online ' + chatPrice('ebook-usa-make-money') + ', Marketing That Sells ' + chatPrice('ebook-usa-marketing') + ', Real Estate Investing ' + chatPrice('ebook-usa-immobilier') + ', all-4 bundle ' + chatPrice('bundle-ebooks-usa') + ' USD (value $339.96). One currency per order. General information only, no guarantee.\n'
      : 'eBooks premium TEMPRO (lecture en ligne sans télécharger, plus téléchargements optionnels EPUB + PDF, par courriel après confirmation du paiement) : Canada FR/EN, taxes incluses — Entreprise ' + chatPrice('ebook-pro-entreprise') + ', Vendre en ligne/marketing ' + chatPrice('ebook-pro-marketing') + ', Immobilier pro ' + chatPrice('ebook-pro-immobilier') + ', Investir REER/CELI ' + chatPrice('ebook-pro-investir') + ', Boutique en ligne/e-commerce ' + chatPrice('ebook-pro-vente-en-ligne') + ', TikTok ' + chatPrice('ebook-pro-tiktok') + ', Comptabilité ' + chatPrice('ebook-pro-comptabilite') + ', Paie au Québec ' + chatPrice('ebook-pro-paie') + ', bundle des 8 ' + chatPrice('bundle-ebooks-pro') + ' CAD (valeur 679,92 $). USA en anglais, USD taxes incluses — Tax & Business Playbook ' + chatPrice('ebook-usa-tax-business') + ', Make Money Online ' + chatPrice('ebook-usa-make-money') + ', Marketing That Sells ' + chatPrice('ebook-usa-marketing') + ', Real Estate Investing ' + chatPrice('ebook-usa-immobilier') + ', bundle des 4 ' + chatPrice('bundle-ebooks-usa') + ' USD (valeur 339,96 $). Une devise par commande. Information générale seulement, aucune garantie.\n') + paymentLine;
  }
  if (!specificEbookCourse && has('cours en ligne', 'online course', 'cours video', 'video course', 'cours', 'courses')) {
    return (en
      ? 'TEMPRO online courses (CAD, taxes included): each course = narrated video modules only, every module over 30 minutes (marketing/real estate/investing: 4 modules; online store/TikTok/bookkeeping/payroll: 8 modules; PRO eBooks are separate products) FR/EN with subtitles (commented slides, no human presenter), 365-day player access. Selling Online & Digital Marketing ' + chatPrice('cours-marketing') + ', Real Estate Pro ' + chatPrice('cours-immobilier') + ', Investing RRSP/TFSA/Stocks ' + chatPrice('cours-investir') + ', Online Store/E-Commerce ' + chatPrice('cours-vente-en-ligne') + ', TikTok ' + chatPrice('cours-tiktok') + ', Bookkeeping ' + chatPrice('cours-comptabilite') + ', Québec Payroll ' + chatPrice('cours-paie') + ', all-7 bundle ' + chatPrice('bundle-cours-pro') + ' CAD (value $2,599.93). Also included in Premium subscription and the PRO All-in-One. General information only, no guarantee.\n'
      : 'Cours en ligne TEMPRO (CAD, taxes incluses) : chaque cours = modules vidéo narrés seulement, chaque module de plus de 30 minutes (marketing/immobilier/investir : 4 modules; boutique en ligne/TikTok/comptabilité/paie : 8 modules; les eBooks PRO sont des produits séparés) FR/EN avec sous-titres (diapositives commentées, pas de présentateur humain), accès lecteur 365 jours. Vendre en ligne & marketing digital ' + chatPrice('cours-marketing') + ', Immobilier pro ' + chatPrice('cours-immobilier') + ', Investir REER/CELI/bourse ' + chatPrice('cours-investir') + ', Boutique en ligne/e-commerce ' + chatPrice('cours-vente-en-ligne') + ', TikTok ' + chatPrice('cours-tiktok') + ', Comptabilité ' + chatPrice('cours-comptabilite') + ', Paie au Québec ' + chatPrice('cours-paie') + ', bundle des 7 ' + chatPrice('bundle-cours-pro') + ' CAD (valeur 2 599,93 $). Aussi inclus dans l’abonnement Premium et le tout-en-un PRO. Information générale seulement, aucune garantie.\n') + paymentLine;
  }
  for (const [id, keywords] of CHAT_KEYWORDS) {
    if (has(...keywords)) {
      const p = PRODUCTS[id];
      const extra = id === 'formation' ? '\n' + formationLine
        : id === 'formation-usa'
          ? (en ? '\n4 modules of over 30 minutes each: narrated video lessons (commented slides, English voice-over) plus detailed written modules, 365-day access. General information only, not tax advice.'
                : '\n4 modules de plus de 30 minutes chacun : leçons vidéo narrées (diapositives commentées, voix off en anglais) + modules écrits détaillés, accès 365 jours. Information générale seulement.')
        : (id === 'calculateur-reer-celi' || id === 'calculateur-hypotheque' || id === 'pack-calculateurs-finance')
          ? (en ? '\n30-day access, printable PDF report + optional email report. Projection/estimate only, not personalized financial advice, not a loan approval.'
                : '\nAccès 30 jours, rapport imprimable en PDF + envoi par courriel en option. Projection/estimation seulement, pas un avis financier personnalisé ni une approbation de prêt.')
        : id === 'calculateur'
          ? (en ? '\n30-day access, printable PDF report (print to PDF) + optional email report. Estimate only, not CRA-certified.'
                : '\nAccès 30 jours, rapport imprimable en PDF + envoi du rapport par courriel en option. Estimation seulement, pas certifié ARC.')
          : (p.kind === 'ebook' || p.kind === 'ebook-usa' || p.kind === 'pack-ebooks' || p.kind === 'pack-ebooks-usa')
            ? (en ? '\nPremium eBook: read it online, no download needed (FR/EN toggle for Canada eBooks, English for USA eBooks), with optional EPUB + PDF downloads, by email after King confirms your Interac payment. General information only, no guarantee.'
                  : '\neBook premium : lecture en ligne sans télécharger (bascule FR/EN pour les eBooks Canada, anglais pour les USA), avec téléchargements optionnels EPUB + PDF, par courriel après confirmation de votre paiement Interac par King. Information générale seulement, aucune garantie.')
          : id === 'bundle-cours-pro'
            ? (en ? '\nAll 7 online courses (video lessons only, every module over 30 minutes): marketing/real estate/investing 4 modules each; online store/TikTok/bookkeeping/payroll 8 modules each, narrated FR/EN with subtitles (commented slides — no human presenter), 365-day player access by email after payment is confirmed. eBooks sold separately. General information only, no guarantee.'
                  : '\nLes 7 cours en ligne (leçons vidéo seulement, chaque module de plus de 30 minutes) : marketing/immobilier/investir 4 modules chacun; boutique en ligne/TikTok/comptabilité/paie 8 modules chacun, narrés FR/EN avec sous-titres (diapositives commentées — pas de présentateur humain), accès lecteur 365 jours par courriel après confirmation du paiement. eBooks vendus séparément. Information générale seulement, aucune garantie.')
          : (p.kind === 'cours-pro')
            ? (en ? '\nOnline course (video lessons only): ' + COURS_PRO[id].modules.length + ' narrated video modules of over 30 minutes each' + ' (commented slides, FR and EN, subtitles — no human presenter), 365-day player access by email after payment is confirmed. General information only, no guarantee.'
                  : '\nCours en ligne (leçons vidéo seulement) : ' + COURS_PRO[id].modules.length + ' modules vidéo narrés de plus de 30 minutes chacun' + ' (diapositives commentées, FR et EN, sous-titres — pas de présentateur humain), accès lecteur 365 jours par courriel après confirmation du paiement. Information générale seulement, aucune garantie.')
          : p.tier ? '\n' + aboLine : '';
      return (en ? p.nameEn : p.name) + ' — ' + chatPrice(id) + chatCurrencyNote(id, en) + extra + '\n' + paymentLine + '\n' + disclaimer;
    }
  }
  if (has('usa', 'u.s.', 'irs', 'w-2', '1099', 'llc', 'schedule c', 'schedule e')) {
    return (en
      ? 'TEMPRO USA premium (USD, taxes included, English): 6 guides (bundle $299.99), USA Refund Calculator $49.99 (30 days, estimate only), 4 USA Excel templates (pack $149.99), USA letter templates IRS/Employer/Landlord-Tenant/State $34.99 each (4-set pack $89.99), USA Tax Training $299.99 (4 narrated video modules EN of over 30 minutes each + written, 365 days), USA eBooks EPUB+PDF (Tax & Business $89.99, Make Money Online $79.99, Marketing That Sells $79.99, Real Estate Investing $89.99, all-4 bundle $219.99), USA subscriptions $29.99/$59.99/$119.99 per month (Premium includes the 4 USA eBooks), USA All-in-One $549.99 (includes the 4 USA eBooks). General information only, not tax advice, no refund/audit guarantee.\n'
      : 'TEMPRO USA premium (USD, taxes incluses, en anglais) : 6 guides (bundle 299,99 $), calculateur USA 49,99 $ (30 jours, estimation seulement), 4 templates Excel USA (pack 149,99 $), lettres USA IRS/Employeur/Propriétaire-locataire/État 34,99 $ chaque (pack des 4 : 89,99 $), formation USA 299,99 $ (4 modules vidéo narrés EN de plus de 30 minutes chacun + écrits, 365 jours), eBooks USA EPUB+PDF (Tax & Business 89,99 $, Make Money Online 79,99 $, Marketing That Sells 79,99 $, Real Estate Investing 89,99 $, bundle des 4 : 219,99 $), abonnements USA 29,99 $/59,99 $/119,99 $ par mois (Premium inclut les 4 eBooks USA), tout-en-un USA 549,99 $ (inclut les 4 eBooks USA). Information générale seulement, pas un avis fiscal, aucune garantie.\n') + paymentLine;
  }
  if (has('excel', 'template', 'modele excel', 'spreadsheet')) {
    return (en
      ? 'Excel templates (taxes included): Self-Employed ' + chatPrice('excel-autonome') + ', Rental ' + chatPrice('excel-locatif') +
        ', Budget ' + chatPrice('excel-budget') + ', Instalments ' + chatPrice('excel-acomptes') +
        ', or the 4-template pack ' + chatPrice('pack-excel') + '.\n'
      : 'Templates Excel (taxes incluses) : Autonome ' + chatPrice('excel-autonome') + ', Locatif ' + chatPrice('excel-locatif') +
        ', Budget ' + chatPrice('excel-budget') + ', Acomptes ' + chatPrice('excel-acomptes') +
        ', ou le pack des 4 templates ' + chatPrice('pack-excel') + '.\n') + paymentLine;
  }
  if (has('lettre', 'letter')) {
    return (en
      ? 'Letter template sets (taxes included): Canada — CRA, Revenu Québec, Employer, Landlord/Tenant, ' + chatPrice('lettres-arc') +
        ' CAD each, 4-set pack ' + chatPrice('pack-lettres') + ' CAD. USA (English, USD) — IRS, Employer/Payroll, Landlord/Tenant, State Tax Agency, ' +
        chatPrice('lettres-usa-irs') + ' USD each, 4-set pack ' + chatPrice('pack-lettres-usa') + ' USD. One currency per order.\n'
      : 'Modèles de lettres (taxes incluses) : Canada — ARC, Revenu Québec, Employeur, Propriétaire/locataire, ' + chatPrice('lettres-arc') +
        ' CAD chaque, pack des 4 ' + chatPrice('pack-lettres') + ' CAD. USA (en anglais, USD) — IRS, Employeur/paie, Propriétaire/locataire, agence fiscale d’État, ' +
        chatPrice('lettres-usa-irs') + ' USD chaque, pack des 4 ' + chatPrice('pack-lettres-usa') + ' USD. Une devise par commande.\n') + paymentLine;
  }
  if (has('prix', 'price', 'combien', 'cout', 'cost', 'liste', 'list', 'catalogue', 'catalog',
    'produits', 'products', 'offrez', 'offer', 'quels produits')) {
    const list = Object.values(PRODUCTS).map((p) =>
      '• ' + (en ? p.nameEn : p.name) + ' — ' + chatPrice(p.id) + ' ' + productCurrency(p)).join('\n');
    return (en ? 'TEMPRO catalogue (Canada CAD + USA USD, taxes included; one currency per order):\n' : 'Catalogue TEMPRO (Canada CAD + USA USD, taxes incluses; une devise par commande) :\n') +
      list + '\n' + aboLine + '\n' + paymentLine;
  }
  if (has('stripe', 'interac', 'payer', 'paiement', 'virement', 'pay', 'payment', 'e-transfer', 'etransfer', 'carte de credit', 'credit card')) {
    return paymentLine + '\n' + (en
      ? 'Place your order on this site first to get your TEMPRO-XXXXXX reference, then send the exact total shown.'
      : 'Passez d\'abord votre commande sur ce site pour obtenir votre référence TEMPRO-XXXXXX, puis envoyez le total exact affiché.');
  }
  if (has('livraison', 'delai', 'recevoir', 'quand', 'delivery', 'when', 'receive', 'instant', 'acces', 'access')) {
    return (en
      ? 'Delivery is by email after King confirms your Interac payment (Release docs button): download links valid 14 days, calculator 30 days (bundle: 1 year), training 365 days, subscription member page 30 days. No automatic delivery before payment.\n'
      : 'La livraison se fait par courriel après confirmation de votre paiement Interac par King (bouton Release docs) : liens de téléchargement valides 14 jours, calculateur 30 jours (bundle : 1 an), formation 365 jours, page membre d\'abonnement 30 jours. Aucune livraison automatique avant le paiement.\n') + paymentLine;
  }
  if (has('commander', 'acheter', 'order', 'buy', 'comment ca marche', 'how it works', 'how do i')) {
    return en
      ? 'To order: 1) choose your product(s) on this site and submit the order form to get your TEMPRO-XXXXXX reference; 2) send the Interac e-Transfer for the exact total to ' + INTERAC_EMAIL + ' (autodeposit) with your reference + email in the transfer message; 3) after King confirms payment, your access/download links arrive by email.'
      : 'Pour commander : 1) choisissez votre ou vos produits sur ce site et envoyez le formulaire pour obtenir votre référence TEMPRO-XXXXXX; 2) envoyez le virement Interac du total exact à ' + INTERAC_EMAIL + ' (dépôt automatique) avec votre référence + votre courriel dans le message du virement; 3) après confirmation du paiement par King, vos liens d\'accès/téléchargement arrivent par courriel.';
  }
  if (has('taxe', 'tax', 'tps', 'tvq', 'gst', 'qst', 'incluse', 'included')) {
    return en
      ? 'Yes — every TEMPRO price includes taxes: Canada products in CAD, USA products in USD, subscriptions included (manual monthly Interac, one currency per order).'
      : 'Oui — tous les prix TEMPRO incluent les taxes : produits Canada en CAD, produits USA en USD, abonnements compris (Interac manuel mensuel, une devise par commande).';
  }
  if (has('contact', 'courriel', 'email', 'telephone', 'phone', 'joindre', 'reach')) {
    return en
      ? 'You can reach TEMPRO by email at ' + OWNER_EMAIL + '. Access links are delivered to the email you give when ordering, after payment is confirmed.'
      : 'Vous pouvez joindre TEMPRO par courriel à ' + OWNER_EMAIL + '. Les liens d\'accès sont livrés au courriel indiqué lors de la commande, après confirmation du paiement.';
  }
  if (/^\s*(bonjour|salut|bonsoir|hello|hi|hey)\b/.test(t) || has('merci', 'thank')) {
    return en
      ? 'Hello! I can help with TEMPRO: the calculator, Excel templates, training and online courses (narrated videos FR/EN), premium eBooks (EPUB + PDF), letter templates, subscriptions and the all-in-one bundle, plus Interac payment and delivery. What would you like to know?'
      : 'Bonjour! Je peux vous aider avec TEMPRO : calculateur, templates Excel, formation et cours en ligne (vidéos narrées FR/EN), eBooks premium (EPUB + PDF), modèles de lettres, abonnements et bundle tout-en-un, plus le paiement Interac et la livraison. Que voulez-vous savoir?';
  }
  if (has('impot', 'tax return', 'declaration', 'deduction', 'credit', 'revenu', 'income', 'arc', 'cra', 'revenu quebec')) {
    return (en
      ? 'TEMPRO sells digital tax tools: refund calculator, Excel templates, a complete training (narrated videos FR/EN + written modules), letter templates, monthly subscriptions and an all-in-one bundle — prices taxes included. Tell me what you need and I will give you the matching product and price. '
      : 'TEMPRO vend des outils fiscaux numériques : calculateur de remboursement, templates Excel, formation complète (vidéos narrées FR/EN + modules écrits), modèles de lettres, abonnements mensuels et bundle tout-en-un — prix taxes incluses. Dites-moi ce qu\'il vous faut et je vous donnerai le produit et le prix correspondants. ') + disclaimer;
  }
  return en
    ? 'Sorry, I can only answer questions about TEMPRO: products and prices (taxes included), the calculator, Excel templates, training, letters, subscriptions, the all-in-one bundle, Interac payment to ' + INTERAC_EMAIL + ', and delivery after payment confirmation. ' + contactLine
    : 'Désolé, je peux seulement répondre aux questions sur TEMPRO : produits et prix (taxes incluses), calculateur, templates Excel, formation, lettres, abonnements, bundle tout-en-un, paiement Interac à ' + INTERAC_EMAIL + ' et livraison après confirmation du paiement. ' + contactLine;
}
function handleChat(req, res) {
  return readJsonBody(req, res, (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'Requête invalide.' });
    }
    if (honeypotTripped(payload)) { recordSuspicious(req, 'honeypot'); return sendJson(res, 400, SECURITY_GENERIC); }
    if (containsAttack(payload, 0)) { recordSuspicious(req, 'attack_pattern'); return sendJson(res, 400, SECURITY_GENERIC); }
    const lang = payload.lang === 'en' ? 'en' : 'fr';
    const message = typeof payload.message === 'string' ? payload.message.trim() : '';
    if (!message || message.length > 500) {
      return sendJson(res, 400, {
        ok: false,
        error: lang === 'en' ? 'Message required (500 characters maximum).' : 'Message requis (500 caractères maximum).',
      });
    }
    return sendJson(res, 200, { ok: true, reply: chatReply(message, lang) });
  });
}

// --- Static + routing -------------------------------------------------------
function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  let decoded;
  try { decoded = decodeURIComponent(rel); }
  catch { res.writeHead(400, securityHeaders()); return res.end('Bad request'); }
  const filePath = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, securityHeaders());
    return res.end('Forbidden');
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { ...securityHeaders(), 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html lang="fr"><meta charset="utf-8"><title>Page introuvable</title><p>Page introuvable. <a href="/">Retour à TEMPRO</a></p>');
    }
    const type = MIME[path.extname(filePath).toLowerCase()];
    if (!type) { res.writeHead(404, securityHeaders()); return res.end('Not found'); }
    res.writeHead(200, {
      ...securityHeaders(), 'Content-Type': type,
      'Content-Length': stat.size, 'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}
const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { res.writeHead(400, securityHeaders()); return res.end('Bad request'); }
  const pathname = url.pathname;
  if (isProbePath(pathname)) {
    recordSuspicious(req, 'path_probe');
    return sendJson(res, 404, { ok: false, error: 'Introuvable.' });
  }
  if (pathname.startsWith('/api/') && isBlocked(req)) {
    return sendJson(res, 429, { ok: false, error: 'Trop de requêtes suspectes. Réessayez plus tard.' });
  }
  if (pathname.startsWith('/api/') && rateLimited(req, res, 'api', 600, 10 * 60 * 1000)) return;

  if (req.method === 'GET' && pathname === '/') adminDb.incVisit(req.headers['x-forwarded-for']||req.socket.remoteAddress,pathname);
  if (pathname === '/admin' || pathname === '/admin-stats') {
    req.url = '/admin-stats.html'; return serveStatic(req, res, '/admin-stats.html');
  }
  if (pathname === '/api/admin/stats') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'admin', 20, 15 * 60 * 1000)) return;
    return readJsonBody(req, res, async (payload) => {
      if (!process.env.ADMIN_PASSWORD) return sendJson(res, 503, { ok: false, error: 'ADMIN_PASSWORD non configuré' });
      if (!adminDb.checkPassword(payload && payload.password)) return sendJson(res, 401, { ok: false, error: 'Mot de passe admin invalide' });
      return sendJson(res, 200, await adminDb.stats());
    });
  }
  if (pathname === '/health') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    let placeholder = null;
    try { placeholder = loadContent().placeholders.length > 0; } catch { placeholder = null; }
    return sendJson(res, 200, {
      ok: true, storage: 'email_only', orders_stored: false, admin_db: adminDb.mode, visits_counter: true,
      email_configured: emailjsConfigured(), chat: true,
      release_configured: releaseConfigured(), stripe_configured: stripeConfigured(), stripe_business_name: stripeBusinessName(), content_placeholder: placeholder,
      videos_configured: videosConfigured(),
      videos_count: loadVideos() ? Object.keys(loadVideos().files).length : 0,
    });
  }
  if (pathname === '/api/products') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    return sendJson(res, 200, {
      ok: true, currency: 'CAD', taxesIncluded: true, currencies: ['CAD', 'USD'],
      products: Object.values(PRODUCTS).map((p) => ({
        id: p.id, name: p.name, nameEn: p.nameEn, kind: p.kind, currency: productCurrency(p),
        price: p.priceCents / 100,
        priceFormatted: formatMoneyCents(p.priceCents, productCurrency(p)) + (p.recurring ? '/mois' : ''),
        recurring: p.recurring || null,
      })),
    });
  }
  if (pathname === '/api/order') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'order', 10, 15 * 60 * 1000)) return;
    return handleOrder(req, res);
  }
  if (pathname === '/api/chat') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'chat', 20, 60 * 1000)) return;
    return handleChat(req, res);
  }
  if (pathname === '/api/calc-usa') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'calc', 60, 15 * 60 * 1000)) return;
    return handleCalcUsaApi(req, res);
  }
  if (pathname === '/api/calc-reer-celi') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'calc', 60, 15 * 60 * 1000)) return;
    return handleFinanceApi('calc-reer', req, res);
  }
  if (pathname === '/api/calc-hypotheque') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'calc', 60, 15 * 60 * 1000)) return;
    return handleFinanceApi('calc-hypo', req, res);
  }
  if (pathname === '/api/calc') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'calc', 60, 15 * 60 * 1000)) return;
    return handleCalcApi(req, res);
  }
  if (pathname === '/release') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'release', 30, 15 * 60 * 1000)) return;
    return handleReleaseGet(req, res, url);
  }
  if (pathname === '/release/confirm') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'release', 30, 15 * 60 * 1000)) return;
    return handleReleaseConfirm(req, res);
  }
  if (pathname === '/download') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'download', 120, 15 * 60 * 1000)) return;
    return handleDownload(req, res, url);
  }
  if (pathname === '/lire') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleLire(req, res, url);
  }
  if (pathname === '/connexion' || pathname === '/login' || pathname === '/signin') {
    if (rateLimited(req, res, 'login', 30, 15 * 60 * 1000)) return;
    if (req.method === 'GET') return handleLoginGet(req, res, url);
    if (req.method === 'POST') return handleLoginPost(req, res);
    return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
  }
  if (pathname === '/deconnexion' || pathname === '/logout') {
    res.writeHead(303, {...securityHeaders(), Location: '/', 'Cache-Control': 'no-store', 'Set-Cookie': 'tempro_member=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'}); return res.end();
  }
  if (pathname === '/membre' || pathname === '/dashboard') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleMember(req, res, url);
  }
  if (pathname === '/calculateur') {
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    if (req.method === 'GET') return handleCalcGet(req, res, url);
    if (req.method === 'POST') return handleCalcPost(req, res, url);
    return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
  }
  if (pathname === '/calculateur-usa' || pathname === '/calculator-usa') {
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    if (req.method === 'GET') return handleCalcUsaGet(req, res, url);
    if (req.method === 'POST') return handleCalcUsaPost(req, res, url);
    return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
  }
  if (pathname === '/calculateur-reer-celi' || pathname === '/rrsp-tfsa-calculator') {
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    if (req.method === 'GET') return handleFinanceGet('calc-reer', req, res, url);
    if (req.method === 'POST') return handleFinancePost('calc-reer', req, res, url);
    return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
  }
  if (pathname === '/calculateur-hypotheque' || pathname === '/mortgage-calculator') {
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    if (req.method === 'GET') return handleFinanceGet('calc-hypo', req, res, url);
    if (req.method === 'POST') return handleFinancePost('calc-hypo', req, res, url);
    return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
  }
  if (pathname === '/cours-usa' || pathname === '/usa-training') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleCoursUsaIndex(req, res, url);
  }
  const moduleUsaMatch = /^\/cours-usa\/module-([1-4])$/.exec(pathname);
  if (moduleUsaMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleCoursUsaModule(req, res, url, Number(moduleUsaMatch[1]));
  }
  const coursProMatch = /^\/cours-(marketing|immobilier|investir|vente-en-ligne|tiktok|comptabilite|paie)$/.exec(pathname);
  if (coursProMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleCoursProIndex(req, res, url, 'cours-' + coursProMatch[1]);
  }
  if (pathname === '/cours') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleCoursIndex(req, res, url);
  }
  const moduleMatch = /^\/cours\/module-([1-6])$/.exec(pathname);
  if (moduleMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'access', 120, 15 * 60 * 1000)) return;
    return handleCoursModule(req, res, url, Number(moduleMatch[1]));
  }
  const videoUsaMatch = /^\/video\/usa-module-([1-4])-en\.mp4$/.exec(pathname);
  if (videoUsaMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'video', 600, 15 * 60 * 1000)) return;
    return handleVideoUsa(req, res, url, Number(videoUsaMatch[1]));
  }
  const videoCoursProMatch = /^\/video\/(marketing|immobilier|investir|vente-en-ligne|tiktok|comptabilite|paie)-module-([1-8])-(fr|en)\.mp4$/.exec(pathname);
  if (videoCoursProMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'video', 600, 15 * 60 * 1000)) return;
    return handleVideoCoursPro(req, res, url, 'cours-' + videoCoursProMatch[1],
      Number(videoCoursProMatch[2]), videoCoursProMatch[3]);
  }
  const videoMatch = /^\/video\/module-([1-6])-(fr|en)\.mp4$/.exec(pathname);
  if (videoMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Méthode non permise.' });
    if (rateLimited(req, res, 'video', 600, 15 * 60 * 1000)) return;
    return handleVideo(req, res, url, Number(videoMatch[1]), videoMatch[2]);
  }
  if (pathname.startsWith('/api/') || pathname.startsWith('/video/') || pathname.startsWith('/cours/') || pathname.startsWith('/cours-usa/')) {
    return sendJson(res, 404, { ok: false, error: 'Route introuvable.' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, securityHeaders());
    return res.end('Method not allowed');
  }
  return serveStatic(req, res, pathname);
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('TEMPRO en écoute sur http://' + HOST + ':' + PORT);
  });
}
module.exports = {
  server, PRODUCTS, EXCEL_IDS, LETTRES_IDS, ITEM_FILES, entitlementsFor, tierScope,
  validateOrder, buildOrderResponse, formatCAD, chatReply, emailjsConfigured, stripeConfigured, stripeBusinessName, stripeCheckoutParams, createStripeCheckoutSession,
  signToken, verifyToken, releaseConfigured, estimateTax, estimateTaxUSA, buildClientLinks, productCurrency, formatMoneyCents, USA_GUIDE_IDS, EXCEL_USA_IDS,
  loadVideos, videoEntry, videoEntryByName, videosConfigured, decryptedVideoRange,
  estimateReerCeli, estimateHypotheque, LETTRES_USA_IDS, EBOOK_CAD_IDS, EBOOK_USA_IDS,
  COURS_PRO, COURS_PRO_IDS, filesForItem, contentFileFor,
  EBOOK_IDS, ebookLangs, ebookAccess, parseEpub, sanitizeEpubXhtml,
  videosLayout, readVideosSync, readVideos,
};

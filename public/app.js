'use strict';
/* TEMPRO front-end: cart, order form, FR/EN toggle, promo, chat.
   No inline scripts/styles (CSP 'self'). Prices here are display-only;
   the server always recomputes totals. */
const PRODUCTS = {
  'calculateur': { name: 'Calculateur remboursement PRO (30 jours)', nameEn: 'PRO Refund Calculator (30 days)', price: 49.99 },
  'calculateur-reer-celi': { name: 'Calculateur REER / CELI PRO (30 jours)', nameEn: 'RRSP / TFSA Calculator PRO (30 days)', price: 39.99 },
  'calculateur-hypotheque': { name: 'Calculateur hypothécaire PRO (30 jours)', nameEn: 'Mortgage Calculator PRO (30 days)', price: 39.99 },
  'pack-calculateurs-finance': { name: 'Pack calculateurs finance — REER/CELI + hypothèque', nameEn: 'Finance Calculator Pack — RRSP/TFSA + Mortgage', price: 64.99 },
  'excel-autonome': { name: 'Template Excel — Travailleur autonome', nameEn: 'Excel Template — Self-Employed', price: 59.99 },
  'excel-locatif': { name: 'Template Excel — Revenus locatifs', nameEn: 'Excel Template — Rental Income', price: 59.99 },
  'excel-budget': { name: 'Template Excel — Budget et dépenses', nameEn: 'Excel Template — Budget & Expenses', price: 44.99 },
  'excel-acomptes': { name: 'Template Excel — Acomptes provisionnels', nameEn: 'Excel Template — Tax Instalments', price: 44.99 },
  'pack-excel': { name: 'Pack Excel — Les 4 templates', nameEn: 'Excel Pack — All 4 Templates', price: 149.99 },
  'formation': { name: 'Formation impôts complète (vidéos FR/EN + écrit)', nameEn: 'Complete Tax Training (FR/EN videos + written)', price: 349.99 },
  'lettres-arc': { name: 'Modèles de lettres — ARC', nameEn: 'Letter Templates — CRA', price: 29.99 },
  'lettres-rq': { name: 'Modèles de lettres — Revenu Québec', nameEn: 'Letter Templates — Revenu Québec', price: 29.99 },
  'lettres-employeur': { name: 'Modèles de lettres — Employeur', nameEn: 'Letter Templates — Employer', price: 29.99 },
  'lettres-proprio': { name: 'Modèles de lettres — Propriétaire / locataire', nameEn: 'Letter Templates — Landlord / Tenant', price: 29.99 },
  'pack-lettres': { name: 'Pack lettres — Les 4 ensembles', nameEn: 'Letter Pack — All 4 Sets', price: 79.99 },
  'abo-essentiel': { name: 'Abonnement Essentiel — 1 mois', nameEn: 'Essential Subscription — 1 month', price: 29.99, per: true },
  'abo-pro': { name: 'Abonnement PRO — 1 mois', nameEn: 'PRO Subscription — 1 month', price: 59.99, per: true },
  'abo-premium': { name: 'Abonnement Premium — 1 mois', nameEn: 'Premium Subscription — 1 month', price: 129.99, per: true },
  'bundle-pro': { name: 'Tout-en-un PRO', nameEn: 'PRO All-in-One', price: 999.99 },
  'ebook-pro-entreprise': { name: 'eBook PRO — Entreprise (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Business (EPUB + PDF FR/EN)', price: 89.99 },
  'ebook-pro-marketing': { name: 'eBook PRO — Vendre en ligne (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Selling Online (EPUB + PDF FR/EN)', price: 79.99 },
  'ebook-pro-immobilier': { name: 'eBook PRO — Immobilier pro (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Real Estate Pro (EPUB + PDF FR/EN)', price: 89.99 },
  'ebook-pro-investir': { name: 'eBook PRO — Investir REER/CELI (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Investing RRSP/TFSA (EPUB + PDF FR/EN)', price: 79.99 },
  'ebook-pro-vente-en-ligne': { name: 'eBook PRO — Boutique en ligne e-commerce (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Online Store E-Commerce (EPUB + PDF FR/EN)', price: 79.99 },
  'ebook-pro-tiktok': { name: 'eBook PRO — TikTok audience et revenus (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — TikTok Audience & Income (EPUB + PDF FR/EN)', price: 79.99 },
  'ebook-pro-comptabilite': { name: 'eBook PRO — Comptabilité d’entreprise (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Business Bookkeeping (EPUB + PDF FR/EN)', price: 89.99 },
  'ebook-pro-paie': { name: 'eBook PRO — Paie au Québec (EPUB + PDF FR/EN)', nameEn: 'PRO eBook — Québec Payroll (EPUB + PDF FR/EN)', price: 89.99 },
  'bundle-ebooks-pro': { name: 'Bundle eBooks PRO — Les 8 eBooks (EPUB + PDF FR/EN)', nameEn: 'PRO eBook Bundle — All 8 eBooks (EPUB + PDF FR/EN)', price: 399.99 },
  'cours-marketing': { name: 'Cours — Vendre en ligne & marketing digital (4 vidéos FR/EN)', nameEn: 'Course — Selling Online & Digital Marketing (4 videos FR/EN)', price: 299.99 },
  'cours-immobilier': { name: 'Cours — Immobilier pro (4 vidéos FR/EN)', nameEn: 'Course — Real Estate Pro (4 videos FR/EN)', price: 299.99 },
  'cours-investir': { name: 'Cours — Investir REER/CELI/bourse (4 vidéos FR/EN)', nameEn: 'Course — Investing RRSP/TFSA/Stocks (4 videos FR/EN)', price: 299.99 },
  'cours-vente-en-ligne': { name: 'Cours — Boutique en ligne e-commerce (8 vidéos FR/EN)', nameEn: 'Course — Online Store E-Commerce (8 videos FR/EN)', price: 399.99 },
  'cours-tiktok': { name: 'Cours — TikTok audience et revenus (8 vidéos FR/EN)', nameEn: 'Course — TikTok Audience & Income (8 videos FR/EN)', price: 399.99 },
  'cours-comptabilite': { name: 'Cours — Comptabilité d’entreprise (8 vidéos FR/EN)', nameEn: 'Course — Business Bookkeeping (8 videos FR/EN)', price: 449.99 },
  'cours-paie': { name: 'Cours — Paie au Québec (8 vidéos FR/EN)', nameEn: 'Course — Québec Payroll (8 videos FR/EN)', price: 449.99 },
  'bundle-cours-pro': { name: 'Bundle cours PRO — Les 7 cours (vidéos FR/EN)', nameEn: 'PRO Course Bundle — All 7 Courses (videos FR/EN)', price: 1799.99 },
  'usa-guide-w2': { name: 'USA Guide — Maximize Your U.S. Refund: W-2 (PDF)', nameEn: 'USA Guide — Maximize Your U.S. Refund: W-2 (PDF)', price: 49.99, currency: 'USD' },
  'usa-guide-1099': { name: 'USA Guide — 1099 & Self-Employed Taxes (PDF)', nameEn: 'USA Guide — 1099 & Self-Employed Taxes (PDF)', price: 69.99, currency: 'USD' },
  'usa-guide-deductions': { name: 'USA Guide — Deductions & Credits Premium (PDF)', nameEn: 'USA Guide — Deductions & Credits Premium (PDF)', price: 59.99, currency: 'USD' },
  'usa-guide-llc': { name: 'USA Guide — Small Business & LLC Taxes (PDF)', nameEn: 'USA Guide — Small Business & LLC Taxes (PDF)', price: 79.99, currency: 'USD' },
  'usa-guide-irs-audit': { name: 'USA Guide — IRS Audit & Notices (PDF)', nameEn: 'USA Guide — IRS Audit & Notices (PDF)', price: 99.99, currency: 'USD' },
  'usa-guide-audit-protection': { name: 'USA Guide — Audit Protection When Filing (PDF)', nameEn: 'USA Guide — Audit Protection When Filing (PDF)', price: 129.99, currency: 'USD' },
  'usa-bundle-guides': { name: 'USA Premium Bundle — All 6 U.S. Guides', nameEn: 'USA Premium Bundle — All 6 U.S. Guides', price: 299.99, currency: 'USD' },
  'calculateur-usa': { name: 'USA Refund Calculator PRO (30 days)', nameEn: 'USA Refund Calculator PRO (30 days)', price: 49.99, currency: 'USD' },
  'excel-usa-autonome': { name: 'USA Excel — Self-Employed / Schedule C', nameEn: 'USA Excel — Self-Employed / Schedule C', price: 59.99, currency: 'USD' },
  'excel-usa-locatif': { name: 'USA Excel — Rental / Schedule E', nameEn: 'USA Excel — Rental / Schedule E', price: 59.99, currency: 'USD' },
  'excel-usa-budget': { name: 'USA Excel — Budget & Bills', nameEn: 'USA Excel — Budget & Bills', price: 44.99, currency: 'USD' },
  'excel-usa-estimates': { name: 'USA Excel — Quarterly Estimated Taxes', nameEn: 'USA Excel — Quarterly Estimated Taxes', price: 44.99, currency: 'USD' },
  'pack-excel-usa': { name: 'USA Excel Pack — All 4 Templates', nameEn: 'USA Excel Pack — All 4 Templates', price: 149.99, currency: 'USD' },
  'lettres-usa-irs': { name: 'USA Letter Templates — IRS', nameEn: 'USA Letter Templates — IRS', price: 34.99, currency: 'USD' },
  'lettres-usa-employeur': { name: 'USA Letter Templates — Employer & Payroll', nameEn: 'USA Letter Templates — Employer & Payroll', price: 34.99, currency: 'USD' },
  'lettres-usa-proprio': { name: 'USA Letter Templates — Landlord / Tenant', nameEn: 'USA Letter Templates — Landlord / Tenant', price: 34.99, currency: 'USD' },
  'lettres-usa-etat': { name: 'USA Letter Templates — State Tax Agency', nameEn: 'USA Letter Templates — State Tax Agency', price: 34.99, currency: 'USD' },
  'pack-lettres-usa': { name: 'USA Letter Pack — All 4 Sets', nameEn: 'USA Letter Pack — All 4 Sets', price: 89.99, currency: 'USD' },
  'formation-usa': { name: 'USA Tax Training (4 video modules EN + written)', nameEn: 'USA Tax Training (4 video modules EN + written)', price: 299.99, currency: 'USD' },
  'abo-usa-essentiel': { name: 'USA Essential Subscription — 1 month', nameEn: 'USA Essential Subscription — 1 month', price: 29.99, per: true, currency: 'USD' },
  'abo-usa-pro': { name: 'USA PRO Subscription — 1 month', nameEn: 'USA PRO Subscription — 1 month', price: 59.99, per: true, currency: 'USD' },
  'abo-usa-premium': { name: 'USA Premium Subscription — 1 month', nameEn: 'USA Premium Subscription — 1 month', price: 119.99, per: true, currency: 'USD' },
  'bundle-usa-pro': { name: 'USA All-in-One PRO', nameEn: 'USA All-in-One PRO', price: 549.99, currency: 'USD' },
  'ebook-usa-tax-business': { name: 'USA eBook — Tax & Business Playbook (EPUB + PDF)', nameEn: 'USA eBook — Tax & Business Playbook (EPUB + PDF)', price: 89.99, currency: 'USD' },
  'ebook-usa-make-money': { name: 'USA eBook — Make Money Online (EPUB + PDF)', nameEn: 'USA eBook — Make Money Online (EPUB + PDF)', price: 79.99, currency: 'USD' },
  'ebook-usa-marketing': { name: 'USA eBook — Marketing That Sells (EPUB + PDF)', nameEn: 'USA eBook — Marketing That Sells (EPUB + PDF)', price: 79.99, currency: 'USD' },
  'ebook-usa-immobilier': { name: 'USA eBook — Real Estate Investing (EPUB + PDF)', nameEn: 'USA eBook — Real Estate Investing (EPUB + PDF)', price: 89.99, currency: 'USD' },
  'bundle-ebooks-usa': { name: 'USA eBook Bundle — All 4 eBooks (EPUB + PDF)', nameEn: 'USA eBook Bundle — All 4 eBooks (EPUB + PDF)', price: 219.99, currency: 'USD' },
};
const productCurrency = (id) => (PRODUCTS[id] && PRODUCTS[id].currency) || 'CAD';
const I18N_EN = {
  navAria: 'Main navigation', navProducts: 'Products', navHow: 'How it works', navOrder: 'Order', navSignIn: 'Sign in',
  brandSub: 'Digital tax studio', heroEyebrow: 'Digital tax studio · Québec & federal',
  heroTitle: 'Your numbers.<br>Your refund.<br><span class="hero-accent">Your head start.</span>',
  heroSub: 'A tax-tool studio by a preparer: <strong>calculator</strong>, <strong>Excel templates</strong>, <strong>FR/EN video training and online courses</strong>, <strong>premium EPUB + PDF eBooks</strong> and <strong>ready-to-send letters</strong>. CAD prices, <strong>taxes included</strong>, pay by Interac.',
  heroSee: 'Explore the tools →', heroHow: 'How it works',
  heroPoint1: '✓ Taxes included, no hidden fees',
  heroPoint2: '✓ Pay by Interac e-Transfer',
  heroPoint3: '✓ Delivered by email after payment is confirmed',
  dashTitle:'Calculator preview', dashRefund:'Estimated refund', dashCalc:'Federal + Québec calculator', dashExcel:'4 Excel templates ready', dashVideo:'6 FR / EN video lessons', dashLetters:'CRA · RQ · employer letters', catCalc:'Calculator', catVideo:'Video training', catLetters:'Letters', catSub:'Subscriptions', catEbooks:'eBooks', catCours:'Online courses', productsKicker:'The toolbox', productsTitle: 'Pick your tool',
  productsSub: 'One tool at a time, a manual monthly subscription, or the all-in-one. No guarantee of a refund or of not being audited.',
  taxesIncluded: 'CAD, taxes included', usdTaxes: 'USD, taxes included', addToCart: 'Add to cart', addBundle: 'Add the all-in-one to cart',
  bundleTag: 'Best value',
  't_bundle-pro': 'PRO All-in-One',
  'd_bundle-pro': 'Calculators for 1 year (refund + RRSP/TFSA + mortgage) + all 4 Excel templates + the complete training (narrated FR/EN videos + written modules, 365 days) + all 4 letter template sets + the 7 online video courses (365 days) + all 8 separate PRO eBooks (EPUB + PDF FR/EN). One payment, all your access by email after payment is confirmed.',
  howTitle: 'How it works',
  step1Title: 'Order',
  step1Text: 'Choose your products, enter your name and email. You get an order reference (e.g. TEMPRO-XXXXXX). Nothing is stored on this site.',
  step2Title: 'Pay by Interac e-Transfer',
  step2Text: 'Send the total (taxes included) by Interac e-Transfer to <strong>ligne15000@outlook.com</strong> — autodeposit, no security question. Put your reference and email in the transfer message. Subscriptions renew manually each month, with no automatic charge.',
  step3Title: 'Get your access',
  step3Text: 'After King confirms payment, your links arrive <strong>by email</strong>: downloads (14 days), calculator (30 days, bundle 1 year), training (365 days) or subscription member page (30 days). Check your spam folder.',
  orderTitle: 'Your order',
  orderSub: 'No account to create. No data stored on this site: your order reaches us by email.',
  cartTitle: 'Cart',
  cartEmpty: 'Your cart is empty. <a href="#produits">Choose a product above.</a>',
  cartTotalLabel: 'Total (taxes included):',
  nameLabel: 'Full name', namePlaceholder: 'E.g. Marie Tremblay',
  emailLabel: 'Delivery email', emailPlaceholder: 'you@example.ca',
  emailHint: 'Your access and links will be sent to this address after payment is confirmed.',
  submitBtn: 'Confirm my order',
  formHint: 'On confirming, you will get your order reference and Interac payment instructions. Nothing is paid on this site.',
  faqTitle: 'Frequently asked questions',
  faq1q: 'How will I receive my access?',
  faq1a: 'By email, at the address in the form, after King confirms your Interac payment (Release docs button). Download links valid 14 days, calculator 30 days (1 year with the all-in-one), training 365 days, subscription member page 30 days.',
  faq2q: 'How do I pay?',
  faq2a: 'By Interac e-Transfer to <strong>ligne15000@outlook.com</strong>, autodeposit enabled. You must put your TEMPRO-XXXXXX reference and your email in the transfer message.',
  faq3q: 'Do subscriptions renew automatically?',
  faq3a: 'No. Each subscription month is a new manual Interac payment. No card charge, no automatic renewal: you only pay for the months you want.',
  faq4q: 'Is the training video or written?',
  faq4a: 'Both: 6 narrated video lessons (commented slides with voice-over, in French and English — no human presenter) + the detailed written modules. 365-day access.',
  faq5q: 'Does the calculator file my return?',
  faq5a: 'No. It is an approximate 2025 estimate from the numbers you enter, with a printable PDF report and optional email delivery. It is not CRA-certified and sends nothing to the CRA or Revenu Québec.',
  faq6q: 'Are taxes included? Any guarantee?',
  faq6a: 'Yes, all prices include taxes: Canada products in CAD, USA products in USD (one currency per order). No guarantee of a refund or of not being audited: these are tools and general information, not personalized tax advice.',
  faq7q: 'What if I received nothing?',
  faq7a: 'Check your spam folder, then write to <strong>ligne15000@outlook.com</strong> with your order reference.',
  footerTagline: '<strong>TEMPRO</strong> — Digital tax tools, Québec & federal.',
  footerContact: 'Orders and support: <a href="mailto:ligne15000@outlook.com">ligne15000@outlook.com</a>',
  footerDisclaimer: 'Important: general information only, not personalized tax, accounting or legal advice. The calculator gives an estimate and is not CRA-certified. No guarantee of a refund or of not being audited. Check current rules with the CRA and Revenu Québec, or consult a professional.',
  footerMuted: 'No order is stored on this site. Interac payment, delivery by email after payment is confirmed.',
  promoBtnAria: 'See the offer', closeAria: 'Close',
  promoTitle: '📣 PRO All-in-One — $999.99',
  promoText: 'Calculator for <strong>1 year</strong> + 4 Excel templates + <strong>narrated FR/EN video and written</strong> training + <strong>7 online courses</strong> + <strong>8 PRO eBooks EPUB + PDF</strong> + 4 letter sets, for <strong>$999.99</strong> CAD taxes included.',
  promoPoint1: '✓ Pay by Interac e-Transfer',
  promoPoint2: '✓ Access by email after payment is confirmed',
  promoPoint3: '✓ Taxes included, no hidden fees',
  promoCta: 'See the all-in-one',
  chatBtnAria: 'Open chat', chatTitle: '💬 Have a question?',
  chatWarning: '⚠ Never share your SIN (Social Insurance Number) or your banking information in this chat.',
  chatPlaceholder: 'Type your question…', chatInputAria: 'Your message', chatSend: 'Send',
  // Product cards
  'tag_calculateur': 'Featured tool', 't_calculateur': 'PRO Refund Calculator',
  'd_calculateur': 'Estimate your 2025 federal + Québec tax and refund: printable PDF report and optional email report. 30-day access. Estimate only, not CRA-certified.',
  'tag_calculateur-reer-celi': 'Finance', 't_calculateur-reer-celi': 'RRSP / TFSA Calculator PRO',
  'd_calculateur-reer-celi': 'Project your RRSP and TFSA to retirement: contributions, compound growth, RRSP tax refund and after-tax value. Printable report + email. 30-day access. Projection only.',
  'tag_calculateur-hypotheque': 'Finance', 't_calculateur-hypotheque': 'Mortgage Calculator PRO',
  'd_calculateur-hypotheque': 'Canadian monthly payment, down payment, mortgage insurance under 20% down, stress test, GDS/TDS ratios and total interest. Printable report + email. 30-day access. Estimate only.',
  'tag_pack-calculateurs-finance': 'Finance pack', 't_pack-calculateurs-finance': 'Finance Calculator Pack — RRSP/TFSA + Mortgage',
  'd_pack-calculateurs-finance': 'Both finance calculators together (30-day access each), cheaper than separately.',
  'tag_excel-autonome': 'Excel', 't_excel-autonome': 'Excel Template — Self-Employed',
  'd_excel-autonome': 'Income, deductible expenses, GST/QST and monthly tracking for the self-employed.',
  'tag_excel-locatif': 'Excel', 't_excel-locatif': 'Excel Template — Rental Income',
  'd_excel-locatif': 'Rent, expenses, interest and rental result per property, ready for your return.',
  'tag_excel-budget': 'Excel', 't_excel-budget': 'Excel Template — Budget & Expenses',
  'd_excel-budget': 'Monthly budget, expense tracking and bills to pay, easy to keep all year.',
  'tag_excel-acomptes': 'Excel', 't_excel-acomptes': 'Excel Template — Tax Instalments',
  'd_excel-acomptes': 'Calculate and track your quarterly federal and Québec instalments to avoid interest.',
  'tag_pack-excel': 'Excel pack', 't_pack-excel': 'Excel Pack — All 4 Templates',
  'd_pack-excel': 'Self-employed + rental + budget + instalments: all 4 Excel templates together, cheaper than separately.',
  'tag_formation': 'Training', 't_formation': 'Complete Tax Training',
  'd_formation': '6 narrated video modules (commented slides, in French and English) + detailed written modules with scripts. 365-day access.',
  'tag_lettres-arc': 'Letters', 't_lettres-arc': 'Letter Templates — CRA',
  'd_lettres-arc': 'Ready-to-adapt letters for the Canada Revenue Agency: requests, replies, objections.',
  'tag_lettres-rq': 'Letters', 't_lettres-rq': 'Letter Templates — Revenu Québec',
  'd_lettres-rq': 'Ready-to-adapt letters for Revenu Québec: requests, replies, disputes.',
  'tag_lettres-employeur': 'Letters', 't_lettres-employeur': 'Letter Templates — Employer',
  'd_lettres-employeur': 'Professional letters to your employer: pay, slips, leave, corrections.',
  'tag_lettres-proprio': 'Letters', 't_lettres-proprio': 'Letter Templates — Landlord / Tenant',
  'd_lettres-proprio': 'Letters for landlords and tenants: rent, repairs, notices and agreements.',
  'tag_pack-lettres': 'Letter pack', 't_pack-lettres': 'Letter Pack — All 4 Sets',
  'd_pack-lettres': 'CRA + Revenu Québec + employer + landlord/tenant: all the letter templates.',
  'tag_abo-essentiel': 'Subscription', 't_abo-essentiel': 'Essential Subscription',
  'd_abo-essentiel': 'Calculator + letter templates, 30-day member page. Manual Interac payment each month, no automatic renewal.',
  'tag_abo-pro': 'Subscription', 't_abo-pro': 'PRO Subscription',
  'd_abo-pro': 'Calculators (refund + RRSP/TFSA + mortgage) + letters + Excel templates, 30-day member page. Manual Interac payment each month, no automatic renewal.',
  usaTitle: 'USA guides, calculator & Excel templates',
  usaSub: 'Premium English PDF guides, a USD refund calculator, USA Excel templates, USA letter templates and USA video training. Prices in USD, taxes included, one currency per order. Pay the CAD equivalent by Interac, or write to us before paying if you cannot send Interac. General information only, not tax advice; no guarantee of a refund or of no IRS audit.',
  't_bundle-usa-pro': 'USA All-in-One PRO',
  'd_bundle-usa-pro': 'USA calculator for 1 year + all 6 USA premium guides + all 4 USA Excel templates + all 4 USA letter sets + USA Tax Training (4 video modules EN + written, 365 days) + all 4 USA eBooks (EPUB + PDF). One payment, access by email after payment is confirmed.',
  'tag_abo-premium': 'Subscription', 't_abo-premium': 'Premium Subscription',
  'd_abo-premium': 'Everything: calculator + letters + Excel + FR/EN video and written training + the 7 online courses (marketing, real estate, investing, online store, TikTok, bookkeeping, payroll) + all 8 PRO eBooks (EPUB + PDF), 30-day member page. Manual Interac payment each month.',
  ebooksKicker: '📚 Premium eBooks — EPUB + PDF',
  ebooksTitle: 'PRO eBooks: business, online store, TikTok, bookkeeping, payroll, real estate, investing',
  ebooksSub: 'Premium long books (60+ pages, 12,000+ words; new titles 16 chapters, 100+ pages) with checklists, workshops and examples: 📖 read online, no download needed (FR/EN toggle), plus optional EPUB + PDF downloads, by email after Interac payment is confirmed. Taxes included. General information only, no guarantee.',
  'tag_ebook-pro-entreprise': 'PRO eBook', 't_ebook-pro-entreprise': 'Business: Bookkeeping, Taxes & Sales Tax',
  'd_ebook-pro-entreprise': 'Business structure, clean books, GST/QST, deductible expenses, salary vs dividends and instalments. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-marketing': 'PRO eBook', 't_ebook-pro-marketing': 'Selling Online: Digital Marketing & Money',
  'd_ebook-pro-marketing': 'Offer, sales page, content, short video, email, ads and Interac payment. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-immobilier': 'PRO eBook', 't_ebook-pro-immobilier': 'Real Estate Pro: Rentals, Flips & Financing',
  'd_ebook-pro-immobilier': 'Property analysis, financing, Québec tenants, management, rental taxes and flipping. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-investir': 'PRO eBook', 't_ebook-pro-investir': 'Investing: RRSP, TFSA & Stocks',
  'd_ebook-pro-investir': 'TFSA, RRSP, priority order, diversified ETFs, fees, taxes and downturn psychology. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-vente-en-ligne': 'PRO eBook', 't_ebook-pro-vente-en-ligne': 'Online Store: Profitable E-Commerce',
  'd_ebook-pro-vente-en-ligne': 'Product choice, store platform, product pages, margins, payment/fraud, shipping/returns and GST/QST. 16 chapters, 100+ pages, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-tiktok': 'PRO eBook', 't_ebook-pro-tiktok': 'TikTok: Audience, Lives & Income',
  'd_ebook-pro-tiktok': 'Positioning, hooks, short scripts, filming, lives that sell and honest monetization. 16 chapters, 100+ pages, checklists and workshops, EPUB + PDF FR/EN.',
  'tag_ebook-pro-comptabilite': 'PRO eBook', 't_ebook-pro-comptabilite': 'Business Bookkeeping Without the Chaos',
  'd_ebook-pro-comptabilite': 'Chart of accounts, entries, bank reconciliation, receivables/payables, inventory, GST/QST and monthly closing. 10 chapters, EPUB + PDF FR/EN.',
  'tag_ebook-pro-paie': 'PRO eBook', 't_ebook-pro-paie': 'Québec Payroll Without the Errors',
  'd_ebook-pro-paie': 'Hiring, federal and Québec deductions, QPP/EI/QPIP, remittances, vacation, T4/RL-1 and terminations. 10 chapters, EPUB + PDF FR/EN.',
  'tag_bundle-ebooks-pro': 'eBook bundle', 't_bundle-ebooks-pro': 'PRO eBook Bundle — All 8 eBooks',
  'd_bundle-ebooks-pro': 'All 8 premium PRO eBooks: business, marketing, real estate, investing, online store, TikTok, bookkeeping and payroll (value $679.92), EPUB + PDF FR/EN.',
  'tag_ebook-usa-tax-business': 'USA eBook', 't_ebook-usa-tax-business': 'USA eBook — Tax & Business Playbook',
  'd_ebook-usa-tax-business': 'Premium English eBook: filing status, W-2/1099, deductions, LLC/S corp, payroll, IRS notices. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF.',
  'tag_ebook-usa-make-money': 'USA eBook', 't_ebook-usa-make-money': 'USA eBook — Make Money Online',
  'd_ebook-usa-make-money': 'Premium English eBook: offers, content, short video, email, ads, pricing and digital delivery. 10 chapters, 60+ pages, 12,000+ words, checklists and workshops, EPUB + PDF.',
  'tag_ebook-usa-marketing': 'USA eBook', 't_ebook-usa-marketing': 'USA eBook — Marketing That Sells',
  'd_ebook-usa-marketing': 'Premium English eBook: positioning, content/SEO, email, ads, conversion and retention for the U.S. market. 16 chapters, 100+ pages, checklists and workshops, EPUB + PDF.',
  'tag_ebook-usa-immobilier': 'USA eBook', 't_ebook-usa-immobilier': 'USA eBook — Real Estate Investing',
  'd_ebook-usa-immobilier': 'Premium English eBook: strategy, deal analysis, financing, due diligence, tenants, taxes and 1031 exits. 16 chapters, 100+ pages, checklists and workshops, EPUB + PDF.',
  'tag_bundle-ebooks-usa': 'USA eBook bundle', 't_bundle-ebooks-usa': 'USA eBook Bundle — All 4 eBooks',
  'd_bundle-ebooks-usa': 'Tax & Business + Make Money Online + Marketing That Sells + Real Estate Investing (value $339.96), EPUB + PDF in English.',
  coursKicker: '🎓 Online courses — FR/EN video lessons',
  coursTitle: 'PRO Courses: marketing, real estate, investing, online store, TikTok, bookkeeping, payroll',
  coursSub: 'Each course is narrated video modules only (every module over 30 minutes; marketing/real estate/investing: 4 modules; online store/TikTok/bookkeeping/payroll: 8 modules) (commented slides with voice-over, subtitles, in French and English — no human presenter), 365-day player access by email after payment is confirmed. PRO eBooks are separate products (eBooks section above). CAD prices, taxes included. Courses and eBooks are also included, separately, in the Premium subscription and the PRO All-in-One.',
  'tag_cours-marketing': 'Online course', 't_cours-marketing': 'Selling Online & Digital Marketing',
  'd_cours-marketing': '4 narrated FR/EN video modules: offer, content, email/ads, pricing and delivery. 365-day player access. eBook sold separately.',
  'tag_cours-immobilier': 'Online course', 't_cours-immobilier': 'Real Estate Pro: Rentals & Flips',
  'd_cours-immobilier': '4 narrated FR/EN video modules: analysis, financing, tenants/management, taxes and flipping. 365-day player access. eBook sold separately.',
  'tag_cours-investir': 'Online course', 't_cours-investir': 'Investing & Money: RRSP/TFSA/Stocks',
  'd_cours-investir': '4 narrated FR/EN video modules: TFSA, RRSP, stocks and compound interest, fees and psychology. 365-day player access. eBook sold separately.',
  'tag_cours-vente-en-ligne': 'Online course', 't_cours-vente-en-ligne': 'Online Store: Profitable E-Commerce',
  'd_cours-vente-en-ligne': '8 narrated FR/EN video modules of over 30 minutes each: product/store, pages/pricing/payment, shipping/taxes, traffic and growth. 365-day player access. eBook sold separately.',
  'tag_cours-tiktok': 'Online course', 't_cours-tiktok': 'TikTok: Audience, Lives & Income',
  'd_cours-tiktok': '8 narrated FR/EN video modules of over 30 minutes each: positioning/profile, hooks/scripts, filming/community, lives and monetization. 365-day player access. eBook sold separately.',
  'tag_cours-comptabilite': 'Online course', 't_cours-comptabilite': 'Business Bookkeeping Without the Chaos',
  'd_cours-comptabilite': '8 narrated FR/EN video modules of over 30 minutes each: chart of accounts, reconciliation, inventory/taxes, statements and closing. 365-day player access. eBook sold separately.',
  'tag_cours-paie': 'Online course', 't_cours-paie': 'Québec Payroll Without the Errors',
  'd_cours-paie': '8 narrated FR/EN video modules of over 30 minutes each: hiring, federal/Québec deductions, remittances/leave, T4/RL-1 and terminations. 365-day player access. eBook sold separately.',
  'tag_bundle-cours-pro': 'Course bundle', 't_bundle-cours-pro': 'PRO Course Bundle — All 7 Courses',
  'd_bundle-cours-pro': 'All 7 complete video courses: marketing, real estate, investing, online store, TikTok, bookkeeping and payroll (value $2,599.93), FR/EN videos, 365-day access. eBooks sold separately.',
  faq8q: 'How do eBooks and online courses work?',
  faq8a: 'After King confirms your Interac payment, you receive a 📖 Read online link by email (no download needed, FR/EN toggle for Canada eBooks, English for USA) plus optional EPUB + PDF downloads, valid 14 days. Premium members also read online from their dashboard. each online course is a 365-day video player (narrated FR/EN modules with subtitles: every module over 30 minutes; 4 modules for marketing/real estate/investing, 8 modules for online store/TikTok/bookkeeping/payroll) with no eBook: eBooks are separate products. The Premium subscription includes the 8 PRO eBooks and the 7 courses during the paid month; USA Premium includes the 4 USA eBooks.',
};
const STR = {
  fr: {
    remove: 'Retirer', added: 'Ajouté ✓', add: 'Ajouter au panier', addBundle: 'Ajouter le tout-en-un au panier',
    emptyCart: 'Votre panier est vide. Choisissez un produit ci-dessus.',
    nameErr: 'Veuillez indiquer votre nom (2 caractères minimum).',
    emailErr: 'Veuillez indiquer une adresse courriel valide.',
    sending: 'Envoi…', submit: 'Confirmer ma commande',
    netErr: 'Erreur réseau. Réessayez, ou écrivez à ligne15000@outlook.com.',
    thanks: 'Merci ! Commande ', emailed: 'Votre commande a été envoyée par courriel à ligne15000@outlook.com.',
    notEmailed: 'Cliquez le bouton ci-dessous pour envoyer votre commande par courriel (message prérempli).',
    mailBtn: '📧 Envoyer ma commande par courriel',
    total: 'Total (taxes incluses) : ', interacTo: 'Virement Interac à : ',
    interacMsg: 'Message du virement (obligatoire) : ',
    autodeposit: 'Dépôt automatique activé — aucune question de sécurité.',
    stripeTitle: 'Ou payez par carte via Stripe', stripeBtn: '💳 Payer sur Stripe',
    delivery: 'Après confirmation du paiement par King, vos liens d’accès/téléchargement arrivent par courriel. Aucune livraison automatique avant le paiement.',
    chatGreeting: 'Bonjour ! Posez-moi vos questions sur les produits PRO, les prix, le paiement Interac ou la livraison. (Ne transmettez jamais votre NAS ici.)',
    chatError: 'Désolé, je n’ai pas pu répondre. Écrivez-nous à ligne15000@outlook.com.',
    mixedCurrency: 'Une seule devise par commande : séparez les produits CAD et USA (USD) en deux commandes.',
  },
  en: {
    remove: 'Remove', added: 'Added ✓', add: 'Add to cart', addBundle: 'Add the all-in-one to cart',
    emptyCart: 'Your cart is empty. Choose a product above.',
    nameErr: 'Please enter your name (2 characters minimum).',
    emailErr: 'Please enter a valid email address.',
    sending: 'Sending…', submit: 'Confirm my order',
    netErr: 'Network error. Try again, or write to ligne15000@outlook.com.',
    thanks: 'Thank you! Order ', emailed: 'Your order was emailed to ligne15000@outlook.com.',
    notEmailed: 'Click the button below to send your order by email (prefilled message).',
    mailBtn: '📧 Send my order by email',
    total: 'Total (taxes included): ', interacTo: 'Interac e-Transfer to: ',
    interacMsg: 'Transfer message (required): ',
    autodeposit: 'Autodeposit enabled — no security question.',
    stripeTitle: 'Or pay by card via Stripe', stripeBtn: '💳 Pay on Stripe',
    delivery: 'After King confirms payment, your access/download links arrive by email. No automatic delivery before payment.',
    chatGreeting: 'Hello! Ask me about the PRO products, prices, Interac payment or delivery. (Never share your SIN here.)',
    chatError: 'Sorry, I could not reply. Write to us at ligne15000@outlook.com.',
    mixedCurrency: 'One currency per order: please place CAD and USA (USD) products in separate orders.',
  },
};
let lang = 'fr';
try { const s = window.localStorage.getItem('tempro-lang'); if (s === 'en' || s === 'fr') lang = s; } catch (e) {}
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const t = (k) => STR[lang][k];
const productName = (id) => (lang === 'en' ? PRODUCTS[id].nameEn : PRODUCTS[id].name);
const fmt = (n) => (lang === 'en' ? '$' + n.toFixed(2) : n.toFixed(2).replace('.', ',') + ' $');
const fmtCur = (n, cur) => (cur === 'USD' ? '$' + n.toFixed(2) : fmt(n));
const cartCurrency = () => { const ids = [...cart]; return ids.length ? productCurrency(ids[0]) : 'CAD'; };
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// --- Cart (digital products: qty 1 each) ---
const cart = new Set();
function renderCart() {
  const list = $('#cart-items');
  list.innerHTML = [...cart].map((id) =>
    '<li><span>' + esc(productName(id)) + '</span><strong>' + fmtCur(PRODUCTS[id].price, productCurrency(id)) + ' ' + productCurrency(id) +
    (PRODUCTS[id].per ? (lang === 'en' ? '/month' : '/mois') : '') + '</strong>' +
    '<button type="button" class="remove-item" data-id="' + id + '">' + t('remove') + '</button></li>').join('');
  $('#cart-empty').hidden = cart.size > 0;
  const total = [...cart].reduce((s, id) => s + PRODUCTS[id].price, 0);
  $('#cart-total').textContent = fmtCur(total, cartCurrency());
  const curEl = $('#cart-currency'); if (curEl) curEl.textContent = cartCurrency();
  const badge = $('#nav-cart-count');
  badge.textContent = String(cart.size);
  badge.hidden = cart.size === 0;
  $$('.add-to-cart').forEach((btn) => {
    const inCart = cart.has(btn.dataset.id);
    btn.textContent = inCart ? t('added') : ((btn.dataset.id === 'bundle-pro' || btn.dataset.id === 'bundle-usa-pro' || btn.dataset.id === 'bundle-ebooks-pro' || btn.dataset.id === 'bundle-ebooks-usa' || btn.dataset.id === 'bundle-cours-pro') ? t('addBundle') : t('add'));
    btn.classList.toggle('in-cart', inCart);
  });
  $$('.remove-item').forEach((btn) => btn.addEventListener('click', () => {
    cart.delete(btn.dataset.id); renderCart();
  }));
}
$$('.add-to-cart').forEach((btn) => btn.addEventListener('click', () => {
  const id = btn.dataset.id;
  if (cart.has(id)) cart.delete(id);
  else {
    if (cart.size && productCurrency(id) !== cartCurrency()) {
      const err = $('#form-error'); err.textContent = t('mixedCurrency'); err.hidden = false;
      err.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    cart.add(id);
  }
  renderCart();
}));

// --- FR/EN toggle ---
function applyLang(next) {
  lang = next === 'en' ? 'en' : 'fr';
  try { window.localStorage.setItem('tempro-lang', lang); } catch (e) {}
  document.documentElement.lang = lang === 'en' ? 'en-CA' : 'fr-CA';
  $$('[data-i18n]').forEach((el) => {
    if (el._frText === undefined) el._frText = el.textContent;
    el.textContent = lang === 'en' && I18N_EN[el.dataset.i18n] ? I18N_EN[el.dataset.i18n] : el._frText;
  });
  $$('[data-i18n-html]').forEach((el) => {
    if (el._frHtml === undefined) el._frHtml = el.innerHTML;
    el.innerHTML = lang === 'en' && I18N_EN[el.dataset.i18nHtml] ? I18N_EN[el.dataset.i18nHtml] : el._frHtml;
  });
  $$('[data-i18n-placeholder]').forEach((el) => {
    if (el._frPlaceholder === undefined) el._frPlaceholder = el.getAttribute('placeholder');
    el.setAttribute('placeholder',
      lang === 'en' && I18N_EN[el.dataset.i18nPlaceholder] ? I18N_EN[el.dataset.i18nPlaceholder] : el._frPlaceholder);
  });
  $$('[data-i18n-aria]').forEach((el) => {
    if (el._frAria === undefined) el._frAria = el.getAttribute('aria-label');
    el.setAttribute('aria-label',
      lang === 'en' && I18N_EN[el.dataset.i18nAria] ? I18N_EN[el.dataset.i18nAria] : el._frAria);
  });
  const toggle = $('#lang-toggle');
  toggle.textContent = lang === 'en' ? 'FR' : 'EN';
  toggle.setAttribute('aria-label', lang === 'en' ? 'Passer en français' : 'Switch to English');
  renderCart();
}
$('#lang-toggle').addEventListener('click', () => applyLang(lang === 'en' ? 'fr' : 'en'));

// --- Order ---
$('#order-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('#form-error');
  const showErr = (m) => { err.textContent = m; err.hidden = false; };
  err.hidden = true;
  const name = $('#name').value.trim();
  const email = $('#email').value.trim();
  if (cart.size === 0) return showErr(t('emptyCart'));
  if (name.length < 2) return showErr(t('nameErr'));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return showErr(t('emailErr'));
  const btn = $('#submit-btn');
  btn.disabled = true; btn.textContent = t('sending');
  try {
    const r = await fetch('/api/order', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name, email,
        items: [...cart].map((id) => ({ id, qty: 1 })),
        website_url: $('#website_url').value,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) return showErr(data.error || t('netErr'));
    const box = $('#order-result');
    box.hidden = false;
    const stripe = data.payment && data.payment.stripe;
    let stripeHtml = '';
    if (stripe && stripe.enabled && stripe.url) {
      const links = stripe.url ? [{ label: t('stripeBtn') + (stripe.businessName ? ' — ' + stripe.businessName : ''), url: stripe.url }] : [];
      stripeHtml = '<div class="stripe-box"><h3>' + esc(t('stripeTitle')) + '</h3><p>' +
        esc(lang === 'en' ? (stripe.instructionsEn || stripe.instructions) : stripe.instructions) + '</p>' +
        links.map((l) => '<p><a class="btn btn-gold" href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer">' + esc(l.label) + '</a></p>').join('') +
        '</div>';
    }
    box.innerHTML =
      '<h3>✅ ' + esc(t('thanks') + data.reference) + '</h3>' +
      '<p>' + esc(data.emailed ? t('emailed') : t('notEmailed')) + '</p>' +
      '<p><strong>' + esc(t('total')) + esc(data.currency === 'USD' ? '$' + Number(data.total).toFixed(2) : (lang === 'en' ? '$' + Number(data.total).toFixed(2) : data.totalFormatted)) + ' ' + esc(data.currency || 'CAD') + '</strong></p>' +
      (data.currency === 'USD' ? '<p>USD order (taxes included): send the CAD equivalent by Interac, or write to ligne15000@outlook.com before paying if you cannot send Interac.</p>' : '') +
      '<p>' + esc(t('interacTo')) + '<strong>' + esc(data.payment.to) + '</strong><br>' +
      esc(t('interacMsg')) + '<strong>' + esc(data.payment.message) + '</strong><br>' +
      esc(t('autodeposit')) + '</p>' + stripeHtml +
      '<p>' + esc(t('delivery')) + '</p>' +
      '<p><a class="btn btn-gold" href="' + esc(data.mailto) + '">' + esc(t('mailBtn')) + '</a></p>';
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    showErr(t('netErr'));
  } finally {
    btn.disabled = false; btn.textContent = t('submit');
  }
});

// --- Promo 📣 ---
const promoBubble = $('#promo-bubble');
$('#promo-btn').addEventListener('click', () => {
  const open = promoBubble.hidden;
  promoBubble.hidden = !open;
  $('#promo-btn').setAttribute('aria-expanded', String(open));
});
$('#promo-close').addEventListener('click', () => { promoBubble.hidden = true; });
$('#promo-cta').addEventListener('click', () => { promoBubble.hidden = true; });

// --- Chat 💬 (robot, site context only) ---
const chatPanel = $('#chat-panel');
let chatGreeted = false;
function addChatMsg(text, who) {
  const div = document.createElement('div');
  div.className = 'chat-msg chat-' + who;
  div.textContent = text;
  const box = $('#chat-messages');
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}
$('#chat-btn').addEventListener('click', () => {
  const open = chatPanel.hidden;
  chatPanel.hidden = !open;
  $('#chat-btn').setAttribute('aria-expanded', String(open));
  if (open && !chatGreeted) { chatGreeted = true; addChatMsg(t('chatGreeting'), 'bot'); }
  if (open) $('#chat-input').focus();
});
$('#chat-close').addEventListener('click', () => { chatPanel.hidden = true; });
$('#chat-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = $('#chat-input');
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  addChatMsg(message, 'user');
  try {
    const r = await fetch('/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, lang }),
    });
    const data = await r.json().catch(() => ({}));
    addChatMsg(r.ok && data.reply ? data.reply : t('chatError'), 'bot');
  } catch (e) {
    addChatMsg(t('chatError'), 'bot');
  }
});

applyLang(lang);

/* Stripe note: shown only when the server says Stripe is configured. */
fetch('/health').then((r) => r.json()).then((h) => {
  if (!h || !h.stripe_configured) return;
  const el = document.querySelector('#stripe-note');
  if (el) el.hidden = false;
}).catch(() => {});

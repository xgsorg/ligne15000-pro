# TEMPRO

Outils fiscaux numériques (Québec / fédéral) : calculateur de remboursement,
templates Excel, formation impôts en **vidéos narrées FR/EN + modules écrits**,
modèles de lettres, abonnements mensuels manuels et bundle tout-en-un.
Node.js **zéro dépendance** (`server.js` + `public/`), même pattern que
REMBOURSÉ / LIGNE 15000 : commandes par courriel seulement, aucune base de
données, aucune commande ni IP conservée, paiement par virement Interac à
`ligne15000@outlook.com` (dépôt automatique).

## Catalogue (CAD, taxes incluses)

| id | Produit | Prix |
|---|---|---|
| `calculateur` | Calculateur remboursement PRO, accès 30 jours, rapport imprimable PDF + envoi email | 49,99 $ |
| `excel-autonome` / `excel-locatif` | Templates Excel autonome / locatif | 59,99 $ ch. |
| `excel-budget` / `excel-acomptes` | Templates Excel budget / acomptes | 44,99 $ ch. |
| `pack-excel` | Les 4 templates Excel | 149,99 $ |
| `formation` | Formation impôts complète : 6 modules **vidéo narrés FR/EN** (diapositives commentées, pas de présentateur humain) + modules écrits détaillés, accès 365 jours | 199,99 $ |
| `lettres-arc` / `lettres-rq` / `lettres-employeur` / `lettres-proprio` | Modèles de lettres | 29,99 $ ch. |
| `pack-lettres` | Les 4 ensembles de lettres | 79,99 $ |
| `abo-essentiel` | Abonnement Essentiel (calculateur + lettres), 30 jours | 29,99 $/mois |
| `abo-pro` | Abonnement PRO (calculateur + lettres + Excel), 30 jours | 59,99 $/mois |
| `abo-premium` | Abonnement Premium (tout + formation), 30 jours | 99,99 $/mois |
| `bundle-pro` | Tout-en-un PRO (calculateur 1 an + Excel + formation + lettres) | 499,99 $ |

Copie honnête partout : abonnements = **Interac manuel chaque mois**, aucun
renouvellement automatique ; livraison **après confirmation du paiement par
King** (bouton Release docs) ; aucune garantie de remboursement ni d'absence
d'audit ; calculateur = **estimation seulement, pas certifié ARC**, rien
n'est envoyé à l'ARC/Revenu Québec.

## Flux commande → livraison

1. `POST /api/order` : validation, total calculé **côté serveur**, référence
   `TEMPRO-XXXXXX`, instructions Interac + lien `mailto:` de secours. Si EmailJS
   est configuré, la commande part en courriel HTML pro à
   `ligne15000@outlook.com` (reply-to = client) avec le gros bouton
   **« ✅ Paiement reçu — Release docs »** — ce lien signé (HMAC, 30 jours,
   sans mot de passe) n'existe **que** dans le courriel de King, jamais dans
   la réponse API ni chez le client.
2. King voit le virement Interac, clique Release docs → page de confirmation
   `GET /release?token=` → `POST /release/confirm` envoie au client ses
   liens signés : téléchargements Excel/lettres **14 jours**, calculateur
   **30 jours** (bundle **365**), formation **365 jours**, page membre
   d'abonnement **30 jours** (selon le tier). Double-release bloquée en
   mémoire ; token falsifié/expiré → **403**. Seulement les items achetés.
3. `GET /download?token=&item=` déchiffre `content.enc` en mémoire et sert
   le fichier (xlsx/html). `GET /calculateur?token=` + `POST /api/calc`
   (token vérifié) : estimation 2025 fédéral + Québec (ou autre province,
   approximation type Ontario étiquetée), rapport imprimable (Ctrl+P → PDF)
   + envoi du rapport par courriel en option. `GET /membre?token=` : page
   membre tier-scoped. `GET /cours?token=` : lecteur vidéo HTML5 avec
   bascule FR/EN (`&lang=en`) + lien module écrit par module ;
   `GET /cours/module-N?token=` sert le HTML écrit déchiffré ;
   `GET /video/module-N-fr|en.mp4?token=` sert la vidéo protégée par token
   avec support **Range** (206). Vidéo absente → « vidéo en préparation ».

## Contenu payant : `content.enc` + `videos.enc`

- Les fichiers Excel/lettres/cours écrit vivent **uniquement** dans
  `content.enc` : archive **AES-256-GCM** (clé HKDF dérivée de `PRO_SECRET`),
  sûre à commiter dans le repo public — illisible sans le secret.
- `scripts/build-content.js` la construit depuis `../digital-pro-content/`
  (`excel/*.xlsx`, `lettres/*.html`, `cours/module-*.html`, noms reconnus de
  façon tolérante). Fichier manquant → **placeholder étiqueté** + avertissement
  « REBUILD NÉCESSAIRE » ; `/health` expose `content_placeholder`.
  **Rebuild obligatoire** quand le contenu réel est prêt, avant de vendre :
  `node scripts/build-content.js`, puis commit `content.enc` + redéployer.
- Les **vidéos** (`module-1..6-fr.mp4` / `-en.mp4`, 12 MP4) vivent dans
  `videos.enc` : compressées **854x480** (12 fps, x264 CRF 28 plafonné
  80 kbit/s, AAC mono 36 kbit/s, sous-titres conservés, texte des
  diapositives lisible) puis chiffrées **AES-256-GCM par chunk de 256 Kio**
  (clé HKDF dérivée de `PRO_SECRET`), total cible **< 80 Mo**. Sûr à
  commiter dans le repo public. `scripts/build-videos.js` encode depuis
  `../digital-pro-content/videos/` (intermédiaires 480p dans
  `../digital-pro-content/videos-480/`, hors repo) et écrit `videos.enc`.
  Le serveur déchiffre en mémoire **seulement les chunks couverts par la
  requête Range** (streaming/seek 206, aucun MP4 en clair sur le disque).
  Repli : MP4 en clair dans `VIDEO_DIR` / `./videos-private/` (gitignoré).
  Ne jamais mettre les MP4 en clair dans `public/` ni dans le repo.
- Secret : `.pro-secret.local` en local (chmod 600, gitignoré, **jamais
  reporté ni commité**) ; en production, variable Railway `PRO_SECRET` =
  contenu de ce fichier. Le serveur retombe sur le fichier local seulement
  si la variable est absente (tests locaux).

## Sécurité

En-têtes CSP/HSTS/etc., rate-limit sur IP **hashée HMAC** (aucune IP stockée
ni loggée), honeypot, blocage de patterns d'attaque et de chemins sondes
(`.env`, `wp-admin`…), blocage 30 min après abus, alerte intrusion par
courriel à King (type + compte seulement, max 1/h) ou log. Chat robot 💬
strictement limité au contexte du site (produits/prix/Interac/livraison),
promo 📣, bascule FR/EN. `GET /health` →
`{ok, storage:"email_only", orders_stored:false, email_configured, chat,
release_configured, content_placeholder}`.

## Variables d'environnement (Railway)

Voir `.env.example`. Requises en prod : `PRO_SECRET`, `EMAILJS_PUBLIC_KEY`,
`EMAILJS_SERVICE_ID`, `EMAILJS_TEMPLATE_ID` (mêmes valeurs que
LIGNE 15000 / REMBOURSÉ, template `{{subject}}` / `{{{html_message}}}` /
`{{to_email}}` / `{{reply_to}}`), `PUBLIC_BASE_URL` (URL Railway réelle). Optionnelles : `EMAILJS_PRIVATE_KEY`, `INTERAC_EMAIL`, `VIDEO_DIR` (repli MP4 en clair),
`PORT` (fourni par Railway).

## Déploiement (à faire par le parent/King — non déployé ici)

1. Rebuild contenu : `node scripts/build-content.js` une fois
   `digital-pro-content` complet (lettres + cours écrit) — vérifier
   « Aucun placeholder ».
2. Créer le repo GitHub `xgsorg/ligne15000-pro`, pousser ce dossier
   (`.pro-secret.local` et `videos-private/` sont gitignorés — vérifier
   qu'ils n'y sont pas).
3. Railway : nouveau service depuis le repo, variables ci-dessus
   (`PRO_SECRET` depuis `.pro-secret.local`, `EMAILJS_*` mêmes références
   que les autres sites, `PUBLIC_BASE_URL` = URL du service).
4. Vidéos : `node scripts/build-videos.js` (encode 854x480 + chiffre),
   commiter `videos.enc` avec le code — aucun volume requis.
5. Vérifier `/health` (`release_configured:true`, `email_configured:true`,
   `content_placeholder:false`, `videos_configured:true`, `videos_count:12`),
   passer une vraie commande test, payer, cliquer Release docs, tester
   téléchargement/calculateur/formation/vidéo (lecture + seek).

## Lancer en local

```sh
node scripts/build-content.js   # construit content.enc (placeholders si contenu incomplet)
node scripts/build-videos.js    # encode 854x480 + construit videos.enc (--skip-encode pour re-chiffrer seulement)
node server.js                  # http://localhost:3000
```

## USA Premium (USD, ajouté 2026-12-23)

Section 🇺🇸 USA Premium sur la page d'accueil, produits en **USD** (une seule
devise par commande, panier CAD+USD rejeté côté client et serveur) :
6 guides PDF premium anglais réutilisés de REMBOURSÉ (W-2 49,99 $,
1099 69,99 $, Deductions & Credits 59,99 $, Small Business & LLC 79,99 $,
IRS Audit & Notices 99,99 $, Audit Protection 129,99 $; bundle des 6 :
299,99 $), **calculateur USA** 49,99 $/30 jours (`/calculateur-usa`,
estimation fédérale 2025 USD : W-2, 1099/SE tax, locatif, crédits,
état approx. — pas de déclaration, pas certifié IRS, vérifier irs.gov),
4 templates **Excel USA** avec formules réelles (self-employed/Schedule C
59,99 $, rental/Schedule E 59,99 $, budget 44,99 $, quarterly estimates
44,99 $; pack 149,99 $), abonnements USA 29,99 $/59,99 $/99,99 $ par mois
(page membre Sign in 30 jours : Essentiel = calculateur USA + 6 guides,
PRO = + Excel USA, Premium = + formation) et tout-en-un USA 399,99 $
(calculateur USA 1 an + 6 guides + 4 Excel USA).
Paiement USD : équivalent CAD par Interac (un acheteur USA sans compte
canadien doit écrire avant de payer — Stripe/PayPal restent à brancher
après vérification d'identité de King).
Les PDF/Excel USA vivent dans `content.enc` (clés `usa/*.pdf`,
`excel-usa/*.xlsx`) ; `scripts/build-content.js` les prend de
`../produits-digitaux/pdf/usa-*.pdf` et `../digital-pro-content/excel-usa/`.
⚠️ **Nouveau `PRO_SECRET` (2026-12-23)** : l'ancien secret local avait été
supprimé, donc `content.enc` ET `videos.enc.part1..4` ont été re-chiffrés
avec le nouveau secret (`.pro-secret.local`). Au déploiement, remplacer
`PRO_SECRET` sur Railway par le contenu de ce fichier **dans le même
déploiement** que les nouveaux `content.enc` + `videos.enc.part1..4`,
sinon vidéos/téléchargements/tokens casseront. Les anciens liens
Release/membre émis avant ce changement ne fonctionneront plus.

## Ajouts 2026-12-23 (2e vague) — lettres USA, formation USA, REER/CELI + hypothèque

Prix équilibrés, **taxes incluses partout (CAD et USD)** :

- **Lettres USA** (anglais, 6 lettres par ensemble, HTML imprimable dans
  `content.enc`, clés `lettres-usa/*.html`, sources
  `../digital-pro-content/lettres-usa/`) : IRS, Employeur/paie,
  Propriétaire/locataire, agence fiscale d'État — **34,99 $US ch.**,
  pack des 4 (24 lettres) **89,99 $US**. Incluses dès l'abonnement USA
  Essentiel et dans le tout-en-un USA.
- **Formation USA** `formation-usa` **179,99 $US** : **4 modules vidéo
  narrés EN** (diapositives commentées + voix Piper en_US-amy, sous-titres,
  pas de présentateur humain ; pipeline `../digital-pro-content/videos/
  build_usa.py` + `content_usa.py`) + 4 modules écrits
  (`cours-usa/module-*.html` dans `content.enc`), accès 365 jours.
  Routes : `/cours-usa`, `/cours-usa/module-1..4`,
  `/video/usa-module-1..4-en.mp4` (token `cours-usa`, Range 206).
  Incluse dans l'abonnement USA Premium et le tout-en-un USA (399,99 $US,
  prix inchangé). Vidéos dans `videos.enc.part1..5` : **16 MP4** au total
  (12 CA FR/EN + 4 USA EN), 854x480.
- **Calculateur REER/CELI** `calculateur-reer-celi` **39,99 $**/30 jours
  (`/calculateur-reer-celi`, API `/api/calc-reer-celi`) : projection
  jusqu'à la retraite, remboursement REER, valeur après impôt, rapport
  imprimable + courriel. Projection seulement, pas un avis financier.
- **Calculateur hypothécaire** `calculateur-hypotheque` **39,99 $**/30 jours
  (`/calculateur-hypotheque`, API `/api/calc-hypotheque`) : paiement
  canadien (composition semi-annuelle), assurance prêt < 20 % de mise,
  stress test max(taux+2 %, 5,25 %), ratios ABD/ATD, intérêts totaux,
  rapport imprimable + courriel. Estimation seulement, pas une approbation.
- **Pack calculateurs finance** `pack-calculateurs-finance` **64,99 $**
  (les deux, 30 jours). Inclus dans l'abonnement PRO/Premium (page membre)
  et 1 an dans le tout-en-un PRO (499,99 $, prix inchangé).
- `scripts/build-videos.js` chiffre les 16 vidéos puis **split en
  `videos.enc.part1..5`** (`--parts 5` par défaut, ~16,5 Mo/partie) et supprime le
  `videos.enc` unique. Santé attendue : `videos_count:16`.
- ⚠️ **Nouveau `PRO_SECRET` (2026-12-23, 2e vague)** : l'ancien secret local
  était absent, donc `content.enc` ET `videos.enc.part1..5` ont été
  re-chiffrés avec le nouveau `.pro-secret.local` (chmod 600, jamais
  reporté). Au déploiement, remplacer `PRO_SECRET` sur Railway par le
  contenu de ce fichier **dans le même déploiement** que les nouveaux
  `content.enc` + `videos.enc.part1..5`, sinon vidéos/téléchargements/
  tokens casseront. Les anciens liens Release/membre ne fonctionneront plus.

## Ajouts 2026-12-23 (3e vague) — eBooks premium + cours en ligne

Prix équilibrés, **taxes incluses partout (CAD et USD)**, paiement Interac
`ligne15000@outlook.com`, livraison seulement après le bouton **Release docs**
dans le courriel de King, seulement les produits achetés, rien stocké / aucune IP.

### eBooks premium (EPUB + PDF, liens séparés par format/langue)

Chaque eBook : 10 chapitres (~4 000–5 100 mots), checklists, exemples,
avis « information générale seulement, aucune garantie ». Sources et
générateur : `../digital-pro-content/ebooks/` (`content.py`,
`build_ebooks.py`, manuscrits dans `manuscripts/`, EPUB3 avec mimetype
stocké en premier, PDF premium avec couverture/table des matières).
Fichiers dans `content.enc` sous `ebooks/*.epub|pdf` (20 fichiers, aucun
placeholder accepté par `scripts/build-content.js` : validation `%PDF` /
`PK`+mimetype EPUB). **Lecture en ligne (primaire, sans télécharger)** :
`/lire?token=&item=<id>&lang=fr|en` — l'EPUB déchiffré en mémoire est
dézippé (lecteur ZIP minimal stored/deflate, `zlib.inflateRawSync`) et ses
chapitres XHTML sont sanitisés en HTML propre (table des matières, bascule
FR/EN quand disponible, USA = EN seulement, couverture en data URI).
Même auth que les téléchargements : l'id eBook doit être dans les items du
token download (14 jours, inclusions bundle expansées) ou dans les scopes
du token accès/cookie membre (Premium/USA Premium, 30 jours) — Essentiel/PRO,
non payé (token release), falsifié, expiré ou autre item = 403. Le courriel
Release et le dashboard membre mettent **📖 Lire en ligne** en premier par
eBook; téléchargements optionnels (secondaires) :
`/download?token=&item=<id>&file=fr-epub|fr-pdf|en-epub|en-pdf` (14 jours;
page membre Premium/USA Premium aussi). Aucun changement d'archive/secret.

| id | Produit | Prix |
|---|---|---|
| `ebook-pro-entreprise` | Entreprise : comptabilité, impôts et taxes (FR/EN) | 59,99 $ CAD |
| `ebook-pro-marketing` | Vendre en ligne : marketing digital et argent (FR/EN) | 49,99 $ CAD |
| `ebook-pro-immobilier` | Immobilier pro : locatif, flip, financement (FR/EN) | 59,99 $ CAD |
| `ebook-pro-investir` | Investir : REER, CELI et bourse (FR/EN) — ajouté avec le cours investir | 49,99 $ CAD |
| `bundle-ebooks-pro` | Les **4** eBooks PRO (valeur 219,96 $) | **169,99 $ CAD** |
| `ebook-usa-tax-business` | USA Tax & Business Playbook (EN) | 59,99 $ US |
| `ebook-usa-make-money` | USA Make Money Online: Digital Business (EN) | 49,99 $ US |
| `bundle-ebooks-usa` | Les 2 eBooks USA (valeur 109,98 $) | 89,99 $ US |

Inclusions : `bundle-pro` inclut les 4 eBooks CAD; `bundle-usa-pro` inclut
les 2 eBooks USA; abonnement **Premium** (30 jours, Sign in) inclut les
eBooks CAD; **USA Premium** inclut les eBooks USA. Essentiel/PRO : aucun eBook.

### Cours en ligne (leçons vidéo seulement : 4 vidéos FR/EN, lecteur 365 jours)

Vidéos narrées (diapositives commentées, voix Piper FR/EN, sous-titres
brûlés + piste mov_text, aucun présentateur/avatar humain), ~5–7 min par
module, dérivées des chapitres de l’eBook correspondant
(`../digital-pro-content/videos/build_courses.py` + `content_courses.py`).
Lecteur : `/cours-marketing`, `/cours-immobilier`, `/cours-investir`
(token 365 jours, bascule FR/EN, **vidéos seulement — aucun eBook inclus**;
les eBooks sont des produits séparés, section eBooks ci-dessus);
vidéos : `/video/<marketing|immobilier|investir>-module-1..4-<fr|en>.mp4`
(Range 206, token du cours seulement).

| id | Cours | Prix |
|---|---|---|
| `cours-marketing` | Vendre en ligne & marketing digital (vidéos seulement) | 179,99 $ CAD |
| `cours-immobilier` | Immobilier pro : locatif & flip (vidéos seulement) | 199,99 $ CAD |
| `cours-investir` | Investir & argent : REER/CELI/bourse (vidéos seulement) | 179,99 $ CAD |
| `bundle-cours-pro` | Les 3 cours (valeur 559,97 $) | 449,99 $ CAD |

Inclusions : **Premium** et `bundle-pro` incluent les 3 cours vidéo ET les
eBooks, comme droits séparés (un cours acheté seul = vidéos seulement);
Essentiel/PRO : aucun cours. Santé attendue après rebuild vidéo :
`videos_count:40` (12 formation CA + 4 USA + 24 cours), `content_placeholder:false`.

- ⚠️ **Nouveau `PRO_SECRET` (2026-12-23, 3e vague)** : le secret local avait
  été supprimé, donc `content.enc` ET `videos.enc.part1..N` (split
  automatique en parties < 20 Mo) sont re-chiffrés avec le nouveau
  `.pro-secret.local` (chmod 600, gitignoré, jamais reporté). **Ordre de
  déploiement (parent)** : 1) remplacer `PRO_SECRET` sur Railway par le
  contenu de `.pro-secret.local`; 2) déployer **dans le même déploiement**
  le code + `content.enc` + **toutes** les parties `videos.enc.part1..N`
  (supprimer toute ancienne partie surnuméraire du repo); 3) supprimer le
  secret local après déploiement confirmé. Sinon vidéos/téléchargements/
  tokens casseront. **Les anciens liens Release/membre/cours émis avant ce
  changement ne fonctionneront plus.**

## Paiement Stripe (optionnel, Interac toujours disponible)
- Bouton « Payer par carte (Stripe) » dans le résultat de commande, seulement si configuré dans Railway (aucun changement de code) :
  - `STRIPE_SECRET_KEY=sk_live_...` (clé secrète Stripe, environnement seulement — jamais dans le code ni le repo).
  - `STRIPE_BUSINESS_NAME=TEMPRO` (optionnel; défaut TEMPRO).
- Le nom d'entreprise de CE site (TEMPRO) est envoyé à chaque session Stripe Checkout (`branding_settings[display_name]` + suffixe de relevé) : le client voit TEMPRO, pas le nom personnel de King. Chaque site a son propre nom.
- Interac reste toujours affiché en premier et disponible. Le client garde sa référence et utilise le même courriel sur Stripe.
- Livraison inchangée : King confirme le paiement (Interac OU Stripe) puis clique Release docs dans l'email de commande. `GET /health` → `stripe_configured`, `stripe_business_name`.
- ⚠️ Sans `STRIPE_SECRET_KEY`, aucun bouton Stripe ne s'affiche (Interac seulement). Les paiements live exigent le compte Stripe vérifié (identité) par King.

## Admin (King seulement) — visites, paiements, abonnements
- Compteur de visites anonyme sur la page d'accueil : nombre seulement, **aucune IP conservée**.
- Base admin : paiements/commandes et abonnements enregistrés (référence, courriel, items, montant, statut, expiration) — jamais de dossier, NAS, document ou IP.
- Page : `/admin-stats.html` (mot de passe `ADMIN_PASSWORD`, env Railway seulement). API : `POST /api/admin/stats` {password}.
- Persistance permanente : définir `DATABASE_URL` (Postgres/Neon, une base séparée par site) dans Railway. Sans ça : SQLite local (dev) / mémoire, remis à zéro au redéploiement.

## Ajouts 2026-12-24 (4e vague) — boutique/TikTok/comptabilité/paie + USA marketing/immobilier

Prix taxes incluses, Interac `ligne15000@outlook.com` en premier, Stripe en
second si configuré, livraison seulement après le bouton **Release docs**,
seulement les produits achetés, une seule devise par commande. Catalogue :
**64 produits** (54 + 6 eBooks + 4 cours).

### Nouveaux eBooks premium (10 chapitres, ~4 300–5 000 mots/langue, EPUB + PDF, lecture en ligne `/lire`)

| id | Produit | Prix |
|---|---|---|
| `ebook-pro-vente-en-ligne` | Boutique en ligne : e-commerce rentable (FR/EN) — distinct de l’eBook marketing | 49,99 $ CAD |
| `ebook-pro-tiktok` | TikTok : audience, live et revenus (FR/EN) | 49,99 $ CAD |
| `ebook-pro-comptabilite` | Comptabilité d’entreprise sans chaos (FR/EN) | 59,99 $ CAD |
| `ebook-pro-paie` | Paie au Québec sans erreurs (FR/EN) | 59,99 $ CAD |
| `ebook-usa-marketing` | USA Marketing That Sells: U.S. Playbook (EN) | 49,99 $ US |
| `ebook-usa-immobilier` | USA Real Estate Investing in the U.S. (EN) | 59,99 $ US |

Sources : `../digital-pro-content/ebooks/content.py` (+ `build_ebooks.py`,
manuscrits dans `manuscripts/`). Fichiers dans `content.enc` sous
`ebooks/*.epub|pdf` : **40 fichiers eBook** au total (8 CAD FR/EN + 4 USA EN),
aucun placeholder. Couverture, table des matières, checklists, exemples,
avis « information générale seulement, aucune garantie ». Même auth que les
autres eBooks : lecture en ligne FR/EN (USA = EN seulement) + téléchargements
optionnels, Essentiel/PRO/non payé/falsifié = 403.

### Nouveaux cours en ligne (vidéos seulement : 4 modules FR/EN, lecteur 365 jours)

Vidéos narrées Piper (diapositives commentées, sous-titres brûlés + mov_text,
aucun présentateur/avatar humain), dérivées des chapitres de l’eBook
correspondant (`../digital-pro-content/videos/build_courses.py` +
`content_courses.py`). Lecteur : `/cours-vente-en-ligne`, `/cours-tiktok`,
`/cours-comptabilite`, `/cours-paie`; vidéos
`/video/<vente-en-ligne|tiktok|comptabilite|paie>-module-1..4-<fr|en>.mp4`
(Range 206, token du cours seulement, eBook vendu séparément).

| id | Cours | Prix |
|---|---|---|
| `cours-vente-en-ligne` | Boutique en ligne : e-commerce rentable | 179,99 $ CAD |
| `cours-tiktok` | TikTok : audience, live et revenus | 179,99 $ CAD |
| `cours-comptabilite` | Comptabilité d’entreprise sans chaos | 199,99 $ CAD |
| `cours-paie` | Paie au Québec sans erreurs | 199,99 $ CAD |

### Bundles et inclusions mis à jour

- `bundle-ebooks-pro` : les **8** eBooks CAD (valeur 439,92 $) — **299,99 $ CAD**.
- `bundle-cours-pro` : les **7** cours CAD (valeur 1 319,93 $) — **799,99 $ CAD**.
- `bundle-ebooks-usa` : les **4** eBooks USA (valeur 219,96 $) — **149,99 $ US**.
- Abonnement **Premium** et `bundle-pro` incluent les 8 eBooks CAD + les
  7 cours (droits séparés : un cours acheté seul = vidéos seulement).
- **USA Premium** et `bundle-usa-pro` incluent les 4 eBooks USA.
- Essentiel/PRO (et USA Essentiel/PRO) : aucun eBook, aucun cours PRO.
- Santé attendue après rebuild vidéo : `videos_count:72`
  (12 formation CA + 4 USA + 56 cours), `content_placeholder:false`.

- ⚠️ **Nouveau `PRO_SECRET` (2026-12-24, 4e vague)** : `content.enc` ET
  `videos.enc.part1..N` (split automatique en parties < 20 Mo) sont
  re-chiffrés avec le nouveau `.pro-secret.local` (chmod 600, gitignoré,
  jamais reporté). **Ordre de déploiement (parent)** : 1) remplacer
  `PRO_SECRET` sur Railway par le contenu de `.pro-secret.local`;
  2) déployer **dans le même déploiement** le code + `content.enc` +
  **toutes** les parties `videos.enc.part1..N` (supprimer toute ancienne
  partie surnuméraire du repo); 3) supprimer le secret local après
  déploiement confirmé. Sinon vidéos/téléchargements/tokens casseront.
  **Les anciens liens Release/membre/cours émis avant ce changement ne
  fonctionneront plus.**

### Corrections King 2026-12-24 (premium long — remplace les prix/specs ci-dessus)
- **eBooks (tous)** : existants CAD/USA élargis à 10 chapitres, **14 590–16 685 mots, 64–65 pages PDF** par langue; nouveautés **16 chapitres, 23 118–26 041 mots, 101 pages PDF** par langue (intro longue, approfondissement, analyse chiffrée, atelier, erreurs fréquentes, FAQ, étude de cas guidée, seuils/signaux d'alarme, résumé, checklists, exemples, disclaimer information générale/aucune garantie). Lisibles en ligne `/lire` + EPUB/PDF.
- **Prix eBooks** : CAD entreprise/immobilier/comptabilité/paie **89,99 $**, marketing/investir/vente-en-ligne/tiktok **79,99 $**, bundle 8 **399,99 $** (valeur 679,92 $). USA tax-business/real-estate **89,99 $ USD**, make-money/marketing **79,99 $ USD**, bundle 4 **219,99 $ USD** (valeur 339,96 $).
- **Cours** : existants marketing/immobilier/investir **299,99 $** (4 modules), formation **349,99 $**; nouveaux vente-en-ligne/tiktok **399,99 $**, comptabilité/paie **449,99 $**, chacun **8 longs modules vidéo narrés FR/EN** (diapositives commentées, sous-titres intégrés + piste, aucun présentateur humain), bundle 7 cours **1 799,99 $** (valeur 2 599,93 $).
- **Bundles/abos** : bundle-pro **999,99 $**, abo Premium **129,99 $/mois** (inclut 8 eBooks + 7 cours), abo USA Premium **119,99 $ USD/mois**, bundle-usa-pro **549,99 $ USD** (inclut 4 eBooks USA). Essentiel/PRO : toujours aucun eBook/cours.
- **Cours longs 30 min/module — LIVRÉ (2026-12-24, vérifié ffprobe)** : les 4 nouveaux cours (boutique en ligne, TikTok, comptabilité, paie) = **8 modules FR + 8 modules EN chacun, 64 vidéos, toutes ≥ 1 808 s (30,1 min), max 2 066 s (34,4 min)**. Narration Piper (voix low FR/EN, diapositives TEMPRO commentées, sous-titres brûlés + piste mov_text, aucun présentateur humain) du texte complet des 2 chapitres eBook par module + atelier guidé, auto-test et récapitulatif (~3 600–3 975 mots parlés/module); pipeline `../digital-pro-content/videos/build_courses_30min.py` (reprenable : saute les sorties déjà ≥ 1 800 s), scripts/sous-titres dans `videos/scripts/` + `videos/subtitles/`. Encodage direct 854×480 bas débit (~44 kbps total, ~10,5 Mo/vidéo).
- **Formation USA** `formation-usa` haussée à **299,99 $ USD** (alignée « cours/formations existants ≥ 299,99 »), site + panier + robot de clavardage mis à jour.
- **Archives reconstruites (2026-12-24)** avec le `.pro-secret.local` existant (jamais reporté, à ne pas supprimer avant déploiement) : `content.enc` **8,0 Mo**, aucun placeholder, 40 fichiers eBook inclus; `videos.enc` **827,84 Mo chiffrés (104 vidéos 854×480)** découpé en **52 parties** `videos.enc.part1..52` (~15,92 Mo chacune, < 20 Mo). Santé locale vérifiée : `videos_count:104`, `videos_configured:true`, `content_placeholder:false`. ⚠️ Déploiement : remplacer `PRO_SECRET` sur Railway par le contenu de `.pro-secret.local` **dans le même déploiement** que le code + `content.enc` + **les 52 parties** (supprimer toute ancienne partie surnuméraire du repo); l'archive vidéo de ~828 Mo rend le push GitHub/Railway lourd — prévoir le temps/bande passante. Les anciens liens Release/membre émis avant ce secret ne fonctionnent plus.
- **Test local E2E (2026-12-24, EmailJS + Stripe mockés)** : `../digital-pro-content/e2e-local.js` — **118/118 PASS** (santé, catalogue 64 produits et prix, panier = serveur, commandes CAD/USD, Interac en premier + Stripe second au nom TEMPRO, Release seulement dans le courriel du propriétaire, lecteur FR/EN/USA, téléchargements PDF/EPUB, pages de cours, vidéo Range 206 octets identiques au clair, Premium/Sign in inclut les nouveautés, Essentiel refusé, bundles 8 lecteurs + 7 cours, devise mixte rejetée, 403 sans token/falsifié/non payé/autre produit).

### Règle King 2026-12-27 — TOUTES les vidéos ≥ 30 min + archive en chunks (local, PAS déployé)
- **40 vidéos courtes régénérées** (marketing/immobilier/investir 4 modules FR/EN = 24, formation module-1..6 FR/EN = 12, usa-module-1..4 EN = 4), comptes de modules inchangés. Pipeline `../digital-pro-content/videos/build_existing_30min.py` (Piper low FR/EN, diapositives TEMPRO, sous-titres brûlés + mov_text, 854×480, aucun padding silence/boucle) : marketing/immobilier/investir = texte complet des 10 chapitres du manuscrit eBook répartis 2+2+3+3 (titres modules 3-4 mis à jour serveur/site/chat) + atelier/auto-test/récap + cliniques cas/chiffres/erreurs; formation FR = modules écrits HTML (chapitres+checklist+quiz) + leçon guidée `content.py`; formation EN = leçon guidée + approfondissements rédigés (exemples chiffrés, calendriers, cliniques); USA = chapitres du manuscrit USA Tax & Business + leçon guidée `content_usa.py` (+ approfondissements crédits module 2). Scripts/sous-titres régénérés dans `videos/scripts/` + `videos/subtitles/`.
- **Durées ffprobe vérifiées (104/104 ≥ 1 800 s, 0 courte)** : nouvelles 40 = 1 954,5–2 700,6 s; ensemble 104 = min 1 808,0 s (vente-en-ligne-module-1-en), max 2 700,6 s (immobilier-module-4-fr), total ~59,3 h. Copies identiques `videos/` et `videos-480/`.
- **eBooks audit ≥ 1 h** : 20 fichiers (8 CAD FR/EN + 4 USA), 64–101 pages PDF, 14 953–26 605 mots (manuscrits), soit 83–148 min à 180 mots/min.
- **Archive reconstruite** avec le `.pro-secret.local` existant (jamais lu/reporté/uploadé; build seulement) : `~/workspace/deploy-archives/tempro-videos.enc` **1 153 536 582 octets**, sha256 `91385db4226149da979b4644dc427bb93ac79f12c32995717ce7506fa7966daa`; découpée en **65 chunks ≤ 18 000 000 octets** dans `~/workspace/deploy-archives/tempro-chunks/tempro-videos.enc.part01..65` + `SHA256SUMS.txt` (réassemblage vérifié = même sha256). Parties locales `videos.enc.part1..73` (~15,80 Mo) aussi reconstruites (cap serveur/build relevé 64→128 parties); `videos-header.json` régénéré par `scripts/build-videos.js`.
- **Serveur `VIDEOS_ARCHIVE_URLS`** : URLs de chunks ≤ 20 Mo séparées par virgules, dans l'ordre; tailles découvertes une fois (HEAD Content-Length, repli probe Range 1 octet/Content-Range) et cachées; lectures Range recollées entre chunks. Priorité : `VIDEOS_ARCHIVE_URLS` > `VIDEOS_ARCHIVE_URL` (archive unique) > parties locales. Modes distants = `videos-header.json` commité requis. Voir `.env.example`.
- **Test local (EmailJS + Stripe mockés, aucun paiement réel)** : `../digital-pro-content/e2e-chunks.js` — **72/72 PASS en chacun des 3 modes** (chunks distants locaux / URL unique / parties locales) : santé `videos_count:104`, catalogue 64 + prix, lecteur 200, vidéo sans token 403, Range autorisé 206 octets identiques au clair (dont recollage à la frontière de chunk 18 000 000), commande Interac premier + Stripe second au nom TEMPRO, Release seulement dans le courriel du propriétaire, Premium inclut cours/formation/eBooks, Essentiel refusé (lecteur + vidéo 403).
- ⚠️ **Non déployé** : déployer = uploader les 65 chunks (ou l'archive unique), définir `VIDEOS_ARCHIVE_URLS` (65 URLs dans l'ordre part01→part65) + `PRO_SECRET` = contenu de `.pro-secret.local` (transfert interne seulement) dans le même déploiement que le code + `content.enc` + `videos-header.json`; ne pas uploader `.pro-secret.local` ni les parties locales si mode chunks. Anciens liens émis avant ce secret/archive : invalides si le secret change.

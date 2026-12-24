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

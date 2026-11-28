# ZenParty

> **La même vidéo, au même instant.** Synchronisation de lecture HTML5 entre navigateurs — sans lien vidéo à coller, sans compte, sans dépendance.

ZenParty détecte la balise `<video>` déjà présente dans votre page (YouTube, Twitch, Plex, Vimeo…) et partage **play / pause / seek** avec tous les participants d'un salon. Le site fait office de télécommande, l'extension s'occupe du pont côté navigateur, et le bookmarklet fait le travail sur iPhone / iPad.

| | |
|---|---|
| **Site** | HTML5 + CSS3 + JavaScript vanilla, mobile-first |
| **Sync** | Serveur WebSocket écrit à la main (RFC 6455), zéro dépendance |
| **PC** | Extension Manifest V3 (Chrome, Edge, Firefox) |
| **iOS** | Bookmarklet Safari, généré à la volée |
| **Runtime** | Node.js ≥ 18, aucun `npm install` |

![ZenParty — page d'accueil](docs/screenshot-hero.png)

---

## Sommaire

1. [Le concept](#le-concept)
2. [Récupérer tout le projet](#récupérer-tout-le-projet-en-une-archive)
3. [Démarrage rapide](#démarrage-rapide)
4. [Architecture](#architecture)
5. [Structure du projet](#structure-du-projet)
6. [Protocole WebSocket](#protocole-websocket)
7. [Extension navigateur (PC)](#extension-navigateur-pc)
8. [Bookmarklet iOS](#bookmarklet-ios)
9. [Déploiement en production](#déploiement-en-production)
10. [Tests](#tests)
11. [Limites connues](#limites-connues)
12. [Sécurité](#sécurité)
13. [Licence](#licence)

---

## Le concept

Un salon ZenParty ne stocke **aucune vidéo**. Il ne contient qu'un état de lecture :

```json
{ "playing": true, "position": 1240.5, "baseTime": 1795551127832 }
```

`baseTime` est l'horloge du serveur au moment du dernier changement. Chaque client recalcule la position courante à partir de cette horloge, corrigée par un ping/pong, puis compare à sa propre `<video>`. Au-delà de **1,2 s** d'écart on seek ; entre **0,18 s** et **1,2 s** on ajuste la vitesse de lecture de ±6 % pour rattraper sans à-coup.

```
Site ZenParty ──┐
                ├──▶ Serveur WebSocket ──▶ Extension / Bookmarklet ──▶ <video>
Télécommande ───┘      (horloge du salon)      (Shadow DOM, ±0,2 s)
```

### Robustesse de l'horloge

L'horloge du salon est estimée comme en NTP : `offset = heureServeur − (heureEnvoi + rtt/2)`.
Un échantillon isolé peut être mauvais (paquet perdu, onglet gelé) : le client conserve donc
les **8 meilleurs RTT** et retient la **médiane** de leurs offsets. Les échantillons aberrants
— RTT négatif, RTT > 5 s, horodatage incohérent — sont rejetés, et un onglet qui revient
d'arrière-plan déclenche une nouvelle mesure immédiate.

### Flux en direct (durée infinie)

`video.duration` vaut `Infinity` sur un direct (YouTube Live, Twitch). Toute comparaison ou
seek sur cette valeur est ignorée : le client détecte le direct, n'ajuste **jamais** la vitesse
de lecture (un direct accéléré décroche immédiatement) et ne recale qu'au-delà de 3 s d'écart.
Sur une VOD, la cible est bornée à `duration − 0,1 s`.

### Fonctionnalités

- **Salon en 3 chiffres** (`ZEN-402`), lien d'invitation `?room=ZEN-402`, partage natif sur mobile.
- **Télécommande complète** : play, pause, ±10 s, resynchronisation forcée.
- **Chat en temps réel**, liste des participants, présence join/leave.
- **Détection automatique** de la `<video>` visible, y compris sur les SPA (YouTube, Twitch).
- **Correction de dérive** douce par la vitesse de lecture.
- **Horloge serveur** : le salon reste cohérent même si les clients ont des horloges décalées.
- **Reconnexion automatique** avec backoff exponentiel.
- **Interface sobre** noir profond / gris anthracite / rouge carmin, 100 % responsive.
- **Accessibilité** : navigation clavier, `aria-live`, `prefers-reduced-motion`, focus visibles.

---

## Récupérer tout le projet en une archive

```bash
npm run zip        # → zenparty-<version>.zip, à côté du dossier
npm run release    # rebuild l'extension puis crée l'archive
```

`scripts/pack.js` écrit un ZIP **sans aucune dépendance** (`zlib.deflateRawSync` + CRC32 maison) :
39 fichiers, ~5,2 Mo, racine `zenparty/`. Le fichier est créé **à côté** du projet
(`../zenparty-1.0.0.zip`) pour ne jamais s'inclure lui-même.

Sont exclus de l'archive : `node_modules/`, `.git/`, `shots/`, `*.log`, `package-lock.json`
et les archives existantes. Options : `--out <chemin>`, `--name <dossier>`.

```bash
node scripts/pack.js --out ~/Bureau/zenparty.zip
node scripts/pack.js --name ZenParty     # → ZenParty/... dans l'archive
```

---

## Démarrage rapide

```bash
# 1. Rien à installer : Node.js >= 18 suffit
node server.js

# 2. Ouvrir le site
#    http://localhost:3000
```

C'est tout. Le serveur sert le site, le WebSocket, le bookmarklet et le ZIP de l'extension.

```bash
# Rebuild de l'extension (après modification de public/extension ou zen-core.js)
npm run build:extension

# Régénérer les icônes PNG (Python 3, aucune dépendance)
npm run icons
```

### Premiers pas

1. Ouvrez `http://localhost:3000` dans **deux onglets**.
2. Dans le premier, cliquez sur **Créer un salon**.
3. Dans le second, collez le code (ou ouvrez le lien d'invitation).
4. Lancez la lecture depuis l'un : l'autre suit.

![Salon actif avec chat et télécommande](docs/screenshot-room.png)

Pour tester avec une **vraie vidéo** sans rien installer, ouvrez [`/demo.html`](http://localhost:3000/demo.html) dans deux onglets avec le même code.

---

## Architecture

```
public/
  index.html          Site vitrine (hero, salon, installation, FAQ)
  styles.css          Design system complet, mobile-first
  app.js              Logique du site (salon, chat, tabs, bookmarklet)
  zen-core.js         Cœur partagé : ZenPartyClient + ZenVideoSync
  bookmarklet.js      Bootstrap injecté sur iOS
  demo.html|js|css    Banc de test avec une vraie <video>
  favicon.svg
  extension/          Extension MV3 non empaquetée
  zenparty-extension.zip   Généré par scripts/build-extension.js
server.js             HTTP statique + WebSocket RFC 6455 + API
scripts/              build, icônes, tests
```

### Pourquoi un seul fichier `zen-core.js` ?

Le même code tourne à trois endroits :

| Surface | Chargement |
|---|---|
| Site | `<script src="zen-core.js">` |
| Extension | `importScripts('zen-core.js')` dans le service worker |
| Bookmarklet | Inliné par le serveur dans l'URI `javascript:` |

Zéro build, zéro bundler, zéro risque de divergence.

### Pourquoi le WebSocket dans le service worker ?

Les scripts de contenu ne doivent pas ouvrir de socket : le service worker MV3 détient **la** connexion du salon et relaie l'état vers tous les onglets via `chrome.tabs.sendMessage`. Avantages : la connexion survit à la navigation, un seul socket par navigateur, et pas de souci de CSP côté page.

---

## Structure du projet

```
zenparty/
├── server.js                    # Serveur HTTP + WebSocket (zéro dépendance)
├── package.json
├── README.md
├── public/
│   ├── index.html               # Site
│   ├── styles.css
│   ├── app.js
│   ├── zen-core.js              # Client + pont vidéo partagés
│   ├── bookmarklet.js           # Bootstrap iOS
│   ├── demo.html / demo.js / demo.css
│   ├── favicon.svg
│   ├── demo/zenparty-sample.mp4 # Vidéo de démonstration (Sintel, CC-BY)
│   ├── zenparty-extension.zip   # Généré
│   └── extension/
│       ├── manifest.json        # Manifest V3
│       ├── background.js        # Service worker : WebSocket + relais
│       ├── content.js           # Détection <video> + pastille flottante
│       ├── zen-core.js          # Copie générée du cœur partagé
│       ├── popup.html / .css / .js
│       └── icons/*.png
├── scripts/
│   ├── pack.js                  # Archive ZIP du projet complet (zéro dépendance)
│   ├── build-extension.js       # Copie zen-core + ZIP de l'extension
│   ├── make-icons.py            # Icônes PNG (Python, sans PIL)
│   ├── smoke-test.js            # Test du protocole WebSocket
│   ├── e2e-test.js              # Test navigateur 2 onglets + bookmarklet
│   └── extension-test.js        # Test de l'extension MV3 (Xvfb)
└── docs/                        # Captures d'écran
```

---

## Protocole WebSocket

Endpoint : `ws://<host>:<port>` (même origine que le site). Messages JSON texte.

### Client → serveur

| `t` | Champs | Effet |
|---|---|---|
| `hello` | `room`, `name`, `role`, `v` | Rejoint un salon (créé à la volée) |
| `state` | `playing`, `position`, `duration` | Diffuse un état de lecture |
| `play` / `pause` / `seek` | `position?` | Raccourcis vers `state` |
| `chat` | `text` | Message de chat (400 caractères max, 5 msg / 5 s) |
| `ping` | `c` | Mesure de latence / horloge |
| `bye` | — | Quitte proprement |

### Serveur → client

| `t` | Champs | Effet |
|---|---|---|
| `welcome` | `room`, `you`, `state`, `peers`, `serverTime` | Confirmation d'entrée |
| `state` | `playing`, `position`, `baseTime`, `by` | État diffusé aux autres |
| `peers` | `peers[]` | Liste des participants |
| `presence` | `event` (`join`/`leave`), `peer` | Notification de présence |
| `chat` | `id`, `name`, `text`, `at`, `self` | Message de chat |
| `ack` | `playing`, `position` | Accusé de réception de l'émetteur |
| `pong` | `c`, `s` | Réponse au ping (horloge serveur) |
| `error` | `code`, `message` | Erreur (`bad_room`, `no_room`, `rate_limit`) |

### Codes de salon

Format `ZEN-\d{3}` (1000 salons). Les salons sont **éphémères** : ils sont purgés deux heures après le départ du dernier participant. `GET /api/room/new` alloue un code libre.

---

## Extension navigateur (PC)

### Installation

1. Téléchargez `/zenparty-extension.zip` depuis le site (ou lancez `npm run build:extension`).
2. Dézippez le fichier.
3. Ouvrez `chrome://extensions` (ou `edge://extensions`).
4. Activez le **Mode développeur**.
5. **Charger l'extension non empaquetée** → sélectionnez le dossier `zenparty-extension`.
6. Cliquez sur l'icône ZenParty, renseignez le serveur (`ws://localhost:3000`) et le code du salon, puis activez.

> **Firefox** : `about:debugging#/runtime/this-firefox` → *Charger un module complémentaire temporaire* → sélectionnez `manifest.json`. Le manifeste embarque les deux clés `background.service_worker` et `background.scripts` pour couvrir Chrome et Firefox.

![Popup de l'extension — onglet Salon](docs/screenshot-popup.png)

### Les quatre onglets de la popup

La popup est organisée en quatre panneaux navigables, sans rechargement.

| Onglet | Contenu |
|---|---|
| **Salon** | Serveur, code du salon, pseudo, interrupteur d'activation, **liste des membres** avec leur rôle (web, extension, iOS) et la mention « vous ». |
| **Synchro** | Lecture / pause, ±10 s, resynchronisation forcée, position, **décalage mesuré** et **curseur de décalage personnel** (−3 s à +3 s). |
| **Options** | **Mode hôte / spectateur**, tolérances de seek et de dérive, **rejoindre le salon au démarrage**. |
| **Statut** | État de la connexion, latence ping/pong, décalage d'horloge mesuré, nombre d'échantillons, serveur, version, **diagnostic copiable**. |

![Popup de l'extension — onglet Synchro](docs/screenshot-popup-synchro.png)

Trois réglages méritent une explication :

- **Mode hôte** (défaut) : vos actions sont envoyées au salon. **Mode spectateur** : vous recevez la synchronisation sans jamais la commander — la page ne peut plus piloter les autres.
- **Décalage personnel** : avance ou retarde *votre* lecteur de −3 s à +3 s, sans toucher aux autres participants (utile pour compenser un décalage audio/vidéo local).
- **Auto-join** : au démarrage du navigateur, l'extension rejoint le dernier salon sans ouvrir la popup.

Une barre de statut permanente (sous les onglets) rappelle l'état de la connexion et le nombre de participants, quel que soit l'onglet affiché.

### Ce qu'elle fait

- **`content.js`** : scanne le DOM, repère la `<video>` visible la plus grande, applique l'état du salon et remonte les actions locales. Interface en **Shadow DOM** (insensible au CSS du site), uniquement dans la frame principale. Le `MutationObserver` est **filtré** (seules les mutations touchant un `<video>` déclenchent un scan, regroupé et différé) pour ne pas surcharger le CPU sur les SPA type YouTube.
- **`background.js`** : détient le client WebSocket, relaie `ZEN:APPLY` / `ZEN:STATUS` vers les onglets, reçoit `ZEN:LOCAL` (play/pause/seek de l'utilisateur). Toutes les API `chrome.*` passent par des helpers qui consomment `chrome.runtime.lastError` : un onglet fermé au mauvais moment ne lève jamais d'exception.
- **`popup`** : quatre onglets (Salon, Synchro, Options, Statut), navigation clavier ← → Home End, onglet mémorisé entre deux ouvertures.

### Permissions

| Permission | Raison |
|---|---|
| `storage` | Mémoriser serveur, salon, pseudo, activation, mode, tolérances |
| `<all_urls>` | Injecter le script de contenu sur les pages contenant une vidéo |

Aucune télémétrie, aucun appel réseau tiers. Le code est lisible et auditable.

---

## Lecteur partagé par URL de page

Fonction complémentaire : créez/rejoignez un salon sur le site et choisissez **Ouvrir le lecteur partagé**. Sur `lecteur.html`, collez une adresse HTTPS de page publique puis choisissez **Analyser et partager au salon**. Chaque participant ouvre la même page de lecteur et rejoint le même code ; le flux reçu est chargé automatiquement. Le salon est mis en pause au changement de vidéo. Sur mobile, touchez Lecture si le navigateur refuse la lecture automatique. Vous pouvez aussi fournir une URL directe HTTPS MP4/WebM/HLS.

Le serveur récupère le HTML public et recherche les attributs `src` de `<video>` / `<source>` et certaines métadonnées `og:video` / `twitter:player:stream` dont le chemin se termine par `.mp4`, `.webm`, `.m3u8`, etc. Les URL relatives sont résolues par rapport à la page finale après redirection. Pas d'exécution JavaScript, cookies, authentification, analyse du réseau ni intégration de VideoGrabberExtension : les sites qui construisent leurs flux dynamiquement ne sont pas pris en charge. La première source reconnue est utilisée. Le serveur ne relaie pas la vidéo.

Le lecteur utilise HLS natif quand disponible, sinon **hls.js 1.6.13** inclus dans `public/vendor/` (licence MIT dans `HLS-LICENSE`). HLS via hls.js demande que les manifests et segments autorisent CORS. Les URL expirées, flux DRM/chiffrés, en-têtes Referer ou sessions obligatoires, codecs incompatibles et blocages réseau restent des limites. Les flux temps réel ne garantissent pas une synchronisation image par image.

**Sécurité et confidentialité :** l'adresse du flux (y compris ses éventuels jetons dans l'URL) est communiquée à tous les membres et conservée en mémoire dans le salon. Les codes ZenParty n'ont que 1 000 possibilités et il n'y a pas d'authentification : ils ne sont pas secrets. N'utilisez pas cette fonction pour des flux privés ou sensibles ; ajoutez des salons authentifiés et des contrôles d'accès avant une mise en production ouverte. L'extracteur limite les requêtes (4 simultanées, 30/minute globalement, 5 secondes entre demandes par connexion), n'accepte que HTTPS port 443 sans identifiants, bloque les IP littérales et adresses IPv4 non publiques, épingle le DNS à chaque requête et redirection, limite redirections, durée et taille HTML ; il n'envoie aucun cookie. Les hôtes uniquement IPv6 ne sont pas pris en charge. Ces protections ne remplacent pas un filtrage réseau sortant dédié. Tout participant peut remplacer le flux.

La source et l'état restent en mémoire tant que le salon existe. Un salon vide est nettoyé après environ 2 h et un redémarrage Render peut perdre les données. Déployez le code mis à jour sur Render avant utilisation. Test navigateur : `npm run test:gateway` (nécessite Playwright et l'accès à une page publique externe ; la réponse vidéo est simulée localement).

## Bookmarklet iOS

ZenParty génère un **favori JavaScript** qui fonctionne sans extension lorsque le navigateur et le site autorisent son exécution. Il peut être utilisé sur Safari iOS et, selon sa version, Chrome Android.

### Installation sur iPhone / iPad

1. Ouvrez le site, créez un salon.
2. Onglet **Installation → iPhone / iPad**.
3. Sur iOS, ajoutez n'importe quelle page aux favoris (Partager → **Ajouter aux favoris**), nommez-la « ZenParty ».
4. Éditez ce favori et remplacez son URL par le code copié via **Copier le code** (tout le code, y compris `javascript:`).
5. Sur la vidéo, ouvrez la barre d'adresse, tapez « ZenParty » et touchez le favori.

### Android et reprise mobile

Sur Chrome Android, créez un favori, modifiez son adresse pour y coller le code complet `javascript:…`, puis ouvrez la page vidéo dans le navigateur. Tapez le nom du favori dans la barre d'adresse et sélectionnez la suggestion du favori : la procédure et sa disponibilité dépendent de la version du navigateur. Le code appartient à un salon : régénérez le favori si vous changez de salon ou de serveur. Si rien n'apparaît, le navigateur ou le site peut bloquer les favoris JavaScript ; essayez la page de démonstration. Les applications natives ne sont pas prises en charge.

La bulle tactile affiche **Connecté** après confirmation du salon par le serveur. Touchez-la pour voir la vidéo détectée et les commandes ; « Quitter » retire le widget. Le lecteur actif est recherché dans le document, les Shadow DOM ouverts et les iframes de même origine. Les lecteurs internes aux applications, Shadow DOM fermés et iframes d'une autre origine restent inaccessibles.

Au retour d'un onglet masqué ou d'une page restaurée, ainsi qu'au retour du réseau, le client reconnecte le WebSocket avec le même code et récupère l'état du serveur. Les navigateurs peuvent suspendre complètement le script en arrière-plan : aucune synchronisation n'est garantie pendant la veille. Un salon vide est supprimé après environ deux heures ; un redémarrage Render peut également effacer son état en mémoire. La reprise dépend de la disponibilité du serveur et ne garantit pas l'autorisation de lecture automatique.

### Déploiement Render

Déployez les fichiers modifiés sur le service Render, puis régénérez le favori depuis https://zenparty.onrender.com/ : un ancien favori contient l'ancien code. Le serveur doit recevoir les en-têtes proxy HTTPS ou avoir `ZEN_PUBLIC_URL=https://zenparty.onrender.com` pour générer une adresse WebSocket sécurisée. L'archive fournie n'est pas déployée automatiquement.

![Générateur de bookmarklet iOS](docs/screenshot-ios.png)

### Comment c'est généré

`GET /api/bookmarklet?room=ZEN-402&name=Alex` renvoie :

```json
{
  "ok": true,
  "code": "javascript:(function()%7Bvar%20ZEN_SERVER%3D...%7D)()%3B",
  "length": 50583,
  "serverUrl": "http://localhost:3000",
  "wsUrl": "ws://localhost:3000",
  "room": "ZEN-402",
  "warning": "Le serveur est servi en HTTP…"
}
```

Le serveur concatène `zen-core.js` + `bookmarklet.js`, retire les commentaires, puis encode le tout en `encodeURIComponent`. Le bookmarklet est **auto-suffisant** : il ne charge aucun script externe. Cela ne contourne pas les restrictions CSP, notamment sur les styles, les WebSockets ou l'exécution de JavaScript.

### ⚠️ HTTPS obligatoire

Sur une page **HTTPS** (YouTube, Twitch…), le navigateur bloque les WebSockets `ws://` (mixed content). En production :

- servez le site en **HTTPS**,
- exposez le WebSocket en **WSS** (même port ou reverse proxy),
- le bookmarklet généré utilisera alors `wss://…`.

En local, le site fonctionne en HTTP et le bookmarklet ne marchera que sur des pages HTTP (par exemple `/demo.html`).

---

## Déploiement en production

### Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `PORT` | `3000` | Port d'écoute |
| `HOST` | `0.0.0.0` | Interface d'écoute |
| `ZEN_PUBLIC_URL` | *(détecté)* | URL publique injectée dans le bookmarklet |
| `TLS_CERT_PATH` | — | Certificat TLS (optionnel) |
| `TLS_KEY_PATH` | — | Clé privée TLS (optionnelle) |

### Derrière un reverse proxy cloud (Render, Railway, Fly…)

Le processus ne voit souvent que du HTTP en clair : `req.socket.encrypted` vaut `false` alors
que l'utilisateur est en HTTPS. Le serveur résout donc sa base publique dans cet ordre :

1. **`ZEN_PUBLIC_URL`** — configuration explicite, prioritaire ;
2. **`X-Forwarded-Proto`** et **`X-Forwarded-Host`** — en-têtes posés par le proxy ;
3. socket chiffré + en-tête `Host` — accès direct (local, TLS embarqué).

Sans ces en-têtes, `/api/bookmarklet` génère un `ws://` sur une page servie en HTTPS et le
navigateur le bloque en mixed content. Les valeurs sont validées : un `X-Forwarded-Host` qui ne
respecte pas la forme `hote[:port]` est rejeté, `X-Forwarded-Port` complète l'hôte si besoin.

```bash
# Render / Railway : rien à faire si le proxy envoie X-Forwarded-*
# Sinon, forcez l'URL publique :
ZEN_PUBLIC_URL=https://zenparty.onrender.com node server.js
```

### Exemple avec Caddy (HTTPS automatique)

```bash
node server.js
```

```Caddyfile
zenparty.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Caddy sert le site en HTTPS et proxifie le WebSocket en WSS **sans configuration supplémentaire**. Le bookmarklet généré utilisera `wss://zenparty.example.com`.

### Exemple avec Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name zenparty.example.com;

    ssl_certificate     /etc/letsencrypt/live/zenparty.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/zenparty.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_read_timeout 3600s;
    }
}
```

> `X-Forwarded-Proto` suffit : le serveur génère alors `wss://zenparty.example.com`. `ZEN_PUBLIC_URL` ne sert que si le proxy ne transmet aucun de ces en-têtes.

---

## Tests

Les scripts de test utilisent **Playwright** (outil de développement uniquement, aucune dépendance runtime).

```bash
# Optionnel : installer l'outil de test
npm i -D playwright && npx playwright install chromium

npm run test:core         # Cœur de synchro (horloge, directs, anti-rebond)
npm run test:protocol     # Protocole WebSocket brut (2 clients)
npm run test:e2e          # 2 onglets de démo + injection du bookmarklet
node scripts/mobile-test.js  # émulation mobile Chromium : lecteurs accessibles et panneau
npm run test:extension    # Extension MV3 réelle (Linux : xvfb-run -a npm run test:extension)
```

| Script | Vérifie |
|---|---|
| `smoke-test.js` | Handshake RFC 6455, welcome, présence, play/pause/seek, chat, ping/pong, validation |
| `e2e-test.js` | Deux onglets `/demo.html` synchronisés, injection du bookmarklet, contrôle depuis le site, absence de double injection |
| `core-test.js` | Horloge serveur (médiane, outliers), directs à durée infinie, fenêtre de garde anti-rebond |
| `extension-test.js` | Chargement MV3, 4 onglets de la popup, latence affichée, décalage personnel, mode spectateur, play/seek appliqués, action locale remontée |
| `visual-test.js` | Parcours complet + captures d'écran (desktop et mobile) |

---

## Limites connues

- **DRM (Netflix, Disney+…)** : la balise `<video>` existe, mais le contrôle précis peut être restreint par le navigateur. La compatibilité des sites et lecteurs dépend de leurs restrictions et doit être vérifiée sur chaque appareil.
- **Directs** : détectés via `duration === Infinity` ; la vitesse de lecture n'y est jamais modifiée, et le recalage n'intervient qu'au-delà de 3 s.
- **CSP stricte** : certains sites bloquent l'injection de styles ou de scripts. Le bookmarklet est auto-suffisant, mais un CSP très strict peut empêcher l'injection de la pastille (le script tente alors de continuer sans UI).
- **Lecture automatique** : un `play()` sans geste utilisateur peut être refusé. Le client peut retenter au toucher lorsque le salon est en lecture ; un geste direct sur le lecteur peut rester nécessaire.
- **Vitesse de lecture** : la correction de dérive ajuste `playbackRate` entre 0,94 et 1,06. Si l'utilisateur force une vitesse différente sur le site, elle peut être temporairement écrasée.
- **Frames** : le bookmarklet ne peut accéder qu’aux iframes de même origine. L'extension s'injecte dans toutes les frames (`all_frames: true`), mais la pastille n'apparaît que dans la frame principale. Les lecteurs en iframe (Vimeo embarqué) peuvent nécessiter un test au cas par cas.
- **Salons** : 1000 codes possibles. Pour un service public à forte charge, passer à des codes plus longs et/ou à un stockage persistant.
- **Service worker MV3** : Chrome peut terminer le worker après inactivité. Le ping toutes les 10 s maintient la connexion active ; en cas d'arrêt, le worker redémarre et se reconnecte au prochain événement.

---

## Sécurité

- Aucune vidéo hébergée, aucun flux transit par le serveur.
- Le chat est **neutralisé** (texte seul, jamais de HTML) et limité à 400 caractères / 5 messages par 5 secondes.
- Les codes de salon sont validés par regex côté serveur (`^ZEN-\d{3}$`).
- Les trames WebSocket sont plafonnées à 64 Ko et doivent être masquées (conformité RFC 6455).
- Aucun cookie, aucun tracker, aucune télémétrie.
- Le salon est privé par connaissance du code : pas de liste publique ni d'indexation. Pour une session sensible, auto-hébergez en HTTPS/WSS.

---

## Licence

MIT — © 2026 ZenParty.

La vidéo de démonstration (`public/demo/zenparty-sample.mp4`) est l'extrait du film **Sintel** de la Blender Foundation, sous licence **Creative Commons Attribution 3.0**.

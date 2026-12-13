// Tests automatiques de Ma MangaThèque.
// Lancement : voir tests/README.md (en bref : `cd tests && npm install && npm test`).
//
// Chaque test ouvre l'app dans un navigateur neuf. Les services extérieurs (Worker, AniList,
// Jikan, Google Books, BnF…) sont simulés : les tests sont rapides et ne dépendent pas d'internet.
// La date est figée au 8 octobre 2026 pour que les estimations de sortie restent stables.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');
// Pour que les tests puissent simuler aussi les demandes faites par le service worker (jaquettes)
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';

const RACINE = path.join(__dirname, '..');
const DONNEES = path.join(__dirname, 'donnees');
const WORKER = 'https://manga-gemini-proxy.nabil-chilla.workers.dev';
const DATE_TEST = new Date('2026-10-08T12:00:00');

// --- Mini cadre de test ---------------------------------------------------------------

const tests = [];
function test(nom, fn) { tests.push({ nom, fn }); }

let verifications = 0;
function verifier(condition, message) {
  verifications++;
  if (!condition) throw new Error(message);
}
function egal(obtenu, attendu, message) {
  verifier(JSON.stringify(obtenu) === JSON.stringify(attendu),
    `${message}\n      attendu : ${JSON.stringify(attendu)}\n      obtenu  : ${JSON.stringify(obtenu)}`);
}

// --- Serveur local : sert les fichiers de l'app (la caméra exige http, pas file://) ---

// Version du service worker servie par le serveur de test (null : celle du dépôt)
let versionSwPubliee = null;
function demarrerServeur() {
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
  const serveur = http.createServer((req, res) => {
    const chemin = path.join(RACINE, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!chemin.startsWith(RACINE) || !fs.existsSync(chemin) || fs.statSync(chemin).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': (types[path.extname(chemin)] || 'application/octet-stream') + '; charset=utf-8' });
    // Test de mise à jour : le service worker publié peut être une « nouvelle version »
    if (versionSwPubliee && chemin === path.join(RACINE, 'sw.js')) {
      res.end(fs.readFileSync(chemin, 'utf8').replace(/const VERSION = '[^']+'/, `const VERSION = '${versionSwPubliee}'`));
      return;
    }
    fs.createReadStream(chemin).pipe(res);
  });
  return new Promise(resolve => serveur.listen(0, '127.0.0.1', () => resolve(serveur)));
}

// --- Ouverture de l'app avec les services simulés ---------------------------------------

// `services` : fonctions facultatives { anilist, jikan, googleBooks, worker } qui reçoivent la requête
// et renvoient { status, body } (objet → JSON). Par défaut : 404.
async function ouvrirApp(navigateur, base, services = {}, options = {}) {
  // Service worker désactivé ici (il court-circuiterait les services simulés) ; testé à part
  const contexte = await navigateur.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera'], locale: 'fr-FR', timezoneId: 'Europe/Paris', serviceWorkers: options.serviceWorkers || 'block' });
  const page = await contexte.newPage();
  const erreurs = [];
  page.on('pageerror', e => erreurs.push(e.message));
  const alertes = [];
  page.on('dialog', d => { alertes.push(d.message()); d.accept(); });
  await page.clock.setFixedTime(DATE_TEST);

  const repondre = (route, rep) => route.fulfill({
    status: (rep && rep.status) || (rep ? 200 : 404),
    contentType: 'application/json',
    body: rep ? (typeof rep.body === 'string' ? rep.body : JSON.stringify(rep.body)) : '{}'
  });
  await page.route('https://cdn.jsdelivr.net/**', route => route.fulfill({ path: require.resolve('@zxing/library/umd/index.min.js'), contentType: 'application/javascript' }));
  await page.route(WORKER + '/mangainsight/*', route => route.fulfill({
    path: path.join(DONNEES, route.request().url().endsWith('core') ? 'mangainsight-core.json' : 'mangainsight-rows.json'),
    contentType: 'application/json'
  }));
  await page.route(WORKER + '/**', async route => {
    if (route.request().url().includes('/mangainsight/')) return route.fallback();
    repondre(route, services.worker && await services.worker(route.request()));
  });
  await page.route('https://graphql.anilist.co/**', async route => repondre(route, services.anilist && await services.anilist(route.request())));
  await page.route('https://api.jikan.moe/**', async route => repondre(route, services.jikan && await services.jikan(route.request())));
  await page.route('https://www.googleapis.com/**', async route => repondre(route, services.googleBooks ? await services.googleBooks(route.request()) : { body: { totalItems: 0 } }));

  await page.goto(base + '/index.html');
  await page.waitForFunction(() => typeof rendreVues === 'function' && document.readyState === 'complete');
  await page.waitForTimeout(300);
  return { page, contexte, erreurs, alertes, fermer: () => contexte.close() };
}

// Tomes 1..n possédés ; les `lus` premiers sont lus ; `sauf` = numéros non possédés
function tomes(n, lus = 0, sauf = []) {
  return Array.from({ length: n }, (_, i) => ({ numero: i + 1, possede: !sauf.includes(i + 1), lu: i < lus }));
}

async function definirBibliotheque(page, series) {
  await page.evaluate((s) => { bibliotheque = s; rendreVues(); }, series);
}

// Données Manga Insight de test, avec des sorties en plus : [titre « Série Vol.N », année, mois, éditeur, EAN]
async function avecSortiesEnPlus(page, lignes) {
  const core = JSON.parse(fs.readFileSync(path.join(DONNEES, 'mangainsight-core.json'), 'utf8'));
  const rows = JSON.parse(fs.readFileSync(path.join(DONNEES, 'mangainsight-rows.json'), 'utf8'));
  for (const [titre, annee, mois, editeur, ean] of lignes) {
    if (!core.dict.editor.includes(editeur)) core.dict.editor.push(editeur);
    core.col.year.push(annee); core.col.month.push(mois); core.col.editor.push(core.dict.editor.indexOf(editeur));
    rows.title.push(titre); rows.ean.push(ean || '');
  }
  core.n = rows.n = rows.title.length;
  await page.route(WORKER + '/mangainsight/*', route => route.fulfill({ body: JSON.stringify(route.request().url().endsWith('core') ? core : rows), contentType: 'application/json' }));
  await page.evaluate(() => chargerMangaInsight(true));
}

// Charge les données Manga Insight de test et met les séries à jour
async function avecMangaInsight(page, series) {
  await page.evaluate(async (s) => { bibliotheque = s; await majMangaInsightAuDemarrage(); rendreVues(); }, series);
}

// =========================================================================================
// Tests
// =========================================================================================

test('Chaque élément utilisé par le code existe dans la page', async () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const js = fs.readdirSync(path.join(RACINE, 'js')).map(f => fs.readFileSync(path.join(RACINE, 'js', f), 'utf8')).join('\n');
  const utilises = new Set([...js.matchAll(/getElementById\('([\w-]+)'\)/g)].map(m => m[1]));
  const definis = new Set([...html.matchAll(/id="([\w-]+)"/g)].map(m => m[1]));
  const manquants = [...utilises].filter(id => !definis.has(id));
  egal(manquants, [], 'identifiants utilisés par le code mais absents de index.html');
});

test('Qualité du code : aucune erreur signalée par ESLint (noms mal écrits, code inutile…)', async () => {
  egal(await require('./qualite.js').verifierQualite(), [], 'problèmes de qualité du code (détail : node tests/qualite.js)');
});

test('Le numéro de version est le même partout', async () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const affiche = (html.match(/version-tag">v([\d.]+)</) || [])[1];
  const fichiers = [...html.matchAll(/(?:src|href)="(?:js|css)\/[^"?]+\?v=([\d.]+)"/g)].map(m => m[1]);
  verifier(affiche, 'numéro de version affiché introuvable');
  verifier(fichiers.length >= 10, 'fichiers CSS / JS non référencés avec ?v=');
  egal([...new Set(fichiers)], [affiche], 'les ?v= des fichiers doivent correspondre à la version affichée');
  const versionSw = (fs.readFileSync(path.join(RACINE, 'sw.js'), 'utf8').match(/const VERSION = '([\d.]+)'/) || [])[1];
  egal(versionSw, affiche, 'la VERSION du service worker (sw.js) doit correspondre à la version affichée');
  const zxingApp = (fs.readFileSync(path.join(RACINE, 'js', 'isbn-scanner.js'), 'utf8').match(/ZXING_URL = '([^']+)'/) || [])[1];
  egal(fs.readFileSync(path.join(RACINE, 'sw.js'), 'utf8').includes(`ZXING_URL = '${zxingApp}'`), true, 'même bibliothèque de scan dans sw.js et isbn-scanner.js');
  const icone = (html.match(/rel="apple-touch-icon" href="([^"?]+)/) || [])[1];
  verifier(icone && fs.existsSync(path.join(RACINE, icone)), "l'icône de l'écran d'accueil est un fichier du dépôt : " + icone);
});

test('Worker : copie de secours de Manga Insight quand le site ne répond plus', async () => {
  const worker = (await import(path.join(RACINE, 'worker', 'worker.js'))).default;
  const stockage = new Map();
  const env = { MANGA_KV: { get: async (k) => stockage.get(k) ?? null, put: async (k, v) => { stockage.set(k, v); } } };
  const fetchOrigine = global.fetch;
  let site = 'ok', ecritures = 0;
  const contenu = '{"generated_at":"2026-10-02","n":1,"col":{}}' + ' '.repeat(200000);
  global.fetch = async (url) => {
    if (!String(url).includes('mangainsight.fr')) throw new Error('requête inattendue');
    if (site === 'panne') throw new Error('connexion impossible');
    if (site === 'erreur') return new Response('indisponible', { status: 503 });
    if (site === 'html') return new Response('<html>Maintenance</html>');
    return new Response(contenu);
  };
  const appel = async () => {
    const enAttente = [];
    const r = await worker.fetch(new Request('https://w.dev/mangainsight/core'), env, { waitUntil: (p) => enAttente.push(p) });
    await Promise.all(enAttente);
    return r;
  };
  try {
    // Site en panne et pas encore de copie : erreur claire
    site = 'panne';
    let r = await appel();
    egal(r.status, 502, 'pas encore de copie');
    // Site en ligne : données du site, copie gardée
    site = 'ok';
    r = await appel();
    egal([r.status, r.headers.get('X-Source'), (await r.text()).length], [200, 'site', contenu.length], 'données du site');
    verifier(stockage.get('mangainsight:core') === contenu, 'copie de secours gardée');
    // Copie rafraîchie au plus une fois par semaine
    const put = env.MANGA_KV.put;
    env.MANGA_KV.put = async (k, v) => { ecritures++; return put(k, v); };
    await appel();
    egal(ecritures, 0, 'pas de nouvelle copie dans la semaine');
    // Site en erreur ou injoignable : la copie est servie
    for (const etat of ['erreur', 'panne', 'html']) {
      site = etat;
      r = await appel();
      egal([r.status, r.headers.get('X-Source'), (await r.text()).length], [200, 'copie', contenu.length], 'copie servie (' + etat + ')');
    }
  } finally {
    global.fetch = fetchOrigine;
  }
});

test('Surveillance des sources : pannes passagères réessayées, e-mail 🟡 ou 🔴 qui dit quoi faire', async () => {
  const { execFile } = require('child_process');
  const n = 10001;
  let pannes = {}; // chemin → nombre de réponses 503 encore à donner (Infinity : panne qui dure)
  let formatChange = false;
  const serveur = http.createServer((req, res) => {
    const chemin = new URL(req.url, 'http://x').pathname;
    const envoyer = (corps) => { res.writeHead(200, { 'Content-Type': 'application/json', 'X-Source': 'site' }); res.end(req.method === 'HEAD' ? '' : JSON.stringify(corps)); };
    const cle = Object.keys(pannes).find(c => chemin.startsWith(c));
    if (cle && pannes[cle] > 0) { pannes[cle]--; res.writeHead(503); res.end('indisponible'); return; }
    if (chemin === '/w/mangainsight/core') return envoyer({ n, generated_at: new Date().toISOString(), col: { year: [], month: [], editor: [] }, dict: { editor: [] } });
    if (chemin === '/w/mangainsight/rows') return envoyer({ n, ean: [], title: Array.from({ length: n }, (_, i) => formatChange ? 'One Piece ' + i : 'One Piece Vol.' + i) });
    if (chemin === '/w/isbn') return envoyer({ trouve: true, titre: 'Dragon Ball 1' });
    if (chemin === '/w/edition') return envoyer({ notices: [{ titre: 'Berserk prestige 1', isbn: '9782344000000' }] });
    if (chemin === '/w/modeles') return envoyer({ utilises: ['m1'], disponibles: ['m1'] });
    if (chemin === '/anilist') return envoyer({ data: { Page: { media: [{ title: { romaji: 'One Piece' }, coverImage: { large: 'https://x/1.jpg' } }] } } });
    if (chemin.startsWith('/jikan')) return envoyer({ data: [{ title: 'Naruto' }] });
    res.writeHead(404); res.end();
  });
  await new Promise(ok => serveur.listen(0, '127.0.0.1', ok));
  const adresse = `http://127.0.0.1:${serveur.address().port}`;
  const lancer = () => new Promise(ok => execFile(process.execPath, [path.join(__dirname, 'surveillance.js')], {
    env: { ...process.env, GITHUB_STEP_SUMMARY: '', SURVEILLANCE_WORKER: adresse + '/w', SURVEILLANCE_ANILIST: adresse + '/anilist', SURVEILLANCE_JIKAN: adresse + '/jikan', SURVEILLANCE_ATTENTE_MS: '50', SURVEILLANCE_PAUSE_MS: '1' }
  }, (erreur, sortie) => ok({ code: erreur ? erreur.code : 0, sortie })));
  try {
    let r = await lancer();
    egal(r.code, 0, 'tout va bien : pas d’échec (donc pas d’e-mail)');
    // Panne de quelques minutes : revenue au nouvel essai, pas d'e-mail
    pannes = { '/w/isbn': 3 };
    r = await lancer();
    verifier(r.code === 0 && r.sortie.includes('nouvel essai'), 'panne passagère revenue : pas d’e-mail\n' + r.sortie);
    // Panne qui dure : avertissement 🟡 « rien à faire »
    pannes = { '/w/isbn': Infinity };
    r = await lancer();
    verifier(r.code === 1 && /::warning title=🟡 Panne passagère probable::BnF : livre par ISBN \(via le Worker\) ne répond pas .*Rien à faire/.test(r.sortie), 'panne qui dure : ligne 🟡\n' + r.sortie);
    verifier(!r.sortie.includes('::error'), 'une panne n’est pas annoncée comme un changement');
    // Format changé : 🔴 tout de suite, sans attendre, avec la fonction touchée
    pannes = {};
    formatChange = true;
    r = await lancer();
    verifier(r.code === 1 && /::error title=🔴 Une source a changé::Manga Insight .* a changé\. Fonction touchée : Onglet À venir.*demande à Claude/.test(r.sortie) && !r.sortie.includes('nouvel essai'), 'changement : ligne 🔴\n' + r.sortie);
    // Jikan (facultatif) en panne : pas d'échec
    formatChange = false;
    pannes = { '/jikan': Infinity };
    r = await lancer();
    egal(r.code, 0, 'source facultative en panne : pas d’e-mail');
  } finally {
    serveur.close();
  }
});

test('Configuration du déploiement du Worker cohérente', async () => {
  const toml = fs.readFileSync(path.join(RACINE, 'worker', 'wrangler.toml'), 'utf8');
  const nom = (toml.match(/^name = "([^"]+)"/m) || [])[1];
  const urlApp = (fs.readFileSync(path.join(RACINE, 'js', 'outils.js'), 'utf8').match(/WORKER_URL = '([^']+)'/) || [])[1];
  verifier(nom && urlApp && urlApp.startsWith(`https://${nom}.`), `le Worker déployé (${nom}) doit être celui appelé par l'app (${urlApp})`);
  egal((toml.match(/^main = "([^"]+)"/m) || [])[1], 'worker.js', 'fichier du Worker');
  verifier(/^keep_vars = true/m.test(toml), 'les variables du tableau de bord Cloudflare sont conservées');
  // Chaque env.X du Worker est soit un stockage déclaré ici, soit un secret / une variable gardés dans Cloudflare
  const utilises = [...new Set([...fs.readFileSync(path.join(RACINE, 'worker', 'worker.js'), 'utf8').matchAll(/env\.([A-Z_]+)/g)].map(m => m[1]))].sort();
  const kv = [...toml.matchAll(/binding = "([A-Z_]+)"/g)].map(m => m[1]);
  egal(utilises.filter(n => !kv.includes(n)), ['BACKUP_TOKEN', 'GEMINI_API_KEY', 'GEMINI_MODELES'], 'secrets et variables attendus dans Cloudflare (sinon : les déclarer)');
});

test("L'app démarre sans erreur, avec sa barre d'onglets en bas", async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  egal(await page.$$eval('.barre-onglets button', b => b.map(x => x.getAttribute('aria-label') || x.textContent.replace(/\d+$/, ''))), ['📖Pile', '📚Collection', 'Ajouter (scanner un livre)', '📅À venir', '⚙️Réglages'], 'barre d\u2019onglets');
  egal(await page.$eval('.barre-onglets .active', b => b.id), 'tab-col-btn', 'Collection affichée au démarrage');
  await page.click('#tab-pal-btn');
  egal(await page.evaluate(() => [ongletActif, document.getElementById('view-pal').style.display]), ['pal', 'block'], 'onglet Pile');
  egal(erreurs, [], 'erreurs JavaScript au démarrage');
  await fermer();
});

test('Manga Insight : tomes parus, édition, rythme et estimation', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await avecMangaInsight(page, [
    { titre: 'Ao Ashi', tomes: tomes(3) },
    { titre: 'Berserk (Prestige)', editeur: 'Glénat', tomes: tomes(4) },
    { titre: 'One Piece', tomes: tomes(12) },
    { titre: 'Kagurabachi', tomes: tomes(10) },
    { titre: 'Moi, quand je me réincarne en Slime', tomes: tomes(5) },
    { titre: 'Dragon Ball', statut: 'Terminée', tomes: tomes(42) },
    { titre: 'Série Inexistante', tomes: tomes(1) }]);
  const r = await page.evaluate(() => bibliotheque.map(s => {
    const p = prochaineSortie(s);
    return [s.titre, s.tomesParus || null, s.parution ? s.parution.nom : null, p ? `${p.vol} ${moisTexte(p.k)}` : null];
  }));
  egal(r, [
    ['Ao Ashi', 36, 'Ao Ashi - Playmaker', '37 novembre 2026'],
    ['Berserk (Prestige)', 6, 'Berserk - Edition Prestige', '7 novembre 2026'],
    ['One Piece', 113, 'One Piece', '114 février 2027'],
    ['Kagurabachi', 10, 'Kagurabachi', '11 novembre 2026'],
    ['Moi, quand je me réincarne en Slime', 30, 'Moi quand je me réincarne en slime', '31 novembre 2026'],
    ['Dragon Ball', 42, 'Dragon ball', null],
    ['Série Inexistante', null, null, null]
  ], 'séries retrouvées (coffrets, collectors exclus) et estimations');
  verifier(await page.evaluate(() => !!bibliotheque[0].tomes[0].isbn), "l'ISBN des tomes possédés est rempli");
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Fiche : progression, prochain tome, tranches et ajout d’un tome manquant', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [
    { titre: 'Ao Ashi', tomesParus: 14, tomesParusSource: 'Manga Insight', statut: 'En cours', genre: 'Seinen, Sport', tomes: tomes(14, 4, [6, 9]) },
    { titre: 'One Piece', tomesParus: 110, tomesParusSource: 'Manga Insight', tomes: tomes(12, 4) }]);
  await page.evaluate(() => ouvrirModalSerie(0));
  const tuiles = () => page.$$eval('.fiche-tuile', l => l.map(t => t.innerText.replace(/\s+/g, ' ')));
  egal(await tuiles(), ['✓ 12/14 possédés', '4 lus'], 'tuiles à côté de la jaquette');
  egal(await page.textContent('#fiche-resume'), '14 tomes parus', 'résumé');
  egal(await page.$$eval('#modal-pastilles .pastille', p => p.map(x => x.textContent)), ['En cours'], 'seulement le statut sous le titre');
  egal(await page.textContent('#fiche-infos-apercu'), 'Auteur, éditeur, genres', 'ligne « Infos de la série » : aperçu');
  verifier(!(await page.isVisible('#page-infos')), 'page des infos fermée au départ');
  // Les infos s'ouvrent à la place de la fiche, dans la même fenêtre et à la même taille
  const hauteurFiche = await page.$eval('#detail-modal .modal-content', c => c.offsetHeight);
  await page.click('#fiche-infos-serie');
  egal(await page.evaluate(() => [document.getElementById('page-fiche').hidden, document.getElementById('page-infos').hidden, document.querySelector('#detail-modal .modal-content').getAttribute('aria-labelledby')]),
    [true, false, 'infos-titre'], 'page des infos à la place de la fiche');
  egal(await page.$eval('#detail-modal .modal-content', c => c.offsetHeight), hauteurFiche, 'même taille que la fiche');
  egal(await page.textContent('#infos-retour'), '‹ Ao Ashi', 'retour vers la fiche');
  egal(await page.$$eval('#fiche-infos-liste > *', l => l.map(x => x.textContent)), ['Auteur', 'inconnu', 'Genres', 'SeinenSport'], 'infos');
  egal(await page.$$eval('#fiche-infos-liste .pastille', l => l.map(x => x.textContent)), ['Seinen', 'Sport'], 'genres en pastilles');
  await page.click('#infos-retour');
  egal(await page.evaluate(() => [document.getElementById('page-fiche').hidden, document.getElementById('page-infos').hidden, document.querySelector('#detail-modal .modal-content').style.height]),
    [false, true, ''], '« ‹ Ao Ashi » revient à la fiche');
  await page.click('#modal-volumes-grid .tome-box >> text=/^6$/');
  egal(await tuiles(), ['✓ 13/14 possédés', '4 lus'], 'après appui sur le tome 6');
  await page.click('#modal-volumes-grid .tome-box >> text=/^9$/');
  egal(await page.textContent('#fiche-resume'), '14 tomes parus · à jour ✓', 'tous les tomes parus');
  // Astuce « touche / appui long » : seulement aux premières ouvertures
  verifier(await page.isVisible('#fiche-astuce'), 'astuce visible au début');
  await page.evaluate(() => { for (let i = 0; i < 5; i++) ouvrirModalSerie(0); });
  verifier(!(await page.isVisible('#fiche-astuce')), 'astuce cachée ensuite');
  await page.evaluate(() => { bibliotheque[0].tomes.find(t => t.numero === 9).possede = false; });

  await page.evaluate(() => ouvrirModalSerie(1));
  // One Piece : regroupé par arcs (coffrets Glénat), puis par tranches de 10 après le dernier coffret
  egal(await page.$$eval('.tranche-nom', t => t.map(x => x.textContent)), [
    'East Blue1–12', 'Alabasta13–23', 'Skypiea24–32', 'Water Seven33–45', 'Thriller Bark46–53', 'Marine Ford54–61',
    'Île des hommes-poissons62–70', 'Dressrosa71–80', 'Tougato81–90', 'Pays des Wa91–104', 'Tomes 105–110'
  ], '110 tomes → 10 arcs puis une tranche');
  egal(await page.$$eval('.tranche.ouverte .tranche-nom', t => t.map(x => x.textContent)), ['Alabasta13–23'], 'arc du prochain tome déplié');
  await page.click('.tranche-entete >> text=Water Seven');
  egal(await page.$$eval('.tranche.ouverte', t => t.length), 2, 'dépliage d’un arc');

  // Un coffret acheté : tout l'arc d'un coup, avec « Annuler »
  await page.click('.tranche.ouverte .tranche-tout >> text=Alabasta');
  egal(await page.textContent('#toast span'), '✓ Arc Alabasta : 11 tomes ajoutés', 'message');
  egal(await page.textContent('#fiche-possedes'), '✓ 23/110', 'tomes 13 à 23 possédés');
  egal(await page.$$eval('.tranche-tout', b => b.some(x => x.textContent.includes('Alabasta'))), false, 'plus de bouton pour un arc complet');
  await page.click('#toast button');
  egal(await page.textContent('#fiche-possedes'), '✓ 12/110', '« Annuler » retire le coffret');
  // Édition spéciale : pas d'arcs (le découpage est celui de l'édition standard)
  await page.evaluate(() => { bibliotheque[1].titre = 'One Piece (Collector)'; remplirModalSerie(1); });
  egal(await page.$eval('.tranche-nom', t => t.textContent), 'Tomes 1–10', 'tranches de 10 pour une autre édition');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Collection : cartes et tri « À compléter »', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [
    { titre: 'One Piece', tomesParus: 110, tomes: tomes(12, 4) },
    { titre: 'Berserk (Prestige)', tomesParus: 6, tomes: tomes(4) },
    { titre: 'Dragon Ball', statut: 'Terminée', tomesParus: 42, tomes: tomes(42, 42) },
    { titre: 'Kagurabachi', tomes: tomes(5, 3, [3]) }]);
  await page.selectOption('#tri-select', 'completer');
  egal(await page.$$eval('.series-card', c => c.map(x => x.querySelector('.series-title').textContent + ' — ' + x.querySelector('.series-meta').textContent)), [
    'Kagurabachi — 4 possédés · 1 à acheter · 3 lus',
    'Berserk (Prestige) — 4 / 6 · 2 à acheter · 0 lu',
    'One Piece — 12 / 110 · 98 à acheter · 4 lus',
    'Dragon Ball — 42 / 42 · Complète ✓ · 42 lus'
  ], 'ordre et contenu des cartes');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Collection : filtres par statut et par éditeur', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [
    { titre: 'One Piece', editeur: 'Glénat', statut: 'En cours', tomesParus: 110, tomes: tomes(12) },
    { titre: 'Berserk (Prestige)', editeur: 'Glénat', tomesParus: 6, tomes: tomes(6) },
    { titre: 'Dragon Ball', editeur: 'Glénat', statut: 'Terminée', tomesParus: 42, tomes: tomes(42) },
    { titre: 'Kagurabachi', editeur: 'Kana', tomesParus: 11, tomes: tomes(9) },
    { titre: 'Blue Lock', editeur: 'Pika', misDeCote: true, tomesParus: 31, tomes: tomes(10) }]);
  const filtres = () => page.$$eval('.filtres-collection .filtre[data-filtre]', b => b.map(x => (x.classList.contains('actif') ? '*' : '') + x.textContent));
  const titres = () => page.$$eval('.series-card .series-title', t => t.map(x => x.textContent));
  egal(await filtres(), ['*Toutes5', 'En cours3', 'À compléter2', 'Terminées1', 'Mises de côté1'], 'filtres avec leur nombre de séries');
  await page.click('.filtre[data-filtre="a-completer"]');
  egal(await titres(), ['Kagurabachi', 'One Piece'], 'à compléter (hors séries mises de côté)');
  await page.click('.filtre[data-filtre="de-cote"]');
  egal(await titres(), ['Blue Lock'], 'mises de côté');

  // Éditeur, combiné au filtre de statut et à la recherche
  await page.click('.filtre[data-filtre="toutes"]');
  await page.selectOption('.filtres-collection select', 'Glénat');
  egal(await titres(), ['Berserk (Prestige)', 'Dragon Ball', 'One Piece'], 'éditeur Glénat');
  await page.click('.filtre[data-filtre="en-cours"]');
  egal(await titres(), ['Berserk (Prestige)', 'One Piece'], 'Glénat et en cours');
  await page.fill('#recherche-input', 'zzz');
  verifier((await page.textContent('#view-collection')).includes('Aucune série ne correspond à « zzz » dans ce filtre.'), 'message sans résultat');
  await page.click('#view-collection button:has-text("Tout afficher")');
  await page.fill('#recherche-input', '');
  egal((await titres()).length, 5, '« Tout afficher » retire les filtres');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Pile à lire : en cours, encore un effort, à commencer', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const t = (n, lus, luLe) => tomes(n, lus).map((x, i) => (i < lus && luLe ? { ...x, luLe } : x));
  await definirBibliotheque(page, [
    { titre: 'Kagurabachi', tomes: t(10, 3, 1000) },
    { titre: 'Ao Ashi', tomes: t(36, 30, 5000) },
    { titre: 'Berserk of Gluttony', tomes: t(13, 12) },
    { titre: 'Berserk (Prestige)', tomes: t(4, 0) },
    { titre: 'Dragon Ball', tomes: t(42, 42) }]);
  await page.evaluate(() => changerOnglet('pal'));
  const onglets = () => page.$$eval('#view-pal .selecteur-vue button', b => b.map(x => (x.className === 'actif' ? '*' : '') + x.textContent));
  const cartes = () => page.$$eval('#view-pal .pal-item', els => els.map(e => e.querySelector('.pal-title').textContent + ' — ' + e.querySelector('.pal-tome').textContent));
  egal(await onglets(), ['*En cours2', 'Effort1', 'À débuter1'], 'sous-onglets avec leur nombre de séries');
  egal(await cartes(), ['Ao Ashi — Tome 31 · encore 6 à lire', 'Kagurabachi — Tome 4 · encore 7 à lire'], 'en cours : la dernière lue en haut');
  await page.click('#view-pal .selecteur-vue button >> text=Effort');
  egal(await cartes(), ['Berserk of Gluttony — Tome 13 · le dernier, courage !'], 'encore un effort');
  await page.click('#view-pal .selecteur-vue button >> text=À débuter');
  egal(await cartes(), ['Berserk (Prestige) — Tome 1 · 4 tomes à lire'], 'à commencer');

  // « Lu ✓ » : la série change de sous-onglet, un message le signale
  await page.click('.pal-item:has-text("Berserk (Prestige)") .btn-read-action');
  egal(await page.textContent('#toast span'), 'Berserk (Prestige) passe dans « Effort »', 'message de changement de groupe');
  egal(await onglets(), ['En cours2', 'Effort2', '*À débuter0'], 'on reste sur le sous-onglet choisi');
  verifier((await page.textContent('#view-pal')).includes('Rien à commencer'), 'message quand le groupe est vide');
  await page.click('#view-pal .selecteur-vue button >> text=En cours');
  await page.click('.pal-item:has-text("Kagurabachi") .btn-read-action');
  egal((await cartes()).slice(0, 2), ['Kagurabachi — Tome 5 · encore 6 à lire', 'Ao Ashi — Tome 31 · encore 6 à lire'], '« Lu ✓ » fait remonter la série lue');
  await page.click('#view-pal .selecteur-vue button >> text=Effort');
  await page.click('.pal-item:has-text("Berserk of Gluttony") .btn-read-action');
  egal(await page.textContent('#toast span'), '🎉 Berserk of Gluttony : plus rien à lire, bravo !', 'série terminée');
  egal(await page.evaluate(() => document.getElementById('detail-modal').classList.contains('active')), false, '« Lu ✓ » n’ouvre pas la fiche');

  // Appui par erreur : « Annuler » remet le tome dans la pile
  await page.click('#toast button');
  egal(await page.evaluate(() => { const t = bibliotheque.find(s => s.titre === 'Berserk of Gluttony').tomes[12]; return [t.lu, t.luLe ?? null]; }), [false, null], '« Annuler » : tome de nouveau à lire');
  egal((await cartes())[0], 'Berserk of Gluttony — Tome 13 · le dernier, courage !', 'la série revient dans « Effort »');
  await page.click('#view-pal .selecteur-vue button >> text=En cours');
  await page.click('.pal-item:has-text("Ao Ashi") .btn-read-action');
  egal([await page.textContent('#toast span'), await page.isVisible('#toast button')], ['✓ Ao Ashi — tome 31 lu', true], 'message et « Annuler » même sans changement de groupe');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Statistiques de lecture : rythme, lus par semaine, bilan lus / achetés, séries du moment', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const le = (jour) => new Date(jour + 'T12:00:00').getTime();
  const kagurabachi = tomes(10, 3).map((t, i) => (i < 3 ? { ...t, luLe: le('2026-10-06') } : t));
  const aoAshi = tomes(36, 30).map((t, i) => (i === 27 ? { ...t, luLe: le('2026-09-22') } : i >= 28 && i < 30 ? { ...t, luLe: le('2026-09-30') } : t));
  await definirBibliotheque(page, [{ titre: 'Kagurabachi', tomes: kagurabachi }, { titre: 'Ao Ashi', tomes: aoAshi }]);
  // État de la pile noté trois semaines plus tôt : 40 possédés, 30 lus
  await page.evaluate(() => dbSet('historique-pile', { '2026-09-21': { possedes: 40, lus: 30 } }));
  await page.evaluate(() => changerOnglet('pal'));
  await page.click('#view-pal .bouton-stats');
  await page.waitForSelector('#stats-modal.active');
  const tuiles = await page.$$eval('#stats-contenu .stats-tuiles .fiche-tuile', t => t.map(x => x.textContent));
  // 6 tomes lus datés en 16 jours → ≈ 11 par mois ; 13 à lire → 2 mois
  egal(tuiles, ['13à lire', '≈ 11lus / mois', '≈ 2mois pour rattraper'], 'tuiles : pile, rythme, temps pour rattraper');
  egal(await page.$$eval('.stats-colonne', c => c.map(x => x.querySelector('.stats-libelle').textContent + ':' + x.querySelector('.stats-nombre').textContent)),
    ['21 sept.:1', '28:2', '5 oct.:3'], 'une barre par semaine depuis la première lecture datée');
  const textes = await page.$$eval('#stats-contenu .stats-section', s => s.map(x => x.textContent));
  verifier(textes[1].includes('Depuis le 21 sept. : tu achètes plus que tu ne lis') && textes[1].includes('+6achetés') && textes[1].includes('+3lus') && textes[1].includes('+3sur la pile'), 'bilan lus / achetés : ' + textes[1]);
  egal(await page.$$eval('.stats-serie', b => b.map(x => x.textContent)), ['Ao Ashi · 3 tomes lus', 'Kagurabachi · 3 tomes lus'], 'séries du moment');
  verifier(!(await page.textContent('#stats-modal')).toLowerCase().includes('objectif'), 'pas d’objectif');
  egal(await page.evaluate(async () => (await dbGet('historique-pile'))['2026-10-05']), { possedes: 46, lus: 33 }, 'état de la semaine noté');
  // Toucher une série ouvre sa fiche
  await page.click('.stats-serie >> text=Kagurabachi');
  egal(await page.evaluate(() => [document.getElementById('stats-modal').classList.contains('active'), document.getElementById('detail-modal').classList.contains('active')]), [false, true], 'la fiche remplace les statistiques');

  // Pas encore d'historique : le bilan est annoncé pour la semaine suivante
  await page.evaluate(async () => { fermerModal(); await dbSet('historique-pile', {}); await ouvrirStatistiques(); });
  verifier((await page.textContent('#stats-contenu')).includes('Le bilan commencera la semaine prochaine'), 'bilan pas encore disponible');
  // Aucun tome lu daté
  await page.evaluate(async () => { fermerStatistiques(); bibliotheque.forEach(s => s.tomes.forEach(t => delete t.luLe)); await ouvrirStatistiques(); });
  verifier((await page.textContent('#stats-contenu')).includes('Marque des tomes comme lus'), 'message sans lecture datée');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Pile à lire : « En attente » quand le tome suivant manque (achats d’occasion)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const ac = tomes(8, 7).concat([12, 13, 14, 19].map(numero => ({ numero, possede: true, lu: false })));
  await definirBibliotheque(page, [
    { titre: 'Assassination Classroom', tomes: ac },
    { titre: 'Dreamland', tomes: tomes(10, 10).concat([{ numero: 24, possede: true, lu: false }]) },
    { titre: 'One Piece', tomes: tomes(20, 5) }
  ]);
  await page.evaluate(() => changerOnglet('pal'));
  const onglets = () => page.$$eval('#view-pal .selecteur-vue button', l => l.map(b => b.textContent));
  egal(await onglets(), ['En cours2', 'Effort0', 'À débuter0', 'En attente1'], 'Dreamland en attente (lu jusqu’au 10, possède le 24)');
  // Lire le tome 8 : Assassination Classroom passe en attente du tome 9
  await page.evaluate(() => { vuePile = 'enCours'; rendrePileALire(); });
  await page.click('.pal-item:has-text("Assassination Classroom") .btn-read-action');
  egal(await page.textContent('#toast span'), '⏳ Assassination Classroom : il te manque le tome 9 (et 10, 11) pour continuer', 'message après la lecture');
  egal(await onglets(), ['En cours1', 'Effort0', 'À débuter0', 'En attente2'], 'plus dans « En cours »');
  await page.evaluate(() => { vuePile = 'attente'; rendrePileALire(); });
  egal(await page.$$eval('#view-pal .pal-item', l => l.map(c => c.querySelector('.pal-title').textContent + ' | ' + c.querySelector('.pal-tome').textContent)), [
    'Assassination Classroom | Tome 12 · ⏳ il te manque le tome 9 (et 10, 11)',
    'Dreamland | Tome 24 · ⏳ il te manque le tome 11 (et 12 à 23)'
  ], 'cartes « En attente »');
  // Le tome 9 trouvé : la série revient dans « En cours »
  await page.evaluate(() => { bibliotheque[0].tomes.push({ numero: 9, possede: true, lu: false }); sauvegarder(); });
  egal(await page.evaluate(() => groupePile(bibliotheque[0])), 'enCours', 'de retour dans « En cours »');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Pile à lire : glisser une carte vers la droite pour « Lu ✓ »', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [{ titre: 'Ao Ashi', tomes: tomes(36, 30).map((t, i) => (i < 30 ? { ...t, luLe: 1000 } : t)) }]);
  await page.evaluate(() => changerOnglet('pal'));
  verifier(await page.isVisible('.astuce-glisser'), 'astuce affichée tant que le geste n\u2019a pas servi');
  const glisser = async (distance) => {
    const b = await page.locator('.pal-item').boundingBox();
    await page.mouse.move(b.x + 30, b.y + b.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(b.x + 30 + distance * i / 10, b.y + b.height / 2 + i);
    await page.mouse.up();
    await page.waitForTimeout(350);
  };
  const lus = () => page.evaluate(() => bibliotheque[0].tomes.filter(t => t.lu).length);

  // Petit glissement : la carte revient, rien ne change, la fiche ne s'ouvre pas
  await glisser(60);
  egal([await lus(), await page.evaluate(() => document.getElementById('detail-modal').classList.contains('active'))], [30, false], 'glissement trop court : rien');
  // Grand glissement : tome lu, avec « Annuler »
  await glisser(250);
  egal(await lus(), 31, 'glissement vers la droite : tome 31 lu');
  egal(await page.textContent('#toast span'), '✓ Ao Ashi — tome 31 lu', 'message avec « Annuler »');
  egal(await page.textContent('.pal-item .pal-tome'), 'Tome 32 · encore 5 à lire', 'la carte passe au tome suivant');
  egal(await page.isVisible('.astuce-glisser'), false, 'astuce masquée une fois le geste utilisé');
  // Un simple appui ouvre toujours la fiche
  await page.click('.pal-item .pal-title');
  egal(await page.evaluate(() => document.getElementById('detail-modal').classList.contains('active')), true, 'appui : ouvre la fiche');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('À venir : sorties par mois, achats cochables, annuler, mise de côté', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await avecMangaInsight(page, [
    { titre: 'Ao Ashi', tomes: tomes(36, 30) },
    { titre: 'Berserk (Prestige)', tomes: tomes(4) },
    { titre: 'One Piece', tomes: tomes(12, 4) },
    { titre: 'Kagurabachi', tomes: tomes(10, 0, [4]) }]);
  await page.evaluate(() => changerOnglet('avenir'));
  egal(await page.$$eval('#view-avenir .pal-section', s => s.map(x => x.textContent)),
    ['📅 Novembre 2026 le mois prochain', '📅 Février 2027'], 'mois des prochaines sorties');

  await page.click('.selecteur-vue button >> text=À acheter');
  const achats = () => page.$$eval('.achat-item', c => c.map(x => x.querySelector('.pal-title').textContent + ' ' + [...x.querySelectorAll('.achat-tome, .achat-reste')].map(y => y.textContent).join(',')));
  egal(await achats(), ['Kagurabachi 4', 'Berserk (Prestige) 5,6', 'One Piece 13,14,15,+98'], 'tomes à acheter');
  await page.click('.achat-item:has-text("Berserk") .achat-tome >> text=5');
  egal(await achats(), ['Berserk (Prestige) 6', 'Kagurabachi 4', 'One Piece 13,14,15,+98'], 'après achat du tome 5');
  await page.click('#toast button');
  egal(await page.evaluate(() => bibliotheque[1].tomes.some(t => t.numero === 5)), false, '« Annuler » retire le tome ajouté');

  await page.evaluate(() => ouvrirModalSerie(2));
  await page.click('button[aria-label="Plus d\'actions"]');
  await page.click('#menu-mise-de-cote');
  await page.evaluate(() => fermerModal());
  egal((await achats()).some(a => a.startsWith('One Piece')), false, 'série mise de côté retirée des achats');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('« Tout mettre à jour » : tomes parus, infos et jaquettes, avec un seul bilan', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, { worker: () => ({ body: { total: 0, notices: [] } }) });
  const jaquette = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="90" height="135"><rect width="90" height="135"/></svg>');
  await definirBibliotheque(page, [
    { titre: 'Ao Ashi', auteur: 'Yūgo Kobayashi', genre: 'Sport', editeur: 'Mangetsu', couverture: jaquette, tomes: tomes(3) },
    { titre: 'Série Inexistante', tomes: tomes(1) }]);
  await page.evaluate(() => ouvrirParametres());
  await page.click('#bouton-tout-maj');
  await page.waitForSelector('#confirm-modal.active');
  verifier((await page.textContent('#confirm-message')).includes('🖼️ Jaquettes manquantes'), 'les trois étapes annoncées');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.getElementById('completion-titre').textContent === '✅ Tout est à jour', null, { timeout: 60000 });
  const bilan = await page.textContent('#completion-bilan');
  verifier(bilan.startsWith('🔄 1 série(s) mises à jour avec Manga Insight'), 'bilan des tomes parus : ' + bilan);
  verifier(bilan.includes('Série Inexistante'), 'série introuvable signalée : ' + bilan);
  verifier(bilan.includes('\n\n✨ '), 'bilan des infos : ' + bilan);
  verifier(bilan.includes('\n\n🖼️ Aucune nouvelle jaquette.\nToujours sans jaquette (1) : Série Inexistante.'), 'bilan des jaquettes : ' + bilan);
  egal(await page.textContent('#completion-bouton'), 'Fermer', 'bouton Fermer à la fin');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Sauvegarde : état dans les Paramètres et restauration d\u2019une ancienne version', async ({ navigateur, base }) => {
  const envois = [];
  const versions = {
    actuelle: { date: '2026-10-08T08:15:00.000Z', series: 2, tomes: 5 },
    versions: [{ id: '2026-10-06T19:40:00.000Z', date: '2026-10-06T19:40:00.000Z', series: 3, tomes: 9 }, { id: 'x', date: null, series: 1, tomes: 1 }]
  };
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => {
      if (req.headers()['x-backup-token'] !== 'code') return { status: 401, body: {} };
      if (req.url().endsWith('/backup/versions')) return { body: versions };
      if (req.method() === 'POST') { envois.push([JSON.parse(req.postData()).length, req.headers()['x-backup-force']]); return { body: { ok: true } }; }
      if (req.url().includes('version=2026-10-06')) return { body: [{ titre: 'A', tomes: tomes(3) }, { titre: 'B', tomes: tomes(3) }, { titre: 'C', tomes: tomes(3) }] };
      return null;
    }
  });
  await definirBibliotheque(page, [{ titre: 'A', tomes: tomes(3) }, { titre: 'B', tomes: tomes(2) }]);
  const etat = async () => { await page.evaluate(() => ouvrirParametres()); await page.waitForFunction(() => !document.getElementById('etat-sauvegarde').textContent.includes('Vérification')); return page.textContent('#etat-sauvegarde'); };

  verifier((await etat()).includes('non configurée'), 'sans code : alerte');
  await page.evaluate(() => localStorage.setItem('cloud_backup_token', 'faux'));
  verifier((await etat()).includes('Code de sauvegarde incorrect'), 'code incorrect signalé');
  await page.evaluate(() => localStorage.setItem('cloud_backup_token', 'code'));
  egal(await etat(), "✅ Sauvegardée en ligne aujourd'hui à 10:15" + '2 séries, 5 tomes · 2 versions précédentes', 'sauvegarde à jour');
  versions.actuelle.date = null;
  egal(await etat(), '✅ Sauvegardée en ligne' + '2 séries, 5 tomes · la date s\u2019affichera après ta prochaine modification · 2 versions précédentes', 'sauvegarde sans date (ancien Worker)');
  versions.actuelle.date = '2026-10-08T08:15:00.000Z';
  await page.evaluate(() => { bibliotheque[1].tomes.push({ numero: 3, possede: true, lu: false }); });
  verifier((await etat()).includes('sur cet appareil : 2 séries, 6 tomes'), 'différence entre l\u2019appareil et le cloud signalée');

  await page.click('#settings-modal button:has-text("Restaurer une sauvegarde")');
  await page.waitForSelector('.version-item');
  egal(await page.$$eval('.version-item', b => b.map(x => x.textContent)), [
    "Dernière sauvegarde · aujourd'hui à 10:152 séries, 5 tomes",
    'Le 6 octobre à 21:403 séries, 9 tomes',
    "Avant la mise en place de l'historique1 série, 1 tome"
  ], 'liste des versions');
  await page.click('.version-item >> nth=1');
  verifier((await page.textContent('#confirm-message')).includes('par la sauvegarde du 6 octobre à 21:40 (3 séries, 9 tomes)'), 'confirmation');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => bibliotheque.length === 3);
  await page.waitForTimeout(300);
  egal(envois, [[3, '1']], 'la version restaurée devient la sauvegarde en ligne (envoi forcé)');
  egal(await page.evaluate(() => document.getElementById('settings-modal').classList.contains('active')), false, 'Paramètres refermés');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Inventaire : avancement, validation des séries et vérification d\u2019un tome scanné', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: true, source: 'BnF', titre: 'Berserk. 1 (Éd. prestige)', auteurs: [], editeur: 'Glénat' } } : null
  });
  await definirBibliotheque(page, [
    { titre: 'Kagurabachi', tomes: tomes(5, 0, [4]) },
    { titre: 'Berserk (Prestige)', tomes: [{ numero: 2, possede: true, lu: false }, { numero: 3, possede: true, lu: false }] },
    { titre: 'Berserk', tomes: tomes(2) }]);
  const lignes = () => page.$$eval('#inventaire-liste > *', els => els.map(e => e.classList.contains('pal-section') ? '# ' + e.textContent
    : e.querySelector('.inventaire-titre').textContent + ' — ' + e.querySelector('.inventaire-detail').textContent + ' ' + e.querySelector('.inventaire-marque').textContent));
  const scanner = async () => {
    await page.click('text=📷 Scanner un tome');
    await page.setInputFiles('#scanner-photo-input', path.join(DONNEES, 'codebarre-berserk-prestige-1.png'));
  };

  await page.evaluate(() => ouvrirParametres());
  await page.click('#settings-modal button:has-text("Faire l’inventaire")');
  await page.click('#confirm-ok');
  await page.waitForSelector('#inventaire-modal.active');
  egal(await page.textContent('#inventaire-compteur'), '0 / 3 séries vérifiées', 'compteur au départ');
  egal(await lignes(), ['# À vérifier (3)', 'Berserk — 2 tomes : 1–2 ›', 'Berserk (Prestige) — 2 tomes : 2–3 ›', 'Kagurabachi — 4 tomes : 1–3, 5 ›'], 'séries à vérifier');

  // Une série vérifiée
  await page.click('.inventaire-ligne:has-text("Kagurabachi")');
  egal(await page.textContent('#fiche-inventaire-tomes'), 'Dans l\u2019app : 4 tomes : 1–3, 5', 'rappel des tomes dans la fiche');
  await page.click('#fiche-inventaire-valider');
  verifier((await page.textContent('#toast span')).includes('Kagurabachi vérifiée · 1 / 3'), 'message de validation');
  egal((await lignes()).slice(-2), ['# Vérifiées (1)', 'Kagurabachi — 4 tomes : 1–3, 5 ✓'], 'série passée dans « Vérifiées »');

  // Scan d'un tome de la bonne édition : il est ajouté avec son ISBN
  await page.click('.inventaire-ligne:has-text("Berserk (Prestige)")');
  await scanner();
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Tome 1'));
  egal(await page.textContent('#toast span'), "✅ Tome 1 · édition Prestige : c'est le bon (ajouté)", 'tome scanné reconnu');
  egal(await page.evaluate(() => bibliotheque[1].tomes.map(t => t.numero + (t.isbn ? '#' : ''))), ['1#', '2', '3'], 'tome 1 ajouté avec son ISBN');
  await scanner();
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes("c'est bien celui"), null, { timeout: 15000 });

  // Scan d'un tome d'une autre édition : alerte, rien n'est ajouté si on refuse
  await page.evaluate(() => { fermerModal(); ouvrirModalSerie(2); });
  await page.evaluate(() => { bibliotheque[1].tomes[0].isbn = null; });
  await scanner();
  await page.waitForSelector('#choix-modal.active', { timeout: 15000 });
  verifier((await page.textContent('#choix-message')).includes("c'est l'édition Prestige, la série est en édition standard"), 'édition différente signalée');
  egal(await page.$$eval('#choix-boutons button', b => b.map(x => x.textContent)), [
    '✏️ Corriger la série en « Berserk (Prestige) » (fusion)', '➕ Ranger ce tome dans « Berserk (Prestige) »', 'Ajouter quand même à « Berserk »', 'Annuler'
  ], 'choix proposés (la bonne édition existe déjà)');
  await page.click('#choix-boutons button >> text=Annuler');
  egal(await page.evaluate(() => bibliotheque[2].tomes.length), 2, 'rien ajouté');

  // Bandeau dans la collection, puis fin de l'inventaire
  await page.evaluate(() => { fermerModal(); fermerInventaire(); });
  egal(await page.textContent('.bandeau-inventaire'), '📋 Inventaire en cours · 1 / 3Continuer ›', 'bandeau de la collection');
  await page.click('.bandeau-inventaire');
  await page.click("text=Terminer l'inventaire");
  verifier((await page.textContent('#confirm-message')).includes("2 séries n'ont pas été vérifiées"), 'avertissement avant de terminer');
  await page.click('#confirm-ok');
  egal(await page.$$('.bandeau-inventaire').then(b => b.length), 0, 'bandeau retiré');
  egal(await page.evaluate(() => { ouvrirModalSerie(0); return document.getElementById('fiche-inventaire').style.display; }), 'none', 'barre d\u2019inventaire masquée hors inventaire');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Code de sauvegarde : réinstallation sans perdre la sauvegarde en ligne', async ({ navigateur, base }) => {
  const enLigne = [{ titre: 'Ao Ashi', tomes: tomes(3) }, { titre: 'Berserk (Prestige)', tomes: tomes(4) }];
  const { page, erreurs, alertes, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => {
      if (req.headers()['x-backup-token'] !== 'bon-code') return { status: 401, body: {} };
      if (req.url().endsWith('/backup/versions')) return { body: { actuelle: { date: '2026-10-08T08:15:00.000Z', series: 2, tomes: 7 }, versions: [] } };
      if (req.method() === 'GET') return { body: enLigne };
      return { body: { ok: true } };
    }
  });
  await definirBibliotheque(page, []);
  verifier((await page.textContent('#view-collection')).includes('Code de sauvegarde cloud pour la récupérer'), 'collection vide : piste pour récupérer sa collection');

  // Nouveau raccourci : pas de code → on demande d'abord s'il en existe un
  await page.evaluate(() => { configurerCodeCloud(); });
  verifier((await page.textContent('#confirm-message')).startsWith('As-tu déjà un code'), 'question posée avant de générer un code');
  egal([await page.textContent('#confirm-ok'), await page.textContent('#confirm-cancel')], ["Oui, j'ai un code", 'Non, première fois'], 'libellés des deux réponses');
  await page.click('#confirm-ok');
  egal(await page.inputValue('#form-text-input'), '', 'aucun code inventé quand on en a déjà un');

  // Mauvais code : prévenu tout de suite
  await page.fill('#form-text-input', 'faux-code');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => document.getElementById('etat-sauvegarde').textContent.includes('incorrect'));
  verifier(alertes.some(a => a.includes('Le serveur ne reconnaît pas ce code')), 'alerte immédiate si le code est faux');

  // Bon code : la collection en ligne est proposée et récupérée
  await page.evaluate(() => { configurerCodeCloud(); });
  egal(await page.inputValue('#form-text-input'), 'faux-code', 'le code enregistré est proposé pour être corrigé');
  await page.fill('#form-text-input', 'bon-code');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => document.getElementById('confirm-message').textContent.includes('Code reconnu'));
  verifier((await page.textContent('#confirm-message')).includes('2 séries, 7 tomes'), 'résumé de la sauvegarde en ligne');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => bibliotheque.length === 2);
  egal(await page.textContent('#confirm-ok'), 'Confirmer', 'le bouton de confirmation retrouve son libellé');

  // Toute première configuration : un nouveau code est proposé
  await page.evaluate(() => { localStorage.removeItem('cloud_backup_token'); configurerCodeCloud(); });
  await page.click('#confirm-cancel');
  verifier(/^[0-9a-f]{36}$/.test(await page.inputValue('#form-text-input')), 'nouveau code généré pour une première configuration');
  await page.click('#form-text-cancel');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Mauvaise édition : corriger la série ou en créer une à part', async ({ navigateur, base }) => {
  let livreBnf = 'Dragon Ball. 1 (Perfect edition)';
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: true, source: 'BnF', titre: livreBnf, auteurs: [], editeur: 'Glénat' } } : null
  });
  const dragonBall = () => [{ titre: 'Dragon Ball', auteur: 'Akira Toriyama', tomesParus: 42, tomesParusSource: 'Manga Insight', parution: { nom: 'Dragon ball', dernier: { vol: 42, k: 24000 } }, tomes: tomes(3, 1) }];
  const etat = () => page.evaluate(() => bibliotheque.map(s => [s.titre, s.tomes.map(t => t.numero + (t.lu ? 'L' : '') + (t.isbn ? '#' : '')).join(' '), s.tomesParus ?? null, !!s.parution]));
  const boutons = () => page.$$eval('#choix-boutons button', b => b.map(x => x.textContent));

  // Inventaire, « Corriger » : la série change d'édition, tomes et lectures gardés, parution effacée
  await page.evaluate(() => localStorage.setItem('inventaire_debut', '1'));
  await definirBibliotheque(page, dragonBall());
  await page.evaluate(() => { ouvrirModalSerie(0); verifierTomeScanne('9782344067802', 0); });
  await page.waitForSelector('#choix-modal.active');
  egal(await boutons(), ['✏️ Corriger la série en « Dragon Ball (Perfect) »', '➕ Créer la série « Dragon Ball (Perfect) » à part', 'Ajouter quand même à « Dragon Ball »', 'Annuler'], 'choix proposés');
  await page.click('#choix-boutons button >> nth=0');
  await page.waitForFunction(() => bibliotheque[0].titre === 'Dragon Ball (Perfect)');
  egal(await etat(), [['Dragon Ball (Perfect)', '1L# 2 3', null, false]], 'série corrigée');
  egal(await page.textContent('#modal-title'), 'Dragon Ball (Perfect)', 'fiche mise à jour');

  // Inventaire, « À part » : une nouvelle série, l'ancienne ne bouge pas
  await page.evaluate(() => fermerModal());
  await definirBibliotheque(page, dragonBall());
  await page.evaluate(() => { ouvrirModalSerie(0); verifierTomeScanne('9782344067802', 0); });
  await page.waitForSelector('#choix-modal.active');
  await page.click('#choix-boutons button >> nth=1');
  await page.waitForFunction(() => bibliotheque.length === 2);
  egal(await etat(), [['Dragon Ball', '1L 2 3', 42, true], ['Dragon Ball (Perfect)', '1#', null, false]], 'nouvelle série créée à part');
  egal(await page.evaluate(() => bibliotheque[1].auteur), 'Akira Toriyama', 'auteur repris');

  // « Dragonball » (BnF) et « Dragon ball » (saisi à la main) : même série, même édition → reconnu directement
  await page.evaluate(() => fermerModal());
  livreBnf = 'Dragonball. 01';
  await definirBibliotheque(page, [{ titre: 'Dragon ball', tomes: tomes(1) }]);
  await page.evaluate(() => { ouvrirModalSerie(0); verifierTomeScanne('9782344067802', 0); });
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes("c'est le bon"));
  egal(await page.evaluate(() => [bibliotheque.length, bibliotheque[0].tomes[0].isbn]), [1, '9782344067802'], 'tome reconnu malgré l\u2019espace');

  // Titre vraiment différent : on peut renommer la série
  await page.evaluate(() => fermerModal());
  livreBnf = 'Dr. Slump. 1';
  await definirBibliotheque(page, [{ titre: 'Dragon ball', tomes: tomes(1) }]);
  await page.evaluate(() => { ouvrirModalSerie(0); verifierTomeScanne('9782344067802', 0); });
  await page.waitForSelector('#choix-modal.active');
  egal(await boutons(), ['✏️ Renommer la série en « Dr. Slump »', '➕ Créer la série « Dr. Slump » à part', 'Ajouter quand même à « Dragon ball »', 'Annuler'], 'renommage proposé si le titre diffère');
  await page.click('#choix-boutons button >> text=Annuler');
  livreBnf = 'Dragon Ball. 1 (Perfect edition)';

  // Scan hors inventaire : la série existe dans une autre édition → même choix
  await page.evaluate(() => { fermerModal(); localStorage.removeItem('inventaire_debut'); });
  await definirBibliotheque(page, dragonBall());
  await page.evaluate(() => { afficherLivreIsbn('9782344067802'); });
  await page.click('#isbn-ajouter');
  await page.waitForSelector('#choix-modal.active');
  verifier((await page.textContent('#choix-message')).includes('« Dragon Ball » (édition standard), mais ce livre est l\u2019édition Perfect'.replace('\u2019', "'")), 'message hors inventaire');
  await page.click('#choix-boutons button >> nth=0');
  egal(await page.inputValue('#form-serie-titre'), 'Dragon Ball (Perfect)', 'titre proposé');
  await page.click('#form-serie-ok');
  await page.waitForFunction(() => bibliotheque[0].tomes[0].isbn);
  egal(await etat(), [['Dragon Ball (Perfect)', '1L# 2 3', null, false]], 'série corrigée depuis le scan');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Édition, tomes et jaquette d\u2019une série (Slam Dunk Star Edition)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const imagesDemandees = [];
  await page.route('https://covers.openlibrary.org/**', route => { imagesDemandees.push(route.request().url()); route.fulfill({ path: path.join(DONNEES, 'codebarre-berserk-prestige-1.png'), contentType: 'image/png' }); });
  // Amazon renvoie une image de 1 pixel quand il n'a pas la couverture : elle doit être masquée
  await page.route('https://images-na.ssl-images-amazon.com/**', route => route.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') }));
  await avecMangaInsight(page, [{ titre: 'Slam Dunk', editeur: 'Kana', tomes: tomes(20, 5) }]);
  const etat = () => page.evaluate(() => { const s = bibliotheque[0]; return [s.titre, s.tomesParus, s.tomesParusSource, s.parution ? s.parution.nom : null, s.tomes[0].isbn || null]; });
  egal(await etat(), ['Slam Dunk', 31, 'Manga Insight', 'Slam dunk', '9782871292296'], 'au départ : édition standard');

  await page.evaluate(() => ouvrirModalSerie(0));
  await page.click('button[aria-label="Plus d\'actions"]');
  await page.click('#menu-serie-modal button:has-text("Édition et tomes")');
  await page.waitForSelector('#choix-modal.active');
  egal(await page.$$eval('#choix-boutons button', b => b.map(x => x.textContent)), [
    '✓ Édition standard · 31 tomes · Kana · 1999–2004', 'Édition Star · 20 tomes · Kana · 2019–2021', 'Édition Deluxe · 16 tomes · Kana · 2024–2026',
    '✍️ Saisir le nombre de tomes à la main', 'Annuler'
  ], 'éditions proposées');
  await page.click('#choix-boutons button >> text=Édition Star');
  await page.waitForSelector('#jaquettes-modal.active');
  egal(await etat(), ['Slam Dunk (Star)', 20, 'Manga Insight', 'Slam dunk - Star Edition', '9782505076506'], 'édition Star : titre, tomes, sorties et ISBN');
  egal(await page.textContent('#modal-title'), 'Slam Dunk (Star)', 'fiche mise à jour');

  // Jaquettes : seules les vraies images sont proposées
  await page.waitForFunction(() => document.getElementById('jaquettes-statut').textContent.startsWith('Touche'));
  egal(await page.$$eval('.jaquette-choix', imgs => imgs.filter(i => i.style.display !== 'none').length), 2, 'deux jaquettes (tome 1 et dernier tome), image vide masquée');
  await page.click('.jaquette-choix:visible >> nth=0');
  egal(await page.evaluate(() => bibliotheque[0].couverture), 'https://covers.openlibrary.org/b/isbn/9782505076506-L.jpg?default=false', 'jaquette du tome 1 de l\u2019édition Star');

  // L'édition choisie tient après une nouvelle mise à jour automatique
  await page.evaluate(async () => { await majMangaInsightAuDemarrage(); });
  egal((await etat()).slice(1, 4), [20, 'Manga Insight', 'Slam dunk - Star Edition'], 'édition gardée après mise à jour');

  // Nombre de tomes saisi à la main : plus modifié automatiquement
  await page.click('button[aria-label="Plus d\'actions"]');
  await page.click('#menu-serie-modal button:has-text("Édition et tomes")');
  await page.click('#choix-boutons button >> text=Saisir le nombre');
  await page.fill('#form-text-input', '25');
  await page.click('#form-text-ok');
  await page.waitForSelector('#jaquettes-modal.active');
  await page.click('#jaquettes-garder');
  await page.evaluate(async () => { await majMangaInsightAuDemarrage(); });
  egal((await etat()).slice(1, 4), [25, 'manuel', null], 'nombre de tomes manuel conservé');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Édition retrouvée par l\u2019ISBN : Dragon Ball Perfect Edition (titre BnF sans édition)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: true, source: 'BnF', titre: 'Dragonball. 02', auteurs: [], editeur: 'Glénat' } } : null
  });
  // Tome 1 déjà enregistré « à tort » dans l'édition standard
  await avecMangaInsight(page, [{ titre: 'Dragon ball', editeur: 'Glénat', tomes: [{ numero: 1, possede: true, lu: true, isbn: '9782723467681' }, { numero: 2, possede: true, lu: false }] }]);
  const etat = () => page.evaluate(() => { const s = bibliotheque[0]; return [s.titre, s.tomesParus, s.parution ? s.parution.nom : null, s.tomes.map(t => t.numero + (t.lu ? 'L' : '') + (t.isbn ? '#' : '')).join(' ')]; });
  egal(await etat(), ['Dragon ball', 42, 'Dragon ball', '1L# 2#'], 'au départ : édition standard (ISBN du tome 2 déduit)');
  egal(await page.evaluate(() => bibliotheque[0].tomes.map(t => t.isbnAuto ?? null)), [null, true], 'ISBN déduit marqué « auto »');

  // Inventaire : le tome 1 déjà connu n'est plus validé à tort, l'édition Perfect est détectée
  await page.evaluate(() => { localStorage.setItem('inventaire_debut', '1'); ouvrirModalSerie(0); verifierTomeScanne('9782723467681', 0); });
  await page.waitForSelector('#choix-modal.active');
  verifier((await page.textContent('#choix-message')).includes("Dragon Ball - Perfect Edition, tome 1"), 'livre reconnu par Manga Insight');
  verifier((await page.textContent('#choix-message')).includes("c'est l'édition Perfect, la série est en édition standard"), 'édition Perfect détectée');
  await page.click('#choix-boutons button >> text=Corriger');
  await page.waitForFunction(() => bibliotheque[0].titre === 'Dragon Ball (Perfect)');
  egal(await etat(), ['Dragon Ball (Perfect)', 34, 'Dragon Ball - Perfect Edition', '1L# 2#'], 'série corrigée : 34 tomes, sorties et ISBN de la Perfect Edition');

  // Tome 2 (ISBN de la photo) : la BnF dit « Dragonball. 02 », Manga Insight dit Perfect → c'est le bon
  await page.evaluate(() => { bibliotheque[0].tomes[1].isbn = null; verifierTomeScanne('9782723467698', 0); });
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes("c'est le bon"));
  egal(await page.textContent('#toast span'), "✅ Tome 2 · édition Perfect : c'est le bon", 'tome 2 reconnu');

  // Menu « Édition, tomes et jaquette » : l'édition des tomes scannés en premier
  await page.evaluate(() => { fermerModal(); bibliotheque[0].titre = 'Dragon ball'; delete bibliotheque[0].miNom; ouvrirModalSerie(0); majSerieActuelle(); });
  await page.waitForSelector('#choix-modal.active');
  const premier = await page.textContent('#choix-boutons button >> nth=0');
  egal(premier, '✓ Édition Perfect · 34 tomes · Glénat · 2009–2015 · 📷 tes tomes scannés', 'édition des tomes scannés proposée en premier');
  verifier(!(await page.textContent('#choix-boutons')).includes('standard · 42 tomes · Glénat · 1993–2000 · 📷'), 'pas de 📷 sur une édition seulement déduite');
  await page.click('#choix-boutons button >> text=Annuler');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Mode hors-ligne : l\u2019app s\u2019ouvre sans réseau, la sauvegarde part au retour du réseau', async ({ navigateur, base }) => {
  const envois = [];
  const { page, contexte, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => { if (req.method() === 'POST') { envois.push(JSON.parse(req.postData()).length); return { body: { ok: true } }; } return null; }
  }, { serviceWorkers: 'allow' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(() => { localStorage.setItem('cloud_backup_token', 'code'); bibliotheque = [{ titre: 'Ao Ashi', tomes: [1, 2, 3].map(n => ({ numero: n, possede: true, lu: false })) }]; sauvegarderLocal(); });
  await page.waitForTimeout(300);

  // Coupure du réseau, puis relance de l'app
  await contexte.setOffline(true);
  await page.reload();
  await page.waitForFunction(() => typeof rendreVues === 'function' && bibliotheque.length === 1);
  egal(await page.$$eval('.series-title', t => t.map(x => x.textContent)), ['Ao Ashi'], 'collection affichée sans réseau');
  egal(await page.isVisible('#badge-hors-ligne'), true, 'badge « hors ligne » affiché');

  // Une modification hors ligne : enregistrée sur le téléphone, envoi en attente
  await page.evaluate(() => { marquerCommeLu(0, 0); });
  await page.waitForTimeout(2500);
  egal(await page.evaluate(() => localStorage.getItem('cloud_en_attente')), '1', 'envoi mis en attente');
  await page.evaluate(() => ouvrirParametres());
  verifier((await page.textContent('#etat-sauvegarde')).includes('partiront en ligne dès que le réseau revient'), 'état « hors ligne » dans les Paramètres');

  // Retour du réseau : la sauvegarde part toute seule
  await contexte.setOffline(false);
  await page.waitForFunction(() => !localStorage.getItem('cloud_en_attente'), null, { timeout: 10000 });
  egal(envois, [1], 'sauvegarde envoyée au retour du réseau');
  egal(await page.isVisible('#badge-hors-ligne'), false, 'badge retiré');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Toucher le fond autour d\u2019une fenêtre la ferme', async ({ navigateur, base }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const demarrage = fs.readFileSync(path.join(RACINE, 'js', 'demarrage.js'), 'utf8');
  const fenetres = [...html.matchAll(/<div[^>]*class="modal-overlay"[^>]*>/g)].map(m => (m[0].match(/id="([^"]+)"/) || [])[1]);
  egal(fenetres.filter(id => !demarrage.includes(`'${id}':`)), [], 'chaque fenêtre sait se fermer par le fond');

  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const toucherFond = (id) => page.click('#' + id, { position: { x: 4, y: 4 } });
  const ouverte = (id) => page.evaluate((i) => document.getElementById(i).classList.contains('active'), id);
  await definirBibliotheque(page, [{ titre: 'Ao Ashi', tomes: tomes(3) }]);

  // Fiche d'une série
  await page.evaluate(() => ouvrirModalSerie(0));
  await page.click('#modal-volumes-grid .tome-box >> nth=0'); // un appui dans la fiche ne la ferme pas
  egal(await ouverte('detail-modal'), true, 'appui dans la fiche : reste ouverte');
  await toucherFond('detail-modal');
  egal([await ouverte('detail-modal'), await page.evaluate(() => serieIndexActive)], [false, null], 'fiche fermée par le fond');

  // Question oui / non : le fond vaut « Annuler »
  const reponse = page.evaluate(() => confirmerAction('Supprimer ?'));
  await page.waitForSelector('#confirm-modal.active');
  await toucherFond('confirm-modal');
  egal(await reponse, false, 'question annulée par le fond');

  // Paramètres
  await page.evaluate(() => ouvrirParametres());
  await toucherFond('settings-modal');
  egal(await ouverte('settings-modal'), false, 'Paramètres fermés par le fond');

  // Bilan d'une mise à jour : pas de fermeture tant que le traitement n'est pas fini
  await page.evaluate(() => { document.getElementById('completion-bouton').textContent = 'Arrêter'; document.getElementById('completion-modal').classList.add('active'); });
  await toucherFond('completion-modal');
  egal(await ouverte('completion-modal'), true, 'bilan en cours : reste ouvert');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Nouveautés au lancement : sorties depuis la dernière visite et attendus du mois', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const k = 2026 * 12 + 9; // octobre 2026, date des tests
  // Ao Ashi : la dernière mise à jour connaissait 35 tomes, Manga Insight en compte 36 → vraie sortie
  // Série X : estimée ce mois-ci (pas dans Manga Insight)
  await avecMangaInsight(page, [
    { titre: 'Ao Ashi', tomesParus: 35, tomesParusSource: 'Manga Insight', parution: { nom: 'Ao Ashi - Playmaker', dernier: { vol: 35, k: k - 3 }, rythme: 3 }, tomes: tomes(35) },
    { titre: 'Kagurabachi', tomes: tomes(10) },
    { titre: 'Série X', parution: { nom: 'Série X', dernier: { vol: 4, k: k - 2 }, rythme: 2 }, tomes: tomes(4) }]);
  egal(await page.evaluate(() => [bibliotheque[0].nouveaute.debut, bibliotheque[0].nouveaute.fin, !!bibliotheque[1].nouveaute]), [36, 36, false],
    'sortie détectée pour Ao Ashi seulement (pas de « nouveauté » à la première mise à jour de Kagurabachi)');

  await page.evaluate(() => verifierNouveautes());
  egal(await page.evaluate(() => document.getElementById('nouveautes-modal').classList.contains('active')), true, 'page ouverte au lancement');
  const lignes = () => page.$$eval('#nouveautes-contenu > *', els => els.map(e => e.classList.contains('pal-section') ? '# ' + e.textContent
    : [e.querySelector('.pal-title').textContent, e.querySelector('.pal-tome').textContent, (e.querySelector('.nouveaute-etat') || {}).textContent].filter(Boolean).join(' — ')));
  egal(await lignes(), [
    '# 🆕 Depuis ta dernière visite', 'Ao Ashi — Tome 36 sorti · septembre 2026 — 🛒 à acheter',
    '# 📅 Attendus ce mois-ci', 'Série X — Tome 5 · estimé ce mois-ci'
  ], 'contenu de la page');

  // OK : tout est vu, rien n'est réannoncé
  await page.click('#nouveautes-modal button:has-text("OK")');
  await page.evaluate(() => verifierNouveautes());
  egal(await page.evaluate(() => document.getElementById('nouveautes-modal').classList.contains('active')), false, 'pas de réouverture une fois vu');

  // La sortie reste visible dans « À venir », et l'achat met à jour son état
  await page.evaluate(() => { marquerPossede(0, 36); changerOnglet('avenir'); });
  const recentes = await page.$$eval('#view-avenir .avenir-item', els => els.slice(0, 1).map(e => e.querySelector('.pal-title').textContent + ' — ' + e.querySelector('.nouveaute-etat').textContent));
  egal(recentes, ['Ao Ashi — ✓ déjà dans ta collection'], 'sortie récente dans « À venir »');
  verifier((await page.textContent('#view-avenir')).includes('🆕 Sorties récentes'), 'section « Sorties récentes »');

  // Un appui sur une ligne ouvre la fiche (et ferme la page)
  await page.evaluate(() => ouvrirNouveautes());
  await page.click('#nouveautes-contenu .avenir-item >> nth=0');
  egal(await page.evaluate(() => [document.getElementById('nouveautes-modal').classList.contains('active'), document.getElementById('modal-title').textContent]), [false, 'Série X'], 'fiche ouverte depuis la page');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Thème « Papier & encre » : clair, sombre automatique ou choisi', async ({ navigateur, base }) => {
  const contexte = await navigateur.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', serviceWorkers: 'block' });
  const page = await contexte.newPage();
  const erreurs = [];
  page.on('pageerror', e => erreurs.push(e.message));
  await page.goto(base + '/index.html');
  await page.waitForFunction(() => typeof rendreVues === 'function');
  const fond = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const choix = () => page.$$eval('#choix-theme button', b => b.map(x => (x.className === 'actif' ? '*' : '') + x.dataset.themeChoix));

  egal(await fond(), 'rgb(28, 26, 23)', 'iPhone en mode sombre : thème « nuit » automatique');
  await page.evaluate(() => ouvrirParametres());
  egal(await choix(), ['*auto', 'clair', 'sombre'], 'choix « Automatique » par défaut');
  await page.click('#choix-theme button[data-theme-choix="clair"]');
  egal([await fond(), await choix()], ['rgb(246, 241, 231)', ['auto', '*clair', 'sombre']], 'thème clair forcé');

  // Le choix est gardé au prochain lancement, appliqué avant l'affichage
  await page.reload();
  await page.waitForFunction(() => typeof rendreVues === 'function');
  egal([await page.evaluate(() => document.documentElement.dataset.theme), await fond()], ['clair', 'rgb(246, 241, 231)'], 'choix mémorisé');
  await page.evaluate(() => { ouvrirParametres(); choisirTheme('auto'); });
  egal(await fond(), 'rgb(28, 26, 23)', 'retour en automatique');
  await page.emulateMedia({ colorScheme: 'light' });
  egal(await fond(), 'rgb(246, 241, 231)', 'iPhone en mode clair : thème « papier »');

  // Police des titres fournie avec l'app
  await page.evaluate(() => document.fonts.ready);
  egal(await page.evaluate(() => document.fonts.check("30px Bangers")), true, 'police Bangers chargée');
    await page.evaluate(() => choisirTheme('sombre'));
  egal(await page.$$eval('meta[name="theme-color"]', l => l.map(m => m.content)), ['#1c1a17', '#1c1a17'], 'barre d\u2019état assortie au thème sombre');
  await page.evaluate(() => choisirTheme('auto'));
  egal(await page.$$eval('meta[name="theme-color"]', l => l.map(m => m.content)), ['#f6f1e7', '#1c1a17'], 'barre d\u2019état selon le réglage de l\u2019iPhone');
  egal(await page.getAttribute('meta[name="apple-mobile-web-app-status-bar-style"]', 'content'), 'default', 'barre d\u2019état opaque (pas de contenu dessous)');
egal(erreurs, [], 'erreurs JavaScript');
  await contexte.close();
});

// Les textes posés directement sur le fond (halos en dégradé) : axe ne sait pas mesurer leur contraste.
// On le mesure sur les vrais pixels du fond, texte caché, au pire endroit derrière chaque texte (seuil : 4,5).
const ECRANS_SUR_FOND = ['pile à lire', 'collection', 'à venir : sorties', 'à venir : à acheter', 'à venir : pour toi'];
async function contrastesSurFond(page) {
  const textes = await page.evaluate(() => {
    const r = [];
    for (const el of document.querySelectorAll('main *, header *')) {
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
      let a = el, surUnFond = false;
      for (; a && a !== document.body; a = a.parentElement) { const bg = getComputedStyle(a).backgroundColor; if (!/rgba\(.*, 0\)$/.test(bg)) { surUnFond = true; break; } }
      const b = el.getBoundingClientRect();
      if (surUnFond || !b.width || b.top > innerHeight - 100 || b.bottom < 0) continue;
      r.push({ texte: el.textContent.trim().slice(0, 40), couleur: getComputedStyle(el).color, x: b.left, y: b.top, w: b.width, h: b.height });
    }
    return r;
  });
  const cache = await page.addStyleTag({ content: 'main, header > *, .barre-onglets { visibility: hidden !important }' });
  const png = (await page.screenshot()).toString('base64');
  await cache.evaluate(st => st.remove());
  return page.evaluate(async ([png, textes]) => {
    const im = new Image(); im.src = 'data:image/png;base64,' + png; await im.decode();
    const cv = document.createElement('canvas'); cv.width = im.width; cv.height = im.height;
    const cx = cv.getContext('2d'); cx.drawImage(im, 0, 0);
    const px = cx.getImageData(0, 0, im.width, im.height).data, k = im.width / innerWidth;
    const lum = (r, g, b) => [r, g, b].map(c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
    const faibles = [];
    for (const t of textes) {
      const lt = lum(...t.couleur.match(/[\d.]+/g).map(Number));
      let pire = 99;
      for (let y = Math.max(0, t.y); y < Math.min(innerHeight, t.y + t.h); y += 3) for (let x = Math.max(0, t.x); x < Math.min(innerWidth, t.x + t.w); x += 6) {
        const i = (Math.floor(y * k) * im.width + Math.floor(x * k)) * 4, lf = lum(px[i], px[i + 1], px[i + 2]);
        pire = Math.min(pire, (Math.max(lt, lf) + 0.05) / (Math.min(lt, lf) + 0.05));
      }
      if (pire < 4.5) faibles.push({ texte: t.texte, c: pire });
    }
    return faibles;
  }, [png, textes]);
}

// Accessibilité : axe-core (la référence des audits d'accessibilité) sur chaque écran, en thème clair et sombre.
// Toute anomalie fait échouer le test : contraste des couleurs, boutons et champs sans nom, titres, zoom bloqué…
test('Accessibilité : aucun problème détecté sur les écrans principaux (thèmes clair et sombre)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: false } } : null
  });
  const problemes = [];
  for (const theme of ['clair', 'sombre']) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await avecMangaInsight(page, [
      { titre: 'One Piece', editeur: 'Glénat', tomes: tomes(110, 40, [105]) },
      { titre: 'Kagurabachi', editeur: 'Kana', tomes: tomes(3, 1) },
      { titre: 'Berserk', editeur: 'Glénat', misDeCote: true, tomes: tomes(2) }
    ]);
    await page.evaluate(() => { bibliotheque[0].nouveaute = { debut: 111, fin: 111, k: 24311, depuis: Date.now(), vu: false }; });
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
    await page.evaluate(() => { window.fermerToutesLesFenetres = () => document.querySelectorAll('.modal-overlay.active').forEach(m => m.classList.remove('active')); });
    const ecrans = [
      ['pile à lire', () => { fermerToutesLesFenetres(); changerOnglet('pal'); }],
      ['collection', () => { fermerToutesLesFenetres(); changerOnglet('collection'); }],
      ['à venir : sorties', () => { fermerToutesLesFenetres(); vueAVenir = 'sorties'; changerOnglet('avenir'); }],
      ['à venir : à acheter', () => { fermerToutesLesFenetres(); vueAVenir = 'achats'; changerOnglet('avenir'); }],
      ['à venir : pour toi', () => { fermerToutesLesFenetres(); vueAVenir = 'pourtoi'; changerOnglet('avenir'); }],
      ['fiche', () => { fermerToutesLesFenetres(); ouvrirModalSerie(0); }],
      ['infos de la série', () => { fermerToutesLesFenetres(); ouvrirModalSerie(0); allerPage('infos'); }],
      ['page d’un éditeur', () => { fermerToutesLesFenetres(); ouvrirModalSerie(0); ouvrirEditeur('Glénat'); }],
      ['menu de la fiche', () => { ouvrirMenuSerie(); }],
      ['paramètres', () => { fermerToutesLesFenetres(); ouvrirParametres(); document.querySelector('.settings-avance').open = true; }],
      ['quoi de neuf', () => { fermerToutesLesFenetres(); ouvrirNouveautes(); }],
      ['statistiques de lecture', async () => { fermerToutesLesFenetres(); bibliotheque[0].tomes[0].luLe = Date.now(); await ouvrirStatistiques(); }],
      ['inventaire', () => { fermerToutesLesFenetres(); ouvrirInventaire(); }],
      ['ajout d’une série', () => { fermerToutesLesFenetres(); ajouterManuel(); const c = document.getElementById('form-serie-titre'); c.value = 'kagura'; c.oninput(); }],
      ['scanner', () => { fermerToutesLesFenetres(); serieAVerifier = null; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); }],
      ['vérification en magasin', () => { passerEnModeMagasin(); afficherVerdict(verdictMagasin({ etat: 'ajout', titre: 'One Piece', tome: 111 })); }],
      ['découverte d’une série', async () => { fermerToutesLesFenetres(); await ouvrirDecouverte({ titre: 'Kagurabachi', tome: 3, editeur: 'Kana' }, () => {}); }],
      ['scan en rafale', () => { quitterModeRafale(); passerEnModeRafale(); rafale = [{ isbn: '1', etat: 'ajout', titre: 'One Piece', tome: 111, coche: true }, { isbn: '2', etat: 'inconnu', message: 'livre introuvable' }]; afficherListeRafale(); }],
      ['résumé de la rafale', () => { document.getElementById('scanner-modal').classList.remove('active'); ouvrirResumeRafale(); }],
      ['question', () => { fermerToutesLesFenetres(); choisirAction('Quelle édition ?', [{ libelle: 'Standard', valeur: 's', principal: true }]); }]
    ];
    for (const [nom, ouvrir] of ecrans) {
      await page.evaluate(`(${ouvrir.toString()})()`);
      await page.waitForTimeout(250);
      const violations = await page.evaluate(async () => (await axe.run(document, { resultTypes: ['violations'] })).violations
        .map(v => `${v.id} (${v.impact}) : ${v.nodes.slice(0, 2).map(n => n.target.join(' ')).join(', ')}`));
      for (const v of violations) problemes.push(`${theme} / ${nom} → ${v}`);
      if (ECRANS_SUR_FOND.includes(nom)) for (const t of await contrastesSurFond(page)) problemes.push(`${theme} / ${nom} → contraste ${t.c.toFixed(2)} sur le fond : « ${t.texte} »`);
    }
  }
  egal(problemes, [], 'problèmes d’accessibilité');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

// Rapidité : l'app reste légère à télécharger (réseau mobile) et fluide même avec une très grande collection
test('Rapidité : poids de l’app et affichage d’une grande collection', async ({ navigateur, base }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const fichiers = ['index.html', ...[...html.matchAll(/(?:src|href)="((?:js|css|polices)\/[^"?]+)/g)].map(m => m[1])];
  const poids = fichiers.reduce((n, f) => n + fs.statSync(path.join(RACINE, f)).size, 0);
  verifier(poids < 400 * 1024, `l'app pèse ${Math.round(poids / 1024)} Ko au démarrage (limite : 400 Ko)`);

  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const durees = await page.evaluate(() => {
    bibliotheque = Array.from({ length: 300 }, (_, i) => ({ titre: 'Série ' + i, editeur: 'Glénat', tomes: Array.from({ length: 40 }, (_, j) => ({ numero: j + 1, possede: j < 30, lu: j < 20 })) }));
    const d = {};
    for (const onglet of ['pal', 'collection', 'avenir']) { const t = performance.now(); changerOnglet(onglet); d[onglet] = performance.now() - t; }
    const t = performance.now(); ouvrirModalSerie(150); d.fiche = performance.now() - t;
    return d;
  });
  for (const [ecran, ms] of Object.entries(durees)) verifier(ms < 500, `300 séries : « ${ecran} » s'affiche en ${Math.round(ms)} ms (limite : 500 ms)`);
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Plus de couleurs écrites en dur hors des thèmes', async () => {
  const css = fs.readFileSync(path.join(RACINE, 'css', 'style.css'), 'utf8');
  const apresThemes = css.slice(css.indexOf('}', css.indexOf(':root[data-theme="sombre"]')) + 1);
  // Seules exceptions : le fond noir de la caméra et quelques ombres noires
  const couleurs = [...apresThemes.matchAll(/#[0-9a-fA-F]{3,6}\b|rgba?\([^)]*\)/g)].map(m => m[0]).filter(c => !/^#000$|rgba\(0, ?0, ?0/.test(c));
  egal(couleurs, [], 'couleurs à remplacer par des variables de thème');
});

test('Nouvelle version publiée : bouton « Mettre à jour » au retour dans l’app', async ({ navigateur, base }) => {
  const contexte = await navigateur.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'allow' });
  const page = await contexte.newPage();
  const erreurs = [];
  page.on('pageerror', e => erreurs.push(e.message));
  await page.goto(base + '/index.html');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.waitForTimeout(300);
  egal(await page.isVisible('#bouton-maj'), false, 'pas de bouton à la première installation');
  // Rien de nouveau : retour dans l'app sans bouton
  await page.evaluate(() => { derniereVerificationMaj = 0; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(800);
  egal(await page.isVisible('#bouton-maj'), false, 'pas de bouton sans nouvelle version');
  // Nouvelle version publiée : au retour dans l'app, elle s'installe et le bouton apparaît
  versionSwPubliee = 'nouvelle-test';
  await page.evaluate(() => { derniereVerificationMaj = 0; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForSelector('#bouton-maj:not([hidden])', { timeout: 10000 });
  egal(await page.textContent('#bouton-maj'), '✨ Nouvelle version · Mettre à jour', 'bouton affiché');
  // Un appui recharge l'app, servie par la nouvelle version
  await page.evaluate(() => { window.avantRechargement = true; });
  await Promise.all([page.waitForNavigation(), page.click('#bouton-maj')]);
  await page.waitForFunction(() => typeof rendreVues === 'function' && document.readyState === 'complete');
  egal(await page.evaluate(() => [window.avantRechargement ?? null, document.getElementById('bouton-maj').hidden]), [null, true], 'app rechargée, bouton parti');
  egal(await page.evaluate(async () => (await caches.keys()).includes('mangatheque-nouvelle-test')), true, 'nouvelle version en place');
  versionSwPubliee = null;
  egal(erreurs, [], 'erreurs JavaScript');
  await contexte.close();
});

test('Jaquettes gardées pour le mode hors-ligne', async ({ navigateur, base }) => {
  const contexte = await navigateur.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'allow' });
  const demandes = [];
  // Les demandes du service worker passent par le contexte : jaquette factice, autorisée en CORS
  await contexte.route('https://images.test/**', route => {
    demandes.push(route.request().url());
    route.fulfill({ path: path.join(DONNEES, 'codebarre-berserk-prestige-1.png'), contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  const page = await contexte.newPage();
  const erreurs = [];
  page.on('pageerror', e => erreurs.push(e.message));
  await page.goto(base + '/index.html');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(() => { bibliotheque = [{ titre: 'Ao Ashi', couverture: 'https://images.test/ao-ashi.png', tomes: [{ numero: 1, possede: true, lu: false }] }]; sauvegarderLocal(); });
  const jaquette = () => page.$eval('.cover-thumb', img => [img.src, img.complete && img.naturalWidth > 20]);
  await page.waitForFunction(() => { const i = document.querySelector('.cover-thumb'); return i && i.complete; });
  egal(await jaquette(), ['https://images.test/ao-ashi.png', true], 'jaquette affichée en ligne');
  egal(await page.evaluate(async () => (await (await caches.open('mangatheque-jaquettes')).keys()).map(r => r.url)), ['https://images.test/ao-ashi.png'], 'jaquette gardée');

  await contexte.setOffline(true);
  await page.reload();
  await page.waitForFunction(() => { const i = document.querySelector('.cover-thumb'); return i && i.complete; });
  egal(await jaquette(), ['https://images.test/ao-ashi.png', true], 'jaquette affichée hors ligne');
  egal(demandes.length, 1, 'une seule demande au site : ensuite la copie locale');
  egal(erreurs, [], 'erreurs JavaScript');
  await contexte.close();
});

test('Recherche par ISBN (BnF) puis ajout du tome', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: true, source: 'BnF', titre: 'Berserk. 1 (Éd. prestige)', auteurs: ['Kentarō Miura'], editeur: 'Glénat (Grenoble)', date: '2025' } } : null
  });
  await definirBibliotheque(page, [{ titre: 'Berserk (Prestige)', tomes: [] }]);
  await page.evaluate(() => { rechercherIsbn(); });
  await page.fill('#form-text-input', '978-2-344-06780-2');
  await page.click('#form-text-ok');
  await page.waitForSelector('#isbn-modal.active');
  verifier((await page.textContent('#isbn-resultat')).includes('série : Berserk · tome : 1 · édition : Prestige'), 'détection série / tome / édition');
  await page.click('#isbn-ajouter');
  egal(await page.inputValue('#form-serie-titre'), 'Berserk (Prestige)', 'titre proposé');
  await page.click('#form-serie-ok');
  await page.waitForTimeout(200);
  egal(await page.evaluate(() => bibliotheque[0].tomes.map(t => [t.numero, t.isbn])), [[1, '9782344067802']], 'tome ajouté avec son ISBN');
  egal(await page.evaluate(() => bibliotheque[0].editeur), 'Glénat', 'éditeur nettoyé');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Rescan de l’étagère : la rafale enregistre le vrai ISBN des tomes déjà possédés', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(110) }]);
  await page.evaluate(() => { bibliotheque[0].tomes[107].isbnAuto = false; }); // tome 108 : déjà scanné autrefois
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); passerEnModeRafale(); });
  for (const isbn of ['9782344061336', '9782344061343', '9782344062814']) await page.evaluate((i) => codeBarresLu(i), isbn);
  await page.waitForFunction(() => !rafale.some(e => e.etat === 'recherche'));
  egal(await page.textContent('#rafale-terminer'), '✓ Terminer (2 ISBN)', 'deux ISBN à enregistrer (le 108 l’était déjà)');
  await page.click('#rafale-terminer');
  await page.waitForSelector('#rafale-modal.active');
  egal(await page.textContent('#rafale-valider'), '✓ Enregistrer 2 ISBN', 'bouton');
  await page.click('#rafale-valider');
  egal(await page.evaluate(() => [107, 108, 109].map(i => bibliotheque[0].tomes[i].isbnAuto)), [false, false, false], 'ISBN des tomes 109 et 110 enregistrés');
  egal(await page.textContent('#toast span'), '✓ 2 ISBN enregistrés · ISBN réels : 3 / 110 tomes', 'message avec l’avancement');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Scanner : trois modes en onglets (Ajouter, Rafale, Vérifier), solutions de secours en tuiles', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, { worker: (req) => req.url().includes('/isbn') ? { body: { trouve: false } } : null });
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(109) }]);
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); });
  const etat = () => page.evaluate(() => [
    document.querySelector('#scanner-modes .actif').textContent, document.getElementById('scanner-aide').textContent,
    getComputedStyle(document.getElementById('scanner-boutons')).display !== 'none', getComputedStyle(document.getElementById('rafale-boutons')).display !== 'none']);
  egal(await etat(), ['➕Ajouter', 'Ajoute un tome à ta collection', true, false], 'par défaut : Ajouter, avec Photo / ISBN / Jaquette');
  egal(await page.$$eval('#scanner-boutons button', l => l.map(b => b.textContent)), ['📸Photo', '⌨️Saisir l’ISBN', '🖼️Jaquette (IA)', '✏️À la main'], 'tuiles de secours');
  await page.click('#scanner-rafale');
  egal(await etat(), ['📚Rafale', 'Plusieurs tomes d’affilée : achats ou étagère', false, true], 'Rafale : bouton Terminer, pas de tuiles');
  await page.evaluate(() => codeBarresLu('9782344062814'));
  await page.waitForFunction(() => rafale.length && rafale[0].etat !== 'recherche');
  // Changer de mode avec des livres scannés : confirmation, « Annuler » garde la rafale
  await page.click('#scanner-magasin');
  await page.waitForSelector('#confirm-modal.active');
  egal(await page.textContent('#confirm-message'), 'Abandonner le livre scanné sans l’ajouter ?', 'confirmation');
  await page.click('#confirm-cancel');
  egal((await etat())[0], '📚Rafale', 'toujours en rafale');
  await page.click('#scanner-magasin');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.querySelector('#scanner-modes .actif').textContent === '🏪Vérifier');
  egal(await etat(), ['🏪Vérifier', 'En magasin : l’as-tu déjà ? Rien n’est modifié', false, false], 'Vérifier : ni tuiles ni bouton');
  egal(await page.evaluate(() => rafale.length), 0, 'rafale abandonnée');
  await page.click('#scanner-ajouter');
  egal((await etat())[0], '➕Ajouter', 'retour à Ajouter');
  // Inventaire : pas d'onglets, pas de jaquette IA
  await page.evaluate(() => { fermerScanner(); serieAVerifier = 0; ouvrirScanner(); });
  egal(await page.evaluate(() => [getComputedStyle(document.getElementById('scanner-modes')).display, document.getElementById('scanner-aide').textContent, getComputedStyle(document.getElementById('scanner-jaquette')).display]),
    ['none', 'Vérifie que ce tome est bien celui de la série', 'none'], 'mode inventaire');
  egal(await page.$eval('#scanner-a-la-main', b => getComputedStyle(b).display), 'none', 'pas d’ajout à la main en inventaire');
  await page.click('#scanner-modal .scanner-entete .icone-btn');
  verifier(!(await page.evaluate(() => document.getElementById('scanner-modal').classList.contains('active'))), 'la croix ferme le scanner');
  // Le ＋ de la barre ouvre le scanner ; « À la main » le ferme et ouvre la saisie d'une série
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); });
  await page.click('#scanner-a-la-main');
  await page.waitForSelector('#form-serie-modal.active');
  egal(await page.evaluate(() => [document.getElementById('scanner-modal').classList.contains('active'), document.getElementById('form-serie-heading').textContent, document.getElementById('form-serie-titre').value]),
    [false, 'Ajouter une série', ''], 'saisie à la main');
  await page.click('#form-serie-cancel');
  // Recherche sans résultat : bouton pour ajouter la série, titre déjà rempli et éditions proposées
  await page.fill('#recherche-input', 'kagura');
  await page.waitForSelector('#ajouter-recherche');
  egal(await page.textContent('#ajouter-recherche'), '＋ Ajouter « kagura » à ma collection', 'bouton dans la recherche');
  await page.click('#ajouter-recherche');
  await page.waitForSelector('#form-serie-suggestions .suggestion');
  egal(await page.inputValue('#form-serie-titre'), 'kagura', 'titre déjà rempli');
  await page.click('#form-serie-cancel');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Scanner : conseil « rapproche-toi » si rien n’est lu au bout de 5 secondes', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  // Caméra simulée : ouverte, mais aucun code-barres lu
  await page.evaluate(() => { document.getElementById('scanner-modal').classList.add('active'); scanTermine = false; lecteurCodeBarres = { reset() {} }; statutScanner('Vise le code-barres au dos du livre'); relancerConseilScan(); });
  await page.waitForTimeout(3000);
  egal(await page.textContent('#scanner-statut'), 'Vise le code-barres au dos du livre', 'pas de conseil avant 5 secondes');
  await page.waitForFunction(() => document.getElementById('scanner-statut').textContent.startsWith('💡'), null, { timeout: 4000 });
  egal(await page.textContent('#scanner-statut'), '💡 Rien de lu ? Rapproche le téléphone : le code-barres doit remplir le cadre vert. Évite les reflets.', 'conseil affiché');
  // Un code lu (même un prix) annule le conseil suivant ; fermer le scanner aussi
  await page.evaluate(() => { relancerConseilScan(); codeBarresLu('3760000000001'); });
  await page.waitForTimeout(5500);
  verifier((await page.textContent('#scanner-statut')).includes("ce n'est pas un ISBN"), 'pas de conseil après une lecture');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Scanner : caméra multi-objectifs, zoom et lampe quand la caméra les accepte', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  // La caméra « triple » (bascule seule en macro de près) est préférée ; jamais la caméra avant
  egal(await page.evaluate(() => [
    meilleureCamera([{ kind: 'videoinput', label: 'Caméra avant', deviceId: 'a' }, { kind: 'videoinput', label: 'Caméra arrière', deviceId: 'b' }, { kind: 'videoinput', label: 'Caméra arrière triple', deviceId: 'c' }]),
    meilleureCamera([{ kind: 'videoinput', label: 'Back Dual Wide Camera', deviceId: 'd' }]),
    meilleureCamera([{ kind: 'videoinput', label: 'Caméra arrière', deviceId: 'b' }, { kind: 'audioinput', label: 'Micro', deviceId: 'm' }]),
    meilleureCamera([{ kind: 'videoinput', label: '', deviceId: 'x' }]),
    contraintesCamera(null), contraintesCamera('c')
  ].map(x => x && x.deviceId !== undefined && x.kind ? x.deviceId : x)), [
    'c', 'd', null, null,
    { video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: { ideal: 'environment' } } },
    { video: { width: { ideal: 1920 }, height: { ideal: 1080 }, deviceId: { exact: 'c' } } }
  ], 'choix de la caméra et qualité demandée');
  // Fausse caméra qui accepte un zoom de 1 à 5 et la lampe
  await page.evaluate(() => {
    window.reglages = [];
    window.fausseCamera = { getCapabilities: () => ({ zoom: { min: 1, max: 5 }, torch: true }), applyConstraints: (c) => { reglages.push(c.advanced[0]); return Promise.resolve(); } };
    document.getElementById('scanner-modal').classList.add('active');
    preparerReglagesCamera(fausseCamera);
  });
  const etat = () => page.evaluate(() => ({
    zoom: [...document.querySelectorAll('#scanner-zoom button')].map(b => b.textContent + (b.getAttribute('aria-pressed') === 'true' ? '*' : '')),
    lampe: document.getElementById('scanner-lampe').hidden ? null : document.getElementById('scanner-lampe').getAttribute('aria-pressed')
  }));
  egal(await etat(), { zoom: ['1×', '2×*', '3×'], lampe: 'false' }, 'zoom 2× par défaut, lampe éteinte');
  await page.click('#scanner-zoom button >> text=3×');
  await page.click('#scanner-lampe');
  await page.waitForFunction(() => document.getElementById('scanner-lampe').getAttribute('aria-pressed') === 'true');
  egal(await etat(), { zoom: ['1×', '2×', '3×*'], lampe: 'true' }, 'zoom 3× choisi, lampe allumée');
  egal(await page.evaluate(() => reglages), [{ zoom: 2 }, { zoom: 3 }, { torch: true }], 'réglages envoyés à la caméra');
  // Le zoom choisi est retenu pour la prochaine fois
  await page.evaluate(() => { reglages = []; preparerReglagesCamera(fausseCamera); });
  egal((await etat()).zoom, ['1×', '2×', '3×*'], 'zoom retenu');
  // Avec le zoom, le conseil propose de reculer et de zoomer
  await page.evaluate(() => { scanTermine = false; lecteurCodeBarres = { reset() {} }; relancerConseilScan(); });
  await page.waitForFunction(() => document.getElementById('scanner-statut').textContent.startsWith('💡'), null, { timeout: 7000 });
  egal(await page.textContent('#scanner-statut'), '💡 Rien de lu ? Si l’image est floue, recule un peu et zoome : le code-barres doit remplir le cadre vert. Évite les reflets.', 'conseil avec zoom');
  // Caméra sans zoom ni lampe : aucun bouton ; à la fermeture, les réglages disparaissent
  await page.evaluate(() => preparerReglagesCamera({ getCapabilities: () => ({}) }));
  egal(await etat(), { zoom: [], lampe: null }, 'rien si la caméra ne les accepte pas');
  await page.evaluate(() => { preparerReglagesCamera(fausseCamera); fermerScanner(); });
  egal(await page.evaluate(() => [document.getElementById('scanner-zoom').hidden, document.getElementById('scanner-lampe').hidden]), [true, true], 'réglages cachés à la fermeture');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Scan du code-barres depuis une photo', async ({ navigateur, base }) => {
  const isbnDemandes = [];
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => { if (req.url().includes('/isbn')) { isbnDemandes.push(new URL(req.url()).searchParams.get('isbn')); return { body: { trouve: true, source: 'BnF', titre: 'Berserk. 1 (Éd. prestige)', auteurs: [], editeur: 'Glénat' } }; } return null; }
  });
  await page.evaluate(() => { document.getElementById('scanner-modal').classList.add('active'); scanTermine = false; });
  await page.setInputFiles('#scanner-photo-input', path.join(DONNEES, 'codebarre-berserk-prestige-1.png'));
  await page.waitForSelector('#isbn-modal.active', { timeout: 15000 });
  egal(isbnDemandes, ['9782344067802'], 'ISBN lu sur la photo');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Scan en rafale : plusieurs tomes à la suite, résumé puis ajout (et annuler)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: false } } : null
  });
  const tomes = (n, possedes) => Array.from({ length: n }, (_, i) => ({ numero: i + 1, possede: i + 1 <= possedes, lu: false }));
  await avecMangaInsight(page, [
    { titre: 'One Piece', editeur: 'Glénat', tomes: tomes(110, 109) },
    { titre: 'Berserk', editeur: 'Glénat', tomes: tomes(2, 2) }
  ]);
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); });
  await page.click('#scanner-rafale');
  egal(await page.textContent('#scanner-modes .actif'), '📚Rafale', 'onglet Rafale actif');
  egal(await page.textContent('#scanner-aide'), 'Plusieurs tomes d’affilée : achats ou étagère', 'aide du mode');
  for (const isbn of ['9782344062814', '9782344061343', '9782344062814', '9782505133797', '9782344067826', '9782090000009']) {
    await page.evaluate((i) => codeBarresLu(i), isbn);
  }
  await page.waitForFunction(() => !rafale.some(e => e.etat === 'recherche'));
  egal(await page.textContent('#scanner-statut'), '5 livres scannés · vise le suivant', 'le doublon n’est compté qu’une fois');
  egal(await page.textContent('#rafale-terminer'), '✓ Terminer (2 à ajouter · 1 ISBN)', 'compteur');
  verifier(await page.evaluate(() => document.getElementById('scanner-modal').classList.contains('active')), 'la caméra reste ouverte entre deux livres');

  await page.click('#rafale-terminer');
  await page.waitForSelector('#rafale-modal.active');
  const resume = await page.$$eval('#rafale-resume .rafale-ligne', l => l.map(x => x.textContent.trim()));
  egal(resume, [
    'One Piece · tome 110',
    '☑️ One Piece · tome 109 · déjà dans ta collection · ISBN enregistré',
    'Kagurabachi · tome 3 · nouvelle sérieLes tomes d’avant seront à cocher dans sa fiche.',
    '⚠️ Berserk (Prestige) · tome 3 : édition Prestige, ta série « Berserk » est en édition standard : ajoute-le seul avec 📷 Scanner',
    '⚠️ ISBN 9782090000009 : livre introuvable (trop récent ?), ajoute-le seul avec 📷 Scanner : l\u2019app te demandera sa série'
  ], 'résumé');
  egal(await page.textContent('#rafale-valider'), '📚 Ajouter 2 tomes · 1 ISBN', 'bouton de validation');
  await page.click('#rafale-valider');
  const etat = () => page.evaluate(() => bibliotheque.map(s => [s.titre, s.tomes.filter(t => t.possede).slice(-2).map(t => t.numero + (t.isbnAuto === false ? '#' : '')).join(' '), s.tomes.length]));
  egal(await etat(), [['One Piece', '109# 110#', 110], ['Berserk', '1 2', 2], ['Kagurabachi', '3#', 3]], 'tome 110 coché, ISBN du 109 confirmé, série Kagurabachi créée');
  egal(await page.evaluate(() => bibliotheque[2].miNom), 'Kagurabachi', 'édition Manga Insight retenue pour la nouvelle série');
  egal(await page.textContent('#toast span'), '📚 2 tomes ajoutés à ta collection · 1 ISBN enregistré', 'message');
  egal(await page.evaluate(() => bibliotheque[0].tomes[108].isbnAuto), false, 'ISBN du tome 109 confirmé par le scan');
  await page.click('#toast button');
  egal(await etat(), [['One Piece', '108 109', 110], ['Berserk', '1 2', 2]], 'annuler remet la collection comme avant');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Vérifier en magasin : déjà possédé, manquant, nouvelle série, autre édition (sans rien modifier)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: false } } : null
  });
  await avecMangaInsight(page, [
    { titre: 'One Piece', editeur: 'Glénat', tomes: tomes(110, 0, [105, 107]) },
    { titre: 'Berserk', editeur: 'Glénat', tomes: tomes(2) }
  ]);
  const avant = await page.evaluate(() => JSON.stringify(bibliotheque));
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); });
  await page.click('#scanner-magasin');
  egal(await page.textContent('#scanner-modes .actif'), '🏪Vérifier', 'onglet Vérifier actif');
  const verdict = async (isbn) => {
    await page.evaluate((i) => codeBarresLu(i), isbn);
    await page.waitForFunction(() => !document.querySelector('#verdict-magasin .verdict-titre')?.textContent.startsWith('Recherche'));
    return page.$eval('#verdict-magasin', z => [z.className, z.querySelector('.verdict-titre').textContent, z.querySelector('.verdict-detail').textContent]);
  };
  egal(await verdict('9782344062814'), ['verdict ok', 'Tu l’as déjà', 'One Piece · tome 110'], 'tome possédé');
  egal(await verdict('9782344065662'), ['verdict manque', 'Il te manque', 'One Piece · tome 111. Il te manque aussi les tomes 105, 107.'], 'tome manquant, et les trous signalés');
  egal(await verdict('9782505133797'), ['verdict manque', 'Pas dans ta collection', 'Kagurabachi · tome 3 : une série que tu n’as pas encore.'], 'nouvelle série');
  egal(await verdict('9782344067826'), ['verdict alerte', 'Autre édition !', 'Berserk (Prestige) · tome 3 : édition Prestige. Ta série « Berserk » est en édition standard.'], 'autre édition');
  egal(await verdict('9782090000009'), ['verdict alerte', 'Livre non reconnu', 'ISBN 9782090000009 : introuvable dans les catalogues (tome tout juste paru ?). Vérifie à l’œil.'], 'livre inconnu');
  egal(await page.evaluate(() => JSON.stringify(bibliotheque)), avant, 'collection inchangée');
  await page.click('#scanner-modal .scanner-entete .icone-btn');
  verifier(!(await page.evaluate(() => document.getElementById('scanner-modal').classList.contains('active'))), 'écran fermé');
  egal(await page.$eval('#verdict-magasin', z => z.innerHTML), '', 'verdict effacé pour la prochaine fois');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Découvrir une série scannée en librairie : tomes en France, résumé, « Pour toi ? », puis ajout', async ({ navigateur, base }) => {
  let demandesIA = 0;
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => {
      if (req.url().includes('/isbn')) return { body: { trouve: false } };
      if (req.url().includes('/infos')) { demandesIA++; return { body: { auteur: 'Takeru Hokazono', genre: 'Shōnen', editeur: 'Kana', titre_original: 'Kagurabachi', resume: 'Chihiro, fils d’un forgeron de sabres, cherche à venger son père.' } }; }
      return null;
    },
    anilist: () => ({ body: { data: { Page: { media: [{ id: 1, title: { romaji: 'Kagurabachi' }, synonyms: [], genres: ['Action', 'Supernatural'], tags: [{ name: 'Shounen', category: 'Demographic' }],
      status: 'RELEASING', volumes: 12, popularity: 1, coverImage: { large: 'https://img/kagura.jpg' }, staff: { edges: [{ role: 'Story & Art', node: { name: { full: 'Takeru Hokazono' } } }] } }] } } } })
  });
  await avecMangaInsight(page, [
    { titre: 'One Piece', editeur: 'Glénat', tomes: tomes(3) },
    { titre: 'Sakamoto Days', genre: 'Shounen, Action, Comédie', tomes: tomes(5, 2) },
    { titre: 'Jujutsu Kaisen', genre: 'Shounen, Action, Surnaturel', tomes: tomes(4, 1) }
  ]);
  const avant = await page.evaluate(() => JSON.stringify(bibliotheque));
  await page.evaluate(() => { serieAVerifier = null; scanTermine = false; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); });
  await page.click('#scanner-magasin');
  await page.evaluate(() => codeBarresLu('9782505133797'));
  await page.click('#verdict-magasin .verdict-action');
  await page.waitForSelector('#decouverte-modal.active');
  await page.waitForFunction(() => document.querySelector('#decouverte-contenu .decouverte-histoire').textContent.startsWith('Chihiro'));
  const fiche = await page.$eval('#decouverte-contenu', z => ({
    titre: z.querySelector('.fiche-titre').textContent,
    pastilles: [...z.querySelectorAll('.pastille')].map(p => p.textContent),
    tuiles: [...z.querySelectorAll('.fiche-tuile')].map(t => t.textContent),
    parution: z.querySelector('.decouverte-parution').textContent,
    pourToi: z.querySelector('.decouverte-pour-toi').textContent,
    infos: [...z.querySelectorAll('dt')].map(dt => dt.textContent + ' : ' + dt.nextElementSibling.textContent),
    bouton: z.querySelector('#decouverte-ajouter').textContent
  }));
  egal([fiche.titre, fiche.pastilles, fiche.tuiles], ['Kagurabachi', ['En cours', 'Kana'], ['10tomes en France', '0chez toi']], 'titre, statut, éditeur, tomes parus en France');
  verifier(/^(Prochain : tome 11, attendu vers .*|Dernier tome paru en France : tome 10 .*)$/.test(fiche.parution), 'prochaine sortie : ' + fiche.parution);
  egal(fiche.pourToi, '✨ Pour toi ? Action et Surnaturel, comme « Jujutsu Kaisen » que tu lis.', 'rapprochement avec une série lue (deux genres communs, pas « Action » seul)');
  egal(fiche.infos, ['Auteurs : Takeru Hokazono', 'Genres : Shounen, Action, Surnaturel', 'Au Japon : En cours, 12 tomes'], 'auteurs, genres, statut au Japon');
  egal(fiche.bouton, '➕ Ajouter avec le tome 3', 'bouton d’ajout');
  egal(demandesIA, 1, 'résumé demandé une fois à l’IA');
  egal(await page.evaluate(() => JSON.stringify(bibliotheque)), avant, 'rien d’enregistré en découvrant');

  // Fermer : retour au scanner, toujours rien d'enregistré
  await page.click('#decouverte-contenu .btn-secondary');
  egal(await page.evaluate(() => [document.getElementById('decouverte-modal').classList.contains('active'), document.getElementById('scanner-modal').classList.contains('active')]), [false, true], 'retour au scanner');

  // Ajouter : la série entre dans la collection avec le tome 3, ses infos déjà trouvées
  await page.click('#verdict-magasin .verdict-action');
  await page.waitForFunction(() => document.querySelector('#decouverte-contenu .decouverte-histoire')?.textContent.startsWith('Chihiro'));
  await page.click('#decouverte-ajouter');
  await page.waitForSelector('#form-serie-modal.active');
  egal(await page.inputValue('#form-serie-tome'), '3', 'tome proposé');
  await page.click('#form-serie-ok');
  await page.waitForSelector('#confirm-modal.active');
  await page.click('#confirm-cancel'); // seulement le tome 3
  await page.waitForFunction(() => bibliotheque.some(s => s.titre === 'Kagurabachi'));
  egal(await page.evaluate(() => { const s = bibliotheque.find(x => x.titre === 'Kagurabachi'); return [s.tomes.filter(t => t.possede).map(t => [t.numero, t.isbn]), s.auteur, s.genre, s.couverture, s.tomesParus]; }),
    [[[3, '9782505133797']], 'Takeru Hokazono', 'Shounen, Action, Surnaturel', 'https://img/kagura.jpg', 10], 'série ajoutée avec ses infos');
  egal(await page.evaluate(() => document.getElementById('scanner-modal').classList.contains('active')), false, 'scanner fermé après l’ajout');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Découvrir une série depuis la recherche par ISBN (mode Ajouter), sans réseau pour le résumé', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => req.url().includes('/isbn') ? { body: { trouve: true, titre: 'Kagurabachi. 3', auteurs: [], editeur: 'Kana' } } : null
  });
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(3) }]);
  await page.evaluate(() => afficherLivreIsbn('9782505133797'));
  await page.waitForSelector('#isbn-modal.active');
  verifier(await page.isVisible('#isbn-decouvrir'), 'bouton « Découvrir la série » pour une série absente');
  await page.context().setOffline(true);
  await page.click('#isbn-decouvrir');
  await page.waitForSelector('#decouverte-modal.active');
  egal(await page.$eval('#decouverte-contenu', z => [z.querySelector('.fiche-tuile b').textContent, z.querySelector('.decouverte-histoire').textContent]),
    ['10', 'Résumé, auteurs et genres : il faut Internet.'], 'sans réseau : tomes parus quand même (Manga Insight gardé sur le téléphone)');
  await page.context().setOffline(false);
  await page.click('#decouverte-contenu .icone-btn');
  // Série déjà dans la collection : pas de bouton
  await page.evaluate(() => afficherLivreIsbn('9782344062814'));
  await page.waitForFunction(() => document.getElementById('isbn-resultat').textContent.includes('One Piece'));
  egal(await page.isVisible('#isbn-decouvrir'), false, 'pas de découverte pour une série déjà là');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Notification touchée : l’app ouvre À venir et la fiche de la série', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [{ titre: 'One Piece', tomes: tomes(3) }, { titre: 'Kagurabachi', tomes: tomes(2) }]);
  // Lancement par la notification : l'endroit est dans l'adresse, qui est ensuite nettoyée
  await page.evaluate(() => { history.replaceState(null, '', '?onglet=avenir&vue=achats&serie=Kagurabachi'); ouvrirDepuisNotification(cibleDeLancement()); });
  egal(await page.evaluate(() => [ongletActif, vueAVenir, document.getElementById('modal-title').textContent, location.search]),
    ['avenir', 'achats', 'Kagurabachi', ''], 'À venir › À acheter, fiche de Kagurabachi, adresse nettoyée');
  verifier(await page.evaluate(() => document.getElementById('detail-modal').classList.contains('active')), 'fiche ouverte');
  // App déjà ouverte : message du service worker, plusieurs séries → seulement l'onglet
  await page.evaluate(() => ouvrirDepuisNotification({ onglet: 'avenir', vue: 'sorties' }));
  egal(await page.evaluate(() => [ongletActif, vueAVenir, document.querySelectorAll('.modal-overlay.active').length]), ['avenir', 'sorties', 0], 'onglet seul, fiche refermée');
  egal(await page.evaluate(() => cibleDeLancement()), null, 'lancement normal : rien à ouvrir');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Trouver les jaquettes manquantes (et annuler)', async ({ navigateur, base }) => {
  const { page, erreurs, alertes, fermer } = await ouvrirApp(navigateur, base);
  const image = fs.readFileSync(path.join(RACINE, 'icones', 'icone-192.png'));
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const demandes = [];
  // Open Library n'a que la jaquette du tome 1 de Kagurabachi ; Amazon répond « 1 pixel » (pas de jaquette)
  await page.route('https://covers.openlibrary.org/**', route => { demandes.push(route.request().url()); return route.request().url().includes('9782505132912') ? route.fulfill({ body: image, contentType: 'image/png' }) : route.fulfill({ status: 404 }); });
  await page.route('https://images-na.ssl-images-amazon.com/**', route => route.fulfill({ body: pixel, contentType: 'image/gif' }));
  await page.route('https://jaquette.morte/**', route => route.abort());
  await page.route('https://jaquette.ok/**', route => route.fulfill({ body: image, contentType: 'image/png' }));
  await avecMangaInsight(page, [
    { titre: 'Kagurabachi', tomes: tomes(2) },
    { titre: 'Ma série perso', couverture: 'https://jaquette.morte/a.jpg', tomes: tomes(1) },
    { titre: 'One Piece', couverture: 'https://jaquette.ok/op.jpg', tomes: tomes(1) }
  ]);
  const couvertures = () => page.evaluate(() => bibliotheque.map(s => s.couverture || ''));
  page.evaluate(() => trouverJaquettesManquantes());
  await page.waitForSelector('#choix-modal.active', { timeout: 20000 });
  egal(await page.textContent('#choix-message'), '✓ 1 jaquette trouvée : Kagurabachi.\n\nToujours sans jaquette (1) : Ma série perso.\nPour celles-ci : fiche → ⋯ → 🔄 Édition et tomes, ou une photo.', 'bilan');
  egal(await couvertures(), ['https://covers.openlibrary.org/b/isbn/9782505132912-L.jpg?default=false', 'https://jaquette.morte/a.jpg', 'https://jaquette.ok/op.jpg'], 'jaquette du tome 1 de la bonne édition, image valide gardée');
  verifier(!demandes.some(u => u.includes('op.jpg')), 'One Piece (jaquette valide) n’est pas recherchée');
  await page.click('#choix-boutons button >> text=Annuler');
  egal(await couvertures(), ['', 'https://jaquette.morte/a.jpg', 'https://jaquette.ok/op.jpg'], 'annuler remet comme avant');
  await page.evaluate(() => { bibliotheque[0].couverture = 'https://jaquette.ok/k.jpg'; bibliotheque[1].couverture = 'https://jaquette.ok/p.jpg'; });
  page.evaluate(() => trouverJaquettesManquantes());
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Toutes tes séries'), null, { timeout: 20000 });
  egal(alertes, [], 'aucune alerte');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Suite qui continue la numérotation : Solo Leveling 1–19 puis Ragnarok 20–…', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, { worker: (req) => req.url().includes('/isbn') ? { body: { trouve: false } } : null });
  const lignes = [];
  for (let v = 1; v <= 19; v++) lignes.push([`Solo Leveling Vol.${v}`, 2021 + Math.floor(v / 4), 1 + (v % 12), 'Kbooks', '97823828800' + String(v).padStart(2, '0')]);
  lignes.push(['Solo Leveling - Collector Vol.20', 2026, 3, 'Kbooks', '9782382889990']);
  for (const [v, mois] of [[20, 4], [21, 7], [22, 11]]) lignes.push([`Solo Leveling Ragnarok Vol.${v}`, 2026, mois, 'Kbooks', '97823828845' + v]);
  await avecSortiesEnPlus(page, lignes);
  // Statut « Terminée » venu d'AniList, qui ne parle que de la première partie
  await page.evaluate(() => { bibliotheque = [{ titre: 'Solo Leveling', editeur: 'Kbooks', statut: 'Terminée', tomes: Array.from({ length: 21 }, (_, i) => ({ numero: i + 1, possede: true, lu: i < 19 })) }]; majMangaInsightAuDemarrage(); });
  await page.waitForFunction(() => bibliotheque[0].parution);
  egal(await page.evaluate(() => [bibliotheque[0].tomesParus, bibliotheque[0].parution.parties, bibliotheque[0].parution.noms]),
    [22, [{ nom: 'Solo Leveling', debut: 1, fin: 19 }, { nom: 'Ragnarok', debut: 20, fin: 22 }], ['Solo Leveling', 'Solo Leveling Ragnarok']],
    'Ragnarok reconnu comme la suite (pas le collector) : 22 tomes en deux parties');
  egal(await page.evaluate(() => [bibliotheque[0].statut, !!prochaineSortie(bibliotheque[0])]), ['En cours', true],
    'suite encore publiée : la série repasse « En cours », prochaine sortie estimée (plus de « Complète »)');
  await page.evaluate(() => ouvrirModalSerie(0));
  const parties = await page.$$eval('#modal-volumes-grid .tranche-nom', l => l.map(x => x.textContent));
  egal(parties, ['Solo Leveling1–19', 'Ragnarok20–22'], 'la fiche montre les deux parties');
  egal(await page.evaluate(() => statsSerie(bibliotheque[0]).manquants), [22], 'tome 22 à acheter');
  egal(await page.textContent('#fiche-possedes'), '✓ 21/22', 'tuile des tomes possédés');
  // En magasin : le tome 22 de Ragnarok est bien le tome manquant de Solo Leveling
  await page.evaluate(() => { fermerModal(); serieAVerifier = null; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); passerEnModeMagasin(); codeBarresLu('9782382884522'); });
  await page.waitForFunction(() => document.querySelector('#verdict-magasin .verdict-titre')?.textContent === 'Il te manque');
  egal(await page.textContent('#verdict-magasin .verdict-detail'), 'Solo Leveling · tome 22.', 'verdict en magasin');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Saga : parties qui repartent au tome 1 regroupées (SAO), saison 2 séparée (Jungle Juice)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [
    { titre: 'Sword Art Online - Aincrad', tomes: tomes(2, 2) },
    { titre: 'Jungle Juice', tomesParus: 6, tomesParusSource: 'manuel', tomes: tomes(7, 7) },
    { titre: 'Sword Art Online (Fairy Dance)', tomes: tomes(3, 1) }
  ]);
  // SAO : créer la saga depuis Aincrad, Fairy Dance est proposée d'office
  await page.evaluate(() => { ouvrirModalSerie(0); gererSaga(); });
  await page.waitForSelector('#choix-modal.active');
  await page.click('#choix-boutons button >> text=Créer la saga « Sword Art Online »');
  await page.waitForSelector('#confirm-modal.active');
  verifier((await page.textContent('#confirm-message')).includes('• Sword Art Online (Fairy Dance)'), 'Fairy Dance proposée');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => bibliotheque[2].saga === 'Sword Art Online');
  egal(await page.$$eval('#fiche-parties button', l => l.map(b => b.textContent + (b.className ? ' *' : ''))), ['Aincrad *', 'Fairy Dance'], 'parties en onglets dans la fiche');
  await page.click('#fiche-parties button >> text=Fairy Dance');
  egal(await page.textContent('#modal-title'), 'Sword Art Online (Fairy Dance)', 'onglet : fiche de la partie');
  await page.evaluate(() => { fermerModal(); changerOnglet('collection'); });
  const cartes = () => page.$$eval('#view-collection .series-card', l => l.map(c => c.querySelector('.series-title').textContent + ' | ' + c.querySelector('.series-meta').textContent));
  egal(await cartes(), ['Jungle Juice | 7 / 7 · À jour ✓ · 7 lus', '📚 Sword Art Online | 2 parties · 5 / 5 · À jour ✓ · 3 lus'], 'une seule carte pour la saga');
  await page.fill('#recherche-input', 'fairy');
  egal((await cartes()).length, 1, 'recherche par partie : la saga');
  await page.fill('#recherche-input', '');

  // Jungle Juice : le « tome 7 » est en réalité la saison 2, tome 1
  await page.evaluate(() => { ouvrirModalSerie(1); nouvellePartieSaga(); });
  await page.waitForSelector('#form-text-modal.active');
  egal(await page.inputValue('#form-text-input'), '7', 'premier tome de la nouvelle partie proposé (après les 6 parus)');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => document.getElementById('form-text-input').value === 'Jungle Juice (Saison 2)');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => document.getElementById('form-text-input').value === 'Jungle Juice (Saison 1)');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => bibliotheque.length === 4);
  egal(await page.evaluate(() => bibliotheque.map(s => [s.titre, s.saga || null, s.tomes.map(t => t.numero + (t.lu ? 'L' : '')).join(' ')])), [
    ['Sword Art Online - Aincrad', 'Sword Art Online', '1L 2L'],
    ['Jungle Juice (Saison 1)', 'Jungle Juice', '1L 2L 3L 4L 5L 6L'],
    ['Jungle Juice (Saison 2)', 'Jungle Juice', '1L'],
    ['Sword Art Online (Fairy Dance)', 'Sword Art Online', '1L 2 3']
  ], 'saison 2 séparée et renumérotée, lectures gardées');
  egal(await page.textContent('#modal-title'), 'Jungle Juice (Saison 2)', 'la nouvelle partie s’ouvre');
  egal(await page.$$eval('#fiche-parties button', l => l.map(b => b.textContent)), ['Saison 1', 'Saison 2'], 'onglets des saisons');
  await page.click('#toast button');
  egal(await page.evaluate(() => bibliotheque.map(s => s.titre)), ['Sword Art Online - Aincrad', 'Jungle Juice', 'Sword Art Online (Fairy Dance)'], 'annuler remet comme avant');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Saga : une nouvelle partie la rejoint (titre sans tiret), sinon proposée au lancement (SAO Phantom Bullet)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const sao = () => [
    { titre: 'Sword Art Online - Aincrad', saga: 'Sword Art Online', tomes: tomes(2) },
    { titre: 'Sword Art Online (Fairy Dance)', saga: 'Sword Art Online', tomes: tomes(3) }];
  // Ajoutée directement (scan, saisie à la main…), titre sans tiret ni parenthèses : elle rejoint la saga
  await definirBibliotheque(page, sao());
  await page.evaluate(() => enregistrerSerie('Sword Art Online Phantom Bullet', 1));
  egal(await page.evaluate(() => bibliotheque[2].saga), 'Sword Art Online', 'nouvelle partie rangée dans la saga');
  await page.evaluate(() => enregistrerSerie('One Piece', 1));
  egal(await page.evaluate(() => bibliotheque[3].saga ?? null), null, 'une autre série reste à part');

  // Déjà ajoutée sans saga (avant cette version) : proposée au lancement
  await definirBibliotheque(page, [...sao(), { titre: 'Sword Art Online Phantom Bullet', tomes: tomes(1) }]);
  page.evaluate(() => proposerRattachementSaga());
  await page.waitForSelector('#choix-modal.active');
  egal(await page.textContent('#choix-message'), '« Sword Art Online Phantom Bullet » semble faire partie de la saga « Sword Art Online » (Sword Art Online - Aincrad, Sword Art Online (Fairy Dance)).\n\nLa ranger dans la saga ? Elle garde ses tomes et ses sorties, et rejoint la carte de la saga dans ta Collection.', 'proposition');
  await page.click('#choix-boutons button >> text=Ranger');
  await page.waitForFunction(() => bibliotheque[2].saga === 'Sword Art Online');
  egal(await page.evaluate(() => serieARattacher()), null, 'plus rien à ranger');
  // « Non » : la question n'est plus posée, et elle ne sera plus rangée d'elle-même
  await page.evaluate((s) => { bibliotheque = s; }, [...sao(), { titre: 'Sword Art Online Phantom Bullet', tomes: tomes(1) }]);
  page.evaluate(() => proposerRattachementSaga());
  await page.waitForSelector('#choix-modal.active');
  await page.click('#choix-boutons button >> text=Non');
  await page.waitForFunction(() => bibliotheque[2].sagaRefusee === true);
  egal(await page.evaluate(() => { rattacherSagaAuto(bibliotheque[2]); return [serieARattacher(), bibliotheque[2].saga ?? null]; }), [null, null], 'refus retenu');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Au lancement : saison 2 rangée par erreur dans la saison 1, proposée au rangement (Jungle Juice)', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  const jj = () => ({ titre: 'Jungle Juice', editeur: 'Kbooks', tomesParus: 6, tomesParusSource: 'Manga Insight',
    parution: { nom: 'Jungle Juice - Saison 1', dernier: { vol: 6, k: 24300 }, rythme: 3 }, tomes: tomes(7, 7) });
  await definirBibliotheque(page, [jj(), { titre: 'One Piece', tomes: tomes(3) }]);
  page.evaluate(() => proposerRangementSaisons());
  await page.waitForSelector('#choix-modal.active');
  egal(await page.textContent('#choix-message'), 'Jungle Juice : d’après les sorties, la saison 1 compte 6 tomes. Ton tome 7 appartient sans doute à la saison 2, qui repart au tome 1.\n\nRanger en deux saisons, dans une saga « Jungle Juice » ? Tes lectures sont gardées.'.replace('’', "'"), 'proposition');
  await page.click('#choix-boutons button >> text=Ranger');
  await page.waitForFunction(() => bibliotheque.length === 3);
  egal(await page.evaluate(() => bibliotheque.map(s => [s.titre, s.saga || null, s.tomes.map(t => t.numero + (t.lu ? 'L' : '')).join(' ')])), [
    ['Jungle Juice (Saison 1)', 'Jungle Juice', '1L 2L 3L 4L 5L 6L'],
    ['Jungle Juice (Saison 2)', 'Jungle Juice', '1L'],
    ['One Piece', null, '1 2 3']
  ], 'saisons rangées, lectures gardées');
  egal(await page.evaluate(() => saisonARanger()), null, 'plus rien à ranger ensuite');
  // « Non » : la question n'est plus posée
  await page.evaluate((s) => { bibliotheque = [s]; fermerModal(); }, jj());
  page.evaluate(() => proposerRangementSaisons());
  await page.waitForSelector('#choix-modal.active');
  await page.click('#choix-boutons button >> text=Non');
  await page.waitForFunction(() => bibliotheque[0].saisonsVerifiees === true);
  egal(await page.evaluate(() => [saisonARanger(), bibliotheque.length]), [null, 1], 'refus retenu, rien de modifié');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('ISBN inconnu des catalogues (tome tout juste paru) : l’app demande sa série et le retient', async ({ navigateur, base }) => {
  let recherches = 0;
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => { if (req.url().includes('/isbn')) { recherches++; return { body: { trouve: false } }; } return null; }
  });
  const sl = tomes(21, 19);
  sl[0].isbn = '9782382880012'; sl[0].isbnAuto = false; // un tome Kbooks déjà scanné : même début d'ISBN
  await definirBibliotheque(page, [
    { titre: 'One Piece', editeur: 'Glénat', tomes: [{ numero: 1, possede: true, lu: true, isbn: '9782723488525', isbnAuto: false }] },
    { titre: 'Solo Leveling', editeur: 'Kbooks', tomesParus: 21, tomesParusSource: 'manuel', tomes: sl }
  ]);
  page.evaluate(() => afficherLivreIsbn('9782382884577'));
  await page.waitForSelector('#choix-modal.active', { timeout: 10000 });
  verifier((await page.textContent('#choix-message')).includes('les catalogues ne le connaissent pas encore'), 'explication');
  egal(await page.$$eval('#choix-boutons button', l => l.map(b => b.textContent)), ['📚 Solo Leveling', '🔎 Une autre série…', '🖼️ Scanner plutôt la jaquette (IA)', 'Annuler'], 'seule la série du même éditeur (Kbooks) est proposée');
  await page.click('#choix-boutons button >> text=Solo Leveling');
  await page.waitForSelector('#form-text-modal.active');
  egal(await page.inputValue('#form-text-input'), '22', 'le tome le plus récent sans ISBN connu est proposé');
  await page.fill('#form-text-input', '21');
  await page.click('#form-text-ok');
  await page.waitForFunction(() => bibliotheque[1].tomes[20].isbn);
  egal(await page.evaluate(() => [bibliotheque[1].tomes[20].isbn, bibliotheque[1].tomes[20].isbnAuto, bibliotheque[1].tomes[20].lu]), ['9782382884577', false, false], 'ISBN retenu sur le tome 21, lecture inchangée');
  egal(await page.textContent('#toast span'), '✓ Solo Leveling · tome 21 : ISBN retenu', 'message');
  // Ensuite : reconnu tout de suite, sans interroger les catalogues
  const avant = recherches;
  await page.evaluate(() => afficherLivreIsbn('9782382884577'));
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('dans ta collection'));
  egal([recherches - avant, await page.textContent('#modal-title')], [0, 'Solo Leveling'], 'reconnu sans recherche, fiche ouverte');
  await page.evaluate(() => { fermerModal(); serieAVerifier = null; quitterModeRafale(); document.getElementById('scanner-modal').classList.add('active'); passerEnModeMagasin(); codeBarresLu('9782382884577'); });
  await page.waitForFunction(() => document.querySelector('#verdict-magasin .verdict-titre')?.textContent === 'Tu l’as déjà');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Découverte par éditeur : depuis les infos de la fiche, ses séries et ses sorties', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  // « PUQ » (venu d'une recherche automatique) ne publie pas Ao Ashi en France : remplacé par l'éditeur de l'édition reconnue
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(3) }, { titre: 'Ao Ashi', editeur: 'PUQ', tomes: tomes(2) }]);
  egal(await page.evaluate(() => bibliotheque.map(s => s.editeur)), ['Glénat', 'Mangetsu'], 'éditeur corrigé d’après l’édition française');
  await page.evaluate(() => ouvrirModalSerie(0));
  await page.click('#fiche-infos-serie');
  egal(await page.textContent('#fiche-lien-editeur'), 'Glénat ›', 'lien vers l’éditeur');
  // Une sortie annoncée dans deux mois (les données de test sont toutes passées)
  const mois = await page.evaluate(() => {
    const k = moisActuel() + 2;
    indexMI.get(normaliserRecherche('Dragon Ball Super')).push({ nom: 'Dragon Ball Super', base: 'Dragon Ball Super', suffixe: '', vol: 25, k, editeur: 'Glénat', ean: '' });
    return moisTexte(k, true);
  });
  await page.click('#fiche-lien-editeur');
  await page.waitForSelector('#page-editeur:not([hidden]) .editeur-serie');
  const lignes = () => page.$$eval('.editeur-serie', l => l.map(x => x.innerText.replace(/\s+/g, ' ').trim()));
  egal(await page.textContent('#editeur-titre'), 'Glénat', 'titre');
  verifier(await page.$eval('#page-editeur', p => p.scrollWidth <= p.clientWidth || getComputedStyle(p).overflowX === 'hidden'), 'la page ne glisse pas sur le côté');
  egal(await page.textContent('#editeur-retour'), '‹ Infos', 'retour vers les infos');
  egal(await page.textContent('#editeur-resume'), 'Éditeur · 31 séries en France · 1 dans ta collection', 'résumé');
  egal(await page.$$eval('.editeur-sortie', l => l.map(x => x.innerText.replace(/\s+/g, ' ').trim())), [`Dragon Ball Super Tome 25 ${mois}`], 'prochaines sorties');
  const toutes = await lignes();
  egal(toutes[0], `Dragon Ball Super 24 tomes · tome 25 en ${mois} ＋`, 'série avec une sortie annoncée en premier');
  verifier(toutes.includes('One Piece 113 tomes · en cours ✓ Dans ta collection'), 'série possédée signalée');
  verifier(toutes.some(t => t.startsWith('One Piece - Party') && t.endsWith('＋')), 'une autre série du même nom n’est pas possédée');
  verifier(toutes.some(t => t.startsWith('Berserk 43 tomes')) && !toutes.some(t => /Prestige|Coffret|Roman/.test(t)), 'éditions spéciales regroupées, coffrets et romans écartés');
  egal(await page.$$eval('#editeur-filtres button', l => l.map(x => x.textContent)), ['Toutes 31', 'En cours 8', 'Plus de sortie 23'], 'filtres');
  egal(await page.textContent('.editeur-plus'), 'Voir plus (1)', 'liste par pages de 30');
  await page.fill('#editeur-recherche', 'berserk');
  egal(await lignes(), ['Berserk 43 tomes · en cours ＋'], 'recherche dans les séries de l’éditeur');
  // Retour aux infos, puis ajout d'une série depuis l'éditeur : titre rempli, éditions proposées
  await page.click('#editeur-retour');
  egal(await page.evaluate(() => [document.getElementById('page-editeur').hidden, document.getElementById('page-infos').hidden, document.getElementById('detail-modal').classList.contains('active')]),
    [true, false, true], '« ‹ Infos » revient aux infos');
  await page.click('#fiche-lien-editeur');
  await page.waitForSelector('#page-editeur:not([hidden]) .editeur-serie');
  await page.fill('#editeur-recherche', 'berserk');
  await page.click('.editeur-ajouter');
  await page.waitForSelector('#form-serie-modal.active #form-serie-suggestions .suggestion');
  egal(await page.evaluate(() => [document.getElementById('form-serie-titre').value, document.getElementById('detail-modal').classList.contains('active')]),
    ['Berserk', false], 'ajout de la série, éditions proposées');
  // La fiche se rouvre toujours sur sa première page
  await page.click('#form-serie-cancel');
  await page.evaluate(() => ouvrirModalSerie(0));
  egal(await page.evaluate(() => [document.getElementById('page-fiche').hidden, document.getElementById('page-editeur').hidden]), [false, true], 'fiche rouverte sur sa première page');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Suggestions « Pour toi » sur la page d’un éditeur, avec leur raison', async ({ navigateur, base }) => {
  // AniList simulé : chaque série demandée (requêtes groupées « m0: Media(search: …) ») a sa fiche, ou rien
  const media = (id, genres, auteur, lies = [], lecteurs = []) => ({ id, genres, staff: { edges: [{ role: 'Story & Art', node: { name: { full: auteur } } }] },
    relations: { edges: lies.map(i => ({ relationType: 'SPIN_OFF', node: { id: i } })) },
    recommendations: { nodes: lecteurs.map(i => ({ rating: 12, mediaRecommendation: { id: i } })) } });
  const FICHES = {
    'One Piece': media(1, ['Action', 'Adventure', 'Fantasy'], 'Eiichiro Oda', [], [50]),
    'Dragon Ball': media(11, ['Action', 'Adventure', 'Comedy'], 'Akira Toriyama'),
    'Dragon Ball Super': media(20, ['Action', 'Sci-Fi'], 'Akira Toriyama', [11]),
    'One Piece Party': media(40, ['Comedy'], 'Ei Andoh', [1]),
    'One Piece Z': media(50, ['Comedy'], 'Inconnu'),
    'Berserk': media(30, ['Action', 'Drama', 'Fantasy'], 'Kentaro Miura')
  };
  const recherches = [];
  let refusees = 0, enPanne = false;
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    anilist: (req) => {
      if (enPanne) return { status: 500, body: { errors: [{ message: 'Internal Server Error' }], data: null } };
      const alias = [...JSON.parse(req.postData()).query.matchAll(/(m\d+): Page\(perPage: 1\) \{ media\(search: ("(?:[^"\\]|\\.)*")/g)];
      // Comme AniList : une requête trop grosse est refusée en entier
      if (alias.length > 4) { refusees++; return { status: 400, body: { errors: [{ message: 'Max query complexity of 500 exceeded' }], data: null } }; }
      const data = {};
      for (const [, cle, titre] of alias) {
        recherches.push(JSON.parse(titre));
        data[cle] = { media: FICHES[JSON.parse(titre)] ? [FICHES[JSON.parse(titre)]] : [] }; // introuvable : liste vide
      }
      return { status: 200, body: { data } };
    }
  });
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(3) }, { titre: 'Dragon Ball', editeur: 'Glénat', tomes: tomes(2) }]);
  await page.evaluate(() => { ouvrirModalSerie(0); ouvrirEditeur('Glénat'); });
  await page.waitForSelector('#editeur-pour-toi:not([hidden]) .pour-toi-carte');
  egal(await page.textContent('#pour-toi-profil'), 'D’après tes séries : Action, Aventure, Fantasy', 'genres préférés');
  egal(await page.$$eval('.pour-toi-carte', l => l.map(c => [c.querySelector('.editeur-serie-titre').textContent, c.querySelector('.pour-toi-raison').textContent])), [
    ['Dragon Ball Super', '🔗 Même univers que Dragon Ball'],
    ['One Piece - Party', '🔗 Même univers que One Piece'],
    ['One Piece Z', '👥 Les lecteurs de One Piece l’ont aimé'],
    ['Berserk', '🎯 Action · Fantasy, comme One Piece']
  ], 'quatre suggestions, la meilleure raison de chacune');
  verifier(recherches.includes('One Piece') && recherches.includes('Dragon Ball Super'), 'tes séries et celles de l’éditeur demandées à AniList');
  verifier(refusees > 0, 'requêtes trop grosses refusées par AniList, puis découpées');
  // Deuxième visite : tout vient du cache de l'appareil
  const avant = recherches.length;
  await page.click('#editeur-retour');
  await page.evaluate(() => ouvrirEditeur('Glénat'));
  await page.waitForSelector('#editeur-pour-toi:not([hidden]) .pour-toi-carte');
  egal(recherches.length, avant, 'aucune nouvelle requête AniList');
  // AniList en panne et rien en mémoire : un message le dit, au lieu d'une section vide
  await page.click('#editeur-retour');
  enPanne = true;
  await page.evaluate(() => { cacheAniList = {}; ouvrirEditeur('Glénat'); });
  await page.waitForFunction(() => document.getElementById('pour-toi-profil').textContent.startsWith('Suggestions indisponibles'));
  egal(await page.textContent('#pour-toi-profil'), 'Suggestions indisponibles pour l’instant (AniList : HTTP 500 — Internal Server Error).', 'message si AniList est en panne');
  enPanne = false;
  await page.click('#editeur-retour');
  await page.evaluate(() => ouvrirEditeur('Glénat'));
  await page.waitForSelector('#editeur-pour-toi:not([hidden]) .pour-toi-carte');
  // Le « ＋ » d'une suggestion ouvre l'ajout de la série
  await page.click('.pour-toi-carte >> nth=3 >> .editeur-ajouter');
  await page.waitForSelector('#form-serie-modal.active');
  egal(await page.inputValue('#form-serie-titre'), 'Berserk', 'ajout depuis une suggestion');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Rubrique « ✨ Pour toi » (À venir) : rangées de séries publiées en France', async ({ navigateur, base }) => {
  const titre = (romaji) => ({ title: { romaji, english: null }, synonyms: [] });
  const media = (id, extra = {}) => ({ id, genres: ['Action'], staff: { edges: [] }, relations: { edges: [] }, recommendations: { nodes: [] }, ...extra });
  const FICHES = {
    'One Piece': media(1, {
      relations: { edges: [{ relationType: 'SPIN_OFF', node: { id: 40, type: 'MANGA', ...titre('One Piece Party') } }, { relationType: 'ADAPTATION', node: { id: 41, type: 'ANIME', ...titre('One Piece Film') } }] },
      recommendations: { nodes: [{ rating: 50, mediaRecommendation: { id: 30, ...titre('Berserk') } }, { rating: 40, mediaRecommendation: { id: 60, ...titre('Vinland Saga') } }, { rating: 30, mediaRecommendation: { id: 11, ...titre('Dragon Ball') } }] }
    }),
    'Dragon Ball': media(11, {
      staff: { edges: [{ role: 'Story & Art', node: { id: 99, name: { full: 'Akira Toriyama' } } }] },
      relations: { edges: [{ relationType: 'SEQUEL', node: { id: 20, type: 'MANGA', ...titre('Dragon Ball Super') } }] }
    })
  };
  const OEUVRES = { 99: [{ id: 11, format: 'MANGA', ...titre('Dragon Ball') }, { id: 20, format: 'MANGA', ...titre('Dragon Ball Super') }, { id: 21, format: 'MANGA', ...titre('Dragon Ball SD') }, { id: 22, format: 'NOVEL', ...titre('Dragon Ball Roman') }] };
  let requetes = 0;
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    anilist: (req) => {
      requetes++;
      const q = JSON.parse(req.postData()).query, data = {};
      for (const [, cle, t] of q.matchAll(/(m\d+): Page\(perPage: 1\) \{ media\(search: ("(?:[^"\\]|\\.)*")/g)) data[cle] = { media: FICHES[JSON.parse(t)] ? [FICHES[JSON.parse(t)]] : [] };
      for (const [, cle, id] of q.matchAll(/(m\d+): Staff\(id: (\d+)\)/g)) data[cle] = { staffMedia: { nodes: OEUVRES[id] || [] } };
      return { status: 200, body: { data } };
    }
  });
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: tomes(3) }, { titre: 'Dragon Ball', editeur: 'Glénat', tomes: tomes(2) }]);
  await page.evaluate(() => changerOnglet('avenir'));
  egal(await page.$$eval('#view-avenir .selecteur-vue button', l => l.map(b => b.textContent.replace(/\s*\(\d+\)/, ''))), ['📅 Sorties', '🛒 À acheter', '✨ Pour toi'], 'trois choix');
  await page.click('#view-avenir .selecteur-vue button >> text=Pour toi');
  await page.waitForSelector('#rubrique-pour-toi .pt-rangee');
  const rangees = () => page.$$eval('.pt-rangee', l => l.map(r => [r.querySelector('.pt-rangee-titre').textContent, ...[...r.querySelectorAll('.pt-carte')].map(c => [...c.querySelectorAll('.pt-titre, .pt-detail')].map(x => x.textContent).join(' | '))]));
  egal(await rangees(), [
    ['🔗 Dans le même univers', 'One Piece - Party | Glénat · 7 t. | comme One Piece', 'Dragon Ball Super | Glénat · 24 t. | comme Dragon Ball'],
    ['👥 Parce que tu lis One Piece', 'Berserk | Glénat · 43 t.'],
    ['✍️ Des mêmes auteurs', 'Dragon Ball SD | Glénat · 11 t. | comme Dragon Ball']
  ], 'rangées : publiées en France, pas déjà possédées, chacune une seule fois, sans les romans ni les animés');
  // Revenir sur la rubrique : tout vient du cache de l'appareil
  const avant = requetes;
  await page.click('#view-avenir .selecteur-vue button >> text=Sorties');
  await page.click('#view-avenir .selecteur-vue button >> text=Pour toi');
  await page.waitForSelector('#rubrique-pour-toi .pt-rangee');
  egal(requetes, avant, 'aucune nouvelle requête AniList');
  await page.click('.pt-rangee >> nth=1 >> .pt-ajouter');
  await page.waitForSelector('#form-serie-modal.active');
  egal(await page.inputValue('#form-serie-titre'), 'Berserk', 'ajout depuis la rubrique');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Ajouter une série : éditions proposées pendant la saisie du titre', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await avecMangaInsight(page, [{ titre: 'One Piece', editeur: 'Glénat', tomes: [{ numero: 1, possede: true, lu: false }] }]);
  await page.evaluate(() => { ajouterManuel(); });
  await page.fill('#form-serie-titre', 'one pi');
  await page.waitForSelector('#form-serie-suggestions .suggestion');
  const suggestions = () => page.$$eval('#form-serie-suggestions .suggestion', l => l.map(x => x.querySelector('.suggestion-titre').textContent + ' | ' + x.querySelector('.suggestion-detail').textContent));
  const op = await suggestions();
  egal(op[0], 'One Piece | Édition standard · 113 tomes · Glénat · 2013–2026 · déjà dans ta collection', 'la série la plus longue en premier, déjà possédée signalée');
  verifier(op.includes('One Piece (1re édition) | 1re édition · 60 tomes · Glénat · 2000–2012'), 'le mot « édition » n’est pas répété');
  verifier(!op.some(t => /Vivre Cards|Magazine|Coffre/.test(t)), 'pas de produits dérivés');

  await page.fill('#form-serie-titre', 'kagura');
  await page.waitForFunction(() => document.querySelector('#form-serie-suggestions .suggestion-titre')?.textContent === 'Kagurabachi');
  egal(await suggestions(), [
    'Kagurabachi | Édition standard · 10 tomes · Kana · 2025–2026',
    'Kagurabachi (Collector) | Édition Collector · 10 tomes · Kana · 2026',
    'Kagurabachi (Edition spéciale) | Édition spéciale · 3 tomes · Kana · 2025'
  ], 'éditions de Kagurabachi');
  await page.click('#form-serie-suggestions .suggestion >> nth=0');
  egal(await page.inputValue('#form-serie-titre'), 'Kagurabachi', 'titre rempli');
  egal(await page.textContent('#form-serie-edition'), '✓ Édition standard · 10 tomes · Kana · 2025–2026', 'édition choisie affichée');
  await page.click('#form-serie-ok');
  await page.waitForFunction(() => bibliotheque.length === 2 && bibliotheque[1].miNom);
  egal(await page.evaluate(() => { const s = bibliotheque[1]; return [s.titre, s.editeur, s.miNom, s.tomesParus, s.tomes.length]; }),
    ['Kagurabachi', 'Kana', 'Kagurabachi', 10, 1], 'série créée avec son éditeur et ses tomes parus');
  egal(await page.textContent('#toast span'), '✓ Kagurabachi ajoutée · Édition standard · 10 tomes · Kana · 2025–2026', 'message');

  // Titre modifié après le choix : l'édition est oubliée, saisie libre comme avant
  await page.evaluate(() => { ajouterManuel(); });
  await page.fill('#form-serie-titre', 'kagura');
  await page.waitForSelector('#form-serie-suggestions .suggestion');
  await page.click('#form-serie-suggestions .suggestion >> nth=1');
  await page.fill('#form-serie-titre', 'Ma série perso');
  egal(await page.textContent('#form-serie-edition'), '', 'édition oubliée');
  await page.click('#form-serie-ok');
  await page.waitForFunction(() => bibliotheque.length === 3);
  egal(await page.evaluate(() => [bibliotheque[2].titre, bibliotheque[2].miNom ?? null]), ['Ma série perso', null], 'série libre sans édition');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Notifications : activer puis désactiver (abonnement de l’appareil auprès du Worker)', async ({ navigateur, base }) => {
  const appels = [];
  const { page, erreurs, alertes, fermer } = await ouvrirApp(navigateur, base, {
    worker: (req) => {
      if (!req.url().includes('/push/')) return null;
      appels.push([new URL(req.url()).pathname, req.headers()['x-backup-token'], req.postData() && JSON.parse(req.postData())]);
      if (req.url().endsWith('/push/cle')) return { body: { publique: 'BAEC' } };
      return { body: { ok: true, appareils: 1 } };
    }
  });
  // iPhone simulé : autorisation accordée, abonnement Web Push factice
  await page.evaluate(() => {
    localStorage.setItem('cloud_backup_token', 'code');
    let permission = 'default';
    Object.defineProperty(Notification, 'permission', { get: () => permission });
    Notification.requestPermission = async () => (permission = 'granted');
    let abonnement = null;
    window.notificationsMontrees = [];
    const enregistrement = {
      showNotification: async (titre) => { notificationsMontrees.push(titre); },
      pushManager: {
        getSubscription: async () => abonnement,
        subscribe: async (options) => (abonnement = {
          endpoint: 'https://web.push.apple.com/abc', options,
          toJSON: () => ({ endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p', auth: 'a' } }),
          unsubscribe: async () => { abonnement = null; return true; }
        })
      }
    };
    Object.defineProperty(navigator.serviceWorker, 'ready', { get: () => Promise.resolve(enregistrement) });
  });
  await page.evaluate(() => ouvrirParametres());
  egal(await page.textContent('#bouton-notifications'), '🔕Notifications des sortiesDésactivées · touche pour les activer›', 'bouton d’activation');
  await page.click('#bouton-notifications');
  await page.waitForFunction(() => localStorage.getItem('notifications') === '1');
  egal(appels, [['/push/cle', 'code', null], ['/push/abonnement', 'code', { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p', auth: 'a' } }]], 'clé lue puis appareil abonné');
  egal(await page.evaluate(() => notificationsMontrees), ['🔔 Notifications activées'], 'notification de confirmation');
  egal(await page.textContent('#bouton-notifications'), '🔔Notifications des sortiesActivées · touche pour les couper›', 'bouton de désactivation');
  await page.click('#bouton-notifications');
  await page.waitForFunction(() => !localStorage.getItem('notifications'));
  egal(appels[2], ['/push/desabonnement', 'code', { endpoint: 'https://web.push.apple.com/abc' }], 'appareil désabonné');
  egal(alertes, [], 'aucune alerte');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Worker : IA Gemini, Manga Insight, BnF en erreur, CORS et requêtes invalides', async () => {
  const worker = (await import(pathToFileURL(path.join(RACINE, 'worker', 'worker.js')).href)).default;
  const nodeCrypto = require('crypto');
  if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const fetchOriginal = globalThis.fetch;
  // Faux Internet : chaque test choisit la réponse ; les appels sont notés
  let appels = [], repondre = () => new Response('', { status: 404 });
  globalThis.fetch = async (url, init = {}) => { appels.push({ url: String(url), init }); return repondre(String(url), init); };
  const env = { GEMINI_API_KEY: 'cle-gemini', BACKUP_TOKEN: 'secret', MANGA_KV: { get: async () => null, getWithMetadata: async () => ({ value: null, metadata: null }), put: async () => {} } };
  const appel = (chemin, init, e = env) => worker.fetch(new Request('https://w.dev' + chemin, init), e);
  const gemini = (texte) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: texte }] } }] }));
  const modeleAppele = () => appels.map(a => (a.url.match(/models\/([^:]+):generateContent/) || [])[1]);
  try {
    // CORS : seule l'app publiée peut appeler le Worker depuis un navigateur
    let rep = await appel('/infos', { method: 'OPTIONS' });
    egal([rep.status, rep.headers.get('access-control-allow-origin')], [200, 'https://biloubils-lab.github.io'], 'pré-requête CORS');
    verifier(rep.headers.get('access-control-allow-headers').includes('X-Backup-Token'), 'en-tête du code de sauvegarde autorisé');

    // Infos d'une série : premier modèle en panne, le second répond (avec des ```json``` autour)
    repondre = (url) => url.includes('gemini-flash-latest:') ? new Response('{"error":{"message":"surchargé"}}', { status: 503 })
      : gemini('```json\n{"auteur":"Masashi Kishimoto","genre":"Shōnen","editeur":"Kana","titre_original":"Naruto"}\n```');
    rep = await appel('/infos', { method: 'POST', body: JSON.stringify({ titre: 'Naruto' }) });
    egal([rep.status, await rep.json()], [200, { auteur: 'Masashi Kishimoto', genre: 'Shōnen', editeur: 'Kana', titre_original: 'Naruto', resume: null }], 'infos lues malgré le premier modèle en panne');
    egal(modeleAppele(), ['gemini-flash-latest', 'gemini-flash-lite-latest'], 'modèle de secours essayé');
    egal(appels[0].init.headers['x-goog-api-key'], 'cle-gemini', 'clé Gemini envoyée dans un en-tête (pas dans l’adresse)');
    verifier(!appels[0].url.includes('cle-gemini'), 'clé absente de l’adresse');

    // Liste de modèles choisie dans Cloudflare (GEMINI_MODELES) ; clé refusée : on n'insiste pas
    appels = [];
    repondre = () => new Response('{"error":{"message":"API key not valid"}}', { status: 403 });
    rep = await appel('/infos?titre=Naruto', {}, { ...env, GEMINI_MODELES: ' modele-a , modele-b ' });
    const erreur = await rep.json();
    egal([rep.status, modeleAppele()], [502, ['modele-a']], 'clé refusée : un seul essai');
    verifier(erreur.erreur.includes('modele-a HTTP 403 : API key not valid'), 'raison du refus transmise : ' + erreur.erreur);

    // Réponses de l'IA inutilisables
    repondre = () => gemini('je ne sais pas');
    egal(await (await appel('/infos?titre=X')).json(), { erreur: 'Réponse IA illisible' }, 'réponse qui n’est pas du JSON');
    repondre = () => new Response(JSON.stringify({ candidates: [] }));
    egal(await (await appel('/infos?titre=X')).json(), { erreur: 'Réponse IA vide' }, 'réponse vide');
    egal((await appel('/infos')).status, 400, 'titre manquant');
    egal((await appel('/infos', { method: 'PUT', body: '{}' })).status, 405, 'méthode refusée');

    // Scan de jaquette par l'IA (POST /)
    appels = [];
    repondre = () => gemini('{"titre":"Berserk","tome":5}');
    rep = await appel('/', { method: 'POST', body: JSON.stringify({ mimeType: 'image/png', data: 'AAAA' }) });
    egal(rep.status, 200, 'jaquette analysée');
    const envoye = JSON.parse(appels[0].init.body).contents[0].parts[1].inline_data;
    egal(envoye, { mime_type: 'image/png', data: 'AAAA' }, 'image transmise à Gemini');
    egal((await appel('/', { method: 'POST', body: JSON.stringify({}) })).status, 400, 'image manquante');
    egal((await appel('/inconnu')).status, 405, 'adresse inconnue');

    // Modèles disponibles (diagnostic de la surveillance)
    repondre = () => new Response(JSON.stringify({ models: [
      { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding', supportedGenerationMethods: ['embedContent'] }] }));
    egal(await (await appel('/modeles')).json(), { utilises: ['gemini-flash-latest', 'gemini-flash-lite-latest'], disponibles: ['gemini-flash-latest'] }, 'modèles utilisés et disponibles');
    repondre = () => new Response('panne', { status: 500 });
    egal((await appel('/modeles')).status, 502, 'Gemini injoignable');

    // Manga Insight : relayé tel quel, avec CORS et 24 h de cache
    appels = [];
    repondre = () => new Response('{"n":3}');
    rep = await appel('/mangainsight/rows');
    egal([await rep.text(), rep.headers.get('access-control-allow-origin'), rep.headers.get('cache-control')],
      ['{"n":3}', 'https://biloubils-lab.github.io', 'public, max-age=86400'], 'données relayées');
    egal(appels[0].url, 'https://mangainsight.fr/data/dashboard/rows.json', 'bon fichier demandé');
    repondre = () => new Response('', { status: 503 });
    rep = await appel('/mangainsight/core');
    egal([rep.status, await rep.json()], [502, { erreur: 'Manga Insight : HTTP 503 (pas encore de copie de secours)' }], 'Manga Insight en panne');

    // BnF : on se présente (User-Agent), et un refus est expliqué
    appels = [];
    repondre = () => new Response('<html><body><h1>Accès refusé</h1> trop de requêtes</body></html>', { status: 403 });
    rep = await appel('/isbn?isbn=9782723467698');
    egal([rep.status, await rep.json()], [502, { erreur: 'BnF HTTP 403 : Accès refusé trop de requêtes' }], 'refus de la BnF expliqué');
    verifier(/MaMangatheque/.test(appels[0].init.headers['User-Agent']), 'User-Agent envoyé à la BnF');
    repondre = () => new Response('<srw:numberOfRecords>0</srw:numberOfRecords>');
    egal(await (await appel('/isbn?isbn=9782723467698')).json(), { trouve: false }, 'ISBN inconnu de la BnF');
    repondre = () => { throw new Error('réseau coupé'); };
    egal(await (await appel('/edition?mots=Berserk')).json(), { erreur: 'BnF : réseau coupé' }, 'BnF injoignable');
    egal((await appel('/edition')).status, 400, 'mots manquants');

    // Sauvegarde : contenus invalides et Worker mal configuré
    const avecCode = { 'X-Backup-Token': 'secret' };
    egal((await appel('/backup', { method: 'POST', headers: avecCode, body: '{"pas":"une liste"}' })).status, 400, 'sauvegarde invalide refusée');
    egal((await appel('/backup', { method: 'POST', headers: { 'X-Backup-Token': 'faux' }, body: '[]' })).status, 401, 'mauvais code refusé');
    rep = await appel('/backup', { headers: avecCode }, { BACKUP_TOKEN: 'secret' });
    egal(rep.status, 500, 'KV absent');
    verifier((await rep.json()).error.includes("Binding KV 'MANGA_KV' introuvable"), 'message clair si le KV manque');
    rep = await appel('/backup', { headers: avecCode }, { MANGA_KV: env.MANGA_KV });
    verifier((await rep.json()).error.includes("Secret 'BACKUP_TOKEN' manquant"), 'message clair si le code manque');
    egal(await (await appel('/backup', { headers: avecCode })).json(), null, 'pas encore de sauvegarde');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('Worker : notifications (clés VAPID créées une fois, appareils abonnés protégés)', async () => {
  const worker = (await import(pathToFileURL(path.join(RACINE, 'worker', 'worker.js')).href)).default;
  const nodeCrypto = require('crypto');
  if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const kv = new Map();
  const env = { BACKUP_TOKEN: 'secret', MANGA_KV: { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
  const appel = (chemin, init = {}) => worker.fetch(new Request('https://w.dev' + chemin, { ...init, headers: { 'X-Backup-Token': 'secret', ...(init.headers || {}) } }), env);
  egal((await worker.fetch(new Request('https://w.dev/push/envoi'), env)).status, 401, 'liste des appareils sans code refusée');
  const { publique } = await (await appel('/push/cle')).json();
  egal(Buffer.from(publique, 'base64url').length, 65, 'clé publique P-256 non compressée');
  egal((await (await appel('/push/cle')).json()).publique, publique, 'la même clé ensuite');
  const abonner = (endpoint) => appel('/push/abonnement', { method: 'POST', body: JSON.stringify({ endpoint, keys: { p256dh: 'p', auth: 'a' } }) });
  egal((await abonner('http://pas-https')).status, 400, 'adresse non https refusée');
  await abonner('https://push/1');
  await abonner('https://push/2');
  await abonner('https://push/1');
  let envoi = await (await appel('/push/envoi')).json();
  egal(envoi.abonnements.map(a => a.endpoint), ['https://push/2', 'https://push/1'], 'pas de doublon');
  egal(envoi.vapid.publique, publique, 'clés pour l’envoi');
  // La clé privée correspond bien à la clé publique : une signature se vérifie
  const cle = nodeCrypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: envoi.vapid.privee, x: Buffer.from(publique, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(publique, 'base64url').subarray(33).toString('base64url') }, format: 'jwk' });
  const signature = nodeCrypto.sign('sha256', Buffer.from('test'), cle);
  verifier(nodeCrypto.verify('sha256', Buffer.from('test'), nodeCrypto.createPublicKey(cle), signature), 'paire de clés cohérente');
  await appel('/push/desabonnement', { method: 'POST', body: JSON.stringify({ endpoint: 'https://push/2' }) });
  envoi = await (await appel('/push/envoi')).json();
  egal(envoi.abonnements.map(a => a.endpoint), ['https://push/1'], 'appareil désabonné');
});

test('Renommer une série et fusionner avec une série du même nom', async ({ navigateur, base }) => {
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base);
  await definirBibliotheque(page, [
    { titre: 'Berserk', tomesTotal: 41, tomes: [{ numero: 1, possede: true, lu: true }, { numero: 2, possede: true, lu: false }] },
    { titre: 'Berserk (Prestige)', editeur: 'Glénat', tomes: [{ numero: 1, possede: true, lu: false, isbn: '9782344067802' }, { numero: 3, possede: true, lu: false }] }]);
  await page.evaluate(() => ouvrirModalSerie(0));
  await page.click('#modal-title');
  await page.fill('#form-text-input', 'Berserk (Prestige)');
  await page.click('#form-text-ok');
  await page.click('#confirm-ok');
  await page.waitForTimeout(200);
  egal(await page.evaluate(() => bibliotheque.map(s => [s.titre, s.editeur, s.tomesTotal ?? null, s.tomes.map(t => t.numero + (t.lu ? 'L' : '') + (t.isbn ? '#' : '')).join(' ')])),
    [['Berserk (Prestige)', 'Glénat', null, '1L# 2 3']],
    'une seule série, tomes regroupés, nombre de tomes standard effacé');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Compléter la collection (AniList, MyAnimeList, IA)', async ({ navigateur, base }) => {
  const media = (romaji, auteur) => ({ data: { Page: { media: [{ title: { romaji }, genres: ['Action'], tags: [], status: 'FINISHED', volumes: 42, coverImage: { large: 'https://img/' + romaji }, staff: { edges: [{ role: 'Story & Art', node: { name: { full: auteur } } }] } }] } } });
  const { page, erreurs, fermer } = await ouvrirApp(navigateur, base, {
    anilist: (req) => {
      const t = JSON.parse(req.postData()).variables.search;
      if (t === 'Dragon Ball') return { body: media('Dragon Ball', 'Akira Toriyama') };
      if (t === 'Naruto') return { status: 403, body: { errors: [{ message: 'blocked' }] } };
      return { body: { data: { Page: { media: [] } } } };
    },
    jikan: (req) => req.url().includes('Naruto')
      ? { body: { data: [{ title: 'Naruto', type: 'Manga', authors: [{ name: 'Kishimoto, Masashi' }], genres: [{ name: 'Action' }], status: 'Finished', volumes: 72, images: { jpg: { large_image_url: 'https://img/naruto' } } }] } }
      : { body: { data: [] } },
    googleBooks: (req) => ({ body: { items: decodeURIComponent(req.url()).includes('Dragon Ball') ? [{ volumeInfo: { publisher: 'VIZ Media LLC' } }, { volumeInfo: { publisher: 'Éditions Glénat' } }] : [] } }),
    worker: (req) => req.url().includes('/infos') ? { status: 502, body: { erreur: 'Gemini — quota' } } : null
  });
  await definirBibliotheque(page, [
    { titre: 'Dragon Ball', tomes: tomes(1) },
    { titre: 'Naruto', auteur: 'Saisi à la main', tomes: tomes(1) },
    { titre: 'Introuvable', tomes: tomes(1) }]);
  await page.evaluate(() => { completerCollection(); });
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.getElementById('completion-bouton').textContent === 'Fermer', null, { timeout: 30000 });
  const series = await page.evaluate(() => bibliotheque.map(s => [s.titre, s.auteur || null, s.editeur || null, !!s.couverture]));
  egal(series, [
    ['Dragon Ball', 'Akira Toriyama', 'Glénat', true],
    ['Naruto', 'Saisi à la main', null, true],
    ['Introuvable', null, null, false]
  ], 'champs complétés (auteur saisi conservé, éditeur français choisi)');
  verifier((await page.textContent('#completion-bilan')).includes('• Introuvable'), 'série introuvable dans le bilan');
  egal(erreurs, [], 'erreurs JavaScript');
  await fermer();
});

test('Worker : sauvegarde protégée, ISBN et éditions BnF', async () => {
  const worker = (await import(pathToFileURL(path.join(RACINE, 'worker', 'worker.js')).href)).default;
  const nodeCrypto = require('crypto');
  if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const fetchOriginal = globalThis.fetch;
  try {
    // Faux stockage KV de Cloudflare (valeurs + métadonnées, liste triée par nom)
    const kv = new Map();
    const env = { BACKUP_TOKEN: 'secret', MANGA_KV: {
      get: async k => kv.has(k) ? kv.get(k).value : null,
      getWithMetadata: async k => kv.has(k) ? { value: kv.get(k).value, metadata: kv.get(k).metadata ?? null } : { value: null, metadata: null },
      put: async (k, value, options = {}) => { kv.set(k, { value, metadata: options.metadata }); },
      delete: async k => { kv.delete(k); },
      list: async ({ prefix }) => ({ keys: [...kv.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name, metadata: kv.get(name).metadata })) })
    } };
    const appel = (chemin, init) => worker.fetch(new Request('https://w.dev' + chemin, init), env);
    const series = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ titre: 'S' + i, tomes: [{ numero: 1, possede: true }, { numero: 2, possede: false }] })));
    const envoyer = (n, force) => appel('/backup', { method: 'POST', headers: { 'X-Backup-Token': 'secret', ...(force ? { 'X-Backup-Force': '1' } : {}) }, body: series(n) });
    const versions = async () => (await appel('/backup/versions', { headers: { 'X-Backup-Token': 'secret' } })).json();
    const resume = (v) => v && [v.series, v.tomes];

    egal((await appel('/backup')).status, 401, 'sauvegarde sans code refusée');
    egal((await appel('/backup/versions')).status, 401, 'historique sans code refusé');
    egal((await envoyer(10)).status, 200, 'sauvegarde avec code');
    await envoyer(11);
    let v = await versions();
    egal([resume(v.actuelle), v.versions.length], [[11, 11], 0], 'sauvegarde actuelle (séries, tomes possédés), pas d\u2019historique le même jour');
    verifier(Date.now() - new Date(v.actuelle.date) < 5000, 'date de la sauvegarde');

    kv.get('bibliotheque').metadata.date = '2026-10-07T18:00:00.000Z';
    await envoyer(12);
    v = await versions();
    egal(v.versions.map(x => [x.id, ...resume(x)]), [['2026-10-07T18:00:00.000Z', 11, 11]], 'premier envoi du jour : la version de la veille est archivée');

    egal((await envoyer(2)).status, 409, 'sauvegarde qui viderait le cloud refusée');
    egal((await envoyer(2, true)).status, 200, 'envoi forcé accepté');
    v = await versions();
    egal([resume(v.actuelle), v.versions.map(x => x.series)], [[2, 2], [12, 11]], 'envoi forcé : l\u2019ancienne sauvegarde est archivée');
    const ancienne = await (await appel('/backup?version=' + v.versions[1].id, { headers: { 'X-Backup-Token': 'secret' } })).json();
    egal(ancienne.length, 11, 'lecture d\u2019une version archivée');

    for (let i = 0; i < 35; i++) kv.set('historique:2026-01-' + String(i).padStart(2, '0'), { value: series(1), metadata: { date: null, series: 1, tomes: 1 } });
    await envoyer(3, true);
    v = await versions();
    egal([v.versions.length, v.versions[0].series], [30, 2], 'on garde les 30 versions les plus récentes');

    kv.set('bibliotheque', { value: series(4) });
    v = await versions();
    egal([v.actuelle.date, resume(v.actuelle)], [null, [4, 4]], 'sauvegarde d\u2019avant l\u2019historique (sans date)');

    const notice = (titre, isbn) => `<srw:record><dc:title>${titre}</dc:title><dc:creator>Miura, Kentarō (1966-2021). Auteur du texte</dc:creator><dc:publisher>Glénat (Grenoble)</dc:publisher><dc:identifier>ISBN ${isbn}</dc:identifier></srw:record>`;
    globalThis.fetch = async (url) => new Response(decodeURIComponent(String(url)).includes('bib.isbn')
      ? '<srw:numberOfRecords>1</srw:numberOfRecords>' + notice('Berserk. 1 (Éd. prestige) / Kentaro Miura', '9782344067802')
      : '<srw:numberOfRecords>2</srw:numberOfRecords>' + notice('Berserk. 1 (Éd. prestige)', '9782344067802') + notice('Berserk : 5 (Éd. prestige)', '9782344073957'));
    let rep = await appel('/isbn?isbn=978-2-344-06780-2');
    egal(rep.headers.get('content-type'), 'application/json; charset=utf-8', 'réponse déclarée en UTF-8');
    const livre = await rep.json();
    egal([livre.titre, livre.auteurs, livre.editeur], ['Berserk. 1 (Éd. prestige)', ['Kentarō Miura'], 'Glénat (Grenoble)'], 'notice ISBN nettoyée');
    egal((await appel('/isbn?isbn=abc')).status, 400, 'ISBN invalide refusé');
    const edition = await (await appel('/edition?mots=Berserk%20prestige&editeur=Gl%C3%A9nat')).json();
    egal(edition.notices.map(n => [n.titre, n.isbn]), [['Berserk. 1 (Éd. prestige)', '9782344067802'], ['Berserk : 5 (Éd. prestige)', '9782344073957']], 'notices d’une édition');

    let modeles = [];
    globalThis.fetch = async (url) => {
      const m = String(url).match(/models\/([^:]+):generateContent/);
      modeles.push(m && m[1]);
      return new Response(JSON.stringify({ error: { message: 'introuvable' } }), { status: 404 });
    };
    rep = await worker.fetch(new Request('https://w.dev/infos?titre=Naruto'), { GEMINI_API_KEY: 'k' });
    egal(rep.status, 502, 'Gemini indisponible → erreur 502');
    egal(modeles, ['gemini-flash-latest', 'gemini-flash-lite-latest'], 'les deux modèles Gemini sont essayés');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

// --- Lancement -------------------------------------------------------------------------

(async () => {
  const filtre = process.argv[2];
  const serveur = await demarrerServeur();
  const base = `http://127.0.0.1:${serveur.address().port}`;
  const navigateur = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const echecs = [];
  let lances = 0;
  const debut = Date.now();
  for (const { nom, fn } of tests) {
    if (filtre && !nom.toLowerCase().includes(filtre.toLowerCase())) continue;
    lances++;
    try {
      await fn({ navigateur, base });
      console.log('  ✅ ' + nom);
    } catch (e) {
      echecs.push(nom);
      console.log('  ❌ ' + nom + '\n     ' + e.message.split('\n').join('\n  '));
    }
  }
  await navigateur.close();
  serveur.close();
  console.log(`\n${echecs.length ? '❌' : '✅'} ${lances - echecs.length}/${lances} tests réussis, ${verifications} vérifications, en ${Math.round((Date.now() - debut) / 1000)} s`);
  process.exit(echecs.length ? 1 : 0);
})();

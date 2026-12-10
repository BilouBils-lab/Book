// Surveillance des sources externes (lancée chaque semaine par GitHub Actions, voir .github/workflows/surveillance.yml).
// Interroge les VRAIS services, à travers le Worker quand l'app passe par lui, et vérifie que les réponses ont
// toujours la forme attendue. Un service qui change son format ferait sinon disparaître une fonction en silence.
// Lancement : `node tests/surveillance.js` (sans dépendance). Code de sortie 1 si une vérification échoue.
//
// Chaque problème est classé pour que l'e-mail de GitHub dise clairement quoi faire :
//  🟡 panne passagère (site injoignable, erreur 5xx, trop de demandes) : on réessaie pendant 30 minutes
//     avant d'alerter ; si le site revient, tout est vert et aucun e-mail ne part ;
//  🔴 vrai changement (format des données modifié, modèle d'IA retiré…) : à signaler à Claude.
// Les messages partent en « annotations » GitHub : ce sont elles qu'on lit dans l'e-mail d'échec.

const WORKER = process.env.SURVEILLANCE_WORKER || 'https://manga-gemini-proxy.nabil-chilla.workers.dev';
const ANILIST = process.env.SURVEILLANCE_ANILIST || 'https://graphql.anilist.co';
const JIKAN = process.env.SURVEILLANCE_JIKAN || 'https://api.jikan.moe/v4';
// Nouveaux essais des pannes passagères : 3 fois, toutes les 10 minutes (raccourci dans les tests)
const ATTENTE_MS = Number(process.env.SURVEILLANCE_ATTENTE_MS || 10 * 60 * 1000);
const NOUVEAUX_ESSAIS = 3;
const PAUSE_MS = Number(process.env.SURVEILLANCE_PAUSE_MS || 5000); // second essai immédiat d'une demande

// Erreur d'une source injoignable ou en panne de son côté (et non d'un changement de format)
function panne(message, cause) {
  const e = new Error(message, cause ? { cause } : undefined);
  e.passager = true;
  return e;
}

// Une source peut avoir un raté passager : un second essai quelques secondes plus tard avant de la déclarer en panne
async function lireJson(url, options = {}, essai = 1) {
  let r;
  try {
    r = await fetch(url, { ...options, signal: AbortSignal.timeout(60000) });
  } catch (e) {
    if (essai < 2) { await new Promise(ok => setTimeout(ok, PAUSE_MS)); return lireJson(url, options, essai + 1); }
    // « fetch failed » seul ne dit rien : la cause (DNS, connexion refusée, délai…) est dans e.cause
    throw panne('connexion impossible : ' + ((e.cause && (e.cause.code || e.cause.message)) || e.message), e);
  }
  if (r.status >= 500 && essai < 2) { await new Promise(ok => setTimeout(ok, PAUSE_MS)); return lireJson(url, options, essai + 1); }
  const texte = await r.text();
  let corps = null;
  try { corps = JSON.parse(texte); } catch (e) { /* pas du JSON */ }
  if (r.status >= 500 || r.status === 429) throw panne(`HTTP ${r.status} : ${texte.slice(0, 200)}`);
  if (!r.ok) throw new Error(`HTTP ${r.status} : ${texte.slice(0, 200)}`);
  if (corps === null) throw new Error('réponse qui n\'est pas du JSON : ' + texte.slice(0, 200));
  return corps;
}

function exiger(condition, message) {
  if (!condition) throw new Error(message);
}

const verifications = [
  ['Manga Insight (sorties en France, via le Worker)', 'Onglet À venir, nouveautés, nombre de tomes', async () => {
    const [core, rows] = await Promise.all([lireJson(WORKER + '/mangainsight/core'), lireJson(WORKER + '/mangainsight/rows')]);
    exiger(core.col && Array.isArray(core.col.year) && Array.isArray(core.col.month) && Array.isArray(core.col.editor), 'core.json : colonnes year / month / editor absentes');
    exiger(core.dict && Array.isArray(core.dict.editor), 'core.json : liste des éditeurs (dict.editor) absente');
    exiger(Array.isArray(rows.title) && Array.isArray(rows.ean), 'rows.json : colonnes title / ean absentes');
    exiger(core.n === rows.n && rows.title.length === rows.n, `fichiers désalignés (core ${core.n}, rows ${rows.n})`);
    exiger(rows.n > 10000, `trop peu de sorties (${rows.n})`);
    const avecTome = rows.title.filter(t => /\sVol\.\s*\d+\s*$/.test(t || '')).length;
    exiger(avecTome > rows.n * 0.5, `le format « Titre Vol.N » a changé (${avecTome} / ${rows.n})`);
    exiger(rows.title.some(t => /^One Piece Vol\./i.test(t || '')), 'One Piece introuvable');
    // Le Worker sert sa copie de secours quand le site ne répond plus : on le signale
    const source = await fetch(WORKER + '/mangainsight/core', { method: 'HEAD', signal: AbortSignal.timeout(60000) }).then(r => r.headers.get('X-Source')).catch(() => null);
    if (source === 'copie') throw panne('mangainsight.fr ne répond plus : l’app reçoit la copie de secours du Worker');
    const age = (Date.now() - new Date(core.generated_at)) / 86400000;
    // Manga Insight est mis à jour à la main, de façon irrégulière : on ne s'alarme qu'après 3 mois sans nouvelles données
    exiger(!(age > 90), `données plus mises à jour depuis ${Math.round(age)} jours (${core.generated_at})`);
    return `${rows.n} sorties, données du ${new Date(core.generated_at).toLocaleDateString('fr-FR')}`;
  }],

  ['BnF : livre par ISBN (via le Worker)', 'Recherche ISBN, scan du code-barres', async () => {
    const d = await lireJson(WORKER + '/isbn?isbn=9782723467698');
    exiger(d.trouve === true, 'ISBN connu non trouvé : ' + JSON.stringify(d).slice(0, 200));
    exiger(/dragon ?ball/i.test(d.titre || ''), 'titre inattendu : ' + d.titre);
    return d.titre;
  }],

  ['BnF : tomes d\'une édition (via le Worker)', 'Nombre de tomes parus quand Manga Insight ne connaît pas la série', async () => {
    const d = await lireJson(WORKER + '/edition?mots=' + encodeURIComponent('Berserk prestige') + '&editeur=' + encodeURIComponent('Glénat'));
    exiger(Array.isArray(d.notices) && d.notices.length > 0, 'aucune notice : ' + JSON.stringify(d).slice(0, 200));
    exiger(d.notices.some(n => /berserk/i.test(n.titre || '') && /^97[89]\d{10}$/.test(n.isbn || '')), 'notices sans titre ou sans ISBN exploitable');
    return `${d.notices.length} notices`;
  }],

  ['Gemini : modèles d\'IA (via le Worker)', 'Compléter les infos manquantes', async () => {
    const d = await lireJson(WORKER + '/modeles');
    exiger(Array.isArray(d.utilises) && Array.isArray(d.disponibles), 'réponse inattendue : ' + JSON.stringify(d).slice(0, 200));
    const retires = d.utilises.filter(m => !d.disponibles.includes(m));
    exiger(retires.length < d.utilises.length, `aucun des modèles utilisés n'existe plus (${d.utilises.join(', ')}) : changer GEMINI_MODELES`);
    return retires.length ? `⚠️ modèle(s) retiré(s) : ${retires.join(', ')}` : d.utilises.join(', ');
  }],

  ['AniList (infos et jaquettes)', 'Compléter les infos manquantes', async () => {
    const query = 'query ($search: String) { Page(perPage: 1) { media(search: $search, type: MANGA) { title { romaji } coverImage { large } staff { edges { role node { name { full } } } } } } }';
    const d = await lireJson(ANILIST, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query, variables: { search: 'One Piece' } }) });
    const media = d.data && d.data.Page && d.data.Page.media && d.data.Page.media[0];
    exiger(media && media.title && media.title.romaji, 'aucun résultat : ' + JSON.stringify(d).slice(0, 200));
    exiger(media.coverImage && /^https:/.test(media.coverImage.large || ''), 'jaquette absente');
    return media.title.romaji;
  }],

  // Facultatif : Jikan ne répond pas aux serveurs de GitHub (ETIMEDOUT), alors qu'il répond aux téléphones ;
  // c'est seulement le secours d'AniList. Un échec donne un avertissement, sans e-mail d'alerte.
  ['Jikan / MyAnimeList (secours d\'AniList)', 'Compléter les infos manquantes (secours seulement)', async () => {
    const d = await lireJson(JIKAN + '/manga?q=naruto&limit=1');
    exiger(Array.isArray(d.data) && d.data[0] && d.data[0].title, 'aucun résultat : ' + JSON.stringify(d).slice(0, 200));
    return d.data[0].title;
  }, { facultatif: true }]
];

const pause = (ms) => new Promise(ok => setTimeout(ok, ms));

// Une ligne d'annotation GitHub (lue dans l'e-mail d'échec) : pas de retour à la ligne possible
function annotation(niveau, titre, message) {
  const propre = (t) => String(t).replace(/%/g, '%25').replace(/\r?\n/g, ' ');
  console.log(`::${niveau} title=${propre(titre).replace(/[:,]/g, ' ')}::${propre(message)}`);
}

async function verifierSource(nom, verifier) {
  try {
    return { ok: true, detail: await verifier() };
  } catch (e) {
    return { ok: false, passager: !!e.passager, message: e.message };
  }
}

(async () => {
  const resultats = new Map();
  for (const [nom, fonction, verifier, options = {}] of verifications) {
    resultats.set(nom, { fonction, verifier, options, ...await verifierSource(nom, verifier) });
  }
  // Pannes passagères des sources essentielles : nouveaux essais avant d'alerter
  for (let essai = 1; essai <= NOUVEAUX_ESSAIS; essai++) {
    const enPanne = [...resultats].filter(([, r]) => !r.ok && r.passager && !r.options.facultatif);
    if (!enPanne.length) break;
    console.log(`… ${enPanne.map(([n]) => n).join(' · ')} : ne répond pas, nouvel essai dans ${Math.round(ATTENTE_MS / 60000)} min (${essai}/${NOUVEAUX_ESSAIS})`);
    await pause(ATTENTE_MS);
    for (const [nom, r] of enPanne) Object.assign(r, { ok: undefined, passager: undefined, message: undefined }, await verifierSource(nom, r.verifier));
  }
  const dureeMin = Math.round(NOUVEAUX_ESSAIS * ATTENTE_MS / 60000);

  const lignes = [];
  let alertes = 0;
  for (const [nom, r] of resultats) {
    if (r.ok) {
      console.log(`✅ ${nom} — ${r.detail}`);
      lignes.push(`- 🟢 **${nom}** — ${r.detail}`);
      continue;
    }
    if (r.options.facultatif) {
      console.log(`⚠️ ${nom} (facultatif)\n   ${r.message}`);
      lignes.push(`- ⚪ **${nom}** — injoignable depuis GitHub (facultatif, rien à faire)`);
      continue;
    }
    alertes++;
    if (r.passager) {
      const texte = `${nom} ne répond pas depuis ${dureeMin} minutes (panne de leur côté, probablement passagère). Rien à faire : on revérifie lundi prochain. Si ça dure 2 lundis de suite, dis-le à Claude. Détail : ${r.message}`;
      console.log(`🟡 ${texte}`);
      annotation('warning', '🟡 Panne passagère probable', texte);
      lignes.push(`- 🟡 **${nom}** — ne répond pas depuis ${dureeMin} min.\n  **Que dois-je faire ?** Rien : c'est en panne de leur côté. Si ça dure 2 lundis de suite, dis-le à Claude.\n  <sub>${r.message}</sub>`);
    } else {
      const texte = `${nom} a changé. Fonction touchée : ${r.fonction}. À faire : demande à Claude de regarder (l'app continue de marcher avec les données qu'elle a déjà). Détail : ${r.message}`;
      console.log(`🔴 ${texte}`);
      annotation('error', '🔴 Une source a changé', texte);
      lignes.push(`- 🔴 **${nom}** — a changé.\n  **Fonction touchée :** ${r.fonction}.\n  **Que dois-je faire ?** Demande à Claude de regarder.\n  <sub>${r.message}</sub>`);
    }
  }
  console.log(alertes ? `\n${alertes} source(s) à surveiller` : '\n✅ Les sources essentielles répondent normalement');

  // Résumé affiché sur la page du lancement dans GitHub Actions
  if (process.env.GITHUB_STEP_SUMMARY) {
    require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      (alertes ? `## ${alertes} source(s) à surveiller\n\n` : '## 🟢 Les sources essentielles répondent normalement\n\n')
      + lignes.join('\n') + '\n\n'
      + '🟢 tout va bien · 🟡 panne passagère, rien à faire · 🔴 changement, à signaler à Claude · ⚪ facultatif\n');
  }
  process.exit(alertes ? 1 : 0);
})();

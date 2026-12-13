// Recherche par ISBN (BnF, Google Books) et scan du code-barres (ZXing)

// --- Recherche par ISBN (Google Books, avec la clé enregistrée dans les réglages) ---
function nettoyerIsbn(saisie) {
  return (saisie || '').replace(/[^0-9Xx]/g, '').toUpperCase();
}

// Le dernier chiffre d'un ISBN est une clé de contrôle : détecte les fautes de frappe
function isbnValide(isbn) {
  if (/^\d{13}$/.test(isbn)) {
    const somme = [...isbn].reduce((acc, c, i) => acc + Number(c) * (i % 2 ? 3 : 1), 0);
    return somme % 10 === 0;
  }
  if (/^\d{9}[\dX]$/.test(isbn)) {
    const somme = [...isbn].reduce((acc, c, i) => acc + (c === 'X' ? 10 : Number(c)) * (10 - i), 0);
    return somme % 11 === 0;
  }
  return false;
}

const EDITIONS = [
  ['Prestige', /prestige/], ['Deluxe', /deluxe/], ['Perfect', /perfect/], ['Ultimate', /ultimate/],
  ['Double', /\bdouble\b|2 en 1|2-en-1/], ['Intégrale', /int[eé]grale/], ['Collector', /collector/],
  ['Star', /\bstar\b/], ['Smash', /\bsmash\b/], ['Kanzenban', /kanzenban/], ['Originale', /[eé]dition originale/]
];

// « Berserk Prestige - Tome 5 » ou « Berserk. 5 (Éd. prestige) » (BnF) → { serie: 'Berserk', tome: 5, edition: 'Prestige' }
function analyserTitreLivre(titre, sousTitre) {
  const texte = (titre || '') + ' ' + (sousTitre || '');
  const edition = (EDITIONS.find(([, motif]) => motif.test(texte.toLowerCase())) || [])[0] || null;
  // Les parenthèses contiennent l'édition ou des précisions : jamais le nom de la série
  let serie = (titre || '').replace(/\s*\([^)]*\)/g, '');
  // Dans l'ordre : « Tome 5 » / « Vol. 5 », puis le format BnF « Série. 5 … » (série avant le point),
  // puis un numéro en fin de titre
  const motifs = [/(?:\btome|\bt\.?|\bvol\.?|\bvolume|n°)\s*0*(\d{1,3})\b/i, /\.\s*0*(\d{1,3})\b.*$/, /\b0*(\d{1,3})\s*$/];
  let tome = null;
  for (const motif of motifs) {
    const m = serie.match(motif) || (sousTitre || '').match(motif);
    if (m) { tome = Number(m[1]); serie = serie.replace(motif, ''); break; }
  }
  if (edition) serie = serie.replace(new RegExp('[\\-–:,]*\\s*([ée]dition\\s+)?' + edition + '(\\s+[ée]dition)?', 'i'), ' ');
  serie = serie.replace(/\s+/g, ' ').replace(/[\s\-–:,.]+$/, '').replace(/^[\s\-–:,.]+/, '').trim();
  return { serie: serie || titre, tome, edition };
}

// Édition d'une série d'après son titre : « Berserk (Prestige) » → 'Prestige', sinon null (standard)
function editionDuTitre(titre) {
  const p = (titre.match(/\(([^)]*)\)\s*$/) || [])[1];
  if (!p) return null;
  return (EDITIONS.find(([, motif]) => motif.test(p.toLowerCase())) || [])[0] || null;
}

// Clé de comparaison d'un titre : sans accents, ponctuation ni espaces
// (la BnF écrit « Dragonball » ce que l'on note souvent « Dragon Ball »)
function cleTitre(titre) {
  return normaliserRecherche(titre).replace(/ /g, '');
}

function titreSansEdition(titre) {
  return cleTitre(titre.replace(/\s*\([^)]*\)\s*$/, ''));
}

// Titre complet d'un livre analysé : « Dragon Ball (Perfect) », ou « Dragon Ball » en édition standard
function titreAvecEdition(analyse) {
  return analyse.edition ? `${analyse.serie} (${analyse.edition})` : analyse.serie;
}

function ligneInfo(parent, libelle, valeur) {
  if (!valeur) return;
  const div = document.createElement('div');
  div.style.cssText = 'font-size: 13px; margin-bottom: 6px; line-height: 1.35;';
  const b = document.createElement('span');
  b.style.color = 'var(--text-sub)';
  b.textContent = libelle + ' : ';
  div.append(b, String(valeur));
  parent.appendChild(div);
}

// BnF (via le Worker) d'abord : c'est la référence des livres publiés en France.
// Google Books en secours (clé nécessaire) : il apporte souvent la couverture.
async function chercherLivreParIsbn(isbn) {
  const erreurs = [];
  try {
    const r = await fetchAvecTimeout(WORKER_URL + '/isbn?isbn=' + isbn, {}, 15000);
    const d = await r.json().catch(() => null);
    if (d && d.trouve) {
      return { trouve: true, source: 'BnF', titre: d.titre, auteurs: d.auteurs || [],
        editeur: (d.editeur || '').replace(/\s*\([^)]*\)/, ''), date: d.date, description: d.description, erreurs };
    }
    erreurs.push('BnF : ' + ((d && d.erreur) || (d && d.trouve === false ? 'inconnu' : 'HTTP ' + r.status)));
  } catch (e) {
    erreurs.push('BnF : ' + messageErreur(e));
  }

  const cle = localStorage.getItem('google_books_api_key');
  if (!cle) { erreurs.push('Google Books : pas de clé configurée'); return { trouve: false, erreurs }; }
  try {
    const r = await fetchAvecTimeout('https://www.googleapis.com/books/v1/volumes?q=isbn:' + isbn + '&key=' + encodeURIComponent(cle), {}, 10000);
    const d = await r.json().catch(() => null);
    if (r.ok && d && d.totalItems && d.items) {
      const vi = d.items[0].volumeInfo || {};
      const img = vi.imageLinks && (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail);
      return { trouve: true, source: 'Google Books', titre: vi.title, sousTitre: vi.subtitle, auteurs: vi.authors || [],
        editeur: vi.publisher, date: vi.publishedDate, description: vi.pageCount ? vi.pageCount + ' pages' : null,
        numero: vi.seriesInfo && Number(vi.seriesInfo.bookDisplayNumber),
        couverture: img ? img.replace(/^http:/, 'https:') : null, erreurs };
    }
    const msg = (d && d.error && d.error.message) || (r.ok ? 'inconnu' : 'HTTP ' + r.status);
    erreurs.push('Google Books : ' + msg + (/referer/i.test(msg) ? " (ajoute https://biloubils-lab.github.io/* aux sites autorisés de ta clé)" : ''));
  } catch (e) {
    erreurs.push('Google Books : ' + messageErreur(e));
  }
  return { trouve: false, erreurs };
}

// sIndex : série à vérifier (inventaire), sinon recherche normale
async function rechercherIsbn(sIndex) {
  const saisie = await demanderTexte("ISBN (les 13 chiffres sous le code-barres) :", '');
  if (saisie === null) return;
  const isbn = nettoyerIsbn(saisie);
  if (!isbnValide(isbn)) {
    alert("Cet ISBN n'est pas valide (" + (isbn.length || 0) + " caractères). Vérifie les chiffres : il en faut 13 (ou 10 pour un livre ancien).");
    return;
  }
  fermerParametres();
  if (sIndex != null) await verifierTomeScanne(isbn, sIndex);
  else await afficherLivreIsbn(isbn);
}

// Le tome de la collection qui porte cet ISBN (scanné, déduit ou appris), sinon null
function tomeParIsbn(isbn) {
  for (let index = 0; index < bibliotheque.length; index++) {
    const tome = bibliotheque[index].tomes.find(t => t.isbn === isbn);
    if (tome) return { index, serie: bibliotheque[index], tome };
  }
  return null;
}

// Livre absent de tous les catalogues (souvent : un tome tout juste paru, pas encore enregistré) :
// on demande à quelle série il appartient, et l'app retient son ISBN pour les prochains scans
async function associerIsbnInconnu(isbn, sIndexPropose = null) {
  // D'abord les séries du même éditeur (même début d'ISBN : 978-2-38288… = Kbooks)
  const prefixe = isbn.slice(0, 8);
  const memeEditeur = (serie) => {
    if (serie.tomes.some(t => t.isbn && t.isbn.startsWith(prefixe))) return true;
    const mi = indexMI && infosMangaInsight(serie);
    return !!mi && Object.values(mi.isbnParTome).some(e => e.startsWith(prefixe));
  };
  const candidats = bibliotheque.map((serie, index) => ({ serie, index }))
    .filter(c => c.index === sIndexPropose || memeEditeur(c.serie))
    .sort((a, b) => (b.index === sIndexPropose) - (a.index === sIndexPropose) || a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' }))
    .slice(0, 6);
  const choix = candidats.map((c, i) => ({ libelle: '📚 ' + c.serie.titre, valeur: String(c.index), principal: i === 0 }));
  choix.push({ libelle: '🔎 Une autre série…', valeur: 'autre' });
  if (sIndexPropose === null) choix.push({ libelle: '🖼️ Scanner plutôt la jaquette (IA)', valeur: 'ia' });
  const reponse = await choisirAction(`Livre introuvable pour l'ISBN ${isbn} : les catalogues ne le connaissent pas encore (souvent le cas d'un tome tout juste paru).\n\nÀ quelle série appartient-il ? L'app retiendra son ISBN pour le reconnaître aux prochains scans.`, choix);
  if (!reponse) return;
  if (reponse === 'ia') { declencherScanIA(); return; }

  let index, numero;
  if (reponse === 'autre') {
    const saisie = await demanderSerieEtTome('', 1, 'Quel livre est-ce ?', true);
    if (!saisie) return;
    index = bibliotheque.findIndex(s => normaliserTitre(s.titre) === normaliserTitre(saisie.titre));
    if (index === -1) {
      await enregistrerSerie(saisie.titre, saisie.tome);
      index = bibliotheque.findIndex(s => normaliserTitre(s.titre) === normaliserTitre(saisie.titre));
      if (saisie.edition) appliquerEditionChoisie(saisie.titre, saisie.edition);
    }
    numero = saisie.tome;
  } else {
    index = Number(reponse);
    const serie = bibliotheque[index];
    // Tome proposé : le plus récent dont l'ISBN n'est connu nulle part (c'est sûrement lui)
    const mi = indexMI && infosMangaInsight(serie);
    const connus = new Set([...serie.tomes.filter(t => t.isbn && !t.isbnAuto).map(t => t.numero), ...Object.keys(mi ? mi.isbnParTome : {}).map(Number)]);
    const dernier = Math.max(serie.tomesParus || 0, ...serie.tomes.map(t => t.numero), 0) + 1;
    let propose = dernier;
    while (propose > 1 && connus.has(propose)) propose--;
    const saisie = await demanderTexte(`Quel tome de « ${serie.titre} » ?`, String(propose));
    if (saisie === null) return;
    numero = parseInt(saisie, 10);
    if (!(numero > 0)) return;
  }
  const serie = bibliotheque[index];
  if (!serie || !numero) return;
  const deja = ajouterTomeScanne(serie, numero, isbn);
  sauvegarder();
  afficherToast(`✓ ${serie.titre} · tome ${numero}${deja ? '' : ' ajouté'} : ISBN retenu`);
}

// Cherche le livre puis affiche sa fiche ; s'il est introuvable, demande à quelle série il appartient
async function afficherLivreIsbn(isbn) {
  // Déjà dans la collection (ISBN scanné ou appris) : pas besoin de chercher
  const connu = tomeParIsbn(isbn);
  if (connu && !connu.tome.isbnAuto) {
    if (!connu.tome.possede) { connu.tome.possede = true; sauvegarder(); }
    ouvrirModalSerie(connu.index);
    afficherToast(`✅ ${connu.serie.titre} · tome ${connu.tome.numero} : dans ta collection`);
    return;
  }
  const loader = document.getElementById('loader-ia');
  document.getElementById('loader-status').textContent = 'Recherche du livre…';
  loader.style.display = 'flex';
  const livre = await chercherLivreParIsbn(isbn);
  loader.style.display = 'none';
  if (!livre.trouve) {
    console.info('Livre introuvable', isbn, livre.erreurs);
    await associerIsbnInconnu(isbn);
    return;
  }
  const analyse = analyserTitreLivre(livre.titre, livre.sousTitre);
  if (!analyse.tome && livre.numero) analyse.tome = livre.numero;
  // Manga Insight connaît l'édition exacte de l'ISBN (la BnF ne la précise pas toujours)
  const livreMI = livreMangaInsight(isbn);
  if (livreMI) Object.assign(analyse, { serie: livreMI.serie, edition: livreMI.edition, tome: livreMI.tome });
  const couvertureHttps = livre.couverture;
  const vi = { publisher: livre.editeur };

  const zone = document.getElementById('isbn-resultat');
  zone.innerHTML = '';
  if (couvertureHttps) {
    const img = document.createElement('img');
    img.src = couvertureHttps;
    img.alt = 'Couverture';
    img.style.cssText = 'width: 90px; border-radius: 6px; float: right; margin: 0 0 8px 10px;';
    zone.appendChild(img);
  }
  ligneInfo(zone, 'Source', livre.source);
  ligneInfo(zone, 'Titre', livre.titre);
  ligneInfo(zone, 'Sous-titre', livre.sousTitre);
  ligneInfo(zone, 'Auteur(s)', livre.auteurs.join(', '));
  ligneInfo(zone, 'Éditeur', livre.editeur);
  ligneInfo(zone, 'Parution', livre.date);
  ligneInfo(zone, 'Description', livre.description);
  ligneInfo(zone, 'ISBN', isbn);
  const detecte = document.createElement('div');
  detecte.style.cssText = 'clear: both; font-size: 13px; margin-top: 10px; padding: 8px; border-radius: 8px; background: var(--surface-relief);';
  detecte.textContent = `Détecté → série : ${analyse.serie} · tome : ${analyse.tome || '?'} · édition : ${analyse.edition || 'standard'}`;
  zone.appendChild(detecte);

  const modal = document.getElementById('isbn-modal');
  modal.classList.add('active');
  document.getElementById('isbn-fermer').onclick = () => modal.classList.remove('active');
  const livreScanne = { isbn, analyse, livreMI, editeur: vi.publisher, couverture: couvertureHttps };
  document.getElementById('isbn-ajouter').onclick = () => {
    modal.classList.remove('active');
    ajouterLivreScanne(livreScanne);
  };
  // Série pas encore dans la collection : on peut d'abord la découvrir (tomes parus, résumé…)
  const decouvrir = document.getElementById('isbn-decouvrir');
  const titre = titreAvecEdition(analyse);
  decouvrir.hidden = !analyse.tome || bibliotheque.some(s => normaliserTitre(s.titre) === normaliserTitre(titre) || titreSansEdition(s.titre) === cleTitre(analyse.serie));
  decouvrir.onclick = () => {
    modal.classList.remove('active');
    ouvrirDecouverte({ titre, tome: analyse.tome, livreMI, editeur: livreMI ? livreMI.editeur : vi.publisher, couverture: couvertureHttps },
      (infos) => ajouterLivreScanne({ ...livreScanne, infos }));
  };
}

// Ajoute le livre scanné (nouvelle série ou série existante). `infos` : auteur, genre, jaquette
// déjà trouvés (fiche découverte), pour remplir la nouvelle série sans nouvelle recherche.
async function ajouterLivreScanne({ isbn, analyse, livreMI, editeur, couverture, infos }) {
  let titrePropose = titreAvecEdition(analyse);
  // La même série existe dans une autre édition : corriger la série, ou en créer une à part ?
  const exacte = bibliotheque.some(s => normaliserTitre(s.titre) === normaliserTitre(titrePropose));
  const autreIndex = exacte ? -1 : bibliotheque.findIndex(s => titreSansEdition(s.titre) === cleTitre(analyse.serie) && editionDuTitre(s.titre) !== analyse.edition);
  if (autreIndex !== -1) {
    const autre = bibliotheque[autreIndex];
    const action = await choisirAction(`Ta collection contient « ${autre.titre} » (édition ${editionDuTitre(autre.titre) || 'standard'}), mais ce livre est l'édition ${analyse.edition || 'standard'}.\n\n✏️ Corriger : toute la série devient « ${titrePropose} », tes tomes et tes lectures sont gardés.`, [
      { libelle: `✏️ Corriger la série en « ${titrePropose} »`, valeur: 'corriger', principal: true },
      { libelle: `➕ Créer la série « ${titrePropose} » à part`, valeur: 'creer' },
      { libelle: `Ajouter quand même à « ${autre.titre} »`, valeur: 'ici' }
    ]);
    if (!action) return;
    if (action === 'corriger') epinglerEditionMI(bibliotheque[changerTitreSerie(autreIndex, titrePropose)], livreMI);
    if (action === 'ici') titrePropose = autre.titre;
  }
  const choix = await demanderSerieEtTome(titrePropose, analyse.tome || 1, 'Ajouter ce tome');
  if (!choix) return;
  await enregistrerSerie(choix.titre, choix.tome);
  const serie = bibliotheque.find(m => normaliserTitre(m.titre) === normaliserTitre(choix.titre));
  if (!serie) return;
  const tome = serie.tomes.find(t => t.numero === choix.tome);
  if (tome) Object.assign(tome, { isbn, isbnAuto: false });
  if (!serie.editeur) serie.editeur = editeurFrancais(editeur) || editeur || '';
  if (!serie.couverture && couverture) serie.couverture = couverture;
  for (const champ of ['auteur', 'genre', 'couverture']) if (infos && infos[champ] && !serie[champ]) serie[champ] = infos[champ];
  if (livreMI && !serie.miNom && normaliserTitre(serie.titre) === normaliserTitre(titreAvecEdition(analyse))) epinglerEditionMI(serie, livreMI);
  sauvegarder();
}

// --- Scan du code-barres (bibliothèque ZXing, chargée seulement à la première utilisation) ---
const ZXING_URL = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.23.0/umd/index.min.js';
let zxingPromesse = null;
let lecteurCodeBarres = null;
let scanTermine = false;

function chargerZxing() {
  if (!zxingPromesse) {
    zxingPromesse = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = ZXING_URL;
      script.onload = () => resolve(window.ZXing);
      script.onerror = () => { zxingPromesse = null; reject(new Error('bibliothèque de scan injoignable')); };
      document.head.appendChild(script);
    });
  }
  return zxingPromesse;
}

function creerLecteur(ZXing) {
  const indices = new Map();
  // Les livres utilisent des codes EAN-13 (ISBN 978/979…)
  indices.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.EAN_13]);
  indices.set(ZXing.DecodeHintType.TRY_HARDER, true);
  return new ZXing.BrowserMultiFormatReader(indices);
}

function statutScanner(texte) {
  document.getElementById('scanner-statut').textContent = texte;
}

// Conseil si la caméra ne lit rien au bout de quelques secondes : l'iPhone a souvent besoin d'être plus près
const DELAI_CONSEIL_SCAN_MS = 5000;
let minuteurConseilScan = null;

function relancerConseilScan() {
  clearTimeout(minuteurConseilScan);
  minuteurConseilScan = setTimeout(() => {
    if (scanTermine || !lecteurCodeBarres) return;
    // De trop près, l'image est floue (l'objectif ne fait pas le point) : avec le zoom, on peut reculer
    statutScanner(document.getElementById('scanner-zoom').hidden
      ? '💡 Rien de lu ? Rapproche le téléphone : le code-barres doit remplir le cadre vert. Évite les reflets.'
      : '💡 Rien de lu ? Si l’image est floue, recule un peu et zoome : le code-barres doit remplir le cadre vert. Évite les reflets.');
  }, DELAI_CONSEIL_SCAN_MS);
}

// --- Caméra : le bon objectif, une image nette, zoom et lampe ---
// Sur les iPhone à plusieurs objectifs, la caméra « double » ou « triple » passe d'elle-même en macro de près,
// comme l'appareil photo d'Apple ; l'objectif seul, lui, ne fait pas le point à moins de 15-20 cm.
const ZOOMS_SCAN = [1, 2, 3];
const CAMERA_MULTI = /triple|double|dual|multi/i;
const CAMERA_AVANT = /front|avant|facetime|user/i;

function meilleureCamera(appareils) {
  const arriere = appareils.filter(a => a.kind === 'videoinput' && a.label && !CAMERA_AVANT.test(a.label));
  return (arriere.find(a => CAMERA_MULTI.test(a.label)) || null);
}

function contraintesCamera(deviceId) {
  const video = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  else video.facingMode = { ideal: 'environment' };
  return { video };
}

function pisteCamera() {
  const flux = document.getElementById('scanner-video').srcObject;
  return flux && flux.getVideoTracks ? flux.getVideoTracks()[0] || null : null;
}

// Boutons de zoom et de lampe : seulement ce que la caméra accepte vraiment
function preparerReglagesCamera(piste) {
  const zoneZoom = document.getElementById('scanner-zoom');
  const lampe = document.getElementById('scanner-lampe');
  const capacites = piste && piste.getCapabilities ? piste.getCapabilities() : {};
  const zooms = capacites.zoom ? ZOOMS_SCAN.filter(z => z >= capacites.zoom.min && z <= capacites.zoom.max) : [];
  zoneZoom.innerHTML = '';
  zoneZoom.hidden = zooms.length < 2;
  if (!zoneZoom.hidden) {
    let prefere = 2;
    try { prefere = Number(localStorage.getItem('zoom_scan')) || 2; } catch { /* stockage indisponible */ }
    const choisir = (z) => {
      piste.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {});
      for (const b of zoneZoom.children) b.setAttribute('aria-pressed', String(Number(b.dataset.zoom) === z));
      try { localStorage.setItem('zoom_scan', String(z)); } catch { /* stockage indisponible */ }
    };
    for (const z of zooms) {
      const bouton = document.createElement('button');
      bouton.dataset.zoom = z;
      bouton.textContent = z + '×';
      bouton.setAttribute('aria-label', 'Zoom ' + z + ' fois');
      bouton.onclick = () => choisir(z);
      zoneZoom.appendChild(bouton);
    }
    choisir(zooms.includes(prefere) ? prefere : zooms[Math.min(1, zooms.length - 1)]);
  }
  lampe.hidden = !capacites.torch;
  lampe.setAttribute('aria-pressed', 'false');
  lampe.onclick = () => {
    const allumee = lampe.getAttribute('aria-pressed') !== 'true';
    piste.applyConstraints({ advanced: [{ torch: allumee }] }).then(() => lampe.setAttribute('aria-pressed', String(allumee))).catch(() => {});
  };
}

function cacherReglagesCamera() {
  document.getElementById('scanner-zoom').hidden = true;
  document.getElementById('scanner-lampe').hidden = true;
}

async function demarrerLecture(ZXing, deviceId) {
  lecteurCodeBarres = creerLecteur(ZXing);
  await lecteurCodeBarres.decodeFromConstraints(
    contraintesCamera(deviceId),
    document.getElementById('scanner-video'),
    (resultat) => { if (resultat) codeBarresLu(resultat.getText()); }
  );
}

async function ouvrirScanner() {
  scanTermine = false;
  quitterModeRafale();
  document.getElementById('scanner-modal').classList.add('active');
  statutScanner('Ouverture de la caméra…');
  try {
    const ZXing = await chargerZxing();
    if (scanTermine) return;
    let camera = null;
    try { camera = localStorage.getItem('camera_scan'); } catch { /* stockage indisponible */ }
    try {
      await demarrerLecture(ZXing, camera);
    } catch (e) {
      if (!camera) throw e;
      try { localStorage.removeItem('camera_scan'); } catch { /* stockage indisponible */ }
      camera = null;
      await demarrerLecture(ZXing, null); // caméra retenue disparue : la caméra arrière par défaut
    }
    // Première fois : les noms des caméras ne sont connus qu'une fois l'accès autorisé ; la caméra
    // multi-objectifs, si elle existe, est retenue et la lecture relancée avec elle
    if (!camera && !scanTermine && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      const meilleure = meilleureCamera(await navigator.mediaDevices.enumerateDevices());
      const actuelle = pisteCamera();
      if (meilleure && !scanTermine && !(actuelle && actuelle.getSettings && actuelle.getSettings().deviceId === meilleure.deviceId)) {
        try { localStorage.setItem('camera_scan', meilleure.deviceId); } catch { /* stockage indisponible */ }
        lecteurCodeBarres.reset();
        await demarrerLecture(ZXing, meilleure.deviceId);
      }
    }
    if (!scanTermine) preparerReglagesCamera(pisteCamera());
    if (!scanTermine) {
      statutScanner(modeRafale ? texteRafale() : 'Vise le code-barres au dos du livre');
      relancerConseilScan();
    }
  } catch (e) {
    const refus = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    statutScanner(refus
      ? "Accès à la caméra refusé : autorise-le dans les réglages de l'iPhone, ou prends une photo du code-barres."
      : 'Caméra indisponible (' + messageErreur(e) + ') : prends une photo du code-barres.');
  }
}

function arreterCamera() {
  clearTimeout(minuteurConseilScan);
  cacherReglagesCamera();
  if (lecteurCodeBarres) { lecteurCodeBarres.reset(); lecteurCodeBarres = null; }
}

// Le code-barres ne passe pas : on ferme le scanner et on saisit la série à la main
function ajouterALaMain() {
  fermerScanner();
  ajouterManuel();
}

function fermerScanner() {
  // Fond touché pendant une rafale : on ne perd pas les livres scannés, on passe au résumé
  if (modeRafale && rafale.length) { terminerRafale(); return; }
  scanTermine = true;
  serieAVerifier = null;
  arreterCamera();
  document.getElementById('scanner-modal').classList.remove('active');
  quitterModeRafale();
}

async function codeBarresLu(texte) {
  if (scanTermine) return;
  clearTimeout(minuteurConseilScan); // la caméra lit : plus besoin du conseil
  const isbn = nettoyerIsbn(texte);
  // Un EAN-13 qui n'est pas un ISBN (ex. code-barres de prix) est ignoré : on continue de viser
  if (!/^97[89]/.test(isbn) || !isbnValide(isbn)) {
    statutScanner('Code ' + texte + " lu, mais ce n'est pas un ISBN : vise le code-barres du livre.");
    return;
  }
  if (modeVerification) { verifierEnMagasin(isbn); return; }
  if (modeRafale) { ajouterALaRafale(isbn); return; }
  if (navigator.vibrate) navigator.vibrate(80);
  const sIndex = serieAVerifier;
  fermerScanner();
  if (sIndex !== null) await verifierTomeScanne(isbn, sIndex);
  else await afficherLivreIsbn(isbn);
}

function scannerDepuisPhoto() {
  document.getElementById('scanner-photo-input').click();
}

async function decoderPhotoCodeBarres(event) {
  const fichier = event.target.files[0];
  event.target.value = '';
  if (!fichier) return;
  statutScanner('Lecture de la photo…');
  const url = URL.createObjectURL(fichier);
  try {
    const ZXing = await chargerZxing();
    arreterCamera();
    const resultat = await creerLecteur(ZXing).decodeFromImageUrl(url);
    scanTermine = false;
    await codeBarresLu(resultat.getText());
  } catch (e) {
    statutScanner("Aucun code-barres lisible sur la photo : rapproche-toi, évite les reflets, ou saisis l'ISBN.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function scannerSaisieManuelle() {
  const sIndex = serieAVerifier;
  fermerScanner();
  rechercherIsbn(sIndex);
}

function scannerJaquetteIA() {
  fermerScanner();
  declencherScanIA();
}

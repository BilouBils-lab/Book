// Onglets et écrans principaux : Pile à lire, Collection, À venir

function changerOnglet(onglet) {
  ongletActif = onglet;
  document.getElementById('tab-pal-btn').classList.toggle('active', onglet === 'pal');
  document.getElementById('tab-col-btn').classList.toggle('active', onglet === 'collection');
  document.getElementById('tab-avenir-btn').classList.toggle('active', onglet === 'avenir');
  document.getElementById('view-avenir').style.display = onglet === 'avenir' ? 'block' : 'none';
  
  document.getElementById('view-pal').style.display = onglet === 'pal' ? 'block' : 'none';
  document.getElementById('view-collection').style.display = onglet === 'collection' ? 'block' : 'none';
  document.getElementById('collection-toolbar').style.display = onglet === 'collection' ? 'flex' : 'none';
  
  rendreVues();
}

function rendreVues() {
  let totalPossedes = 0;
  let elementsPAL = [];

  bibliotheque.forEach((serie, sIndex) => {
    serie.tomes.forEach((tome, tIndex) => {
      if (tome.possede) {
        totalPossedes++;
        if (!tome.lu) {
          elementsPAL.push({ serieIndex: sIndex, tomeIndex: tIndex, titre: serie.titre, numero: tome.numero });
        }
      }
    });
  });

  document.getElementById('total-count').innerText = `${totalPossedes} tome${totalPossedes > 1 ? 's' : ''}`;
  document.getElementById('pal-count').innerText = elementsPAL.length;

  rendrePileALire();
  rendreAVenir();

  const containerCol = document.getElementById('view-collection');
  containerCol.innerHTML = '';

  let listeAffichee = bibliotheque.map((serie, i) => ({ serie, indexReel: i }));
  if (bibliotheque.length) containerCol.appendChild(construireFiltres());
  const filtre = FILTRES_COLLECTION.find(f => f[0] === filtreActif) || FILTRES_COLLECTION[0];
  listeAffichee = listeAffichee.filter(({ serie }) => filtre[2](serie) && (!editeurActif || editeurDe(serie) === editeurActif));

  if (rechercheTexte.trim()) {
    const recherche = normaliserTitre(rechercheTexte);
    listeAffichee = listeAffichee.filter(item => normaliserTitre(item.serie.titre).includes(recherche) || normaliserTitre(item.serie.saga || '').includes(recherche));
  }

  if (triActif === 'alpha') {
    listeAffichee.sort((a, b) => a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' }));
  } else if (triActif === 'progression') {
    const pourcentageDe = (serie) => {
      const { total, lus } = statsSerie(serie);
      return total > 0 ? lus / total : 0;
    };
    listeAffichee.sort((a, b) => pourcentageDe(b.serie) - pourcentageDe(a.serie));
  } else if (triActif === 'completer') {
    // D'abord les séries où il manque le moins de tomes, puis les complètes, puis les inconnues
    const rang = (serie) => {
      if (serie.misDeCote) return 300000;
      const { manquants } = statsSerie(serie);
      if (manquants.length) return manquants.length;
      return serie.tomesParus ? 100000 : 200000;
    };
    listeAffichee.sort((a, b) => rang(a.serie) - rang(b.serie) || a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' }));
  }
  // 'ajout' : on garde l'ordre naturel du tableau (ordre d'ajout), rien à trier

  // Sagas : une seule carte, à la place de la première de ses parties dans la liste
  const sagasVues = new Set();
  listeAffichee = listeAffichee.filter(({ serie }) => {
    if (!estDansUneSaga(serie)) return true;
    if (sagasVues.has(serie.saga)) return false;
    sagasVues.add(serie.saga);
    return true;
  });

  if (bibliotheque.length === 0) {
    containerCol.innerHTML = `<div class="empty-state">Ta collection est vide.<br>Touche ＋ en bas pour scanner ton premier livre.<br><br>Tu avais déjà une collection (nouveau raccourci, autre appareil) ?<br>⚙️ → 🔑 Code de sauvegarde cloud pour la récupérer.</div>`;
  } else if (listeAffichee.length === 0) {
    const vide = document.createElement('div');
    vide.className = 'empty-state';
    const filtreEnCours = filtreActif !== 'toutes' || editeurActif;
    vide.textContent = rechercheTexte.trim() ? `Aucune série ne correspond à « ${rechercheTexte.trim()} »` + (filtreEnCours ? ' dans ce filtre.' : '.') : 'Aucune série dans ce filtre.';
    if (filtreEnCours) {
      const tout = document.createElement('button');
      tout.className = 'btn btn-secondary';
      tout.style.margin = '12px auto 0';
      tout.textContent = 'Tout afficher';
      tout.onclick = () => { filtreActif = 'toutes'; editeurActif = ''; rendreVues(); };
      vide.appendChild(tout);
    }
    // Série absente de la collection : on propose de l'ajouter, titre déjà rempli
    const cherche = rechercheTexte.trim();
    if (cherche) {
      const ajouter = document.createElement('button');
      ajouter.className = 'btn';
      ajouter.id = 'ajouter-recherche';
      ajouter.style.margin = '12px auto 0';
      ajouter.textContent = `＋ Ajouter « ${cherche} » à ma collection`;
      ajouter.onclick = () => ajouterManuel(cherche);
      vide.appendChild(ajouter);
    }
    containerCol.appendChild(vide);
  } else {
    listeAffichee.forEach(({ serie, indexReel }) => {
      if (estDansUneSaga(serie)) { containerCol.appendChild(carteSaga(serie.saga)); return; }
      const { total, possedes, lus, manquants } = statsSerie(serie);
      const pctPossedes = total ? Math.round(possedes / total * 100) : 0;
      const pctLus = total ? Math.round(lus / total * 100) : 0;
      let etat;
      if (serie.misDeCote) etat = '⏸ mise de côté';
      else if (manquants.length) etat = `<span class="a-acheter">${manquants.length} à acheter</span>`;
      else if (serie.tomesParus) {
        const prochaine = prochaineSortie(serie);
        etat = `<span class="complete">${serie.statut === 'Terminée' ? 'Complète' : 'À jour'} ✓</span>` +
          (prochaine ? ` · 📅 ${prochaine.retard ? 'bientôt' : moisTexte(prochaine.k, true)}` : '');
      }
      else etat = '';
      const compte = serie.tomesParus ? `${possedes} / ${total}` : `${possedes} possédé${possedes > 1 ? 's' : ''}`;
      const meta = [compte, etat, `${lus} lu${lus > 1 ? 's' : ''}`].filter(Boolean).join(' · ');

      const card = document.createElement('div');
      card.className = 'series-card';
      card.onclick = () => ouvrirModalSerie(indexReel);
      card.innerHTML = `
        <img class="cover-thumb" src="${serie.couverture || JAQUETTE_DEFAUT}" alt="Jaquette" onerror="this.onerror=null; this.src=JAQUETTE_DEFAUT">
        <div class="series-details">
          <div class="series-title"></div>
          <div class="series-meta">${meta}</div>
          <div class="progress-bar-bg barre-double">
            <div class="progress-bar-fill possedes" style="width: ${pctPossedes}%;"></div>
            <div class="progress-bar-fill" style="width: ${pctLus}%;"></div>
          </div>
        </div>
        <div class="chevron">›</div>
      `;
      card.querySelector('.series-title').textContent = serie.titre;
      containerCol.appendChild(card);
    });
  }

  rendreInventaire();

  if (serieIndexActive !== null && bibliotheque[serieIndexActive]) {
    remplirModalSerie(serieIndexActive);
  }
}

// --- À venir : prochains tomes estimés, regroupés par mois ---
let vueAVenir = 'sorties';
function rendreAVenir() {
  const container = document.getElementById('view-avenir');
  container.innerHTML = '';
  const maintenant = new Date().getFullYear() * 12 + new Date().getMonth();
  const parMois = new Map();
  const imminents = [];
  let sansEstimation = 0;
  bibliotheque.forEach((serie, sIndex) => {
    const prochaine = prochaineSortie(serie);
    if (!prochaine) { sansEstimation++; return; }
    const item = { serie, sIndex, prochaine };
    if (prochaine.retard) { imminents.push(item); return; }
    if (!parMois.has(prochaine.k)) parMois.set(prochaine.k, []);
    parMois.get(prochaine.k).push(item);
  });

  // Sélecteur : prochaines sorties (par défaut) ou tomes déjà sortis à acheter
  const achats = bibliotheque.map((serie, sIndex) => ({ serie, sIndex, manquants: statsSerie(serie).manquants }))
    .filter(a => a.manquants.length && !a.serie.misDeCote && a.serie.tomesParus)
    .sort((a, b) => a.manquants.length - b.manquants.length || a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' }));
  const nbTomesAAcheter = achats.reduce((total, a) => total + a.manquants.length, 0);
  const selecteur = document.createElement('div');
  selecteur.className = 'selecteur-vue';
  for (const [cle, libelle] of [['sorties', '📅 Sorties'], ['achats', `🛒 À acheter${nbTomesAAcheter ? ' (' + nbTomesAAcheter + ')' : ''}`], ['pourtoi', '✨ Pour toi']]) {
    const bouton = document.createElement('button');
    bouton.textContent = libelle;
    bouton.className = vueAVenir === cle ? 'actif' : '';
    bouton.onclick = () => { vueAVenir = cle; rendreAVenir(); };
    selecteur.appendChild(bouton);
  }
  container.appendChild(selecteur);

  // Suggestions d'après la collection, à travers tous les éditeurs français
  if (vueAVenir === 'pourtoi') {
    const intro = document.createElement('div');
    intro.className = 'avenir-intro';
    intro.textContent = 'Des séries publiées en France, choisies d’après ta collection.';
    const zone = document.createElement('div');
    zone.id = 'rubrique-pour-toi';
    container.append(intro, zone);
    afficherRubriquePourToi(zone);
    return;
  }

  if (vueAVenir === 'achats') {
    if (!achats.length) {
      container.insertAdjacentHTML('beforeend', `<div class="empty-state">Rien à acheter : tu as tous les tomes parus de tes séries. 🎉</div>`);
      return;
    }
    const aide = document.createElement('div');
    aide.className = 'avenir-intro';
    aide.textContent = 'Tomes sortis qui te manquent. Touche un numéro acheté pour l’ajouter.';
    container.appendChild(aide);
    for (const achat of achats) container.appendChild(carteAchat(achat));
    return;
  }

  const intro = document.createElement('div');
  intro.className = 'avenir-intro';
  intro.textContent = 'Sorties estimées d’après le rythme de chaque série, à quelques semaines près.';
  container.appendChild(intro);

  const recentes = sortiesRecentes();
  if (recentes.length) {
    const entete = document.createElement('div');
    entete.className = 'pal-section';
    entete.innerHTML = '🆕 Sorties récentes <small>30 derniers jours</small>';
    container.appendChild(entete);
    for (const item of recentes) container.appendChild(ligneSortieRecente(item));
  }

  if (!imminents.length && !parMois.size) {
    const vide = document.createElement('div');
    vide.className = 'empty-state';
    vide.innerHTML = bibliotheque.some(s => s.parution)
      ? 'Aucune sortie estimée pour tes séries en cours.'
      : 'Pas encore de données de parution.<br>Lance ⚙️ → 🔄 Mettre à jour mes séries.';
    container.appendChild(vide);
    return;
  }

  const parTitre = (a, b) => a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' });
  const groupe = (titre, items) => {
    const entete = document.createElement('div');
    entete.className = 'pal-section';
    entete.innerHTML = titre;
    container.appendChild(entete);
    for (const item of items.sort(parTitre)) container.appendChild(carteAVenir(item));
  };

  if (imminents.length) groupe('⏳ Bientôt <small>attendus d’un jour à l’autre</small>', imminents);
  for (const k of [...parMois.keys()].sort((a, b) => a - b)) {
    const nom = moisTexte(k);
    const titre = nom.charAt(0).toUpperCase() + nom.slice(1);
    groupe(k === maintenant ? `📅 ${titre} <small>ce mois-ci</small>` : k === maintenant + 1 ? `📅 ${titre} <small>le mois prochain</small>` : `📅 ${titre}`, parMois.get(k));
  }

  if (sansEstimation) {
    const pied = document.createElement('div');
    pied.className = 'avenir-intro';
    pied.style.marginTop = '16px';
    pied.textContent = `${sansEstimation} série(s) sans estimation : terminées, en pause ou pas assez de tomes parus pour connaître le rythme.`;
    container.appendChild(pied);
  }
}

const TOMES_AFFICHES_ACHAT = 3;

function carteAchat({ serie, sIndex, manquants }) {
  const carte = document.createElement('div');
  carte.className = 'achat-item';
  const titre = document.createElement('div');
  titre.className = 'pal-title';
  titre.textContent = serie.titre;
  titre.onclick = () => ouvrirModalSerie(sIndex);
  const tomes = document.createElement('div');
  tomes.className = 'achat-tomes';
  for (const n of manquants.slice(0, TOMES_AFFICHES_ACHAT)) {
    const pastille = document.createElement('button');
    pastille.className = 'achat-tome';
    pastille.textContent = n;
    pastille.setAttribute('aria-label', `Tome ${n} acheté`);
    pastille.onclick = () => marquerPossede(sIndex, n);
    tomes.appendChild(pastille);
  }
  if (manquants.length > TOMES_AFFICHES_ACHAT) {
    const reste = document.createElement('span');
    reste.className = 'achat-reste';
    reste.textContent = `+${manquants.length - TOMES_AFFICHES_ACHAT}`;
    tomes.appendChild(reste);
  }
  carte.append(titre, tomes);
  return carte;
}

function carteAVenir(item) {
  const { serie, prochaine } = item;
  const { manquants } = statsSerie(serie);
  const carte = document.createElement('div');
  carte.className = 'avenir-item';
  carte.onclick = () => ouvrirModalSerie(item.sIndex);
  carte.innerHTML = `
    <img class="avenir-jaquette" src="${serie.couverture || JAQUETTE_DEFAUT}" alt="" onerror="this.onerror=null; this.src=JAQUETTE_DEFAUT">
    <div class="avenir-infos">
      <div class="pal-title"></div>
      <div class="pal-tome">Tome ${prochaine.vol} <span>· environ tous les ${serie.parution.rythme > 1 ? serie.parution.rythme + ' mois' : 'mois'}</span></div>
      ${manquants.length ? `<div class="avenir-retard">+ ${manquants.length} déjà sorti${manquants.length > 1 ? 's' : ''} à acheter</div>` : ''}
    </div>
  `;
  carte.querySelector('.pal-title').textContent = serie.titre;
  return carte;
}

// --- Pile à lire : une carte par série, rangée par intention de lecture ---
const SEUIL_ENCORE_UN_EFFORT = 3;

// Groupes de la pile : en cours, presque finies (« encore un effort »), pas encore commencées
const GROUPES_PILE = [
  { cle: 'enCours', onglet: 'En cours', intro: '▶ La dernière série lue en haut.',
    vide: 'Aucune série en cours : choisis-en une dans « À débuter » !', reste: (n) => `encore ${n} à lire` },
  { cle: 'effort', onglet: 'Effort', intro: '💪 Encore un effort ! La ligne d\u2019arrivée est en vue.',
    vide: 'Aucune série presque finie pour l\u2019instant.', reste: (n) => n === 1 ? 'le dernier, courage !' : `plus que ${n} !` },
  { cle: 'aCommencer', onglet: 'À débuter', intro: '📚 Pour quand tu auras fini le reste…',
    vide: 'Rien à commencer : toutes tes séries sont entamées.', reste: (n) => `${n} tome${n > 1 ? 's' : ''} à lire` },
  { cle: 'attente', onglet: 'En attente', intro: '⏳ Il te manque le tome suivant pour continuer.',
    vide: 'Aucune série en attente d\u2019un tome manquant.', reste: (n, item) => '⏳ ' + texteManque(item.manque) }
];

// Tomes qui manquent entre ta lecture et le prochain tome possédé (ex. lu jusqu'au 8, possédé le 12 → [9, 10, 11])
function tomesManquantsAvantLecture(serie) {
  const prochain = serie.tomes.filter(t => t.possede && !t.lu).reduce((min, t) => Math.min(min, t.numero), Infinity);
  if (prochain === Infinity) return [];
  const dernierLu = serie.tomes.filter(t => t.lu && t.numero < prochain).reduce((max, t) => Math.max(max, t.numero), 0);
  const manque = [];
  for (let n = dernierLu + 1; n < prochain; n++) {
    if (!serie.tomes.some(t => t.numero === n && (t.possede || t.lu))) manque.push(n);
  }
  return manque;
}

// [9] → « il te manque le tome 9 » ; [9, 10, 11] → « il te manque le tome 9 (et 10, 11) » ; [11…23] → « (et 12 à 23) »
function texteManque(manque) {
  const reste = manque.slice(1);
  const suite = reste.every((n, i) => !i || n === reste[i - 1] + 1);
  const detail = !reste.length ? '' : reste.length <= 2 ? ` (et ${reste.join(', ')})`
    : suite ? ` (et ${reste[0]} à ${reste[reste.length - 1]})` : ` (et ${reste.slice(0, 3).join(', ')}…)`;
  return `il te manque le tome ${manque[0]}${detail}`;
}
let vuePile = null; // null : premier groupe non vide

function groupePile(serie) {
  const aLire = serie.tomes.filter(t => t.possede && !t.lu).length;
  if (!aLire) return null;
  // Le tome suivant n'est pas encore là (achats d'occasion) : rien à lire dans l'ordre pour l'instant
  if (tomesManquantsAvantLecture(serie).length) return 'attente';
  if (!serie.tomes.some(t => t.lu)) return 'aCommencer';
  return aLire <= SEUIL_ENCORE_UN_EFFORT ? 'effort' : 'enCours';
}

function rendrePileALire() {
  const container = document.getElementById('view-pal');
  container.innerHTML = '';
  const boutonStats = document.createElement('button');
  boutonStats.className = 'bouton-stats';
  boutonStats.textContent = '📊 Ta lecture';
  boutonStats.onclick = () => ouvrirStatistiques();
  container.appendChild(boutonStats);
  const groupes = { enCours: [], effort: [], aCommencer: [], attente: [] };
  bibliotheque.forEach((serie, sIndex) => {
    const groupe = groupePile(serie);
    if (!groupe) return;
    const aLire = serie.tomes.filter(t => t.possede && !t.lu).sort((a, b) => a.numero - b.numero);
    const derniereLecture = Math.max(0, ...serie.tomes.filter(t => t.lu).map(t => t.luLe || 0));
    groupes[groupe].push({ serie, sIndex, aLire, derniereLecture, manque: tomesManquantsAvantLecture(serie) });
  });

  if (!groupes.enCours.length && !groupes.effort.length && !groupes.aCommencer.length && !groupes.attente.length) {
    container.insertAdjacentHTML('beforeend', `<div class="empty-state">Pile à lire vide : tu es à jour ! 🎉<br>Il est peut-être temps de passer en librairie…</div>`);
    return;
  }

  const parTitre = (a, b) => a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' });
  groupes.enCours.sort((a, b) => b.derniereLecture - a.derniereLecture || parTitre(a, b));
  groupes.effort.sort((a, b) => a.aLire.length - b.aLire.length || parTitre(a, b));
  groupes.aCommencer.sort(parTitre);
  groupes.attente.sort(parTitre);

  // Sélecteur, comme dans « À venir » : un seul groupe affiché à la fois
  const actif = GROUPES_PILE.find(g => g.cle === vuePile && (g.cle !== 'attente' || groupes.attente.length)) || GROUPES_PILE.find(g => groupes[g.cle].length);
  const selecteur = document.createElement('div');
  selecteur.className = 'selecteur-vue';
  for (const g of GROUPES_PILE) {
    if (g.cle === 'attente' && !groupes.attente.length) continue; // onglet affiché seulement s'il sert
    const bouton = document.createElement('button');
    bouton.textContent = g.onglet;
    const compte = document.createElement('span');
    compte.className = 'selecteur-compte';
    compte.textContent = groupes[g.cle].length;
    bouton.appendChild(compte);
    bouton.className = g === actif ? 'actif' : '';
    bouton.onclick = () => { vuePile = g.cle; rendrePileALire(); };
    selecteur.appendChild(bouton);
  }
  container.appendChild(selecteur);
  // Onglet actif visible si les onglets défilent (petit écran), sans faire bouger la page
  const ongletVisible = selecteur.querySelector('.actif');
  if (ongletVisible && selecteur.scrollWidth > selecteur.clientWidth) selecteur.scrollLeft = ongletVisible.offsetLeft - selecteur.offsetLeft - 8;

  const items = groupes[actif.cle];
  if (!items.length) {
    container.insertAdjacentHTML('beforeend', `<div class="empty-state">${actif.vide}</div>`);
    return;
  }
  const intro = document.createElement('div');
  intro.className = 'avenir-intro';
  intro.textContent = actif.intro;
  container.appendChild(intro);
  if (!localStorage.getItem('astuce_glisser_vue')) {
    const astuce = document.createElement('div');
    astuce.className = 'avenir-intro astuce-glisser';
    astuce.textContent = '👉 Glisse une carte vers la droite pour la marquer comme lue.';
    container.appendChild(astuce);
  }
  for (const item of items) container.appendChild(cartePileALire(item, actif.reste(item.aLire.length, item)));
}

function cartePileALire(item, texteReste) {
  const prochain = item.aLire[0];
  const tIndex = item.serie.tomes.indexOf(prochain);
  const carte = document.createElement('div');
  carte.className = 'pal-item';
  carte.onclick = () => ouvrirModalSerie(item.sIndex);
  carte.innerHTML = `
    <div class="pal-info">
      <div class="pal-title"></div>
      <div class="pal-tome">Tome ${prochain.numero} <span>· ${texteReste}</span></div>
    </div>
    <button class="btn-read-action">Lu ✓</button>
  `;
  carte.querySelector('.pal-title').textContent = item.serie.titre;
  carte.querySelector('button').onclick = (e) => {
    e.stopPropagation(); // ne pas ouvrir la fiche
    marquerCommeLu(item.sIndex, tIndex);
  };
  // Glisser la carte vers la droite = « Lu ✓ » (le fond vert apparaît derrière)
  const conteneur = document.createElement('div');
  conteneur.className = 'pal-glisse';
  const fond = document.createElement('div');
  fond.className = 'pal-fond';
  fond.textContent = `✓ Tome ${prochain.numero} lu`;
  conteneur.append(fond, carte);
  activerGlissement(carte, fond, () => {
    localStorage.setItem('astuce_glisser_vue', '1');
    marquerCommeLu(item.sIndex, tIndex);
  });
  return conteneur;
}

// Glissement horizontal d'une carte : au-delà du seuil, l'action est lancée ; sinon la carte revient.
// Le défilement vertical reste au navigateur (touch-action: pan-y dans le CSS).
function activerGlissement(carte, fond, action) {
  let depart = null;
  let dx = 0;
  let glisse = false;
  const seuil = () => carte.offsetWidth * 0.35;
  const remettre = () => {
    depart = null;
    carte.style.transition = '';
    carte.style.transform = '';
    fond.classList.remove('pret');
  };
  carte.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    depart = { x: e.clientX, y: e.clientY, id: e.pointerId };
    dx = 0;
    glisse = false;
    carte.style.transition = 'none';
  });
  carte.addEventListener('pointermove', (e) => {
    if (!depart || e.pointerId !== depart.id) return;
    const ecartX = e.clientX - depart.x;
    const ecartY = e.clientY - depart.y;
    if (!glisse) {
      if (Math.abs(ecartY) > 10 && Math.abs(ecartY) > Math.abs(ecartX)) { remettre(); return; } // défilement vertical
      if (ecartX < 10 || Math.abs(ecartX) < Math.abs(ecartY)) return;
      glisse = true;
      carte.setPointerCapture(e.pointerId);
    }
    dx = Math.max(0, ecartX);
    carte.style.transform = `translateX(${dx}px)`;
    fond.classList.toggle('pret', dx > seuil());
  });
  carte.addEventListener('pointerup', () => {
    if (!depart) return;
    depart = null;
    carte.style.transition = '';
    if (glisse && dx > seuil()) {
      carte.style.transform = 'translateX(110%)';
      if (navigator.vibrate) navigator.vibrate(30);
      setTimeout(action, 180);
    } else {
      carte.style.transform = '';
      fond.classList.remove('pret');
    }
  });
  carte.addEventListener('pointercancel', remettre);
  // Après un glissement, le relâchement ne doit pas ouvrir la fiche
  carte.addEventListener('click', (e) => {
    if (glisse) { e.stopPropagation(); e.preventDefault(); glisse = false; }
  }, true);
}

// --- Filtres de la collection ---
const FILTRES_COLLECTION = [
  ['toutes', 'Toutes', () => true],
  ['en-cours', 'En cours', s => !s.misDeCote && (s.statut || 'En cours') === 'En cours'],
  ['a-completer', 'À compléter', s => !s.misDeCote && !!s.tomesParus && statsSerie(s).manquants.length > 0],
  ['terminees', 'Terminées', s => s.statut === 'Terminée'],
  ['de-cote', 'Mises de côté', s => !!s.misDeCote]
];
let filtreActif = 'toutes';
let editeurActif = '';

function editeurDe(serie) {
  return (editeurFrancais(serie.editeur) || serie.editeur || '').trim();
}

// Rangée de filtres (avec le nombre de séries de chacun) ; les filtres vides sont masqués
function construireFiltres() {
  const rangee = document.createElement('div');
  rangee.className = 'filtres-collection';
  for (const [cle, libelle, teste] of FILTRES_COLLECTION) {
    const nombre = bibliotheque.filter(teste).length;
    if (!nombre && cle !== 'toutes' && cle !== filtreActif) continue;
    const bouton = document.createElement('button');
    bouton.className = 'filtre' + (cle === filtreActif ? ' actif' : '');
    bouton.dataset.filtre = cle;
    bouton.textContent = libelle;
    const compte = document.createElement('small');
    compte.textContent = nombre;
    bouton.appendChild(compte);
    bouton.onclick = () => { filtreActif = cle; rendreVues(); };
    rangee.appendChild(bouton);
  }
  // Éditeurs : seulement s'il y en a au moins deux
  const editeurs = [...new Set(bibliotheque.map(editeurDe).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
  if (editeurs.length > 1 || editeurActif) {
    const choix = document.createElement('select');
    choix.className = 'filtre' + (editeurActif ? ' actif' : '');
    choix.setAttribute('aria-label', 'Filtrer par éditeur');
    choix.add(new Option('Tous les éditeurs', ''));
    for (const e of editeurs) choix.add(new Option(e, e));
    choix.value = editeurActif;
    choix.onchange = () => { editeurActif = choix.value; rendreVues(); };
    rangee.appendChild(choix);
  }
  return rangee;
}

function onRechercheInput(valeur) {
  rechercheTexte = valeur;
  rendreVues();
}

function onTriChange(valeur) {
  triActif = valeur;
  rendreVues();
}

function marquerCommeLu(sIndex, tIndex) {
  const serie = bibliotheque[sIndex];
  const avant = groupePile(serie);
  const tome = serie.tomes[tIndex];
  tome.lu = true;
  tome.luLe = Date.now();
  sauvegarder();
  // Toujours un « Annuler » en cas d'appui par erreur ; si la série change de sous-onglet, on le signale
  const apres = groupePile(serie);
  const annuler = () => { tome.lu = false; delete tome.luLe; sauvegarder(); };
  if (!apres) afficherToast(`🎉 ${serie.titre} : plus rien à lire, bravo !`, annuler);
  else if (apres === 'attente') afficherToast(`⏳ ${serie.titre} : ${texteManque(tomesManquantsAvantLecture(serie))} pour continuer`, annuler);
  else if (apres !== avant) afficherToast(`${serie.titre} passe dans « ${GROUPES_PILE.find(g => g.cle === apres).onglet} »`, annuler);
  else afficherToast(`✓ ${serie.titre} — tome ${tome.numero} lu`, annuler);
}

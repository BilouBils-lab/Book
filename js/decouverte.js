// Découverte d'une série qui n'est pas dans la collection (un livre scanné en librairie) :
// tomes parus en France, statut, prochaine sortie, résumé, auteurs, genres, et si elle ressemble
// à une série lue. Rien n'est enregistré tant qu'on n'appuie pas sur « Ajouter ».
// Sources : Manga Insight (gardé sur le téléphone : marche sans réseau), AniList (auteurs, genres,
// statut au Japon), l'IA Gemini (résumé en français).

let numeroDecouverte = 0;
const DEMOGRAPHIES_GENRES = ['shounen', 'shonen', 'seinen', 'shoujo', 'shojo', 'josei', 'kids'];

// « Shounen, Action / Comédie » → [{ cle: 'action', texte: 'Action' }, …] (sans les publics visés)
function genresDe(texte) {
  return (texte || '').split(/[,/·]/).map(g => g.trim()).filter(Boolean)
    .map(g => ({ cle: normaliserRecherche(g), texte: g }))
    .filter(g => g.cle && !DEMOGRAPHIES_GENRES.includes(g.cle));
}

// Série lue qui partage le plus de genres avec celle-ci (au moins deux, « Action » seul ne dit rien),
// la plus récemment lue en cas d'égalité
function serieRessemblante(genre) {
  const cherches = genresDe(genre);
  if (!cherches.length) return null;
  let meilleure = null;
  for (const serie of bibliotheque) {
    if (!serie.tomes.some(t => t.lu)) continue;
    const siens = genresDe(serie.genre).map(g => g.cle);
    const communs = cherches.filter(g => siens.includes(g.cle));
    if (communs.length < Math.min(2, cherches.length)) continue;
    const recente = Math.max(0, ...serie.tomes.map(t => t.luLe || 0));
    if (!meilleure || communs.length > meilleure.communs.length || (communs.length === meilleure.communs.length && recente > meilleure.recente)) {
      meilleure = { serie, communs, recente };
    }
  }
  return meilleure;
}

function texteListe(mots) {
  return mots.length > 1 ? mots.slice(0, -1).join(', ') + ' et ' + mots[mots.length - 1] : mots[0];
}

// Statut en France : AniList parle du Japon ; une série finie au Japon continue en France tant que tout n'est pas sorti
function statutEnFrance(japon, mi) {
  if (!japon || !japon.statut) return mi ? 'En cours' : null;
  if (japon.statut === 'Terminée' && mi && japon.volumes && mi.tomesParus < japon.volumes) return 'En cours';
  return japon.statut;
}

function classeStatut(statut) {
  return { 'En cours': 'en-cours', 'Terminée': 'terminee', 'En pause': 'en-pause', 'Abandonnée': 'abandonnee' }[statut] || '';
}

// r : livre scanné { titre, tome, editeur, couverture, livreMI, saga } ; ajouter : appelée par « ➕ Ajouter »
async function ouvrirDecouverte(r, ajouter) {
  const numero = ++numeroDecouverte;
  const modal = document.getElementById('decouverte-modal');
  const zone = document.getElementById('decouverte-contenu');
  if (!indexMI) await chargerMangaInsight().catch(() => false);
  const pseudo = { titre: r.titre, editeur: r.editeur || '', tomes: [], ...(r.livreMI ? { miNom: r.livreMI.nom, miEditeur: r.livreMI.editeur } : {}) };
  const mi = infosMangaInsight(pseudo);
  const etat = { japon: null, ia: null, enCours: true };

  const rendre = () => {
    if (numero !== numeroDecouverte) return;
    const { japon, ia } = etat;
    const statut = statutEnFrance(japon, mi);
    const editeur = mi ? editeurFrancais(mi.editeur) || mi.editeur : editeurFrancais(r.editeur) || r.editeur;
    const couverture = r.couverture || (japon && japon.couverture) || JAQUETTE_DEFAUT;
    zone.innerHTML = `
      <div class="fiche-entete">
        <img class="fiche-jaquette" alt="Jaquette" onerror="this.onerror=null; this.src=JAQUETTE_DEFAUT">
        <div class="fiche-infos">
          <h2 class="fiche-titre" id="titre-decouverte"></h2>
          <div class="fiche-pastilles"></div>
        </div>
        <div class="fiche-boutons-haut"><button class="icone-btn" onclick="fermerDecouverte()" aria-label="Fermer">✕</button></div>
        <div class="fiche-tuiles">
          <div class="fiche-tuile principale"><b>${mi ? mi.tomesParus : '?'}</b><span>${mi && mi.tomesParus > 1 ? 'tomes' : 'tome'} en France</span></div>
          <div class="fiche-tuile"><b>0</b><span>chez toi</span></div>
        </div>
      </div>
      <div class="fiche-resume decouverte-parution"></div>
      <div class="decouverte-histoire"></div>
      <div class="decouverte-pour-toi" hidden></div>
      <dl class="infos-liste decouverte-infos"></dl>
      <div class="decouverte-boutons">
        <button class="btn" id="decouverte-ajouter"></button>
        <button class="btn btn-secondary" onclick="fermerDecouverte()">Fermer</button>
      </div>
      <div class="infos-sources">Sources : Manga Insight (tomes, sorties), AniList (auteurs, genres), IA (résumé)</div>`;
    zone.querySelector('.fiche-jaquette').src = couverture;
    zone.querySelector('.fiche-titre').textContent = r.titre;
    const pastilles = zone.querySelector('.fiche-pastilles');
    const pastille = (texte, classe) => {
      const p = document.createElement('span');
      p.className = 'pastille' + (classe ? ' ' + classe : '');
      p.textContent = texte;
      pastilles.appendChild(p);
    };
    if (statut) pastille(statut, 'statut ' + classeStatut(statut));
    if (editeur) pastille(editeur);

    // Parution : prochain tome attendu, sinon dernier tome paru
    const parution = zone.querySelector('.decouverte-parution');
    if (mi) {
      const prochaine = statut !== 'Terminée' && prochaineSortie({ ...pseudo, statut, parution: { dernier: mi.dernier, rythme: mi.rythme } });
      const rythme = mi.rythme ? ` · environ ${mi.rythme > 1 ? 'tous les ' + mi.rythme + ' mois' : 'tous les mois'}` : '';
      parution.textContent = prochaine
        ? `Prochain : tome ${prochaine.vol}, attendu vers ${moisTexte(prochaine.k)}${rythme}.`
        : `Dernier tome paru en France : tome ${mi.dernier.vol} (${moisTexte(mi.dernier.k)}).`;
    } else {
      parution.textContent = 'Série inconnue de Manga Insight : nombre de tomes en France introuvable.';
    }

    const histoire = zone.querySelector('.decouverte-histoire');
    if (ia && ia.resume) histoire.textContent = ia.resume;
    else if (etat.enCours) histoire.textContent = navigator.onLine ? '⏳ Recherche du résumé et des auteurs…' : '';
    if (!navigator.onLine && !japon && !ia) histoire.textContent = 'Résumé, auteurs et genres : il faut Internet.';
    histoire.classList.toggle('attente', !(ia && ia.resume));

    const genre = (japon && japon.genre) || (ia && ia.genre);
    const ressemble = serieRessemblante(genre);
    const pourToi = zone.querySelector('.decouverte-pour-toi');
    if (ressemble) {
      pourToi.hidden = false;
      pourToi.innerHTML = '✨ <b>Pour toi ?</b> ';
      pourToi.append(`${texteListe(ressemble.communs.map(g => g.texte))}, comme « ${ressemble.serie.titre} » que tu lis.`);
    }

    const infos = zone.querySelector('.decouverte-infos');
    const ligne = (libelle, valeur) => {
      if (!valeur) return;
      const dt = document.createElement('dt');
      dt.textContent = libelle;
      const dd = document.createElement('dd');
      dd.textContent = valeur;
      infos.append(dt, dd);
    };
    if (r.saga) ligne('Saga', `Nouvelle partie de ta saga « ${r.saga} »`);
    ligne('Auteurs', (japon && japon.auteur) || (ia && ia.auteur));
    ligne('Genres', genre);
    if (japon && japon.statut) ligne('Au Japon', japon.statut + (japon.volumes ? `, ${japon.volumes} tomes` : ''));

    const bouton = zone.querySelector('#decouverte-ajouter');
    bouton.textContent = `➕ Ajouter avec le tome ${r.tome}`;
    bouton.onclick = () => {
      fermerDecouverte();
      ajouter({ auteur: (japon && japon.auteur) || (ia && ia.auteur), genre, couverture: japon && japon.couverture });
    };
  };

  rendre();
  modal.classList.add('active');
  if (!navigator.onLine) { etat.enCours = false; rendre(); return; }
  const titreR = titreRecherche(r.titre);
  await Promise.all([
    chercherInfosSerie(titreR).then(j => { etat.japon = j.trouve ? j : null; rendre(); }).catch(() => {}),
    demanderIA(titreR).then(ia => { etat.ia = ia && !ia.erreur ? ia : null; }).catch(() => {})
  ]);
  etat.enCours = false;
  rendre();
}

function fermerDecouverte() {
  numeroDecouverte++; // une recherche encore en cours n'affichera plus rien
  document.getElementById('decouverte-modal').classList.remove('active');
}

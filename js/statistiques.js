// Statistiques de lecture (« Ta lecture ») : rythme, temps pour rattraper la pile,
// tomes lus par semaine, bilan lus / achetés et séries du moment.
// Les dates de lecture viennent de tome.luLe (noté quand un tome est marqué lu).
// MOIS_COURTS vient de mise-a-jour.js.

const JOUR_MS = 24 * 3600 * 1000;
const SEMAINES_GRAPHIQUE = 10;
const FENETRE_RYTHME_JOURS = 84; // le rythme se calcule sur les 12 dernières semaines
const FENETRE_SERIES_JOURS = 60;

// Lundi 0 h de la semaine d'une date (timestamp)
function debutSemaine(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function cleSemaine(t) {
  const d = new Date(debutSemaine(t));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function comptesBibliotheque(series) {
  let possedes = 0, lus = 0;
  for (const s of series) for (const t of s.tomes) if (t.possede) { possedes++; if (t.lu) lus++; }
  return { possedes, lus };
}

// Toutes les lectures datées : [{ serie, t }]
function lecturesDatees(series) {
  const liste = [];
  for (const serie of series) for (const t of serie.tomes) if (t.lu && t.luLe) liste.push({ serie, t: t.luLe });
  return liste;
}

// Tomes lus par mois, sur les 12 dernières semaines (ou depuis la première lecture datée)
function rythmeMensuel(lectures, maintenant) {
  if (!lectures.length) return 0;
  const debut = Math.max(Math.min(...lectures.map(l => l.t)), maintenant - FENETRE_RYTHME_JOURS * JOUR_MS);
  const recentes = lectures.filter(l => l.t >= debut).length;
  const jours = Math.max(14, (maintenant - debut) / JOUR_MS); // au moins 2 semaines : pas d'emballement au début
  return recentes * 30 / jours;
}

// Une barre par semaine, de la plus ancienne à la semaine en cours
function lecturesParSemaine(lectures, maintenant) {
  const courante = debutSemaine(maintenant);
  const premiere = lectures.length ? debutSemaine(Math.min(...lectures.map(l => l.t))) : courante;
  const semaines = [];
  for (let i = SEMAINES_GRAPHIQUE - 1; i >= 0; i--) {
    const d = new Date(courante);
    d.setDate(d.getDate() - 7 * i);
    const debut = d.getTime();
    if (debut < premiere) continue;
    const fin = new Date(debut);
    fin.setDate(fin.getDate() + 7);
    semaines.push({ debut, nombre: lectures.filter(l => l.t >= debut && l.t < fin.getTime()).length });
  }
  return semaines;
}

// Séries les plus lues récemment
function seriesDuMoment(lectures, maintenant) {
  const parSerie = new Map();
  for (const l of lectures) if (l.t >= maintenant - FENETRE_SERIES_JOURS * JOUR_MS) parSerie.set(l.serie, (parSerie.get(l.serie) || 0) + 1);
  return [...parSerie].map(([serie, nombre]) => ({ serie, nombre }))
    .sort((a, b) => b.nombre - a.nombre || a.serie.titre.localeCompare(b.serie.titre, 'fr', { sensitivity: 'base' }))
    .slice(0, 3);
}

function texteJourMois(t, avecMois) {
  const d = new Date(t);
  return avecMois ? `${d.getDate()} ${MOIS_COURTS[d.getMonth()]}` : String(d.getDate());
}

// Historique de la pile : le premier état connu de chaque semaine (possédés, lus),
// pour comparer achats et lectures. Gardé sur l'appareil, 26 semaines au plus.
async function lireHistoriquePile() {
  if (typeof db === 'undefined' || !db) return {};
  try { return (await dbGet('historique-pile')) || {}; } catch { return {}; }
}

async function noterHistoriquePile() {
  if (typeof db === 'undefined' || !db || !bibliotheque.length) return;
  const historique = await lireHistoriquePile();
  const cle = cleSemaine(Date.now());
  if (historique[cle]) return;
  historique[cle] = comptesBibliotheque(bibliotheque);
  const cles = Object.keys(historique).sort();
  for (const ancienne of cles.slice(0, Math.max(0, cles.length - 26))) delete historique[ancienne];
  try { await dbSet('historique-pile', historique); } catch { /* pas grave : on réessaiera */ }
}

// Bilan depuis la plus ancienne semaine connue (au plus 8 semaines), si elle est passée
function bilanAchatsLectures(historique, actuel, maintenant) {
  const limite = cleSemaine(maintenant - 8 * 7 * JOUR_MS);
  const courante = cleSemaine(maintenant);
  const cle = Object.keys(historique).sort().find(c => c >= limite && c < courante);
  if (!cle) return null;
  const depart = historique[cle];
  const [a, m, j] = cle.split('-').map(Number);
  return {
    depuis: new Date(a, m - 1, j).getTime(),
    achetes: Math.max(0, actuel.possedes - depart.possedes),
    lus: Math.max(0, actuel.lus - depart.lus)
  };
}

function tuileStat(valeur, libelle, principale) {
  const tuile = document.createElement('div');
  tuile.className = 'fiche-tuile' + (principale ? ' principale' : '');
  const b = document.createElement('b');
  b.textContent = valeur;
  const span = document.createElement('span');
  span.textContent = libelle;
  tuile.append(b, span);
  return tuile;
}

function sectionStat(conteneur, titre, sousTitre) {
  const section = document.createElement('section');
  section.className = 'stats-section';
  const h = document.createElement('h3');
  h.textContent = titre;
  section.appendChild(h);
  if (sousTitre) {
    const p = document.createElement('div');
    p.className = 'stats-sous-titre';
    p.textContent = sousTitre;
    section.appendChild(p);
  }
  conteneur.appendChild(section);
  return section;
}

async function ouvrirStatistiques() {
  await noterHistoriquePile();
  const maintenant = Date.now();
  const contenu = document.getElementById('stats-contenu');
  contenu.innerHTML = '';
  const actuel = comptesBibliotheque(bibliotheque);
  const pile = actuel.possedes - actuel.lus;
  const lectures = lecturesDatees(bibliotheque);
  const rythme = rythmeMensuel(lectures, maintenant);

  // Les trois tuiles
  const tuiles = document.createElement('div');
  tuiles.className = 'fiche-tuiles stats-tuiles';
  tuiles.appendChild(tuileStat(String(pile), 'à lire', true));
  tuiles.appendChild(tuileStat(rythme ? `≈ ${Math.round(rythme)}` : '—', 'lus / mois'));
  const mois = rythme && pile ? Math.ceil(pile / rythme) : 0;
  tuiles.appendChild(tuileStat(!pile ? '🎉' : mois ? `≈ ${mois}` : '—', !pile ? 'pile vide' : 'mois pour rattraper'));
  contenu.appendChild(tuiles);

  if (!lectures.length) {
    const vide = document.createElement('div');
    vide.className = 'empty-state';
    vide.textContent = 'Marque des tomes comme lus : tes statistiques apparaîtront ici.';
    contenu.appendChild(vide);
    document.getElementById('stats-modal').classList.add('active');
    return;
  }

  // Tomes lus par semaine
  const semaines = lecturesParSemaine(lectures, maintenant);
  const graphique = sectionStat(contenu, '📈 Tomes lus par semaine', `Depuis le ${texteJourMois(semaines[0].debut, true)}`);
  const barres = document.createElement('div');
  barres.className = 'stats-barres';
  barres.setAttribute('role', 'img');
  barres.setAttribute('aria-label', semaines.map(s => `semaine du ${texteJourMois(s.debut, true)} : ${s.nombre}`).join(', '));
  const max = Math.max(1, ...semaines.map(s => s.nombre));
  let moisPrecedent = -1;
  semaines.forEach((s, i) => {
    const colonne = document.createElement('div');
    colonne.className = 'stats-colonne' + (i === semaines.length - 1 ? ' courante' : '');
    const nombre = document.createElement('div');
    nombre.className = 'stats-nombre';
    nombre.textContent = s.nombre || '';
    const zone = document.createElement('div');
    zone.className = 'stats-zone';
    const barre = document.createElement('div');
    barre.className = 'stats-barre';
    barre.style.height = `${Math.max(s.nombre / max * 100, 2)}%`;
    zone.appendChild(barre);
    const libelle = document.createElement('div');
    libelle.className = 'stats-libelle';
    const m = new Date(s.debut).getMonth();
    libelle.textContent = texteJourMois(s.debut, m !== moisPrecedent);
    moisPrecedent = m;
    colonne.append(nombre, zone, libelle);
    barres.appendChild(colonne);
  });
  graphique.appendChild(barres);

  // Lus et achetés
  const bilan = bilanAchatsLectures(await lireHistoriquePile(), actuel, maintenant);
  if (bilan) {
    const ecart = bilan.achetes - bilan.lus;
    const phrase = ecart > 0 ? 'tu achètes plus que tu ne lis' : ecart < 0 ? 'ta pile diminue, bravo !' : 'tu lis autant que tu achètes';
    const section = sectionStat(contenu, '⚖️ Pile : lus et achetés', `Depuis le ${texteJourMois(bilan.depuis, true)} : ${phrase}`);
    const t = document.createElement('div');
    t.className = 'fiche-tuiles';
    t.appendChild(tuileStat(`+${bilan.achetes}`, 'achetés'));
    t.appendChild(tuileStat(`+${bilan.lus}`, 'lus'));
    t.appendChild(tuileStat(ecart > 0 ? `+${ecart}` : ecart < 0 ? `−${-ecart}` : '=', ecart ? 'sur la pile' : 'pile stable'));
    section.appendChild(t);
  } else {
    const section = sectionStat(contenu, '⚖️ Pile : lus et achetés');
    const p = document.createElement('div');
    p.className = 'stats-sous-titre';
    p.textContent = 'Le bilan commencera la semaine prochaine : l\'app note l\'état de ta pile chaque semaine.';
    section.appendChild(p);
  }

  // Séries du moment
  const top = seriesDuMoment(lectures, maintenant);
  if (top.length) {
    const section = sectionStat(contenu, '🔥 Tes séries du moment', 'Les plus lues depuis 2 mois');
    for (const { serie, nombre } of top) {
      const ligne = document.createElement('button');
      ligne.className = 'stats-serie';
      ligne.textContent = `${serie.titre} · ${nombre} tome${nombre > 1 ? 's' : ''} lu${nombre > 1 ? 's' : ''}`;
      const sIndex = bibliotheque.indexOf(serie);
      ligne.onclick = () => { fermerStatistiques(); ouvrirModalSerie(sIndex); };
      section.appendChild(ligne);
    }
  }

  const note = document.createElement('div');
  note.className = 'stats-note';
  note.textContent = `Calculé avec ${lectures.length} tome${lectures.length > 1 ? 's' : ''} lu${lectures.length > 1 ? 's' : ''} daté${lectures.length > 1 ? 's' : ''} (la date est notée quand tu appuies sur « Lu »).`;
  contenu.appendChild(note);

  document.getElementById('stats-modal').classList.add('active');
}

function fermerStatistiques() {
  document.getElementById('stats-modal').classList.remove('active');
}
